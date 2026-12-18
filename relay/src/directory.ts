import { DurableObject } from "cloudflare:workers";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { Mail } from "./email";

/**
 * Accounts (username + verified email + passkeys), linked laptops, link codes, one-time email codes
 * and rate-limit counters, in one SQLite-backed Durable Object.
 * It holds no terminal data and no keys that can decrypt it: phone<->laptop traffic is end-to-end
 * encrypted with keys this service never sees.
 */

export interface Rp {
  origin: string;
  rpID: string;
}

export type OtpPurpose = "signup" | "recover" | "delete" | "add-email";

const FLOW_TTL = 2 * 60_000;
const LINK_TTL = 10 * 60_000;
const OTP_TTL = 10 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const TICKET_TTL = 15 * 60_000;
const now = () => Date.now();
const bytesToB64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uToBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const rand = (n: number) => bytesToB64u(crypto.getRandomValues(new Uint8Array(n)));

async function sha256hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Keyed hash: a leaked database alone can't be used to brute-force 6-digit codes offline. */
async function keyedHash(secret: string, ...parts: string[]) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(parts.join("\u0000"))));
  return [...sig].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function normalizeEmail(raw: unknown): string {
  const e = String(raw ?? "").trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw new DirectoryError(400, "Enter a valid email address");
  return e;
}

/**
 * An error meant for the user. Errors thrown inside a Durable Object reach the Worker as plain
 * Errors (only the message survives RPC), so the HTTP status travels inside the message as
 * "RA<status>:<text>" and is decoded by fromRpcError().
 */
export class DirectoryError extends Error {
  constructor(public status: number, message: string) {
    super(`RA${status}:${message}`);
    this.name = "DirectoryError";
  }

  get text() {
    return this.message.replace(/^RA\d{3}:/, "");
  }
}

export function fromRpcError(e: unknown): { status: number; message: string } | null {
  const m = e instanceof Error ? /^RA(\d{3}):([\s\S]*)$/.exec(e.message) : null;
  return m ? { status: Number(m[1]), message: m[2] } : null;
}

type UserRow = {
  id: string;
  username: string;
  handle: string;
  email: string | null;
  epoch: number;
};

