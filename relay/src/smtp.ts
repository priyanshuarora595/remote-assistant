/**
 * Minimal SMTP client for Cloudflare Workers (outbound TCP via `cloudflare:sockets`), enough to send
 * one plain-text email through a provider such as Gmail:
 *   port 465 → TLS from the start ("implicit"); port 587 → STARTTLS upgrade.
 * Plain-text SMTP ("none") is only allowed to localhost (used by the test suite's fake server).
 */
import { connect } from "cloudflare:sockets";

export interface SmtpConfig {
  host: string;
  port: number;
  tls: "implicit" | "starttls" | "none";
  user: string;
  pass: string;
}

export interface SmtpMessage {
  from: { name: string; email: string };
  to: string;
  subject: string;
  text: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const TIMEOUT_MS = 20_000;

function b64(s: string): string {
  const bytes = enc.encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** RFC 2047 encoded-word for non-ASCII header text. */
const headerText = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

export function buildMessage(m: SmtpMessage, now = new Date()): string {
  const domain = m.from.email.split("@")[1] ?? "localhost";
  const body = b64(m.text.replace(/\r?\n/g, "\r\n")).replace(/.{1,76}/g, "$&\r\n");
  return [
    `From: ${headerText(m.from.name)} <${m.from.email}>`,
    `To: <${m.to}>`,
    `Subject: ${headerText(m.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body, // base64 lines never start with ".", so no dot-stuffing is needed
  ].join("\r\n");
}

export function smtpConfigFromEnv(env: { SMTP_HOST?: string; SMTP_PORT?: string; SMTP_TLS?: string; SMTP_USER?: string; SMTP_PASS?: string }): SmtpConfig | null {
  // Secrets pasted or piped in often carry stray whitespace (e.g. `echo … | wrangler secret put` adds "\n").
  const host = env.SMTP_HOST?.trim();
  const user = env.SMTP_USER?.trim();
  let pass = env.SMTP_PASS?.replace(/^\s+|\s+$/g, "");
  if (!host || !user || !pass) return null;
  // Google shows app passwords as "abcd efgh ijkl mnop"; the real password is the 16 letters.
  if (/^[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}\s+[a-z]{4}$/i.test(pass)) pass = pass.replace(/\s+/g, "");
  const port = Number(env.SMTP_PORT?.trim()) || 465;
  const tls = (env.SMTP_TLS?.trim() as SmtpConfig["tls"]) || (port === 587 ? "starttls" : "implicit");
  if (!["implicit", "starttls", "none"].includes(tls)) return null;
  if (tls === "none" && !/^(localhost|127\.0\.0\.1)$/.test(host)) return null; // never send passwords in clear
  return { host, port, tls, user, pass };
}

class Conversation {
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private buf = "";

  constructor(private socket: Socket) {
    this.attach(socket);
  }

  private attach(socket: Socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.buf = "";
  }

  /** Reads one (possibly multi-line) reply; throws unless its code is one of `expect`. */
  async reply(expect: number[]): Promise<string> {
    const lines: string[] = [];
    for (;;) {
      let nl: number;
      while ((nl = this.buf.indexOf("\r\n")) < 0) {
        const { value, done } = await this.reader.read();
        if (done) throw new Error("SMTP server closed the connection");
        this.buf += dec.decode(value, { stream: true });
      }
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 2);
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) break; // last line of the reply
    }
    const code = Number(lines[lines.length - 1].slice(0, 3));
    if (!expect.includes(code)) throw new Error(`SMTP ${code}: ${lines.join(" | ").slice(0, 200)}`);
    return lines.join("\n");
  }

  async send(line: string, expect: number[]): Promise<string> {
    await this.writer.write(enc.encode(line + "\r\n"));
    return this.reply(expect);
  }

  async upgradeToTls() {
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.attach(this.socket.startTls());
  }

  async close() {
    try {
      await this.writer.write(enc.encode("QUIT\r\n"));
    } catch {}
    try {
      await this.socket.close();
    } catch {}
  }
}

export async function sendSmtp(cfg: SmtpConfig, msg: SmtpMessage): Promise<void> {
  const socket = connect(
    { hostname: cfg.host, port: cfg.port },
    { secureTransport: cfg.tls === "implicit" ? "on" : cfg.tls === "starttls" ? "starttls" : "off", allowHalfOpen: false }
  );
  const c = new Conversation(socket);
  const work = (async () => {
    await c.reply([220]);
    await c.send("EHLO remote-assistant-relay", [250]);
    if (cfg.tls === "starttls") {
      await c.send("STARTTLS", [220]);
      await c.upgradeToTls();
      await c.send("EHLO remote-assistant-relay", [250]);
    }
    await c.send(`AUTH PLAIN ${b64(`\u0000${cfg.user}\u0000${cfg.pass}`)}`, [235]);
    await c.send(`MAIL FROM:<${msg.from.email}>`, [250]);
    await c.send(`RCPT TO:<${msg.to}>`, [250, 251]);
    await c.send("DATA", [354]);
    await c.send(`${buildMessage(msg)}\r\n.`, [250]);
  })();
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SMTP timed out")), TIMEOUT_MS));
  try {
    await Promise.race([work, timeout]);
  } finally {
    await c.close();
  }
}
