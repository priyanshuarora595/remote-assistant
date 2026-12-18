/**
 * `ra update` for installs made by the one-line installer.
 *
 * Layout (created by relay/src/install.sh):
 *   ~/.remote-assistant/app/install.json        { "base": "<release download URL>", "target": "darwin-arm64" }
 *   ~/.remote-assistant/app/versions/<version>/  one unpacked release (bin/ra, bin/tmux, node/, app/)
 *   ~/.remote-assistant/app/current -> versions/<version>
 *   ~/.local/bin/ra -> ~/.remote-assistant/app/current/bin/ra
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "./config.js";
import { serviceInstalledFor } from "./system.js";

interface InstallInfo {
  base: string;
  target: string;
}

/** The app folder of a bundled install, or null when running from a source checkout. */
export function appDir(): string | null {
  const bundle = process.env.RA_BUNDLE_DIR;
  if (!bundle) return null;
  const dir = path.resolve(bundle, "..", "..");
  return fs.existsSync(path.join(dir, "install.json")) ? dir : null;
}

export function currentVersion(): string {
  try {
    if (process.env.RA_BUNDLE_DIR) return fs.readFileSync(path.join(process.env.RA_BUNDLE_DIR, "VERSION"), "utf8").trim();
    if (process.env.RA_SOURCE_DIR) return `${JSON.parse(fs.readFileSync(path.join(process.env.RA_SOURCE_DIR, "package.json"), "utf8")).version} (from source)`;
  } catch {}
  return "dev";
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function update(log: (s: string) => void = console.log): Promise<void> {
  if (process.env.RA_SOURCE_DIR) return updateFromSource(log);
  const dir = appDir();
  if (!dir) throw new Error("this copy wasn't installed with the one-line installer (in a source checkout: git pull && npm run build)");
  const info: InstallInfo = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
  const asset = `ra-${info.target}.tar.gz`;

  log(`checking ${info.base} …`);
  const sums = (await download(`${info.base}/SHA256SUMS`)).toString("utf8");
  const line = sums.split("\n").find((l) => l.trim().endsWith(` ${asset}`) || l.trim().endsWith(`*${asset}`));
  const expected = line?.trim().split(/\s+/)[0];
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error(`no checksum for ${asset} in the release`);

  const tarball = await download(`${info.base}/${asset}`);
  const actual = crypto.createHash("sha256").update(tarball).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${asset} — refusing to install it`);

  const versions = path.join(dir, "versions");
  const staging = fs.mkdtempSync(path.join(versions, ".staging-"));
  try {
    const tarPath = path.join(staging, asset);
    fs.writeFileSync(tarPath, tarball);
    execFileSync("tar", ["-xzf", tarPath, "-C", staging]);
    fs.unlinkSync(tarPath);
    const unpacked = path.join(staging, "ra");
    const version = fs.readFileSync(path.join(unpacked, "VERSION"), "utf8").trim();
    if (!/^[0-9A-Za-z._-]{1,40}$/.test(version)) throw new Error("release has an invalid VERSION");
    if (version === currentVersion()) {
      log(`already up to date (${version})`);
      return;
    }
    const target = path.join(versions, version);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(unpacked, target);

    // Switch `current` atomically: make the new link beside it, then rename over it.
    const tmpLink = path.join(dir, `.current-${process.pid}`);
    fs.rmSync(tmpLink, { force: true });
    fs.symlinkSync(path.join("versions", version), tmpLink);
    fs.renameSync(tmpLink, path.join(dir, "current"));
    log(`installed ${version}`);

    // Restart the daemon on the new version, using the NEW launcher.
    const newRa = path.join(dir, "current", "bin", "ra");
    if (serviceInstalledFor()) {
      const r = spawnSync(newRa, ["service", "install"], { stdio: "inherit" });
      if (r.status !== 0) log("couldn't reinstall the background service — run: ra service install");
    } else {
      await restartDetached(newRa, log);
    }

    // Keep the previous version for rollback; remove older ones.
    const keep = new Set([version, currentVersion()]);
    for (const v of fs.readdirSync(versions)) if (!v.startsWith(".") && !keep.has(v)) fs.rmSync(path.join(versions, v), { recursive: true, force: true });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Installed with /install-source: run that installer again (no code needed: already linked). */
async function updateFromSource(log: (s: string) => void) {
  const { loadCloud } = await import("./cloud/store.js");
  const relay = loadCloud()?.relay;
  if (!relay) throw new Error("not linked to a relay — nothing to update from (run: ra setup)");
  log(`rebuilding from the latest source (${relay}/install-source) …`);
  const r = spawnSync("sh", ["-c", `curl -fsSL '${relay.replace(/'/g, "")}/install-source' | sh`], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("the source update failed (see above)");
}

/** No service manager: stop the running daemon (by its pid file) and start the new one detached. */
async function restartDetached(newRa: string, log: (s: string) => void) {
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(paths.pidFile, "utf8").trim());
  } catch {}
  if (pid > 0) {
    try {
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 50 && fs.existsSync(paths.adminSocket); i++) await new Promise((r) => setTimeout(r, 100));
    } catch {}
  }
  const out = fs.openSync(path.join(paths.home, "daemon.log"), "a", 0o600);
  const { spawn } = await import("node:child_process");
  spawn(newRa, ["serve"], { detached: true, stdio: ["ignore", out, out] }).unref();
  log("daemon restarted on the new version");
}

/** Where the installer puts the `ra` command. */
export const userBin = () => path.join(os.homedir(), ".local", "bin");
