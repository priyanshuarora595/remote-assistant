/** End-to-end encrypted channel from this phone to one paired laptop, through the relay. */
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import * as e2e from "../../src/shared/e2e";
import type { TermConn, TermTransport } from "../src/terminal";
import type { ConvBackend, ConvChunk } from "../src/conversations";
import type { LaunchOptions, StartRequest } from "../src/launch";
import { getPairing, putPairing } from "./keystore";

const HANDSHAKE_TIMEOUT_MS = 10_000;

const wsUrl = (machineId: string) => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/client?m=${encodeURIComponent(machineId)}`;

export interface Channel {
  send(m: object): void;
  close(): void;
  readonly state: "connecting" | "open" | "closed";
}

export interface ChannelEvents {
  open(): void;
  message(m: any): void;
  close(code: number, reason: string): void;
  /** Laptop presence while connecting. */
  waiting?(offline: boolean): void;
}

export function openChannel(machineId: string, on: ChannelEvents): Channel {
  const ws = new WebSocket(wsUrl(machineId));
  let state: Channel["state"] = "connecting";
  let secure: e2e.SecureChannel | null = null;
  let hello: Awaited<ReturnType<typeof e2e.phoneHello>> | null = null;
  let recvQ = Promise.resolve();
  let sendQ = Promise.resolve();
  let ended = false;
  const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 25_000);
  // Never wait forever for the laptop to answer the handshake: give up and let the caller retry.
  let handshakeTimer = 0;

  const end = (code: number, reason: string) => {
    if (ended) return;
    ended = true;
    state = "closed";
    clearInterval(ping);
    clearTimeout(handshakeTimer);
    try { ws.close(); } catch {}
    on.close(code, reason);
  };

  ws.onmessage = (ev) => {
    const msg = String(ev.data);
    if (msg === "pong") return;
    recvQ = recvQ.then(async () => {
      if (ended) return;
      if (msg === "~removed") return end(4410, "laptop removed from your account");
      if (msg === "~offline") {
        if (secure) return end(4000, "laptop offline");
        return on.waiting?.(true);
      }
      if (msg === "~online") {
        // The laptop reconnected: our encryption session belonged to its old connection. Start over.
        if (hello) return end(4000, "laptop reconnected");
        on.waiting?.(false);
        const rec = await getPairing(machineId);
        if (!rec) return end(4403, "not paired");
        hello = await e2e.phoneHello(rec.deviceId);
        ws.send(`H${JSON.stringify(hello.hello)}`);
        handshakeTimer = window.setTimeout(() => !secure && end(4000, "laptop didn't answer"), HANDSHAKE_TIMEOUT_MS);
        return;
      }
      if (msg[0] === "H" && hello && !secure) {
        const reply = JSON.parse(msg.slice(1));
        if (reply.t !== "hello-ok") return end(4403, "not paired");
        const rec = (await getPairing(machineId))!;
        secure = await e2e.phoneFinish({ priv: rec.devicePriv, pub: rec.devicePub }, rec.machinePub, hello, reply);
        clearTimeout(handshakeTimer);
        state = "open";
        on.open();
        return;
      }
      if (msg[0] === "E" && secure) return on.message(await secure.open(msg.slice(1)));
    }).catch((e) => end(4400, `security error: ${e?.message ?? e}`));
  };
  // Handle the close after any messages still being processed (e.g. a final "exit").
  ws.onclose = (ev) => {
    recvQ = recvQ.then(() => end(ev.code, ev.reason));
  };

  return {
    send(m) {
      if (state !== "open" || !secure) return;
      const ch = secure;
      sendQ = sendQ.then(async () => {
        const ct = await ch.seal(m);
        if (ws.readyState === WebSocket.OPEN) ws.send(`E${ct}`);
      });
    },
    close: () => end(1000, "closed"),
    get state() {
      return state;
    },
  };
}

/** One request/response exchange over a short-lived channel. */
function exchange<T>(machineId: string, first: object, handle: (m: any, ch: Channel) => Promise<T | undefined> | T | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    const ch = openChannel(machineId, {
      open: () => ch.send(first),
      message: async (m) => {
        try {
          if (m.t === "err") throw new Error(m.code === "stepup-failed" ? "The laptop rejected the passkey check" : m.message ?? m.code);
          const r = await handle(m, ch);
          if (r !== undefined) ((done = true), ch.close(), resolve(r));
        } catch (e) {
          done = true;
          ch.close();
          reject(e);
        }
      },
      close: (code, reason) => !done && reject(new Error(code === 4000 ? "Laptop is offline" : reason || `closed (${code})`)),
    });
  });
}

/** Passkey step-up, verified by the LAPTOP (the relay can't grant control). */
export function takeControl(machineId: string): Promise<{ writeUntil: number }> {
  return exchange(machineId, { t: "stepup" }, async (m, ch) => {
    if (m.t === "stepup-options") {
      const response = await startAuthentication({ optionsJSON: m.options });
      ch.send({ t: "stepup-finish", response });
      return undefined;
    }
    if (m.t === "granted") return { writeUntil: m.writeUntil as number };
    return undefined;
  });
}

export function launchOptions(machineId: string): Promise<LaunchOptions> {
  return exchange(machineId, { t: "launch-options" }, (m) => (m.t === "launch-options" ? (m as LaunchOptions) : undefined));
}

export function startRemoteSession(machineId: string, req: StartRequest): Promise<string> {
  return exchange(machineId, { t: "start", ...req }, (m) => (m.t === "started" ? (m.session as string) : undefined)).catch((e) => {
    throw new Error(e.message === "readonly" ? "Control expired — tap Start again to confirm with your fingerprint" : e.message);
  });
}

export function endSession(machineId: string, name: string) {
  return exchange(machineId, { t: "end", s: name }, (m) => (m.t === "ended" ? true : undefined)).catch((e) => {
    throw new Error(e.message === "readonly" ? "Control expired — tap Control and confirm again" : e.message);
  });
}

export function releaseControl(machineId: string) {
  return exchange(machineId, { t: "release" }, (m) => (m.t === "released" ? true : undefined));
}

export function cloudTransport(machineId: string): TermTransport {
  return {
    open(p, on): TermConn {
      const ch = openChannel(machineId, {
        open: () => {
          ch.send({ t: "attach", s: p.name, rw: p.rw, cols: p.cols, rows: p.rows });
          on.open();
        },
        message: on.message,
        close: on.close,
      });
      return ch;
    },
  };
}

// ---------------------------------------------------------------------------
// Pairing: everything security-relevant comes from the QR code (laptop key + one-time secret).
// ---------------------------------------------------------------------------
export interface PairParams {
  machineId: string;
  machinePub: string;
  pid: string;
  secret: string;
  machineName: string;
}

/**
 * `confirm`, if given, is awaited right before the passkey prompt: it should resolve when the person
 * taps a button. Browsers (Safari especially) only show a passkey prompt straight after a tap, so
 * flows that reach this point without one (automatic pairing, waiting for approval) need it.
 */
export function pair(p: PairParams, deviceName: string, progress: (s: string) => void, confirm?: () => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(p.machineId));
    let started = false;
    let dpub = "";
    let nP = "";
    let devicePriv: CryptoKey;
    let machinePub = p.machinePub;
    let q = Promise.resolve();
    let finished = false;
    const fail = (e: unknown) => {
      if (finished) return;
      finished = true;
      try { ws.close(); } catch {}
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 25_000);
    ws.onclose = (ev) => {
      clearInterval(ping);
      // Queued behind message handling: the laptop closes right after sending "paired".
      q = q.then(() => {
        if (!finished) fail(new Error(ev.code === 1006 ? "Couldn't reach the laptop through your account. Is this the account the laptop is linked to?" : `connection closed (${ev.code})`));
      });
    };
    ws.onmessage = (ev) => {
      const msg = String(ev.data);
      if (msg === "pong") return;
      q = q.then(async () => {
        if (finished) return;
        if (msg === "~offline") return progress("Waiting for the laptop to come online…");
        if (msg === "~online") {
          if (started) return;
          started = true;
          progress("Creating this phone's key…");
          const kp = await e2e.generateStatic(false);
          devicePriv = kp.privateKey;
          dpub = await e2e.exportPublic(kp.publicKey);
          nP = e2e.randomB64u(16);
          // machinePub is "" for automatic pairing after install (no QR): the laptop's key then
          // comes in its reply, authenticated by the shared secret.
          const mac = await e2e.pairMac(p.secret, "p1", p.pid, p.machinePub, dpub, deviceName, nP);
          ws.send(`P${JSON.stringify({ t: "pair", pid: p.pid, k: p.machinePub, dpub, name: deviceName, n: nP, mac })}`);
          return;
        }
        if (msg[0] !== "P") return;
        const m = JSON.parse(msg.slice(1));
        if (m.t === "pair-err") throw new Error(m.error);
        if (m.t === "pair-options") {
          if (p.machinePub && m.k && m.k !== p.machinePub) throw new Error("The laptop's key doesn't match the QR code. Don't continue; run `ra pair` again.");
          machinePub = p.machinePub || String(m.k ?? "");
          if (!machinePub || !(await e2e.pairMacOk(p.secret, m.mac, "p2", p.pid, machinePub, dpub, nP, m.n, m.options)))
            throw new Error("The laptop's reply failed verification. Don't continue; run `ra pair` again.");
          if (confirm) await confirm();
          progress("Confirm with your fingerprint / face to create the passkey…");
          const resp = await startRegistration({ optionsJSON: JSON.parse(m.options) });
          const respJson = JSON.stringify(resp);
          ws.send(`P${JSON.stringify({ t: "pair-finish", pid: p.pid, response: respJson, mac: await e2e.pairMac(p.secret, "p3", p.pid, m.n, respJson) })}`);
          return;
        }
        if (m.t === "paired") {
          if (!(await e2e.pairMacOk(p.secret, m.mac, "p4", p.pid, m.deviceId, dpub))) throw new Error("Pairing confirmation failed verification.");
          await putPairing({
            machineId: p.machineId,
            machineName: m.machineName || p.machineName,
            machinePub,
            deviceId: m.deviceId,
            devicePriv,
            devicePub: dpub,
            pairedAt: Date.now(),
          });
          finished = true;
          try { ws.close(); } catch {}
          resolve();
        }
      }).catch(fail);
    };
  });
}

// ---------------------------------------------------------------------------
// Claude conversations on the laptop (read-only follow + resume)
// ---------------------------------------------------------------------------

/** Reads a conversation over one long-lived encrypted channel (polling reuses it). */
export function conversationBackend(machineId: string, id: string, ensureControl: () => Promise<void>): ConvBackend {
  let ch: Channel | null = null;
  let ready: Promise<void> | null = null;
  let waiter: { resolve: (c: ConvChunk) => void; reject: (e: Error) => void } | null = null;
  let closed = false;

  const connect = () => {
    ready = new Promise<void>((res, rej) => {
      ch = openChannel(machineId, {
        open: res,
        message: (m) => {
          const w = waiter;
          waiter = null;
          if (!w) return;
          if (m.t === "conv") w.resolve(m as ConvChunk);
          else if (m.t === "err") w.reject(new Error(m.code === "notfound" ? "Conversation not found on the laptop" : m.code));
        },
        close: (code) => {
          const err = new Error(code === 4000 ? "Laptop is offline — waiting…" : code === 4403 ? "This phone is no longer paired with the laptop" : code === 4423 ? "Locked from the laptop" : "Connection lost — retrying…");
          ch = null;
          ready = null;
          waiter?.reject(err);
          waiter = null;
          rej(err);
        },
      });
    });
    ready.catch(() => {});
    return ready;
  };

  return {
    async read(after) {
      if (closed) throw new Error("closed");
      await (ch && ready ? ready : connect());
      return new Promise<ConvChunk>((resolve, reject) => {
        waiter = { resolve, reject };
        ch!.send({ t: "conv", id, after });
      });
    },
    async resume() {
      await ensureControl();
      return exchange(machineId, { t: "resume", id }, (m) => {
        if (m.t === "resumed") return m.session as string;
        return undefined;
      }).catch((e) => {
        throw new Error(e.message === "readonly" ? "Control expired — tap again to confirm with your fingerprint" : e.message);
      });
    },
    close() {
      closed = true;
      ch?.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Pairing from the website, approved on the laptop's screen (no QR, no terminal).
// The phone commits to its nonce first; both sides then show a 6-digit code that a person compares.
// ---------------------------------------------------------------------------
export function requestPairing(
  machineId: string,
  machineName: string,
  deviceName: string,
  on: { code: (code: string, ui: "dialog" | "terminal") => void; status: (s: string) => void; confirm: () => Promise<void> }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(machineId));
    let q = Promise.resolve();
    let started = false;
    let finished = false;
    let devicePriv: CryptoKey;
    let dpub = "";
    let nP = "";
    let nM = "";
    let machinePub = "";
    let key = "";
    const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 25_000);
    const fail = (e: unknown) => {
      if (finished) return;
      finished = true;
      clearInterval(ping);
      try { ws.close(); } catch {}
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    ws.onclose = (ev) => {
      clearInterval(ping);
      q = q.then(() => fail(new Error(ev.code === 1006 ? "Couldn't reach the laptop through your account." : "The connection closed before pairing finished. Try again.")));
    };
    ws.onmessage = (ev) => {
      const msg = String(ev.data);
      if (msg === "pong") return;
      q = q.then(async () => {
        if (finished) return;
        if (msg === "~offline") return on.status(`${machineName} is offline. Turn it on (or wake it) — waiting…`);
        if (msg === "~online") {
          if (started) return;
          started = true;
          const kp = await e2e.generateStatic(false);
          devicePriv = kp.privateKey;
          dpub = await e2e.exportPublic(kp.publicKey);
          const c = await e2e.repairCommit(dpub);
          nP = c.nP;
          ws.send(`R${JSON.stringify({ t: "req", commit: c.commit, name: deviceName })}`);
          return;
        }
        if (msg[0] !== "R") return;
        const m = JSON.parse(msg.slice(1));
        if (m.t === "req-err") throw new Error(m.error);
        if (m.t === "req-denied") throw new Error("The request was denied on the laptop.");
        if (m.t === "req-hello") {
          machinePub = String(m.k ?? "");
          nM = String(m.n ?? "");
          await e2e.importPublic(machinePub);
          ws.send(`R${JSON.stringify({ t: "req-reveal", dpub, n: nP })}`);
          const code = await e2e.repairCode(machinePub, dpub, nM, nP);
          key = await e2e.repairKey(devicePriv, machinePub, machinePub, dpub, nM, nP);
          on.code(code, "dialog");
          return;
        }
        if (m.t === "req-waiting") return on.code(await e2e.repairCode(machinePub, dpub, nM, nP), m.ui === "terminal" ? "terminal" : "dialog");
        if (m.t === "req-approved") {
          if (!(await e2e.pairMacOk(key, m.mac, "r-approved", nM, m.options))) throw new Error("The laptop's reply failed verification. Don't continue.");
          await on.confirm(); // a tap, so the browser allows the passkey prompt
          on.status("Confirm with your fingerprint / face to finish…");
          const resp = await startRegistration({ optionsJSON: JSON.parse(m.options) });
          const respJson = JSON.stringify(resp);
          ws.send(`R${JSON.stringify({ t: "req-finish", response: respJson, mac: await e2e.pairMac(key, "r-finish", nM, respJson) })}`);
          return;
        }
        if (m.t === "paired") {
          if (!(await e2e.pairMacOk(key, m.mac, "r-paired", nM, m.deviceId))) throw new Error("Pairing confirmation failed verification.");
          await putPairing({ machineId, machineName: m.machineName || machineName, machinePub, deviceId: m.deviceId, devicePriv, devicePub: dpub, pairedAt: Date.now() });
          finished = true;
          clearInterval(ping);
          try { ws.close(); } catch {}
          resolve();
        }
      }).catch(fail);
    };
  });
}