export class Directory extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, handle TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS creds (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL, created INTEGER NOT NULL, last_seen INTEGER);
      CREATE TABLE IF NOT EXISTS links (code TEXT PRIMARY KEY, poll_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL, machine_id TEXT, token TEXT);
      CREATE TABLE IF NOT EXISTS flows (id TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL, data TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS otps (purpose TEXT NOT NULL, email TEXT NOT NULL, code_hash TEXT NOT NULL, user_id TEXT, attempts INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (purpose, email));
      CREATE TABLE IF NOT EXISTS tickets (hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, email TEXT NOT NULL, user_id TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rate (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);
    `);
    // Migrations for relays created before email support.
    const cols = this.sql.exec<{ name: string }>("PRAGMA table_info(users)").toArray().map((c) => c.name);
    if (!cols.includes("email")) this.sql.exec("ALTER TABLE users ADD COLUMN email TEXT");
    if (!cols.includes("epoch")) this.sql.exec("ALTER TABLE users ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0");
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email)");
    const icols = this.sql.exec<{ name: string }>("PRAGMA table_info(invites)").toArray().map((c) => c.name);
    if (!icols.includes("name")) this.sql.exec("ALTER TABLE invites ADD COLUMN name TEXT");
    if (!icols.includes("machine_id")) this.sql.exec("ALTER TABLE invites ADD COLUMN machine_id TEXT");
    const lcols = this.sql.exec<{ name: string }>("PRAGMA table_info(links)").toArray().map((c) => c.name);
    if (!lcols.includes("replace_id")) this.sql.exec("ALTER TABLE links ADD COLUMN replace_id TEXT");
  }

  private gc() {
    const t = now();
    this.sql.exec("DELETE FROM flows WHERE expires < ?", t);
    this.sql.exec("DELETE FROM links WHERE expires < ?", t);
    this.sql.exec("DELETE FROM otps WHERE expires < ?", t);
    this.sql.exec("DELETE FROM tickets WHERE expires < ?", t);
    this.sql.exec("DELETE FROM rate WHERE reset_at < ?", t);
    this.sql.exec("DELETE FROM invites WHERE expires < ?", t);
  }

  private user(where: "id" | "email", value: string): UserRow | null {
    return this.sql.exec<UserRow>(`SELECT id, username, handle, email, epoch FROM users WHERE ${where} = ?`, value).toArray()[0] ?? null;
  }

  private takeFlow(id: string, kind: string) {
    const row = this.sql.exec<{ kind: string; challenge: string; data: string | null; expires: number }>("SELECT * FROM flows WHERE id = ?", id).toArray()[0];
    this.sql.exec("DELETE FROM flows WHERE id = ?", id); // single use
    if (!row || row.kind !== kind || row.expires < now()) throw new DirectoryError(401, "That took too long — try again");
    return row;
  }

  private newFlow(kind: string, challenge: string, data: unknown) {
    const id = rand(16);
    this.sql.exec("INSERT INTO flows VALUES (?, ?, ?, ?, ?)", id, kind, challenge, JSON.stringify(data ?? null), now() + FLOW_TTL);
    return id;
  }

  // ---------------- rate limiting ----------------
  /** Fixed-window counter. Returns false when `key` has used up `limit` hits in the window. */
  async rateHit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const t = now();
    const row = this.sql.exec<{ count: number; reset_at: number }>("SELECT count, reset_at FROM rate WHERE key = ?", key).toArray()[0];
    if (!row || row.reset_at <= t) {
      this.sql.exec("INSERT OR REPLACE INTO rate (key, count, reset_at) VALUES (?, 1, ?)", key, t + windowSeconds * 1000);
      return true;
    }
    if (row.count >= limit) return false;
    this.sql.exec("UPDATE rate SET count = count + 1 WHERE key = ?", key);
    return true;
  }

  /** Gives back one hit (e.g. the email couldn't be sent: a server-side failure isn't the user's fault). */
  async rateRefund(key: string): Promise<void> {
    this.sql.exec("UPDATE rate SET count = MAX(count - 1, 0) WHERE key = ?", key);
  }

  // ---------------- email one-time codes ----------------
  /**
   * Creates a 6-digit code for (purpose, email) and returns the email to send, if any. The caller's
   * response must not depend on the result, so nobody can probe which emails have accounts.
   */
  async otpStart(purpose: OtpPurpose, rawEmail: string, userId: string | null, secret: string): Promise<Mail | null> {
    this.gc();
    const email = normalizeEmail(rawEmail);
    const existing = this.user("email", email);
    const makeCode = async (forUser: string | null) => {
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
      this.sql.exec(
        "INSERT OR REPLACE INTO otps (purpose, email, code_hash, user_id, attempts, expires) VALUES (?, ?, ?, ?, 0, ?)",
        purpose, email, await keyedHash(secret, "otp", purpose, email, code), forUser, now() + OTP_TTL
      );
      return code;
    };
    const footer = "\n\nIf you didn't ask for this, ignore this email — nothing changes without the code.\nThe code expires in 10 minutes.";

    if (purpose === "signup") {
      if (existing)
        return { to: email, subject: "Remote Assistant: someone tried to sign up with your email", text: `An account already exists for this email (username "${existing.username}").\n\nIf you lost your passkey, open the sign-in page and choose "Lost your passkey?".${footer}` };
      return { to: email, subject: "Your Remote Assistant sign-up code", text: `Your code: ${await makeCode(null)}\n\nEnter it to finish creating your account.${footer}` };
    }
    if (purpose === "recover") {
      if (!existing) return null;
      return { to: email, subject: "Recover your Remote Assistant account", text: `Your recovery code: ${await makeCode(existing.id)}\n\nEntering it lets you create a new passkey for "${existing.username}". Your old passkeys will stop working.${footer}` };
    }
    if (purpose === "delete") {
      const u = userId ? this.user("id", userId) : null;
      if (!u?.email || u.email !== email) throw new DirectoryError(400, "That isn't the email on your account");
      return { to: email, subject: "Confirm deleting your Remote Assistant account", text: `Your code: ${await makeCode(u.id)}\n\nEntering it permanently deletes the account "${u.username}", its passkeys and its linked laptops from the relay.${footer}` };
    }
    // add-email
    const u = userId ? this.user("id", userId) : null;
    if (!u) throw new DirectoryError(401, "Not signed in");
    if (u.email) throw new DirectoryError(409, "Your account already has an email");
    return { to: email, subject: "Confirm your Remote Assistant recovery email", text: `Your code: ${await makeCode(u.id)}\n\nEntering it sets this as the recovery email for "${u.username}".${footer}` };
  }

  /** Checks a code. Returns a single-use ticket (or, for add-email, applies it directly). */
  async otpVerify(purpose: OtpPurpose, rawEmail: string, code: string, userId: string | null, secret: string): Promise<{ ticket?: string; ok?: true }> {
    this.gc();
    const email = normalizeEmail(rawEmail);
    const row = this.sql.exec<{ code_hash: string; user_id: string | null; attempts: number }>("SELECT code_hash, user_id, attempts FROM otps WHERE purpose = ? AND email = ?", purpose, email).toArray()[0];
    if (!row) throw new DirectoryError(400, "That code has expired — ask for a new one");
    if ((purpose === "delete" || purpose === "add-email") && row.user_id !== userId) throw new DirectoryError(400, "That code has expired — ask for a new one");
    const good = (await keyedHash(secret, "otp", purpose, email, String(code ?? "").trim())) === row.code_hash;
    if (!good) {
      if (row.attempts + 1 >= OTP_MAX_ATTEMPTS) {
        this.sql.exec("DELETE FROM otps WHERE purpose = ? AND email = ?", purpose, email);
        throw new DirectoryError(429, "Too many wrong codes — ask for a new one");
      }
      this.sql.exec("UPDATE otps SET attempts = attempts + 1 WHERE purpose = ? AND email = ?", purpose, email);
      throw new DirectoryError(400, "Wrong code");
    }
    this.sql.exec("DELETE FROM otps WHERE purpose = ? AND email = ?", purpose, email); // single use

    if (purpose === "add-email") {
      if (this.user("email", email)) throw new DirectoryError(409, "That email is already used by another account");
      this.sql.exec("UPDATE users SET email = ? WHERE id = ? AND email IS NULL", email, userId);
      return { ok: true };
    }
    if (purpose === "signup" && this.user("email", email)) throw new DirectoryError(409, "That email already has an account — use \"Lost your passkey?\"");
    const ticket = rand(32);
    this.sql.exec("INSERT INTO tickets (hash, purpose, email, user_id, expires) VALUES (?, ?, ?, ?, ?)", await sha256hex(ticket), purpose, email, row.user_id, now() + TICKET_TTL);
    return { ticket };
  }

  private async ticket(ticket: string, purpose: OtpPurpose, consume: boolean) {
    const hash = await sha256hex(String(ticket ?? ""));
    const row = this.sql.exec<{ purpose: string; email: string; user_id: string | null; expires: number }>("SELECT * FROM tickets WHERE hash = ?", hash).toArray()[0];
    if (!row || row.purpose !== purpose || row.expires < now()) throw new DirectoryError(401, "Email verification expired — start again");
    if (consume) this.sql.exec("DELETE FROM tickets WHERE hash = ?", hash);
    return row;
  }

  // ---------------- accounts (passkeys) ----------------
  async registerOptions(username: string, ticket: string, rp: Rp) {
    this.gc();
    const t = await this.ticket(ticket, "signup", false);
    const name = String(username ?? "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(name)) throw new DirectoryError(400, "Username: 3–32 characters, letters, digits, . _ -");
    if (this.sql.exec("SELECT 1 FROM users WHERE username = ?", name).toArray().length) throw new DirectoryError(409, "That username is taken");
    const handle = rand(32);
    const options = await generateRegistrationOptions({
      rpName: "Remote Assistant",
      rpID: rp.rpID,
      userID: b64uToBytes(handle),
      userName: name,
      userDisplayName: `${name} (${t.email})`,
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    return { flowId: this.newFlow("register", options.challenge, { name, handle, ticket }), options };
  }

  private async verifyNewPasskey(flow: { challenge: string }, response: any, rp: Rp) {
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge: flow.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
    }).catch(() => null);
    if (!v?.verified || !v.registrationInfo) throw new DirectoryError(401, "Passkey could not be verified");
    return v.registrationInfo.credential;
  }

  private insertCred(userId: string, c: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] }) {
    this.sql.exec("INSERT INTO creds VALUES (?, ?, ?, ?, ?, ?)", c.id, userId, bytesToB64u(c.publicKey), c.counter, JSON.stringify(c.transports ?? []), now());
  }

  async registerVerify(flowId: string, response: any, rp: Rp) {
    const flow = this.takeFlow(flowId, "register");
    const { name, handle, ticket } = JSON.parse(flow.data!);
    const c = await this.verifyNewPasskey(flow, response, rp);
    const t = await this.ticket(ticket, "signup", true);
    if (this.sql.exec("SELECT 1 FROM users WHERE username = ?", name).toArray().length) throw new DirectoryError(409, "That username is taken");
    if (this.user("email", t.email)) throw new DirectoryError(409, "That email already has an account");
    const userId = rand(12);
    this.sql.exec("INSERT INTO users (id, username, handle, created, email, epoch) VALUES (?, ?, ?, ?, ?, 0)", userId, name, handle, now(), t.email);
    this.insertCred(userId, c);
    return { userId, username: name, epoch: 0 };
  }

  /** Recovery: a verified email lets the owner register a NEW passkey; all old ones are removed. */
  async recoverOptions(ticket: string, rp: Rp) {
    this.gc();
    const t = await this.ticket(ticket, "recover", false);
    const u = this.user("email", t.email);
    if (!u) throw new DirectoryError(401, "Email verification expired — start again");
    const options = await generateRegistrationOptions({
      rpName: "Remote Assistant",
      rpID: rp.rpID,
      userID: b64uToBytes(u.handle),
      userName: u.username,
      userDisplayName: `${u.username} (${t.email})`,
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    return { flowId: this.newFlow("recover", options.challenge, { ticket, userId: u.id }), options, username: u.username };
  }

  async recoverVerify(flowId: string, response: any, rp: Rp) {
    const flow = this.takeFlow(flowId, "recover");
    const { ticket, userId } = JSON.parse(flow.data!);
    const c = await this.verifyNewPasskey(flow, response, rp);
    const t = await this.ticket(ticket, "recover", true);
    const u = this.user("id", userId);
    if (!u || u.email !== t.email) throw new DirectoryError(401, "Email verification expired — start again");
    this.sql.exec("DELETE FROM creds WHERE user_id = ?", u.id);
    this.insertCred(u.id, c);
    // Bump the session epoch: every browser signed in before recovery is signed out.
    this.sql.exec("UPDATE users SET epoch = epoch + 1 WHERE id = ?", u.id);
    return { userId: u.id, username: u.username, email: u.email!, epoch: u.epoch + 1 };
  }

  async loginOptions(rp: Rp) {
    this.gc();
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "required" });
    return { flowId: this.newFlow("login", options.challenge, null), options };
  }

  async loginVerify(flowId: string, response: any, rp: Rp) {
    const flow = this.takeFlow(flowId, "login");
    const cred = this.sql
      .exec<{ id: string; user_id: string; public_key: string; counter: number; transports: string }>("SELECT * FROM creds WHERE id = ?", String(response?.id ?? ""))
      .toArray()[0];
    if (!cred) throw new DirectoryError(401, "This passkey isn't registered (it may have been replaced by an account recovery)");
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: flow.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
      credential: { id: cred.id, publicKey: b64uToBytes(cred.public_key), counter: cred.counter, transports: JSON.parse(cred.transports) },
    }).catch(() => null);
    if (!v?.verified) throw new DirectoryError(401, "Passkey could not be verified");
    this.sql.exec("UPDATE creds SET counter = ? WHERE id = ?", v.authenticationInfo.newCounter, cred.id);
    const u = this.user("id", cred.user_id)!;
    return { userId: u.id, username: u.username, epoch: u.epoch };
  }

  async getUser(userId: string) {
    const u = this.user("id", userId);
    return u ? { id: u.id, username: u.username, email: u.email, epoch: u.epoch } : null;
  }

  /** Permanently removes the account and everything tied to it. Returns what the caller must clean up. */
  async deleteAccount(userId: string, ticket: string, confirmUsername: string) {
    const t = await this.ticket(ticket, "delete", true);
    const u = this.user("id", userId);
    if (!u || t.user_id !== userId || u.email !== t.email) throw new DirectoryError(401, "Email verification expired — start again");
    if (String(confirmUsername ?? "").trim().toLowerCase() !== u.username) throw new DirectoryError(400, "Type your username exactly to confirm");
    const machineIds = this.sql.exec<{ id: string }>("SELECT id FROM machines WHERE user_id = ?", u.id).toArray().map((m) => m.id);
    this.sql.exec("DELETE FROM creds WHERE user_id = ?", u.id);
    this.sql.exec("DELETE FROM machines WHERE user_id = ?", u.id);
    this.sql.exec("DELETE FROM otps WHERE email = ? OR user_id = ?", u.email, u.id);
    this.sql.exec("DELETE FROM tickets WHERE email = ? OR user_id = ?", u.email, u.id);
    this.sql.exec("DELETE FROM invites WHERE user_id = ?", u.id);
    this.sql.exec("DELETE FROM users WHERE id = ?", u.id);
    return { machineIds, email: u.email!, username: u.username };
  }

  // ---------------- linking a laptop (device-code flow) ----------------
  /** The laptop proves it already is `machineId` (by its token): re-linking then updates that entry. */
  private async provenMachine(prev: { machineId?: string; token?: string } | undefined): Promise<{ id: string; user_id: string } | null> {
    if (!prev?.machineId || !prev?.token) return null;
    const row = this.sql.exec<{ id: string; user_id: string; token_hash: string }>("SELECT id, user_id, token_hash FROM machines WHERE id = ?", String(prev.machineId)).toArray()[0];
    return row && row.token_hash === (await sha256hex(String(prev.token))) ? { id: row.id, user_id: row.user_id } : null;
  }

  /** Re-link: same id, fresh token, maybe a new name. Only for the same account. */
  private async relink(machineId: string, name: string | null) {
    const token = rand(32);
    if (name) this.sql.exec("UPDATE machines SET token_hash = ?, name = ? WHERE id = ?", await sha256hex(token), name, machineId);
    else this.sql.exec("UPDATE machines SET token_hash = ? WHERE id = ?", await sha256hex(token), machineId);
    const m = this.sql.exec<{ name: string }>("SELECT name FROM machines WHERE id = ?", machineId).one();
    return { machineId, token, name: m.name };
  }

  async linkStart(name: string, prev?: { machineId?: string; token?: string }) {
    this.gc();
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM links").one().n > 500) throw new DirectoryError(429, "Too many pending links, try later");
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const pollSecret = rand(32);
    const replace = await this.provenMachine(prev);
    // Re-linking keeps the name it already has on the account (it may have been renamed there).
    const current = replace ? this.sql.exec<{ name: string }>("SELECT name FROM machines WHERE id = ?", replace.id).one().name : null;
    this.sql.exec("INSERT INTO links (code, poll_hash, name, expires, replace_id) VALUES (?, ?, ?, ?, ?)", code, await sha256hex(pollSecret), String(current || name || "laptop").slice(0, 60), now() + LINK_TTL, replace?.id ?? null);
    return { code, pollSecret, expiresInSeconds: LINK_TTL / 1000 };
  }

  async linkInfo(code: string) {
    this.gc();
    const row = this.sql.exec<{ name: string; machine_id: string | null; replace_id: string | null }>("SELECT name, machine_id, replace_id FROM links WHERE code = ?", String(code).toUpperCase()).toArray()[0];
    if (!row) throw new DirectoryError(404, "This link code is invalid or expired. Run `ra setup` (or `ra cloud login`) again.");
    if (row.machine_id) throw new DirectoryError(409, "This code was already used");
    return { name: row.name, relink: !!row.replace_id };
  }

  async linkApprove(code: string, userId: string, name: string) {
    await this.linkInfo(code);
    const link = this.sql.exec<{ replace_id: string | null }>("SELECT replace_id FROM links WHERE code = ?", String(code).toUpperCase()).one();
    const owner = link.replace_id ? await this.machineOwner(link.replace_id) : null;
    let machineId: string, token: string;
    if (link.replace_id && owner === userId) {
      ({ machineId, token } = await this.relink(link.replace_id, String(name).slice(0, 60)));
    } else {
      machineId = rand(12);
      token = rand(32);
      this.sql.exec("INSERT INTO machines (id, user_id, name, token_hash, created) VALUES (?, ?, ?, ?, ?)", machineId, userId, String(name).slice(0, 60), await sha256hex(token), now());
    }
    this.sql.exec("UPDATE links SET machine_id = ?, token = ? WHERE code = ?", machineId, token, String(code).toUpperCase());
    return { machineId };
  }

  async linkPoll(pollSecret: string) {
    this.gc();
    const row = this.sql
      .exec<{ code: string; machine_id: string | null; token: string | null; name: string }>("SELECT code, machine_id, token, name FROM links WHERE poll_hash = ?", await sha256hex(String(pollSecret)))
      .toArray()[0];
    if (!row) throw new DirectoryError(404, "Link expired");
    if (!row.machine_id) return { status: "pending" as const };
    this.sql.exec("DELETE FROM links WHERE code = ?", row.code); // token is handed out exactly once
    const m = this.sql.exec<{ name: string }>("SELECT name FROM machines WHERE id = ?", row.machine_id).toArray()[0];
    if (!m) throw new DirectoryError(404, "Link expired");
    return { status: "approved" as const, machineId: row.machine_id, token: row.token!, name: m.name };
  }

  // ---------------- pre-approved link codes ("Add a laptop" on the website) ----------------
  /** A single-use code a signed-in user hands to the installer; stored only as a hash. */
  async inviteCreate(userId: string, name?: string) {
    this.gc();
    if (!this.user("id", userId)) throw new DirectoryError(401, "Not signed in");
    // At most 5 pending codes per account: drop the oldest.
    const pending = this.sql.exec<{ code_hash: string }>("SELECT code_hash FROM invites WHERE user_id = ? ORDER BY expires DESC", userId).toArray();
    for (const p of pending.slice(4)) this.sql.exec("DELETE FROM invites WHERE code_hash = ?", p.code_hash);
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
    const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    const chosen = String(name ?? "").trim().slice(0, 60) || null; // null: the laptop's own name
    this.sql.exec("INSERT INTO invites (code_hash, user_id, expires, name) VALUES (?, ?, ?, ?)", await sha256hex(code), userId, now() + LINK_TTL, chosen);
    return { code, expiresInSeconds: LINK_TTL / 1000 };
  }

  /** For the "Add a laptop" page: which laptop (if any) used this code. Only for the code's owner. */
  inviteStatus(userId: string, code: string) {
    this.gc();
    return sha256hex(String(code ?? "").trim().toUpperCase()).then((hash) => {
      const row = this.sql.exec<{ machine_id: string | null }>("SELECT machine_id FROM invites WHERE code_hash = ? AND user_id = ?", hash, userId).toArray()[0];
      return { machineId: row?.machine_id ?? null };
    });
  }

  /** The installer redeems a code: creates the laptop under that account and returns its token once. */
  async inviteRedeem(code: string, name: string, prev?: { machineId?: string; token?: string }) {
    this.gc();
    const hash = await sha256hex(String(code ?? "").trim().toUpperCase());
    const row = this.sql
      .exec<{ user_id: string; expires: number; name: string | null; machine_id: string | null }>("SELECT user_id, expires, name, machine_id FROM invites WHERE code_hash = ?", hash)
      .toArray()[0];
    if (!row || row.machine_id || row.expires < now() || !this.user("id", row.user_id)) {
      if (row && !row.machine_id) this.sql.exec("DELETE FROM invites WHERE code_hash = ?", hash);
      throw new DirectoryError(401, "This install code is invalid, used or expired");
    }
    // Same laptop linking again (proven by its token, same account): update that entry, don't add one.
    const known = await this.provenMachine(prev);
    let out: { machineId: string; token: string; name: string };
    if (known && known.user_id === row.user_id) out = await this.relink(known.id, row.name);
    else {
      // The name chosen on the website wins; otherwise the laptop's own (hostname).
      const machineName = (row.name || String(name || "laptop")).trim().slice(0, 60) || "laptop";
      out = { machineId: rand(12), token: rand(32), name: machineName };
      this.sql.exec("INSERT INTO machines (id, user_id, name, token_hash, created) VALUES (?, ?, ?, ?, ?)", out.machineId, row.user_id, machineName, await sha256hex(out.token), now());
    }
    // Single use: mark it used (kept briefly so the "Add a laptop" page can see which laptop it became).
    this.sql.exec("UPDATE invites SET machine_id = ?, expires = ? WHERE code_hash = ?", out.machineId, now() + LINK_TTL, hash);
    return out;
  }

  // ---------------- machines ----------------
  async listMachines(userId: string) {
    return this.sql.exec<{ id: string; name: string; created: number; last_seen: number | null }>("SELECT id, name, created, last_seen FROM machines WHERE user_id = ? ORDER BY created", userId).toArray();
  }

  async machineOwner(machineId: string): Promise<string | null> {
    return this.sql.exec<{ user_id: string }>("SELECT user_id FROM machines WHERE id = ?", machineId).toArray()[0]?.user_id ?? null;
  }

  async machineAuth(machineId: string, token: string): Promise<boolean> {
    const row = this.sql.exec<{ token_hash: string }>("SELECT token_hash FROM machines WHERE id = ?", machineId).toArray()[0];
    if (!row || row.token_hash !== (await sha256hex(String(token)))) return false;
    this.sql.exec("UPDATE machines SET last_seen = ? WHERE id = ?", now(), machineId);
    return true;
  }

  async renameMachine(userId: string, machineId: string, name: string) {
    const clean = String(name ?? "").trim().slice(0, 60);
    if (!clean) throw new DirectoryError(400, "Give the laptop a name");
    const n = this.sql.exec("UPDATE machines SET name = ? WHERE id = ? AND user_id = ?", clean, machineId, userId).rowsWritten;
    if (!n) throw new DirectoryError(404, "No such laptop");
    return { ok: true, name: clean };
  }

  /** A laptop removing itself (ra uninstall): it proves it is that laptop with its token. */
  async forgetMachine(prev: { machineId?: string; token?: string } | undefined) {
    const known = await this.provenMachine(prev);
    if (!known) return { ok: false, machineId: "" };
    this.sql.exec("DELETE FROM machines WHERE id = ?", known.id);
    return { ok: true, machineId: known.id };
  }

  async deleteMachine(userId: string, machineId: string) {
    const n = this.sql.exec("DELETE FROM machines WHERE id = ? AND user_id = ?", machineId, userId).rowsWritten;
    return { ok: n > 0 };
  }
}
