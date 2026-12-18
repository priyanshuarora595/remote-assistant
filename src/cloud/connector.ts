/**
 * The laptop keeps one OUTBOUND WebSocket to the relay (no open ports), and every phone
 * connection arriving through it is end-to-end encrypted. The relay only routes ciphertext.
 *
 * The laptop stays in charge of security:
 *   - only phones paired via a QR code shown in this terminal can connect;
 *   - sessions are view-only until the phone passes a passkey check that THIS laptop verifies;
 *   - `ra lock`, `ra revoke` and the audit log apply to every phone connection.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
} from "@simplewebauthn/server";
import type { IPty } from "node-pty";
import WebSocket from "ws";
import { loadConfig, paths, type Config } from "../config.js";
import { killSession, scroll, sessionExists } from "../tmux.js";
import { audit, InputAuditor } from "../server/audit.js";
import { attachPty, attention, clampSize, listWithStatus } from "../server/sessions.js";
import * as e2e from "../shared/e2e.js";
import { listConversations, readConversation, resumeConversation } from "../conversations.js";
import { LaunchError, launchOptions, startSession } from "../launch.js";
import { approvalUiAvailable, askApproval } from "./approve.js";
import { loadCloud, loadDevices, saveDevices, type CloudConfig, type CloudDevice } from "./store.js";

const PAIR_TTL = 10 * 60_000;
// Liveness: a connection can stay "established" after the relay restarts (e.g. a redeploy) while
// nothing reads it. The relay must actively answer "~hb"; silence means reconnect.
const PING_MS = Number(process.env.RA_CLOUD_PING_MS) || 25_000;
const HEARTBEAT_MS = Number(process.env.RA_CLOUD_HEARTBEAT_MS) || 60_000;
const DEAD_MS = Number(process.env.RA_CLOUD_DEAD_MS) || 2.5 * HEARTBEAT_MS;
const OUTPUT_FLUSH_MS = 25; // batch terminal output: fewer, larger relay messages (cheaper)
const rand = (n: number) => crypto.randomBytes(n).toString("base64url");

interface Pairing {
  pid: string;
  secret: string;
  name: string;
  expiresAt: number;
  /** Filled in once a phone starts redeeming it. */
  step?: { dpub: string; nM: string; challenge: string; userId: string; deviceName: string };
}

interface PairRequest {
  rid: string;
  cid: string;
  name: string;
  commit: string;
  nM: string;
  createdAt: number;
  state: "hello" | "waiting" | "approved";
  dpub?: string;
  code?: string;
  key?: string;
  challenge?: string;
}

const REQUEST_TTL = 2 * 60_000;

interface Client {
  cid: string;
  queue: Promise<void>;
  sendQueue: Promise<void>;
  channel?: e2e.SecureChannel;
  device?: CloudDevice;
  term?: IPty;
  session?: string;
  rw: boolean;
  auditor?: InputAuditor;
  outBuf: string;
  flushTimer?: NodeJS.Timeout;
  writeTimer?: NodeJS.Timeout;
  stepupChallenge?: string;
  pairingPid?: string;
  requestId?: string;
  closed: boolean;
}

export class CloudConnector {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 0;
  private retryTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private lastHeard = 0;
  private lastHeartbeat = 0;
  private relayEchoesHeartbeat = false;
  private clients = new Map<string, Client>();
  private pairings = new Map<string, Pairing>();
  /** Pairing requests made from the website, waiting for approval on this laptop (at most one). */
  private requests = new Map<string, PairRequest>();
  private requestTimes: number[] = [];
  /** deviceId -> control granted until (ms). */
  private grants = new Map<string, number>();
  private machineKey!: { priv: CryptoKey; pub: string };
  private connected = false;
  private lastError = "";

  constructor(private cloud: CloudConfig, private cfg: Config, private patterns: RegExp[]) {}

  static fromDisk(cfg: Config, patterns: RegExp[]): CloudConnector | null {
    const c = loadCloud();
    return c ? new CloudConnector(c, cfg, patterns) : null;
  }

  private get rp() {
    return { origin: this.cloud.relay, rpID: new URL(this.cloud.relay).hostname };
  }

  private locked() {
    return fs.existsSync(paths.lockFile);
  }

