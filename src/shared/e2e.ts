/**
 * End-to-end encryption between a paired phone and a laptop agent, through an untrusted relay.
 * Runs unchanged in Node 22+ and browsers (WebCrypto only, no dependencies).
 *
 * Keys
 *   M  machine static ECDH P-256 key (laptop). Its public half reaches the phone only via the
 *      pairing QR code shown in the laptop's terminal, never via the relay.
 *   D  device static ECDH key (phone). Its private half is a non-extractable CryptoKey.
 *   E/F per-connection ephemeral keys (phone/laptop), for forward secrecy.
 *
 * Handshake (in the style of Noise KK; both sides already know each other's static key)
 *   phone  -> laptop  hello     { dev, e: Epub, n: nonceP }
 *   laptop -> phone   hello-ok  { f: Fpub, n: nonceM, c: seal("confirm") }
 *   ikm  = DH(D,M) || DH(E,F) || DH(E,M) || DH(D,F)
 *   salt = SHA-256(label, Mpub, Dpub, Epub, Fpub, nonceP, nonceM)
 *   keys = HKDF-SHA256(ikm, salt, "p2m" / "m2p") -> AES-256-GCM, one key per direction
 *   Only holders of D and M can compute DH(D,M), which authenticates both sides; DH(E,F)
 *   gives forward secrecy. Messages use counter nonces and must arrive in order, so replays,
 *   drops and reordering by the relay are all detected.
 *
 * Pairing is authenticated with a one-time secret from the same QR code (see pairMac).
 *
 * PROTOTYPE: this protocol should be reviewed externally, or replaced with an audited Noise
 * implementation, before production.
 */

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();
const LABEL = "remote-assistant-e2e-v1";
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

// ---------- encoding ----------
export function b64u(bytes: Uint8Array | ArrayBuffer): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomB64u(n: number): string {
  return b64u(globalThis.crypto.getRandomValues(new Uint8Array(n)));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

/** Length-prefixed concatenation, so field boundaries can't be shifted. */
function frame(...parts: (string | Uint8Array)[]): Uint8Array<ArrayBuffer> {
  const bytes = parts.map((p) => (typeof p === "string" ? enc.encode(p) : p));
  return concat(...bytes.flatMap((b) => [new Uint8Array([(b.length >>> 24) & 255, (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255]), b]));
}

export async function sha256(data: Uint8Array<ArrayBuffer> | string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---------- keys ----------
export async function generateStatic(extractable: boolean): Promise<CryptoKeyPair> {
  return (await subtle.generateKey(ECDH, extractable, ["deriveBits"])) as CryptoKeyPair;
}

/** Public key as base64url (raw, uncompressed point). */
export async function exportPublic(key: CryptoKey): Promise<string> {
  return b64u(await subtle.exportKey("raw", key));
}

export async function importPublic(b64: string): Promise<CryptoKey> {
  return subtle.importKey("raw", unb64u(b64), ECDH, true, []);
}

export async function exportPrivateJwk(key: CryptoKey): Promise<JsonWebKey> {
  return subtle.exportKey("jwk", key);
}

export async function importPrivateJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  return subtle.importKey("jwk", jwk, ECDH, false, ["deriveBits"]);
}

async function dh(priv: CryptoKey, pub: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256));
}

// ---------- pairing MAC (secret from the QR code) ----------
export async function pairMac(secretB64: string, ...fields: string[]): Promise<string> {
  const key = await subtle.importKey("raw", unb64u(secretB64), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await subtle.sign("HMAC", key, frame(LABEL, "pair", ...fields)));
}

export async function pairMacOk(secretB64: string, mac: unknown, ...fields: string[]): Promise<boolean> {
  if (typeof mac !== "string") return false;
  return equalBytes(unb64u(await pairMac(secretB64, ...fields)), unb64u(mac));
}

// ---------- secure channel ----------
export class SecureChannel {
  private sendCtr = 0n;
  private recvCtr = 0n;
  constructor(private sendKey: CryptoKey, private recvKey: CryptoKey) {}

  private static iv(ctr: bigint): Uint8Array<ArrayBuffer> {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, ctr);
    return iv;
  }

  async seal(msg: unknown): Promise<string> {
    const iv = SecureChannel.iv(this.sendCtr++);
    const ct = await subtle.encrypt({ name: "AES-GCM", iv }, this.sendKey, enc.encode(JSON.stringify(msg)));
    return b64u(ct);
  }

  /** Throws on tampering, replay, reordering or a dropped message. */
  async open(b64: string): Promise<any> {
    const iv = SecureChannel.iv(this.recvCtr);
    const pt = await subtle.decrypt({ name: "AES-GCM", iv }, this.recvKey, unb64u(b64));
    this.recvCtr++;
    return JSON.parse(dec.decode(pt));
  }
}

