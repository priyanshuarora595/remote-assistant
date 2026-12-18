// The relay's SMTP sender (e.g. Gmail) against a fake SMTP server: login, envelope, headers,
// UTF-8 body, and a wrong password. (TLS itself can't be exercised locally; real Gmail uses 465/587.)
// Run: node test/smtp-e2e.mjs
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { makeChecker, startRelay, waitFor } from "./harness.mjs";

const { check, failures, fail } = makeChecker();
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "ra-smtp-"));
const PORT = 19800 + Math.floor(Math.random() * 100);
const USER = "relay.bot@gmail.com";
const PASS = "abcdefghijklmnop"; // the real app password: 16 letters

/** A small SMTP server that behaves like Gmail's for the commands we use. */
function fakeSmtp() {
  const received = [];
  const logins = [];
  const server = net.createServer((sock) => {
    let mode = "cmd";
    let data = "";
    let cur = {};
    let buf = "";
    sock.write("220 smtp.fake.test ESMTP ready\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i;
      while (mode === "cmd" && (i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const cmd = line.split(" ")[0].toUpperCase();
        if (cmd === "EHLO") sock.write("250-smtp.fake.test at your service\r\n250-SIZE 35882577\r\n250-8BITMIME\r\n250-AUTH LOGIN PLAIN\r\n250 SMTPUTF8\r\n");
        else if (cmd === "AUTH") {
          const [, mech, b64] = line.split(" ");
          const [, u, p] = Buffer.from(b64 ?? "", "base64").toString("utf8").split("\u0000");
          logins.push({ mech, u, p });
          sock.write(u === USER && p === PASS ? "235 2.7.0 Accepted\r\n" : "535 5.7.8 Username and Password not accepted\r\n");
        } else if (cmd === "MAIL") (cur = { from: line }), sock.write("250 2.1.0 OK\r\n");
        else if (cmd === "RCPT") (cur.to = line), sock.write("250 2.1.5 OK\r\n");
        else if (cmd === "DATA") (mode = "data"), sock.write("354 Go ahead\r\n");
        else if (cmd === "QUIT") sock.end("221 2.0.0 closing connection\r\n");
        else sock.write("502 5.5.1 Unrecognized command\r\n");
      }
      if (mode === "data") {
        data += buf;
        buf = "";
        const end = data.indexOf("\r\n.\r\n");
        if (end >= 0) {
          cur.data = data.slice(0, end);
          received.push(cur);
          buf = data.slice(end + 5);
          data = "";
          mode = "cmd";
          sock.write("250 2.0.0 OK queued\r\n");
        }
      }
    });
    sock.on("error", () => {});
  });
  return { server, received, logins };
}

let relay, relayBad;
const smtp = fakeSmtp();
try {
  await new Promise((r) => smtp.server.listen(0, "127.0.0.1", r));
  const smtpPort = smtp.server.address().port;
  // Stored the way people paste it: with Google's display spaces and a trailing newline.
  const vars = { EMAIL_PROVIDER: "smtp", SMTP_HOST: "127.0.0.1", SMTP_PORT: smtpPort, SMTP_TLS: "none", SMTP_USER: ` ${USER}`, SMTP_PASS: "abcd efgh ijkl mnop\n", EMAIL_FROM: `Remote Assistant <${USER}>` };
  relay = await startRelay(PORT, STATE, process.env, vars);
  check(relay.up, "relay up with EMAIL_PROVIDER=smtp");
  const me = await fetch(`${relay.url}/api/me`).then((r) => r.json());
  check(me.emailEnabled === true, "relay reports email as configured");

  const res = await fetch(`${relay.url}/api/email/start`, { method: "POST", headers: { origin: relay.url, "content-type": "application/json" }, body: JSON.stringify({ purpose: "signup", email: "New.User@Example.com" }) });
  check(res.status === 200, "sign-up code request succeeds");
  const mail = await waitFor(() => smtp.received[0]);
  check(!!mail, "the fake SMTP server received the email");
  check(smtp.logins[0]?.mech === "PLAIN" && smtp.logins[0]?.u === USER && smtp.logins[0]?.p === PASS, "logged in with AUTH PLAIN; display spaces / newline in the pasted app password are handled");
  check(mail?.from === `MAIL FROM:<${USER}>` && mail?.to === "RCPT TO:<new.user@example.com>", "envelope: from the Gmail account, to the (normalised) address");
  const [head, body] = (mail?.data ?? "").split("\r\n\r\n");
  check(/^From: Remote Assistant <relay\.bot@gmail\.com>$/m.test(head) && /^To: <new\.user@example\.com>$/m.test(head) && /^Subject: Your Remote Assistant sign-up code$/m.test(head), "headers: From, To, Subject");
  check(/^Date: .+\+0000$/m.test(head) && /^Message-ID: <[^@]+@gmail\.com>$/m.test(head) && /charset=utf-8/.test(head) && /base64/.test(head), "headers: Date, Message-ID, UTF-8 + base64 body");
  const text = Buffer.from((body ?? "").replace(/\r\n/g, ""), "base64").toString("utf8");
  check(/Your code: \d{6}/.test(text) && text.includes("ignore this email — nothing changes"), "body decodes to the message with the code (UTF-8 intact)");
  check((body ?? "").split("\r\n").every((l) => l.length <= 76), "body lines are wrapped for SMTP");

  // Wrong app password: the relay must fail cleanly (no code leaks, clear error).
  const STATE2 = fs.mkdtempSync(path.join(os.tmpdir(), "ra-smtp2-"));
  relayBad = await startRelay(PORT + 50, STATE2, process.env, { ...vars, SMTP_PASS: "wrong password" });
  const bad = await fetch(`${relayBad.url}/api/email/start`, { method: "POST", headers: { origin: relayBad.url, "content-type": "application/json" }, body: JSON.stringify({ purpose: "signup", email: "x@example.com" }) });
  const badJson = await bad.json();
  check(bad.status === 502 && /Couldn't send the email/.test(badJson.error), "a rejected login (535) gives a clear 'couldn't send' error");
  check(smtp.received.length === 1, "nothing is sent with a wrong password");
  // Failed sends are refunded: well past the per-address limit (3), the user still gets a real answer, not 429.
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await fetch(`${relayBad.url}/api/email/start`, { method: "POST", headers: { origin: relayBad.url, "content-type": "application/json" }, body: JSON.stringify({ purpose: "signup", email: "x@example.com" }) })).status);
  check(statuses.every((s) => s === 502), "failed sends don't use up the rate limit (no lock-out while email is misconfigured)");
  fs.rmSync(STATE2, { recursive: true, force: true });

  // Plain-text SMTP is refused for anything but localhost (passwords never cross the network in clear).
  const STATE3 = fs.mkdtempSync(path.join(os.tmpdir(), "ra-smtp3-"));
  relayBad.proc.kill();
  relayBad = await startRelay(PORT + 80, STATE3, process.env, { ...vars, SMTP_HOST: "smtp.gmail.com", SMTP_TLS: "none" });
  check((await fetch(`${relayBad.url}/api/me`).then((r) => r.json())).emailEnabled === false, "SMTP without TLS to a remote host is refused as misconfigured");
  fs.rmSync(STATE3, { recursive: true, force: true });
} catch (e) {
  console.error(e);
  fail();
} finally {
  relay?.proc.kill();
  relayBad?.proc.kill();
  smtp.server.close();
  fs.rmSync(STATE, { recursive: true, force: true });
}
console.log(failures() ? `\n${failures()} FAILED` : "\nall passed");
process.exit(failures() ? 1 : 0);