  async start() {
    this.machineKey = { priv: await e2e.importPrivateJwk(this.cloud.machineKey.privateJwk), pub: this.cloud.machineKey.publicB64 };
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    this.closeAll(1001);
    this.ws?.close();
  }

  status() {
    return {
      relay: this.cloud.relay,
      machine: this.cloud.machineName,
      connected: this.connected,
      lastError: this.lastError || undefined,
      phones: [...this.clients.values()].filter((c) => c.device).map((c) => ({ device: c.device!.name, session: c.session ?? null, control: c.rw })),
    };
  }

  // ---------------- relay connection ----------------
  private connect() {
    if (this.stopped) return;
    // RA_RELAY_CONNECT_URL: tests only (route through a proxy); identity checks still use cloud.relay.
    const base = process.env.RA_RELAY_CONNECT_URL || this.cloud.relay;
    const url = `${base.replace(/^http/, "ws")}/ws/agent?m=${encodeURIComponent(this.cloud.machineId)}`;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.cloud.token}` }, maxPayload: 1024 * 1024 });
    this.ws = ws;
    ws.on("open", () => {
      this.connected = true;
      this.retry = 0;
      this.lastError = "";
      audit("cloud-connected", { relay: this.cloud.relay });
      clearInterval(this.pingTimer);
      this.lastHeard = this.lastHeartbeat = Date.now();
      this.relayEchoesHeartbeat = false;
      ws.send("~hb");
      let sinceHb = 0;
      this.pingTimer = setInterval(() => {
        if (ws.readyState !== ws.OPEN) return;
        // Older relays don't echo "~hb"; fall back to the cheap ping/pong (answered at the edge).
        const silentFor = Date.now() - (this.relayEchoesHeartbeat ? this.lastHeartbeat : this.lastHeard);
        if (silentFor > DEAD_MS) {
          audit("cloud-reconnect", { reason: "relay stopped answering", silentMs: silentFor });
          ws.terminate();
          return;
        }
        ws.send("ping");
        sinceHb += PING_MS;
        if (sinceHb >= HEARTBEAT_MS) {
          sinceHb = 0;
          ws.send("~hb");
        }
      }, PING_MS);
    });
    ws.on("unexpected-response", (_req, res) => {
      this.lastError =
        res.statusCode === 401
          ? "the relay no longer knows this laptop (removed on the website, or the account was deleted) — run: ra setup"
          : res.statusCode === 429
            ? "relay rate limit reached — retrying later"
            : `relay HTTP ${res.statusCode}`;
      if (res.statusCode === 401) this.retry = 8; // back off hard: re-linking needs a human
    });
    ws.on("error", (e) => (this.lastError ||= e.message));
    ws.on("message", (raw) => this.onRelayMessage(String(raw)));
    ws.on("close", (code) => {
      if (code === 4410) {
        this.lastError = "this laptop was removed from its account on the website — run: ra setup to link it again";
        audit("cloud-removed", { relay: this.cloud.relay });
        this.retry = 8; // don't hammer the relay; re-linking needs a human
      }
      if (this.ws !== ws) return;
      this.connected = false;
      clearInterval(this.pingTimer);
      this.closeAll(1001, false);
      if (this.stopped) return;
      const delay = Math.min(300_000, 1000 * 2 ** this.retry++);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private onRelayMessage(msg: string) {
    this.lastHeard = Date.now();
    if (msg === "~hb") {
      this.relayEchoesHeartbeat = true;
      this.lastHeartbeat = Date.now();
      return;
    }
    if (msg === "pong") return;
    if (msg === "~removed") {
      this.lastError = "this laptop was removed from its account on the website — run: ra setup to link it again";
      audit("cloud-removed", { relay: this.cloud.relay });
      this.retry = 8; // don't hammer the relay; re-linking needs a human
      this.ws?.terminate();
      return;
    }
    const bar = msg.indexOf("|");
    if (bar < 1) return;
    const cid = msg.slice(0, bar);
    const frame = msg.slice(bar + 1);
    if (frame === "+") {
      this.clients.set(cid, { cid, queue: Promise.resolve(), sendQueue: Promise.resolve(), rw: false, outBuf: "", closed: false });
      return;
    }
    const c = this.clients.get(cid);
    // A phone talking on a connection this laptop no longer knows (e.g. we reconnected): tell it to
    // reconnect, rather than leaving it waiting.
    // (Never answer a "-" for an unknown client: the relay sends "-" for clients it doesn't know either,
    // so replying would ping-pong forever.)
    if (!c) {
      if (frame !== "-" && this.ws?.readyState === WebSocket.OPEN) this.ws.send(`${cid}|X4000`);
      return;
    }
    if (frame === "-") return this.cleanup(c);
    // Process each client's frames strictly in order (decryption counters depend on it).
    c.queue = c.queue.then(() => this.onFrame(c, frame)).catch((e) => {
      audit("cloud-protocol-error", { device: c.device?.name ?? null, error: String(e?.message ?? e) });
      this.close(c, 4400);
    });
  }

  private raw(c: Client, frame: string) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(`${c.cid}|${frame}`);
  }

  /** Encrypted send, serialized so ciphertext order matches the nonce counter. */
  private send(c: Client, msg: unknown) {
    c.sendQueue = c.sendQueue.then(async () => {
      if (c.closed || !c.channel) return;
      this.raw(c, `E${await c.channel.seal(msg)}`);
    });
  }

  private close(c: Client, code: number) {
    if (!c.closed) this.raw(c, `X${code}`);
    this.cleanup(c);
  }

  private cleanup(c: Client) {
    // A phone that leaves cancels its pairing request.
    for (const [rid, r] of this.requests) if (r.cid === c.cid) this.requests.delete(rid);
    c.closed = true;
    clearTimeout(c.flushTimer);
    clearTimeout(c.writeTimer);
    c.auditor?.flush();
    try { c.term?.kill(); } catch {}
    c.term = undefined;
    this.clients.delete(c.cid);
  }

  closeAll(code = 4423, notify = true) {
    for (const c of [...this.clients.values()]) notify ? this.close(c, code) : this.cleanup(c);
  }

  // ---------------- frames ----------------
  private async onFrame(c: Client, frame: string) {
    if (c.closed) return;
    if (this.locked()) return this.close(c, 4423);
    const kind = frame[0];
    const body = frame.slice(1);
    if (kind === "H" && !c.channel) return this.onHello(c, JSON.parse(body));
    if (kind === "P" && !c.channel) return this.onPair(c, JSON.parse(body));
    if (kind === "R" && !c.channel) return this.onRequest(c, JSON.parse(body));
    if (kind === "E" && c.channel) return this.onMessage(c, await c.channel.open(body));
    throw new Error(`unexpected frame ${kind}`);
  }

  private async onHello(c: Client, hello: any) {
    const device = loadDevices().find((d) => d.id === hello?.dev);
    if (!device) {
      this.raw(c, `H${JSON.stringify({ t: "hello-err", code: "unpaired" })}`);
      return this.close(c, 4403);
    }
    const { reply, channel } = await e2e.machineRespond(this.machineKey, device.dpub, hello);
    c.channel = channel;
    c.device = device;
    this.raw(c, `H${JSON.stringify(reply)}`);
    // The phone proves it holds the device key by sending a decryptable first message; until then
    // nothing is revealed (every reply below is encrypted to the device key).
  }

  private async onMessage(c: Client, m: any) {
    const d = c.device!;
    switch (m?.t) {
      case "list":
        return this.send(c, { t: "sessions", list: listWithStatus(this.patterns), writeUntil: this.grantFor(d) });

      case "attach": {
        const name = String(m.s ?? "");
        if (c.term) throw new Error("already attached");
        if (!sessionExists(name)) {
          this.send(c, { t: "err", code: "nosession" });
          return c.sendQueue.then(() => this.close(c, 4404));
        }
        c.rw = m.rw === true && this.grantFor(d) > Date.now();
        c.session = name;
        c.term = attachPty(name, c.rw, m.cols, m.rows);
        c.auditor = new InputAuditor(name, `${d.name} (cloud)`);
        audit("attach", { session: name, device: d.name, via: "cloud", mode: c.rw ? "control" : "view" });
        this.touch(d);
        if (c.rw) c.writeTimer = setTimeout(() => this.close(c, 4001), Math.max(0, this.grantFor(d) - Date.now()));
        this.send(c, { t: "mode", rw: c.rw, writeUntil: c.rw ? this.grantFor(d) : 0 });
        c.term.onData((data) => {
          c.outBuf += data;
          if (c.outBuf.length > 32_768) this.flush(c);
          else c.flushTimer ??= setTimeout(() => this.flush(c), OUTPUT_FLUSH_MS);
        });
        c.term.onExit(() => {
          this.flush(c);
          this.send(c, { t: "exit" });
          c.sendQueue.then(() => this.close(c, 1000));
        });
        return;
      }

      case "i":
        if (!c.term || typeof m.d !== "string") return;
        if (!c.rw || this.grantFor(d) <= Date.now()) return this.send(c, { t: "err", code: "readonly" });
        attention.delete(c.session!);
        c.auditor!.add(m.d);
        c.term.write(m.d);
        return;

      case "r":
        c.term?.resize(clampSize(m.c, 80), clampSize(m.r, 24));
        return;

      case "s":
        if (c.session && ["up", "down", "exit"].includes(m.dir)) scroll(c.session, m.dir);
        return;

      case "stepup": {
        const options = await generateAuthenticationOptions({
          rpID: this.rp.rpID,
          userVerification: "required",
          allowCredentials: [{ id: d.cred.id, transports: d.cred.transports as AuthenticatorTransport[] | undefined }],
        });
        c.stepupChallenge = options.challenge;
        return this.send(c, { t: "stepup-options", options });
      }

      case "stepup-finish": {
        const challenge = c.stepupChallenge;
        c.stepupChallenge = undefined;
        const v = challenge
          ? await verifyAuthenticationResponse({
              response: m.response,
              expectedChallenge: challenge,
              expectedOrigin: this.rp.origin,
              expectedRPID: this.rp.rpID,
              requireUserVerification: true,
              credential: { id: d.cred.id, publicKey: Buffer.from(d.cred.publicKey, "base64url"), counter: d.cred.counter, transports: d.cred.transports as AuthenticatorTransport[] | undefined },
            }).catch(() => null)
          : null;
        if (!v?.verified) {
          audit("auth-failed", { reason: "cloud-stepup", device: d.name });
          return this.send(c, { t: "err", code: "stepup-failed" });
        }
        this.updateDevice(d.id, (x) => ((x.cred.counter = v.authenticationInfo.newCounter), (x.lastUsedAt = Date.now())));
        const until = Date.now() + this.cfg.writeGrantMinutes * 60_000;
        this.grants.set(d.id, until);
        audit("write-granted", { device: d.name, via: "cloud", minutes: this.cfg.writeGrantMinutes });
        return this.send(c, { t: "granted", writeUntil: until });
      }

      case "end": {
        const name = String(m.s ?? "");
        if (this.grantFor(d) <= Date.now()) return this.send(c, { t: "err", code: "readonly" });
        if (!sessionExists(name)) return this.send(c, { t: "err", code: "nosession", message: "That session has already ended" });
        killSession(name);
        audit("session-ended", { session: name, device: d.name, via: "cloud" });
        return this.send(c, { t: "ended" });
      }

      case "launch-options":
        return this.send(c, { t: "launch-options", ...launchOptions(loadConfig()) });

      case "start": {
        if (this.grantFor(d) <= Date.now()) return this.send(c, { t: "err", code: "readonly" });
        try {
          const r = startSession(loadConfig(), { agent: m.agent, project: m.project, mode: m.mode, prompt: m.prompt, name: m.name });
          audit("session-started", { session: r.session, agent: r.agent, cwd: r.cwd, mode: m.mode ?? "default", prompt: m.prompt ?? "", device: d.name, via: "cloud" });
          return this.send(c, { t: "started", session: r.session });
        } catch (e) {
          if (!(e instanceof LaunchError)) audit("launch-error", { error: String(e) });
          return this.send(c, { t: "err", code: "start-failed", message: e instanceof LaunchError ? e.message : "Couldn't start the session" });
        }
      }

      case "convs":
        return this.send(c, { t: "convs", list: listConversations() });

      case "conv": {
        const chunk = readConversation(String(m.id ?? ""), typeof m.after === "number" ? m.after : undefined);
        if (!chunk) return this.send(c, { t: "err", code: "notfound" });
        if (chunk.reset) audit("conversation-read", { id: chunk.id, device: d.name, via: "cloud" });
        return this.send(c, { t: "conv", ...chunk });
      }

      case "resume": {
        if (this.grantFor(d) <= Date.now()) return this.send(c, { t: "err", code: "readonly" });
        try {
          const r = resumeConversation(String(m.id ?? ""));
          audit("conversation-resumed", { id: m.id, session: r.session, device: d.name, via: "cloud" });
          return this.send(c, { t: "resumed", session: r.session });
        } catch (e) {
          return this.send(c, { t: "err", code: "resume-failed", message: (e as Error).message });
        }
      }

      case "release":
        this.grants.delete(d.id);
        for (const other of this.clients.values()) if (other.device?.id === d.id && other.rw) this.close(other, 4001);
        return this.send(c, { t: "released" });
    }
  }

  private flush(c: Client) {
    clearTimeout(c.flushTimer);
    c.flushTimer = undefined;
    if (!c.outBuf) return;
    const d = c.outBuf;
    c.outBuf = "";
    this.send(c, { t: "o", d });
  }

  private grantFor(d: CloudDevice) {
    return this.grants.get(d.id) ?? 0;
  }

  // ---------------- pairing ----------------
  /**
   * A one-time pairing. Normally pid + secret are random and travel to the phone in a QR code; with
   * `given`, they came from the browser that created the install command (generated there, pasted
   * into this laptop's terminal, never sent to the relay), so that browser can pair automatically.
   */
  createPairing(name: string, given?: { pid: string; secret: string }) {
    const now = Date.now();
    for (const [k, p] of this.pairings) if (p.expiresAt < now) this.pairings.delete(k);
    if (given && (!/^[A-Za-z0-9_-]{8,32}$/.test(given.pid) || !/^[A-Za-z0-9_-]{43}$/.test(given.secret))) throw new Error("bad pairing token");
    const p: Pairing = { pid: given?.pid ?? rand(9), secret: given?.secret ?? rand(32), name: name.slice(0, 60), expiresAt: now + PAIR_TTL };
    this.pairings.set(p.pid, p);
    audit("cloud-pairing-created", { name: p.name });
    const q = new URLSearchParams({ m: this.cloud.machineId, k: this.machineKey.pub, p: p.pid, s: p.secret, n: this.cloud.machineName });
    // Everything after '#' stays on the phone: browsers never send the fragment to the relay.
    return { url: `${this.cloud.relay}/#/pair?${q}`, expiresInMinutes: PAIR_TTL / 60_000 };
  }

  private async onPair(c: Client, m: any) {
    const p = this.pairings.get(String(m?.pid ?? ""));
    const fail = (why: string) => {
      audit("auth-failed", { reason: `cloud-pair: ${why}` });
      this.raw(c, `P${JSON.stringify({ t: "pair-err", error: "Pairing failed or expired. Run `ra pair` on the laptop for a new QR code." })}`);
      return this.close(c, 4403);
    };
    if (!p || p.expiresAt < Date.now()) return fail("unknown or expired pairing");

    if (m.t === "pair") {
      if (p.step) return fail("pairing already in progress");
      // From a QR the phone already has our key and MACs it; with an install token it sends "" and
      // learns the key from our reply below, which is MAC'd with the shared secret (the relay can't forge it).
      const k = typeof m.k === "string" ? m.k : this.machineKey.pub;
      if (k !== "" && k !== this.machineKey.pub) return fail("wrong laptop key");
      if (!(await e2e.pairMacOk(p.secret, m.mac, "p1", p.pid, k, m.dpub, m.name, m.n))) return fail("bad p1 mac");
      const userId = rand(16);
      const options = await generateRegistrationOptions({
        rpName: "Remote Assistant",
        rpID: this.rp.rpID,
        userID: Buffer.from(userId, "base64url"),
        userName: `${this.cloud.machineName} (laptop)`,
        attestationType: "none",
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      });
      const nM = rand(16);
      const optionsJson = JSON.stringify(options);
      // The name the person typed on the phone (covered by the p1 MAC) wins over the laptop-side default.
      const deviceName = String(m.name ?? "").trim().slice(0, 60);
      p.step = { dpub: String(m.dpub), nM, challenge: options.challenge, userId, deviceName };
      c.pairingPid = p.pid;
      const mac = await e2e.pairMac(p.secret, "p2", p.pid, this.machineKey.pub, p.step.dpub, String(m.n), nM, optionsJson);
      this.raw(c, `P${JSON.stringify({ t: "pair-options", options: optionsJson, n: nM, k: this.machineKey.pub, mac })}`);
      return;
    }

    if (m.t === "pair-finish") {
      const step = p.step;
      if (!step || c.pairingPid !== p.pid) return fail("out of order");
      const respJson = String(m.response ?? "");
      // MAC over the exact passkey response: with attestation "none" nothing else stops the relay
      // from swapping in its own passkey.
      if (!(await e2e.pairMacOk(p.secret, m.mac, "p3", p.pid, step.nM, respJson))) return fail("bad p3 mac");
      const v = await verifyRegistrationResponse({
        response: JSON.parse(respJson),
        expectedChallenge: step.challenge,
        expectedOrigin: this.rp.origin,
        expectedRPID: this.rp.rpID,
        requireUserVerification: true,
      }).catch(() => null);
      if (!v?.verified || !v.registrationInfo) return fail("passkey not verified");
      this.pairings.delete(p.pid); // single use
      const cred = v.registrationInfo.credential;
      const device: CloudDevice = {
        id: rand(12),
        name: step.deviceName || p.name || "phone",
        dpub: step.dpub,
        cred: { id: cred.id, publicKey: Buffer.from(cred.publicKey).toString("base64url"), counter: cred.counter, transports: cred.transports },
        createdAt: Date.now(),
      };
      saveDevices([...loadDevices(), device]);
      audit("device-enrolled", { device: device.name, id: device.id, via: "cloud" });
      const mac = await e2e.pairMac(p.secret, "p4", p.pid, device.id, step.dpub);
      this.raw(c, `P${JSON.stringify({ t: "paired", deviceId: device.id, machineName: this.cloud.machineName, mac })}`);
      return this.close(c, 1000);
    }
    return fail("unknown pairing message");
  }

  // ---------------- pairing requested from the website, approved on this laptop ----------------
  private async onRequest(c: Client, m: any) {
    const reply = (msg: object) => this.raw(c, `R${JSON.stringify(msg)}`);
    const refuse = (error: string, code = 4403) => {
      reply({ t: "req-err", error });
      return this.close(c, code);
    };

    if (m?.t === "req") {
      const now = Date.now();
      this.requestTimes = this.requestTimes.filter((t) => now - t < 3_600_000);
      for (const [rid, r] of this.requests) if (now - r.createdAt > REQUEST_TTL) this.requests.delete(rid);
      if (this.requests.size) return refuse("Another device is already waiting for approval on this laptop. Try again in a couple of minutes.");
      if (this.requestTimes.length >= 6) return refuse("Too many pairing requests this hour. Try again later.");
      if (typeof m.commit !== "string" || m.commit.length > 64) return refuse("bad request");
      this.requestTimes.push(now);
      const name = String(m.name ?? "").replace(/[^\p{L}\p{N} ._'-]/gu, "").trim().slice(0, 40) || "a device";
      const rid = rand(9);
      const nM = rand(16);
      this.requests.set(rid, { rid, cid: c.cid, name, commit: m.commit, nM, createdAt: now, state: "hello" });
      c.requestId = rid;
      return reply({ t: "req-hello", k: this.machineKey.pub, n: nM });
    }

    const r = c.requestId ? this.requests.get(c.requestId) : undefined;
    if (!r || r.cid !== c.cid) return refuse("This pairing request expired. Start again.");

    if (m?.t === "req-reveal" && r.state === "hello") {
      const dpub = String(m.dpub ?? "");
      const nP = String(m.n ?? "");
      if (!(await e2e.repairCommitOk(r.commit, dpub, nP))) return refuse("Pairing check failed. Start again.");
      try {
        await e2e.importPublic(dpub);
      } catch {
        return refuse("bad request");
      }
      r.dpub = dpub;
      r.code = await e2e.repairCode(this.machineKey.pub, dpub, r.nM, nP);
      r.key = await e2e.repairKey(this.machineKey.priv, dpub, this.machineKey.pub, dpub, r.nM, nP);
      r.state = "waiting";
      audit("pair-request", { device: r.name, code: r.code });
      reply({ t: "req-waiting", ui: approvalUiAvailable() ? "dialog" : "terminal", expiresInSeconds: REQUEST_TTL / 1000 });
      // Ask the person at the laptop. The phone shows the same code; they must match.
      askApproval(r.name, r.code, REQUEST_TTL).then((answer) => {
        if (answer === "approve") this.approveRequest(r.rid).catch(() => {});
        else if (answer === "deny") this.denyRequest(r.rid);
      });
      return;
    }

    if (m?.t === "req-finish" && r.state === "approved") {
      const respJson = String(m.response ?? "");
      if (!(await e2e.pairMacOk(r.key!, m.mac, "r-finish", r.nM, respJson))) return refuse("Pairing check failed. Start again.");
      const v = await verifyRegistrationResponse({
        response: JSON.parse(respJson),
        expectedChallenge: r.challenge!,
        expectedOrigin: this.rp.origin,
        expectedRPID: this.rp.rpID,
        requireUserVerification: true,
      }).catch(() => null);
      if (!v?.verified || !v.registrationInfo) return refuse("The passkey couldn't be verified.");
      this.requests.delete(r.rid);
      const cred = v.registrationInfo.credential;
      const device: CloudDevice = {
        id: rand(12),
        name: r.name,
        dpub: r.dpub!,
        cred: { id: cred.id, publicKey: Buffer.from(cred.publicKey).toString("base64url"), counter: cred.counter, transports: cred.transports },
        createdAt: Date.now(),
      };
      saveDevices([...loadDevices(), device]);
      audit("device-enrolled", { device: device.name, id: device.id, via: "cloud", how: "approved on laptop", code: r.code });
      reply({ t: "paired", deviceId: device.id, machineName: this.cloud.machineName, mac: await e2e.pairMac(r.key!, "r-paired", r.nM, device.id) });
      return this.close(c, 1000);
    }
    return refuse("Unexpected pairing message. Start again.");
  }

  /** Pending website pairing requests (for `ra approve` and status). */
  pendingRequests() {
    return [...this.requests.values()].filter((r) => r.state === "waiting").map((r) => ({ id: r.rid, name: r.name, code: r.code, ageSeconds: Math.round((Date.now() - r.createdAt) / 1000) }));
  }

  async approveRequest(rid: string): Promise<boolean> {
    const r = this.requests.get(rid);
    const c = r && this.clients.get(r.cid);
    if (!r || !c || r.state !== "waiting") return false;
    const options = await generateRegistrationOptions({
      rpName: "Remote Assistant",
      rpID: this.rp.rpID,
      userID: Buffer.from(rand(16), "base64url"),
      userName: `${this.cloud.machineName} (laptop)`,
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    r.challenge = options.challenge;
    r.state = "approved";
    const optionsJson = JSON.stringify(options);
    audit("pair-request-approved", { device: r.name, code: r.code });
    this.raw(c, `R${JSON.stringify({ t: "req-approved", options: optionsJson, mac: await e2e.pairMac(r.key!, "r-approved", r.nM, optionsJson) })}`);
    return true;
  }

  denyRequest(rid: string): boolean {
    const r = this.requests.get(rid);
    if (!r) return false;
    this.requests.delete(rid);
    audit("pair-request-denied", { device: r.name, code: r.code });
    const c = this.clients.get(r.cid);
    if (c) {
      this.raw(c, `R${JSON.stringify({ t: "req-denied" })}`);
      this.close(c, 4403);
    }
    return true;
  }

  // ---------------- devices ----------------
  private touch(d: CloudDevice) {
    this.updateDevice(d.id, (x) => (x.lastUsedAt = Date.now()));
  }

  private updateDevice(id: string, fn: (d: CloudDevice) => void) {
    const ds = loadDevices();
    const d = ds.find((x) => x.id === id);
    if (d) (fn(d), saveDevices(ds));
  }

  revokeDevice(idPrefix: string): CloudDevice | null {
    const ds = loadDevices();
    const d = ds.find((x) => x.id === idPrefix || x.id.startsWith(idPrefix));
    if (!d) return null;
    saveDevices(ds.filter((x) => x !== d));
    this.grants.delete(d.id);
    for (const c of this.clients.values()) if (c.device?.id === d.id) this.close(c, 4403);
    audit("device-revoked", { device: d.name, id: d.id, via: "cloud" });
    return d;
  }
}
