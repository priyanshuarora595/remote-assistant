/** Shared helpers for the CLI, `ra setup` and `ra doctor`: admin socket client and the launchd service. */
import { execFileSync, spawnSync } from "node:child_process";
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
// launchd service (macOS)
// ---------------------------------------------------------------------------
export const SERVICE_LABEL = "com.remote-assistant.daemon";
export const servicePlist = () => path.join(os.homedir(), "Library/LaunchAgents", `${SERVICE_LABEL}.plist`);
const domain = () => `gui/${process.getuid!()}`;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function serviceInstalledFor(): string | null {
  try {
    const xml = fs.readFileSync(servicePlist(), "utf8");
    return xml.includes(`<string>${CLI_PATH}</string>`) ? CLI_PATH : "other";
  } catch {
    return null;
  }
}

export function installService(): string {
  if (process.platform !== "darwin") throw new Error("ra service supports macOS launchd only; run `ra serve` under your init system");
  const plist = servicePlist();
  const log = path.join(paths.home, "daemon.log");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: os.homedir(),
    LANG: process.env.LANG || "en_US.UTF-8",
  };
  if (process.env.RA_HOME) env.RA_HOME = process.env.RA_HOME;
  const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(process.execPath)}</string><string>${xml(CLI_PATH)}</string><string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join("\n")}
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

export function uninstallService(): void {
  try { execFileSync("launchctl", ["bootout", `${domain()}/${SERVICE_LABEL}`], { stdio: "ignore" }); } catch {}
  try { fs.unlinkSync(servicePlist()); } catch {}
}

export function restartService(): void {
  execFileSync("launchctl", ["kickstart", "-k", `${domain()}/${SERVICE_LABEL}`], { stdio: "ignore" });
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
