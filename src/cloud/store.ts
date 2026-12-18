/** Laptop-side cloud state: relay credentials, the machine's key, and phones paired with it. */
import fs from "node:fs";
import path from "node:path";
import { paths, writePrivate } from "../config.js";

export const cloudPaths = {
  config: path.join(paths.home, "cloud.json"),
  devices: path.join(paths.home, "cloud-devices.json"),
};

export interface CloudConfig {
  /** Relay origin, e.g. https://ra-relay.you.workers.dev */
  relay: string;
  machineId: string;
  machineName: string;
  /** Bearer token for the relay (identifies this laptop; can't decrypt anything). */
  token: string;
  /** Static ECDH key for end-to-end encryption. The public half reaches phones only via QR. */
  machineKey: { privateJwk: JsonWebKey; publicB64: string };
}

export interface CloudDevice {
  id: string;
  name: string;
  /** Phone's static ECDH public key (base64url raw). */
  dpub: string;
  /** Passkey created during pairing, used for laptop-verified step-up before typing. */
  cred: { id: string; publicKey: string; counter: number; transports?: string[] };
  createdAt: number;
  lastUsedAt?: number;
}

export function loadCloud(): CloudConfig | null {
  try {
    return JSON.parse(fs.readFileSync(cloudPaths.config, "utf8"));
  } catch {
    return null;
  }
}

export function saveCloud(c: CloudConfig) {
  writePrivate(cloudPaths.config, JSON.stringify(c, null, 2));
}

/**
 * Copies the current link and paired phones to ~/.remote-assistant/backups/<time>/ before they're
 * replaced. Returns that folder, or null if there was nothing to back up.
 */
export function backupCloud(): string | null {
  const files = [cloudPaths.config, cloudPaths.devices].filter((f) => fs.existsSync(f));
  if (!files.length) return null;
  const dir = path.join(paths.home, "backups", new Date().toISOString().replace(/[:.]/g, "-"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of files) fs.copyFileSync(f, path.join(dir, path.basename(f)));
  for (const f of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, f), 0o600);
  return dir;
}

export function removeCloud() {
  for (const f of [cloudPaths.config, cloudPaths.devices]) try { fs.unlinkSync(f); } catch {}
}

export function loadDevices(): CloudDevice[] {
  try {
    return JSON.parse(fs.readFileSync(cloudPaths.devices, "utf8"));
  } catch {
    return [];
  }
}

export function saveDevices(ds: CloudDevice[]) {
  writePrivate(cloudPaths.devices, JSON.stringify(ds, null, 2));
}
