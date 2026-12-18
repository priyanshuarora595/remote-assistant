/**
 * remote-assistant relay (Cloudflare Worker).
 *
 * - Accounts: username + verified email + passkeys. Email codes for sign-up, recovery and deletion.
 * - A device-code flow to link a laptop to an account.
 * - A WebSocket relay that forwards END-TO-END ENCRYPTED frames between a laptop and its paired
 *   phones. This service can't read terminal output or type into a laptop: it never has the keys,
 *   and phones are paired directly with the laptop via a QR code.
 */
import { Directory, DirectoryError, fromRpcError, normalizeEmail, type OtpPurpose, type Rp } from "./directory";
import { emailConfigured, sendEmail, type EmailEnv } from "./email";
import { installScript } from "./install";
import { installSourceScript } from "./install-source";
import { Machine } from "./machine";

export { Directory, Machine };

interface Env extends EmailEnv {
  DIRECTORY: DurableObjectNamespace<Directory>;
  MACHINE: DurableObjectNamespace<Machine>;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  /** Optional: the public origin (e.g. https://ra-relay.you.workers.dev). Defaults to the request's. */
  PUBLIC_ORIGIN?: string;
  /** Optional overrides: emails per address per 15 min (default 3), emails per IP per hour (default 10). */
  RATE_EMAIL_PER_ADDRESS?: string;
  RATE_EMAIL_PER_IP?: string;
  /** "off" disables the relay's rate limits (testing only; deploy without it to turn them back on). */
  RATE_LIMITS?: string;
  /** GitHub "owner/repo" whose releases the installer downloads (set in wrangler.jsonc vars). */
  RA_RELEASE_REPO?: string;
  /** Optional: an explicit release download base URL (overrides RA_RELEASE_REPO). */
  RA_RELEASE_BASE?: string;
}

const COOKIE = "ra_acct";
const SESSION_DAYS = 7;

// ---------------------------------------------------------------------------
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

const err = (status: number, error: string) => json({ error }, status);

function withSecurityHeaders(res: Response, origin: string): Response {
  if (res.status === 101) return res;
  const r = new Response(res.body, res);
  const ws = origin.replace(/^http/, "ws");
  r.headers.set(
    "content-security-policy",
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${ws}; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  );
  r.headers.set("x-frame-options", "DENY");
  r.headers.set("x-content-type-options", "nosniff");
  r.headers.set("referrer-policy", "no-referrer");
  r.headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  if (origin.startsWith("https:")) r.headers.set("strict-transport-security", "max-age=31536000");
  return r;
}

// ---------- signed session cookie: userId.epoch.expiry.hmac ----------
// The epoch is bumped by account recovery, which signs out every earlier session.
async function hmacKey(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
const b64u = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function makeSession(env: Env, userId: string, epoch: number): Promise<string> {
  const payload = `${userId}.${epoch}.${Date.now() + SESSION_DAYS * 86400_000}`;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), new TextEncoder().encode(payload));
  return `${payload}.${b64u(sig)}`;
}

