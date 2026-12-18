/** Shared helpers for the CLI, `ra setup` and `ra doctor`: admin socket client and the background service. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "./config.js";

export const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");

// ---------------------------------------------------------------------------
// Admin socket client
// ---------------------------------------------------------------------------
export function admin<T = any>(method: string, urlPath: string, body?: unknown, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: paths.adminSocket,
        method,
        path: urlPath,
        headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {},
        timeout: timeoutMs,
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          let json: any = {};
          try {
            json = buf ? JSON.parse(buf) : {};
          } catch {}
          if ((res.statusCode ?? 500) >= 400) reject(new Error(json.error ?? `HTTP ${res.statusCode}`));
          else resolve(json);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new Error("daemon not running (run: ra setup)") : e)
    );
    req.end(data);
  });
}

export interface DaemonStatus {
  locked: boolean;
  cloud: { relay: string; machine: string; connected: boolean; lastError?: string; phones: unknown[] } | null;
}

export async function daemonStatus(): Promise<DaemonStatus | null> {
  try {
    return await admin("GET", "/status", undefined, 1500);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Background service: launchd (macOS) or a systemd user unit (Linux).
// Without systemd (some containers, WSL) the daemon is started detached instead.
// ---------------------------------------------------------------------------
export const SERVICE_LABEL = "com.remote-assistant.daemon";
const SYSTEMD_UNIT = "remote-assistant.service";
export const servicePlist = () => path.join(os.homedir(), "Library/LaunchAgents", `${SERVICE_LABEL}.plist`);
const systemdUnitPath = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd/user", SYSTEMD_UNIT);
const domain = () => `gui/${process.getuid!()}`;
const daemonLog = () => path.join(paths.home, "daemon.log");

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Environment the background daemon runs with (it doesn't get your shell's). */
function serviceEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: os.homedir(),
    LANG: process.env.LANG || "en_US.UTF-8",
  };
  for (const k of ["RA_HOME", "RA_TMUX_BIN", "RA_TMUX_SOCKET", "RA_BUNDLE_DIR", "SHELL"]) if (process.env[k]) env[k] = process.env[k]!;
  return env;
}

export function systemdAvailable(): boolean {
  if (process.platform !== "linux") return false;
  return spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 5000 }).status === 0;
}

export type ServiceKind = "launchd" | "systemd" | "none";
export const serviceKind = (): ServiceKind => (process.platform === "darwin" ? "launchd" : systemdAvailable() ? "systemd" : "none");

export function serviceInstalledFor(): string | null {
  try {
    const file = process.platform === "darwin" ? servicePlist() : systemdUnitPath();
    const text = fs.readFileSync(file, "utf8");
    return text.includes(CLI_PATH) ? CLI_PATH : "other";
  } catch {
    return null;
  }
}

/** Installs and starts the service. Returns where it logs. Throws if this system has no service manager. */
export function installService(): string {
  const kind = serviceKind();
  if (kind === "launchd") return installLaunchd();
  if (kind === "systemd") return installSystemd();
  throw new Error("no service manager found (launchd/systemd); the daemon can still run with `ra serve`");
}

function installLaunchd(): string {
  const plist = servicePlist();
  const log = daemonLog();
  const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(process.execPath)}</string><string>${xml(CLI_PATH)}</string><string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict>
${Object.entries(serviceEnv()).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  try { execFileSync("launchctl", ["bootout", `${domain()}/${SERVICE_LABEL}`], { stdio: "ignore" }); } catch {}
  fs.writeFileSync(plist, body, { mode: 0o600 });
  // bootout completes asynchronously; bootstrap fails with EIO until the old instance is gone.
  for (let attempt = 1; ; attempt++) {
    try {
      execFileSync("launchctl", ["bootstrap", domain(), plist], { stdio: "pipe" });
      break;
    } catch (e) {
      if (attempt >= 20) throw e;
      sleepSync(250);
    }
  }
  return log;
}

function installSystemd(): string {
  const unit = systemdUnitPath();
  const log = daemonLog();
  // systemd unit quoting: wrap in double quotes, escape backslash, quote and "%".
  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  const body = `[Unit]
Description=remote-assistant daemon (phone access to terminal sessions)
After=network-online.target

[Service]
ExecStart=${q(process.execPath)} ${q(CLI_PATH)} serve
${Object.entries(serviceEnv()).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=3
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, body, { mode: 0o600 });
  execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
  execFileSync("systemctl", ["--user", "enable", SYSTEMD_UNIT], { stdio: "pipe" });
  execFileSync("systemctl", ["--user", "restart", SYSTEMD_UNIT], { stdio: "pipe" });
  return log;
}

export function uninstallService(): void {
  // Only touch a service this install created (its file is under this HOME): never another install's.
  if (process.platform === "darwin") {
    if (!fs.existsSync(servicePlist())) return;
    try { execFileSync("launchctl", ["bootout", `${domain()}/${SERVICE_LABEL}`], { stdio: "ignore" }); } catch {}
    try { fs.unlinkSync(servicePlist()); } catch {}
    return;
  }
  if (!fs.existsSync(systemdUnitPath())) return;
  try { execFileSync("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT], { stdio: "ignore" }); } catch {}
  try { fs.unlinkSync(systemdUnitPath()); } catch {}
  try { execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" }); } catch {}
}

export function restartService(): void {
  if (process.platform === "darwin") execFileSync("launchctl", ["kickstart", "-k", `${domain()}/${SERVICE_LABEL}`], { stdio: "ignore" });
  else if (systemdAvailable()) execFileSync("systemctl", ["--user", "restart", SYSTEMD_UNIT], { stdio: "ignore" });
  else throw new Error("no service manager: stop the daemon and run `ra serve` again");
}

/** Starts the daemon in the background without a service manager (it won't come back after a reboot). */
export function startDetached(): void {
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const out = fs.openSync(daemonLog(), "a", 0o600);
  const child = spawn(process.execPath, [CLI_PATH, "serve"], { detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...serviceEnv() } });
  child.unref();
}

export async function waitForDaemon(ms = 10000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await daemonStatus()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

export function commandExists(cmd: string): boolean {
  return spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;
}
