/** Linking this laptop to an account on a relay (device-code flow), shared by `ra cloud login` and `ra setup`. */
import os from "node:os";
import { exportPrivateJwk, exportPublic, generateStatic } from "../shared/e2e.js";
import { saveCloud, type CloudConfig } from "./store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function relayPost(relay: string, path: string, body: unknown): Promise<any> {
  const res = await fetch(`${relay}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `relay HTTP ${res.status}`);
  return json;
}

/** Checks that `url` is a remote-assistant relay; returns its normalized origin. */
export async function checkRelay(url: string): Promise<string> {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    throw new Error(`not a URL: ${url}`);
  }
  if (!origin.startsWith("https://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) throw new Error("the relay must use https:// (http is only allowed for localhost)");
  let body: any;
  try {
    const res = await fetch(`${origin}/api/me`, { signal: AbortSignal.timeout(15_000) });
    body = await res.json();
  } catch (e: any) {
    throw new Error(`can't reach ${origin} (${e?.cause?.code ?? e?.message ?? e})`);
  }
  if (!body || !("user" in body)) throw new Error(`${origin} doesn't look like a remote-assistant relay`);
  return origin;
}

export const defaultMachineName = () => os.hostname().replace(/\.local$/, "");

/**
 * Starts the link flow, calls `show` with the approval URL, and waits until it's approved on the
 * website. Saves and returns the laptop's cloud config (with a fresh end-to-end key).
 */
export async function linkLaptop(relay: string, name: string, show: (url: string, code: string, minutes: number) => void, isCancelled: () => boolean = () => false): Promise<CloudConfig | null> {
  const start = await relayPost(relay, "/api/link/start", { name });
  show(start.url, start.code, Math.round(start.expiresInSeconds / 60));
  const deadline = Date.now() + start.expiresInSeconds * 1000;
  while (Date.now() < deadline && !isCancelled()) {
    await sleep(2000);
    const r = await relayPost(relay, "/api/link/poll", { pollSecret: start.pollSecret });
    if (r.status !== "approved") continue;
    // The end-to-end key never leaves this laptop except as a public key inside pairing QR codes.
    const kp = await generateStatic(true);
    const cfg: CloudConfig = {
      relay,
      machineId: r.machineId,
      machineName: r.name,
      token: r.token,
      machineKey: { privateJwk: await exportPrivateJwk(kp.privateKey), publicB64: await exportPublic(kp.publicKey) },
    };
    saveCloud(cfg);
    return cfg;
  }
  return null;
}

/** Redeems a pre-approved code from the website ("Add a laptop"). Saves and returns the cloud config. */
export async function redeemLinkCode(relay: string, code: string, name: string): Promise<CloudConfig> {
  const r = await relayPost(relay, "/api/link/redeem", { code: code.trim().toUpperCase(), name });
  const kp = await generateStatic(true);
  const cfg: CloudConfig = {
    relay,
    machineId: r.machineId,
    machineName: r.name,
    token: r.token,
    machineKey: { privateJwk: await exportPrivateJwk(kp.privateKey), publicB64: await exportPublic(kp.publicKey) },
  };
  saveCloud(cfg);
  return cfg;
}
