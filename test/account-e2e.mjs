// Accounts on the relay: sign-up with an emailed code, recovery, deletion, rate limits, and the
// attacks around them. Local relay (email in log mode) + headless Chrome with virtual passkeys.
// Run: node test/account-e2e.mjs        (needs Google Chrome installed)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { makeChecker, startChrome, startRelay, waitFor } from "./harness.mjs";

const { check, failures, fail } = makeChecker();
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "ra-acct-"));
const PORT = 19500 + Math.floor(Math.random() * 200);
let relay, b;
try {
  // Slightly higher limits than production (3 / 10) so one test run can exercise every flow;
  // the per-address limit itself is checked below.
  relay = await startRelay(PORT, STATE, process.env, { RATE_EMAIL_PER_ADDRESS: 4, RATE_EMAIL_PER_IP: 40 });
  check(relay.up, "local relay is up (email in log mode)");
  const R = relay.url;
  b = await startChrome(PORT + 300);
  // fetch from inside the page (same origin, with the browser's cookie)
  const api = (p, body) => b.js(`fetch(${JSON.stringify(p)}, { method: ${body ? '"POST"' : '"GET"'}, headers: { "content-type": "application/json" }, body: ${body ? JSON.stringify(JSON.stringify(body)) : "undefined"} }).then(async r => ({ status: r.status, json: await r.json().catch(() => ({})) }))`);

  // ---------- sign-up: username + email code + passkey ----------
  await b.go(R);
  await b.click("button.chip-btn", "Create account");
  await waitFor(async () => (await b.text()).includes("Email me a code"));
  await b.fill('input[placeholder="choose a username"]', "alice");
  await b.fill('input[type="email"]', "Alice@Example.com ");
  await b.click("button.primary", "Email me a code");
  const code1 = await waitFor(() => relay.lastCode("alice@example.com"));
  check(!!code1, "sign-up emails a 6-digit code (email normalised to lower case)");
  await waitFor(async () => (await b.text()).includes("Code from your email"));
  await b.fill('input[autocomplete="one-time-code"]', "000000" === code1 ? "111111" : "000000");
  await b.click("button.primary", "Verify code");
  check(await waitFor(async () => (await b.text()).includes("Wrong code")), "a wrong code is rejected");
  await b.fill('input[autocomplete="one-time-code"]', code1);
  await b.click("button.primary", "Verify code");
  check(await waitFor(async () => (await b.text()).includes("Laptops"), 20000), "correct code → passkey created → signed in");
  await b.go(`${R}/#/account`);
  check(await waitFor(async () => (await b.text()).includes("alice@example.com")), "account page shows the verified recovery email");

  // Same email again: no new account, no code, and the API answer is identical (no enumeration).
  const again = await api("/api/email/start", { purpose: "signup", email: "alice@example.com" });
  const fresh = await api("/api/email/start", { purpose: "signup", email: "fresh@example.com" });
  check(again.status === 200 && fresh.status === 200 && JSON.stringify(Object.keys(again.json)) === JSON.stringify(Object.keys(fresh.json)), "sign-up answer is the same for taken and free emails (no account probing)");
  check(relay.mails("alice@example.com").some((m) => m.includes("someone tried to sign up")) && relay.lastCode("alice@example.com") === code1, "taken email gets a heads-up notice, not a code");
  const ghost = await api("/api/email/start", { purpose: "recover", email: "nobody@example.com" });
  check(ghost.status === 200 && relay.mails("nobody@example.com").length === 0, "recovery for an unknown email answers the same but sends nothing");

  // ---------- code brute force + rate limits ----------
  await api("/api/email/start", { purpose: "signup", email: "mallory@example.com" });
  const mcode = await waitFor(() => relay.lastCode("mallory@example.com"));
  let last;
  for (let i = 0; i < 5; i++) last = await api("/api/email/verify", { purpose: "signup", email: "mallory@example.com", code: String((Number(mcode) + 1 + i) % 1e6).padStart(6, "0") });
  check(last.status === 429, "5 wrong codes burn the code");
  check((await api("/api/email/verify", { purpose: "signup", email: "mallory@example.com", code: mcode })).status === 400, "…after which even the right code no longer works");
  const spam = [];
  for (let i = 0; i < 5; i++) spam.push((await api("/api/email/start", { purpose: "signup", email: "spam@example.com" })).status);
  check(spam.slice(0, 4).every((s) => s === 200) && spam[4] === 429, "emails per address are rate-limited (limit reached → 429)");
  check((await api("/api/account/register/options", { username: "evil", ticket: "forged" })).status === 401, "can't create a passkey without a verified-email ticket");

  // ---------- recovery: lost passkey ----------
  const oldCookie = await b.cookies(R);
  const oldCreds = (await b.cdp("WebAuthn.getCredentials", { authenticatorId: b.authenticator })).result.credentials;
  await b.cdp("WebAuthn.removeVirtualAuthenticator", { authenticatorId: b.authenticator }); // "lost the phone"
  b.authenticator = await b.addAuthenticator();
  await api("/api/account/logout", {});
  await b.go(R);
  await b.click("button", "Lost your passkey?");
  await waitFor(async () => (await b.text()).includes("Recover your account"));
  await b.fill('input[type="email"]', "alice@example.com");
  await b.click("button.primary", "Email me a recovery code");
  const rcode = await waitFor(() => relay.mails("alice@example.com").some((m) => m.includes("recovery code")) && relay.lastCode("alice@example.com"));
  check(!!rcode && rcode !== code1, "recovery emails a code");
  await waitFor(async () => (await b.text()).includes("Code from your email"));
  await b.fill('input[autocomplete="one-time-code"]', rcode);
  await b.click("button.primary", "Verify code");
  check(await waitFor(async () => (await b.text()).includes("Laptops"), 20000), "recovery: new passkey created, signed in");
  check(relay.mails("alice@example.com").some((m) => m.includes("account was recovered")), "a 'your account was recovered' notice is emailed");
  const newCreds = (await b.cdp("WebAuthn.getCredentials", { authenticatorId: b.authenticator })).result.credentials;
  const stale = await fetch(`${R}/api/me`, { headers: { cookie: oldCookie } }).then((r) => r.json());
  check(stale.user === null, "browsers signed in before the recovery are signed out");
  // The old passkey (e.g. on a stolen phone) must no longer sign in.
  await b.cdp("WebAuthn.removeVirtualAuthenticator", { authenticatorId: b.authenticator });
  const thief = await b.addAuthenticator();
  await b.cdp("WebAuthn.addCredential", { authenticatorId: thief, credential: oldCreds[0] });
  await api("/api/account/logout", {});
  await b.go(R);
  await b.click("button.primary", "Sign in with passkey");
  check(await waitFor(async () => /isn't registered|replaced/.test(await b.text())), "the old passkey is rejected after recovery");
  await b.cdp("WebAuthn.removeVirtualAuthenticator", { authenticatorId: thief });
  b.authenticator = await b.addAuthenticator();
  await b.cdp("WebAuthn.addCredential", { authenticatorId: b.authenticator, credential: newCreds[0] });
  await b.go(R);
  await b.click("button.primary", "Sign in with passkey");
  check(await waitFor(async () => (await b.text()).includes("Laptops"), 15000), "the new passkey signs in");

  // ---------- a linked laptop, then delete everything ----------
  const link = await fetch(`${R}/api/link/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Test Mac" }) }).then((r) => r.json());
  await api("/api/link/approve", { code: link.code, name: "Test Mac" });
  const linked = await fetch(`${R}/api/link/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pollSecret: link.pollSecret }) }).then((r) => r.json());
  const agent = new WebSocket(`ws://localhost:${PORT}/ws/agent?m=${linked.machineId}`, { headers: { authorization: `Bearer ${linked.token}` } });
  const agentRemoved = new Promise((r) => agent.on("message", (m) => String(m) === "~removed" && r(true)));
  agent.on("error", () => {});
  check(!!(await waitFor(() => new Promise((r) => (agent.readyState === 1 ? r(true) : agent.once("open", () => r(true)))))), "a laptop is linked and connected");

  await b.go(`${R}/#/account`);
  await waitFor(async () => (await b.text()).includes("Danger zone"));
  await b.js("window.prompt = () => 'alice'");
  const beforeDel = relay.lastCode("alice@example.com");
  await b.click("button", "Delete my account");
  const dcode = await waitFor(() => { const c = relay.lastCode("alice@example.com"); return c && c !== beforeDel ? c : null; });
  check(!!dcode && relay.mails("alice@example.com").some((m) => m.includes("Confirm deleting")), "deletion emails a confirmation code");
  await waitFor(async () => (await b.text()).includes("Code from your email"));
  await b.fill('input[autocomplete="one-time-code"]', dcode);
  await b.click("button.primary", "Verify code");
  check(await waitFor(async () => (await b.text()).includes("Account deleted"), 15000), "code + typed username → account deleted");
  check((await Promise.race([agentRemoved, new Promise((r) => setTimeout(() => r(false), 5000))])) === true, "its laptop is told it was removed and disconnected immediately");
  const reconnect = await new Promise((r) => { const w = new WebSocket(`ws://localhost:${PORT}/ws/agent?m=${linked.machineId}`, { headers: { authorization: `Bearer ${linked.token}` } }); w.on("unexpected-response", (_q, res) => r(res.statusCode)); w.on("open", () => r("opened")); });
  check(reconnect === 401, "…and its credentials no longer work");
  check((await fetch(`${R}/api/me`, { headers: { cookie: await b.cookies(R) } }).then((r) => r.json())).user === null, "signed out, account gone");
  check(relay.mails("alice@example.com").some((m) => m.includes("account was deleted")), "a 'your account was deleted' confirmation is emailed");
  await b.go(R);
  await b.click("button.primary", "Sign in with passkey");
  check(await waitFor(async () => /isn't registered/.test(await b.text())), "the deleted account's passkey no longer signs in");
} catch (e) {
  console.error(e);
  fail();
} finally {
  await b?.close();
  relay?.proc.kill();
  fs.rmSync(STATE, { recursive: true, force: true });
}
console.log(failures() ? `\n${failures()} FAILED` : "\nall passed");
process.exit(failures() ? 1 : 0);