async function readSession(env: Env, req: Request): Promise<{ userId: string; epoch: number } | null> {
  const raw = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw) return null;
  const [userId, epoch, exp, sig] = raw.split(".");
  if (!userId || !epoch || !exp || !sig || Number(exp) < Date.now()) return null;
  let sigBytes: Uint8Array;
  try {
    sigBytes = Uint8Array.from(atob(sig.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(env.SESSION_SECRET), sigBytes, new TextEncoder().encode(`${userId}.${epoch}.${exp}`));
  return ok ? { userId, epoch: Number(epoch) } : null;
}

function sessionCookie(value: string, secure: boolean, maxAge = SESSION_DAYS * 86400) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

// ---------------------------------------------------------------------------
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const origin = env.PUBLIC_ORIGIN || url.origin;
    const rp: Rp = { origin, rpID: new URL(origin).hostname };
    try {
      const res = await route(req, env, url, rp);
      return withSecurityHeaders(res, origin);
    } catch (e) {
      const known = fromRpcError(e);
      if (known) return withSecurityHeaders(err(known.status, known.message), origin);
      console.error(e);
      return withSecurityHeaders(err(500, "internal error"), origin);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env, url: URL, rp: Rp): Promise<Response> {
  const path = url.pathname;
  if ((path === "/install" || path === "/install.sh") && req.method === "GET") {
    const base = env.RA_RELEASE_BASE || (env.RA_RELEASE_REPO ? `https://github.com/${env.RA_RELEASE_REPO}/releases/latest/download` : null);
    return new Response(installScript(rp.origin, base), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  if (path === "/install-source" && req.method === "GET") {
    return new Response(installSourceScript(rp.origin, env.RA_RELEASE_REPO ?? null), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  if (!path.startsWith("/api/") && !path.startsWith("/ws/")) return env.ASSETS.fetch(req);

  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return err(500, "SESSION_SECRET is not configured (wrangler secret put SESSION_SECRET)");
  const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
  const secure = rp.origin.startsWith("https:");
  const body = async () => (req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) : {});

  // ---- rate limiting (per client IP; IPs are stored only as keyed hashes) ----
  const ipKey = (await keyed(env.SESSION_SECRET, "ip", req.headers.get("cf-connecting-ip") ?? "local")).slice(0, 32);
  const limit = async (bucket: string, max: number, windowSeconds: number, key = ipKey) => {
    if (env.RATE_LIMITS === "off") return;
    if (!(await dir.rateHit(`${bucket}:${key}`, max, windowSeconds))) throw new DirectoryError(429, "Too many attempts. Please wait a few minutes and try again.");
  };

  // ---- endpoints used by the laptop agent (no cookies, no browser): no Origin check ----
  if (path === "/api/link/start" && req.method === "POST") {
    await limit("link-start", 10, 600);
    const b = await body();
    const r = await dir.linkStart(String(b.name ?? "laptop"), b.replace);
    return json({ ...r, url: `${rp.origin}/#/link?code=${r.code}` });
  }
  if (path === "/api/link/redeem" && req.method === "POST") {
    await limit("link-redeem", 20, 600);
    const b = await body();
    return json(await dir.inviteRedeem(String(b.code ?? ""), String(b.name ?? "laptop"), b.replace));
  }
  // The laptop removes itself from its account (ra uninstall), proven by its own token.
  if (path === "/api/link/forget" && req.method === "POST") {
    await limit("link-forget", 20, 600);
    const r = await dir.forgetMachine((await body()).machine);
    if (r.ok) await env.MACHINE.get(env.MACHINE.idFromName(r.machineId)).evict().catch(() => {});
    return json({ ok: r.ok });
  }
  if (path === "/api/link/poll" && req.method === "POST") {
    await limit("link-poll", 120, 60);
    return json(await dir.linkPoll(String((await body()).pollSecret ?? "")));
  }
  if (path === "/ws/agent") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return err(426, "websocket required");
    await limit("ws-agent", 60, 600);
    const machineId = url.searchParams.get("m") ?? "";
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!machineId || !token || !(await dir.machineAuth(machineId, token))) return err(401, "bad machine credentials");
    const stub = env.MACHINE.get(env.MACHINE.idFromName(machineId));
    return stub.fetch(new Request(url.toString(), { headers: { upgrade: "websocket", "x-ra-role": "agent" } }));
  }

  // ---- everything below is browser traffic: same-origin only (CSRF / cross-site WebSocket hijacking) ----
  const reqOrigin = req.headers.get("origin");
  const isWs = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if ((req.method !== "GET" || isWs) && reqOrigin !== rp.origin) return err(403, "bad origin");

  const session = await readSession(env, req);
  const me = session ? await dir.getUser(session.userId) : null;
  // A session from before an account recovery (older epoch) is no longer valid.
  const userId = me && session && me.epoch === session.epoch ? me.id : null;
  const signIn = async (r: { userId: string; epoch: number }) => ({ "set-cookie": sessionCookie(await makeSession(env, r.userId, r.epoch), secure) });

  // ---- email codes (sign-up, recovery, deletion, adding an email) ----
  if (path === "/api/email/start" && req.method === "POST") {
    const b = await body();
    const purpose = String(b.purpose) as OtpPurpose;
    if (!["signup", "recover", "delete", "add-email"].includes(purpose)) return err(400, "bad purpose");
    if ((purpose === "delete" || purpose === "add-email") && !userId) return err(401, "Not signed in");
    if (!emailConfigured(env)) return err(503, "This relay can't send email yet. Its owner needs to set EMAIL_PROVIDER / EMAIL_API_KEY / EMAIL_FROM (see docs/CLOUD.md).");
    const email = normalizeEmail(b.email);
    const toKey = await keyed(env.SESSION_SECRET, "email", email);
    await limit("email-ip", Number(env.RATE_EMAIL_PER_IP) || 10, 3600);
    await limit("email-to", Number(env.RATE_EMAIL_PER_ADDRESS) || 3, 900, toKey);
    const mail = await dir.otpStart(purpose, email, userId, env.SESSION_SECRET);
    if (mail) {
      try {
        await sendEmail(env, mail);
      } catch (e) {
        console.error("email send failed", e);
        // Nothing was sent: don't count this attempt against the user.
        await dir.rateRefund(`email-ip:${ipKey}`);
        await dir.rateRefund(`email-to:${toKey}`);
        return err(502, "Couldn't send the email right now — try again in a minute.");
      }
    }
    // Same answer whether or not the email has an account.
    return json({ ok: true, sentTo: email });
  }
  if (path === "/api/email/verify" && req.method === "POST") {
    await limit("email-verify", 30, 900);
    const b = await body();
    const purpose = String(b.purpose) as OtpPurpose;
    if (!["signup", "recover", "delete", "add-email"].includes(purpose)) return err(400, "bad purpose");
    return json(await dir.otpVerify(purpose, b.email, String(b.code ?? ""), userId, env.SESSION_SECRET));
  }

  // ---- passkeys ----
  if (path.startsWith("/api/account/") && req.method === "POST" && /\/(options)$/.test(path)) await limit("passkey", 30, 600);
  if (path === "/api/account/register/options" && req.method === "POST") {
    const b = await body();
    return json(await dir.registerOptions(b.username, String(b.ticket ?? ""), rp));
  }
  if (path === "/api/account/register/verify" && req.method === "POST") {
    const b = await body();
    const r = await dir.registerVerify(String(b.flowId), b.response, rp);
    return json(r, 200, await signIn(r));
  }
  if (path === "/api/account/recover/options" && req.method === "POST") return json(await dir.recoverOptions(String((await body()).ticket ?? ""), rp));
  if (path === "/api/account/recover/verify" && req.method === "POST") {
    const b = await body();
    const r = await dir.recoverVerify(String(b.flowId), b.response, rp);
    await sendEmail(env, {
      to: r.email,
      subject: "Your Remote Assistant account was recovered",
      text: `A new passkey was set up for "${r.username}" using a code sent to this email. Older passkeys no longer work and other browsers were signed out.\n\nIf this wasn't you, recover the account again right away and review the laptops linked to it. (Laptops only talk to phones paired by QR code on the laptop itself.)`,
    }).catch((e) => console.error("notice email failed", e));
    return json(r, 200, await signIn(r));
  }
  if (path === "/api/account/login/options" && req.method === "POST") return json(await dir.loginOptions(rp));
  if (path === "/api/account/login/verify" && req.method === "POST") {
    await limit("login-verify", 30, 600);
    const b = await body();
    const r = await dir.loginVerify(String(b.flowId), b.response, rp);
    return json(r, 200, await signIn(r));
  }
  if (path === "/api/account/logout" && req.method === "POST") return json({ ok: true }, 200, { "set-cookie": sessionCookie("", secure, 0) });

  if (path === "/api/me") {
    if (!userId || !me) return json({ user: null, emailEnabled: emailConfigured(env) });
    const machines = await dir.listMachines(me.id);
    const withPresence = await Promise.all(machines.map(async (m) => ({ ...m, online: await env.MACHINE.get(env.MACHINE.idFromName(m.id)).isOnline() })));
    return json({ user: { id: me.id, username: me.username, email: me.email }, machines: withPresence, emailEnabled: emailConfigured(env) });
  }
  if (!userId) return err(401, "Not signed in");

  if (path === "/api/account/delete" && req.method === "POST") {
    await limit("delete", 5, 3600);
    const b = await body();
    const r = await dir.deleteAccount(userId, String(b.ticket ?? ""), String(b.username ?? ""));
    // Disconnect the account's laptops (and their phones) right away; their tokens no longer exist.
    await Promise.all(r.machineIds.map((id) => env.MACHINE.get(env.MACHINE.idFromName(id)).evict().catch(() => {})));
    await sendEmail(env, {
      to: r.email,
      subject: "Your Remote Assistant account was deleted",
      text: `The account "${r.username}", its passkeys and its ${r.machineIds.length} linked laptop(s) were deleted from the relay.\n\nOn each laptop you can remove the leftover link with: ra cloud logout`,
    }).catch((e) => console.error("notice email failed", e));
    return json({ ok: true, laptopsRemoved: r.machineIds.length }, 200, { "set-cookie": sessionCookie("", secure, 0) });
  }

  if (path === "/api/link/invite" && req.method === "POST") {
    await limit("link-invite", 20, 600);
    const r = await dir.inviteCreate(userId, String((await body()).name ?? ""));
    return json({ ...r, command: `curl -fsSL ${rp.origin}/install | sh -s -- ${r.code}`, sourceCommand: `curl -fsSL ${rp.origin}/install-source | sh -s -- ${r.code}` });
  }
  if (path === "/api/link/invite-status") return json(await dir.inviteStatus(userId, url.searchParams.get("code") ?? ""));
  if (path === "/api/link/info") return json(await dir.linkInfo(url.searchParams.get("code") ?? ""));
  if (path === "/api/link/approve" && req.method === "POST") {
    await limit("link-approve", 20, 600);
    const b = await body();
    return json(await dir.linkApprove(String(b.code ?? ""), userId, String(b.name ?? "laptop")));
  }
  if (path === "/api/machines/rename" && req.method === "POST") {
    const b = await body();
    return json(await dir.renameMachine(userId, String(b.id ?? ""), String(b.name ?? "")));
  }
  if (path === "/api/machines/delete" && req.method === "POST") {
    const id = String((await body()).id ?? "");
    const r = await dir.deleteMachine(userId, id);
    if (r.ok) await env.MACHINE.get(env.MACHINE.idFromName(id)).evict().catch(() => {});
    return json(r);
  }

  if (path === "/ws/client") {
    if (!isWs) return err(426, "websocket required");
    await limit("ws-client", 300, 600);
    const machineId = url.searchParams.get("m") ?? "";
    if ((await dir.machineOwner(machineId)) !== userId) return err(404, "no such machine");
    const stub = env.MACHINE.get(env.MACHINE.idFromName(machineId));
    return stub.fetch(new Request(url.toString(), { headers: { upgrade: "websocket", "x-ra-role": "client" } }));
  }
  return err(404, "not found");
}

async function keyed(secret: string, ...parts: string[]) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(parts.join("\u0000"))));
}