async function deriveChannel(
  role: "phone" | "machine",
  ikm: Uint8Array<ArrayBuffer>,
  transcript: Uint8Array<ArrayBuffer>
): Promise<SecureChannel> {
  const base = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  const derive = (info: string) =>
    subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: transcript, info: enc.encode(info) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const [p2m, m2p] = await Promise.all([derive("p2m"), derive("m2p")]);
  return role === "phone" ? new SecureChannel(p2m, m2p) : new SecureChannel(m2p, p2m);
}

const transcriptOf = (m: string, d: string, e: string, f: string, np: string, nm: string) => sha256(frame(LABEL, m, d, e, f, np, nm));

/** Phone side, step 1. */
export async function phoneHello(deviceId: string) {
  const eph = await generateStatic(false);
  const hello = { t: "hello", dev: deviceId, e: await exportPublic(eph.publicKey), n: randomB64u(16) };
  return { hello, eph };
}

/** Phone side, step 2: verifies the laptop and returns the channel. */
export async function phoneFinish(
  device: { priv: CryptoKey; pub: string },
  machinePub: string,
  sent: { hello: { e: string; n: string }; eph: CryptoKeyPair },
  reply: { f: string; n: string; c: string }
): Promise<SecureChannel> {
  const M = await importPublic(machinePub);
  const F = await importPublic(reply.f);
  const ikm = concat(await dh(device.priv, M), await dh(sent.eph.privateKey, F), await dh(sent.eph.privateKey, M), await dh(device.priv, F));
  const ch = await deriveChannel("phone", ikm, await transcriptOf(machinePub, device.pub, sent.hello.e, reply.f, sent.hello.n, reply.n));
  const confirm = await ch.open(reply.c).catch(() => null);
  if (confirm?.t !== "confirm") throw new Error("laptop failed authentication");
  return ch;
}

/** Laptop side: answers a hello from a known device. */
export async function machineRespond(
  machine: { priv: CryptoKey; pub: string },
  devicePub: string,
  hello: { e: string; n: string }
): Promise<{ reply: { t: "hello-ok"; f: string; n: string; c: string }; channel: SecureChannel }> {
  const D = await importPublic(devicePub);
  const E = await importPublic(hello.e);
  const eph = await generateStatic(false);
  const f = await exportPublic(eph.publicKey);
  const n = randomB64u(16);
  const ikm = concat(await dh(machine.priv, D), await dh(eph.privateKey, E), await dh(machine.priv, E), await dh(eph.privateKey, D));
  const channel = await deriveChannel("machine", ikm, await transcriptOf(machine.pub, devicePub, hello.e, f, hello.n, n));
  return { reply: { t: "hello-ok", f, n, c: await channel.seal({ t: "confirm" }) }, channel };
}

// ---------- pairing approved on the laptop's screen (no QR) ----------
// 1. phone → laptop: commit = H(dpub, nP)        (phone locks in its nonce before seeing the laptop's)
// 2. laptop → phone: Mpub, nM
// 3. phone → laptop: dpub, nP                    (laptop checks the commitment)
// 4. both show code = SAS(Mpub, dpub, nM, nP); a person compares them and approves on the laptop.
// A relay that swaps keys would need the two codes to match, and the commitment stops it from
// grinding nonces until they do: one try, one-in-a-million chance, and a visible prompt on the laptop.
// After approval both derive a shared pairing key from DH(D, M) to authenticate the rest.

/** Phone side, step 1. */
export async function repairCommit(devicePub: string): Promise<{ nP: string; commit: string }> {
  const nP = randomB64u(16);
  return { nP, commit: b64u(await sha256(frame(LABEL, "commit", devicePub, nP))) };
}

export async function repairCommitOk(commit: unknown, devicePub: string, nP: string): Promise<boolean> {
  if (typeof commit !== "string") return false;
  return equalBytes(unb64u(commit), await sha256(frame(LABEL, "commit", devicePub, nP)));
}

/** The 6-digit code both screens show. */
export async function repairCode(machinePub: string, devicePub: string, nM: string, nP: string): Promise<string> {
  const h = await sha256(frame(LABEL, "sas", machinePub, devicePub, nM, nP));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, "0");
}

/** Shared secret for authenticating the rest of an approved pairing (usable with pairMac). */
export async function repairKey(priv: CryptoKey, otherPub: string, machinePub: string, devicePub: string, nM: string, nP: string): Promise<string> {
  const shared = await dh(priv, await importPublic(otherPub));
  const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const salt = await sha256(frame(LABEL, "repair", machinePub, devicePub, nM, nP));
  return b64u(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("repair-key") }, base, 256));
}
