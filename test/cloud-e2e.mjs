// Full cloud-mode test: local relay (wrangler dev) + real daemon + headless Chrome with a virtual
// passkey authenticator. Covers sign-up, laptop linking, QR pairing, encrypted session list and
// terminal, laptop-verified step-up, and the attacks a relay or stranger could try.
// Run: npm run build && node test/cloud-e2e.mjs        (needs Google Chrome installed)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { CONV_ID, makeClaudeFixture } from "./fixtures.mjs";
import net from "node:net";

/** TCP proxy that can silently stop forwarding while keeping connections open (a "zombie" link). */
function zombieProxy(targetPort) {
  const conns = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    const c = { dead: false };
    conns.add(c);
    client.on("data", (d) => !c.dead && upstream.write(d));
    upstream.on("data", (d) => !c.dead && client.write(d));
    const close = () => (client.destroy(), upstream.destroy(), conns.delete(c));
    client.on("close", close); upstream.on("close", close);
    client.on("error", close); upstream.on("error", close);
  });
  return { server, silenceExisting: () => conns.forEach((c) => (c.dead = true)) };
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ra-cloud-"));
const RELAY_PORT = 18700 + Math.floor(Math.random() * 200);
const CDP_PORT = RELAY_PORT + 600;
const RELAY = `http://localhost:${RELAY_PORT}`;
const SOCK = `ra-cloud-${process.pid}`;
// RA_APPROVE_UI=none: pairing requests are approved with `ra approve` (no real dialog pops up during tests).
const env = { ...process.env, RA_HOME: HOME, RA_TMUX_SOCKET: SOCK, WRANGLER_SEND_METRICS: "false", RA_APPROVE_UI: "none" };
const ra = (...a) => execFileSync("node", [path.join(ROOT, "dist/cli.js"), ...a], { env, encoding: "utf8", cwd: HOME });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failures++; };
async function waitFor(fn, ms = 15000, every = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(every); }
  return null;
}

const procs = [];
const startProc = (cmd, args, opts) => { const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] }); procs.push(p); return p; };

try {
  // ---------- relay + daemon ----------
  const relayState = path.join(HOME, "relay-state");
  const relay = startProc("npx", ["wrangler", "dev", "--port", String(RELAY_PORT), "--persist-to", relayState, "--var", "EMAIL_PROVIDER:log", "--var", "SESSION_SECRET:test-only-secret-0123456789abcdef0123456789"], { cwd: path.join(ROOT, "relay"), env });
  let relayLog = "";
  relay.stdout.on("data", (d) => (relayLog += d));
  relay.stderr.on("data", (d) => (relayLog += d));
  check(await waitFor(() => fetch(`${RELAY}/api/me`).then((r) => r.ok), 60000), "local relay is up");

  ra("run", "--name", "demo", "--detach", "--", "bash", "--norc", "--noprofile");
  const fx = makeClaudeFixture(path.join(HOME, "fx"));
  ra("projects", "add", fx.workspace);
  const PROXY_PORT = RELAY_PORT + 900;
  const proxy = zombieProxy(RELAY_PORT);
  await new Promise((r) => proxy.server.listen(PROXY_PORT, "127.0.0.1", r));
  const daemonEnv = { ...fx.env(env), RA_RELAY_CONNECT_URL: `http://localhost:${PROXY_PORT}`, RA_CLOUD_PING_MS: "1000", RA_CLOUD_HEARTBEAT_MS: "2000", RA_CLOUD_DEAD_MS: "6000" };
  const daemon = startProc("node", [path.join(ROOT, "dist/cli.js"), "serve"], { env: daemonEnv });
  daemon.stderr.on("data", (d) => process.stderr.write(`[daemon] ${d}`));
  await waitFor(() => fs.existsSync(path.join(HOME, "admin.sock")));

  // ---------- browser ----------
  const prof = fs.mkdtempSync(path.join(HOME, "chrome-")); // inside HOME: removed with it
  startProc(CHROME, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${prof}`, "--no-first-run", "about:blank"], {});
  const tabs = await waitFor(() => fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((r) => r.json()), 20000);
  const cdpWs = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => cdpWs.on("open", r));
  let id = 0;
  const pending = new Map();
  cdpWs.on("message", (d) => { const m = JSON.parse(d); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); cdpWs.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expr) => (await cdp("Runtime.evaluate", { expression: expr, userGesture: true, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const text = () => js("document.body.innerText");
  const click = (sel, contains) => js(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(sel)})]; const el = els.find(e => ${contains ? `e.textContent.includes(${JSON.stringify(contains)})` : "true"}); if (!el) return false; el.click(); return true; })()`);
  const go = async (url) => { await cdp("Page.navigate", { url }); await sleep(800); };
  await cdp("Runtime.enable"); await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp("WebAuthn.enable");
  await cdp("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });

  // ---------- 1. account ----------
  await go(RELAY);
  await click("button.chip-btn", "Create account");
  await waitFor(async () => (await text()).includes("Email me a code"));
  await js(`(() => { const set = (sel, v) => { const i = document.querySelector(sel); i.value = v; i.dispatchEvent(new Event('input')); }; set('input[placeholder="choose a username"]', 'tester'); set('input[type="email"]', 'tester@example.com'); })()`);
  await click("button.primary", "Email me a code");
  // The local relay runs with EMAIL_PROVIDER=log (relay/.dev.vars): read the code from its log.
  const signupCode = await waitFor(() => relayLog.match(/to=tester@example\.com [^\n]*\nYour code: (\d{6})/)?.[1]);
  await waitFor(async () => (await text()).includes("Code from your email"));
  await js(`(() => { const i = document.querySelector('input[autocomplete="one-time-code"]'); i.value = ${JSON.stringify(signupCode ?? "")}; })()`);
  await click("button.primary", "Verify code");
  check(await waitFor(async () => (await text()).includes("Laptops"), 20000), "sign up: email code + passkey");

  // ---------- 1b. Help: every ra command on the website ----------
  check(await click("a[href='#/help'] button", "Help"), "the laptops page has a Help button");
  check(await waitFor(async () => { const t = await text(); return t.includes("Pair another phone") && t.includes("ra uninstall") && t.includes("ra approve"); }), "Help shows how-tos and the laptop commands (same list as ra help)");
  await js(`(() => { const i = document.querySelector('input[type="search"]'); i.value = "kill switch"; i.dispatchEvent(new Event("input")); })()`);
  const visibleCmds = () => js(`[...document.querySelectorAll(".cmd-row:not(.hidden) code")].map((c) => c.textContent).join("|")`);
  check(await waitFor(async () => (await visibleCmds()) === "ra lock"), "searching Help narrows the commands");

  // ---------- 2. link the laptop (ra cloud login) ----------
  // New-user path: the setup wizard (throwaway HOME, so real shell files are untouched;
  // --no-service so the real launchd service is untouched).
  const login = startProc("node", [path.join(ROOT, "dist/cli.js"), "setup", "--yes", "--relay", RELAY, "--no-service"], { env: { ...env, HOME: fx.root }, cwd: HOME });
  let loginOut = "";
  login.stdout.on("data", (d) => (loginOut += d));
  login.stderr.on("data", (d) => (loginOut += d));
  const linkUrl = (await waitFor(() => loginOut.match(/(http\S+#\/link\?code=\S+)/)?.[1]));
  check(!!linkUrl, "ra setup (cloud) checks the relay and prints a link QR/URL");
  await go(linkUrl);
  await waitFor(async () => (await text()).includes("Link a laptop"));
  await click("button", "Link this laptop");
  check(await waitFor(() => loginOut.includes("Connected to the relay"), 30000), "approving the code links the laptop and setup confirms the relay connection");
  check(await waitFor(() => loginOut.includes("waiting for the phone to pair") || loginOut.includes("Pair"), 15000), "setup moves on to pairing the phone");
  check(fs.existsSync(path.join(fx.root, ".zshrc")) && fs.readFileSync(path.join(fx.root, ".zshrc"), "utf8").includes("ra shell-init"), "setup --yes installed the shell integration (in the throwaway HOME)");
  const cloudCfg = JSON.parse(fs.readFileSync(path.join(HOME, "cloud.json"), "utf8"));
  check((fs.statSync(path.join(HOME, "cloud.json")).mode & 0o777) === 0o600, "laptop credentials file is owner-only");

  // ---------- 3. attacks before pairing ----------
  const cookies = (await cdp("Network.getCookies", { urls: [RELAY] })).result.cookies;
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const rawClient = () => new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}/ws/client?m=${cloudCfg.machineId}`, { headers: { origin: RELAY, cookie } });
    const msgs = [];
    ws.on("message", (d) => msgs.push(String(d)));
    ws.on("open", () => resolve({ ws, msgs, closed: new Promise((r) => ws.on("close", (c) => r(c))) }));
    ws.on("unexpected-response", (_q, res) => resolve({ rejected: res.statusCode }));
  });
  const noCookie = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}/ws/client?m=${cloudCfg.machineId}`, { headers: { origin: RELAY } });
    ws.on("unexpected-response", (_q, res) => resolve(res.statusCode));
    ws.on("open", () => resolve("opened"));
  });
  check(noCookie === 401, "relay refuses connections to the laptop without an account session");
  const foreign = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}/ws/client?m=${cloudCfg.machineId}`, { headers: { origin: "https://evil.example", cookie } });
    ws.on("unexpected-response", (_q, res) => resolve(res.statusCode));
    ws.on("open", () => resolve("opened"));
  });
  check(foreign === 403, "relay refuses cross-site WebSocket connections");
  const badAgent = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${RELAY_PORT}/ws/agent?m=${cloudCfg.machineId}`, { headers: { authorization: "Bearer wrong" } });
    ws.on("unexpected-response", (_q, res) => resolve(res.statusCode));
    ws.on("open", () => resolve("opened"));
  });
  check(badAgent === 401, "relay refuses an impostor laptop with a wrong token");

  // Signed-in account but NOT a paired device (e.g. a stolen account session, or the relay itself).
  let atk = await rawClient();
  await waitFor(() => atk.msgs.includes("~online"));
  atk.ws.send(`H${JSON.stringify({ t: "hello", dev: "made-up-device", e: "x", n: "y" })}`);
  check((await atk.closed) === 4403 && atk.msgs.some((m) => m.includes("unpaired")), "account access alone can't open a session (unknown device refused)");
  atk = await rawClient();
  await waitFor(() => atk.msgs.includes("~online"));
  atk.ws.send(`P${JSON.stringify({ t: "pair", pid: "guess", dpub: "x", name: "evil", n: "y", mac: "z" })}`);
  check((await atk.closed) === 4403, "pairing without the QR secret is refused");

  // ---------- 4. pair the phone via QR ----------
  const pairOut = ra("pair", "Test Phone");
  const pairUrl = pairOut.match(/(http\S+#\/pair\?\S+)/)[1];
  check(pairUrl.split("#")[0] === `${RELAY}/`, "pairing secret and laptop key are only in the URL fragment (never sent to the relay)");
  // A tampered QR (wrong laptop key) must fail.
  const evilKey = (await import(path.join(ROOT, "dist/shared/e2e.js"))).exportPublic(
    (await (await import(path.join(ROOT, "dist/shared/e2e.js"))).generateStatic(true)).publicKey
  );
  const tampered = pairUrl.replace(/([?&]k=)[^&]+/, `$1${await evilKey}`);
  await go(tampered);
  await waitFor(async () => (await text()).includes("Pair with"));
  await click("button", "Pair with");
  check(await waitFor(async () => /failed verification|Pairing failed/i.test(await text())), "a QR with a swapped laptop key is detected");

  const pairUrl2 = ra("pair", "Test Phone").match(/(http\S+#\/pair\?\S+)/)[1];
  await go(pairUrl2);
  await waitFor(async () => (await text()).includes("Pair with"));
  await js(`(() => { const i = document.querySelector("main input"); i.value = "My Test Phone"; return true; })()`);
  await click("button", "Pair with");
  check(await waitFor(async () => (await js("location.hash")).startsWith(`#/m/${cloudCfg.machineId}`) && (await text()).includes("demo"), 20000), "QR pairing works and the session list arrives over the encrypted channel");
  check(!(await js("location.href")).includes("s="), "pairing secret removed from the URL afterwards");
  check(await waitFor(() => loginOut.includes("You're set up"), 15000), "setup notices the phone paired and finishes");
  check(ra("cloud", "devices").includes("My Test Phone"), "laptop lists the paired phone under the name chosen on the phone");
  check((await rawClient().then(async (c) => { await waitFor(() => c.msgs.includes("~online")); c.ws.send(`P${JSON.stringify({ t: "pair", pid: new URL(pairUrl2.replace("#/pair", "")).searchParams.get("p"), dpub: "x", name: "x", n: "x", mac: "x" })}`); return c.closed; })) === 4403, "a used pairing QR can't be reused");

  // ---------- 4b. agent hook -> "needs you" on the phone ----------
  execFileSync("node", [path.join(ROOT, "dist/cli.js"), "notify", "Claude needs permission to run pytest"], { env: { ...env, RA_SESSION: "demo" } });
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  check(await waitFor(async () => { const t = await text(); return t.includes("needs you") && t.includes("Claude needs permission to run pytest"); }), "ra notify (agent hook) shows 'needs you' with the message on the phone");

  // ---------- 5. terminal: view-only, step-up verified by the laptop, typing ----------
  await go(`${RELAY}/#/m/${cloudCfg.machineId}/s/demo`);
  check(await waitFor(async () => (await text()).includes("view only")), "terminal opens view-only");
  await click("button.primary.wide");
  check(await waitFor(async () => /control · \d+:\d\d/.test(await text()), 15000), "Take control: passkey check verified by the laptop grants control");
  await js(`(() => { const t = document.querySelector("textarea.composer"); t.value = "echo CLOUD_$((6*7))"; document.querySelector("button.send").click(); })()`);
  const pane = await waitFor(() => { const s = execFileSync("tmux", ["-L", SOCK, "capture-pane", "-p", "-t", "=demo:"], { encoding: "utf8" }); return s.includes("CLOUD_42") ? s : null; });
  check(!!pane, "command typed on the phone ran in the laptop session, through the relay");
  check(await waitFor(async () => (await js("document.querySelector('.xterm-rows')?.innerText ?? ''")).includes("CLOUD_42")), "output streamed back to the phone");
  const audit = fs.readFileSync(path.join(HOME, "audit.log"), "utf8");
  check(audit.includes('"via":"cloud"') && audit.includes("write-granted"), "laptop audit log records the cloud step-up");

  // ---------- 5b. Claude conversations from anywhere on the laptop ----------
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  check(await waitFor(async () => (await text()).includes("Fix flaky parser test"), 20000), "paired phone lists Claude conversations found on the laptop (incl. VS Code ones)");
  await go(`${RELAY}/#/m/${cloudCfg.machineId}/c/${CONV_ID}`);
  const convText = await waitFor(async () => { const t = await text(); return t.includes("pytest -x") ? t : null; });
  check(!!convText && convText.includes("Please fix the flaky parser test") && convText.includes("I'll run the tests first.") && convText.includes("1 failed"), "conversation view shows prompts, replies, tool calls and results");
  check(!!convText && !/HIDDEN_(THOUGHTS|REMINDER|SUBAGENT)/.test(convText), "thinking, system reminders and sub-agent noise are hidden");
  fx.append("LIVE_UPDATE_7");
  check(await waitFor(async () => (await text()).includes("LIVE_UPDATE_7")), "new messages appear live while following");
  await click("button.primary.wide", "Continue on phone");
  check(await waitFor(async () => (await js("location.hash")).includes("/s/claude-py-project")), "Continue on phone resumes it in an ra session and opens the terminal");
  // -J joins lines that wrapped on the narrow phone-sized window.
  const resumed = await waitFor(() => { const s = execFileSync("tmux", ["-L", SOCK, "capture-pane", "-p", "-J", "-t", "=claude-py-project:"], { encoding: "utf8" }); return s.includes("FAKE-CLAUDE") ? s : null; });
  check(!!resumed && resumed.includes(`--resume ${CONV_ID}`) && resumed.includes(fx.project), "laptop ran `claude --resume <id>` in the conversation's project folder");
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  check(await waitFor(async () => (await text()).includes("live in ra"), 20000), "the conversation is now marked live in ra");

  // ---------- 5c. end a session from the phone ----------
  await go(`${RELAY}/#/m/${cloudCfg.machineId}/s/claude-py-project`);
  check(await waitFor(async () => /control · \d+:\d\d/.test(await text())), "resumed session opens in control mode (grant still valid)");
  await js("window.confirm = () => true");
  await click("button", "End");
  check(await waitFor(async () => (await js("location.hash")) === `#/m/${cloudCfg.machineId}`), "End session returns to the laptop's list");
  check(await waitFor(() => !ra("ls").includes("claude-py-project")), "the session was stopped on the laptop");
  check(fs.readFileSync(path.join(HOME, "audit.log"), "utf8").includes('"event":"session-ended"'), "ending a session is audited");

  // ---------- 5d. start a new session from the phone ----------
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  await waitFor(async () => (await text()).includes("+ New"));
  await click("a.new-btn button");
  check(await waitFor(async () => { const t = await text(); return t.includes("Program") && t.includes("alpha") ? t : null; }, 20000), "New session form lists installed programs and the laptop's folders");
  check(!(await text()).includes("evil-link"), "form doesn't offer folders outside the allowed list");
  check(await js(`[...document.querySelectorAll("button")].find(b => b.textContent === "Start").disabled`), "nothing is pre-selected: Start is disabled until a folder is picked");
  await click(".pick", "alpha");
  await click(".chip-btn", "Plan");
  await js(`(() => { const t = document.querySelector("textarea.composer"); t.value = "PHONE_TASK write the tests"; })()`);
  await click("button.primary.wide", "Start");
  check(await waitFor(async () => (await js("location.hash")).includes("/s/claude-alpha"), 20000), "Start opens the new session's terminal");
  const newPane = await waitFor(() => { try { const s = execFileSync("tmux", ["-L", SOCK, "capture-pane", "-p", "-J", "-S", "-50", "-t", "=claude-alpha:"], { encoding: "utf8" }); return s.includes("ENV-PROMPT") ? s : null; } catch { return null; } });
  check(!!newPane && newPane.includes("ARG<plan>") && newPane.includes("ARG<PHONE_TASK write the tests>"), "laptop started Claude in plan mode with the first message, through the relay");
  check(await waitFor(async () => /control · \d+:\d\d/.test(await text())), "new session opens in control mode");

  // ---------- 5d2. type a folder path that isn't listed ----------
  await go(`${RELAY}/#/m/${cloudCfg.machineId}/new`);
  await waitFor(async () => (await text()).includes("Program"));
  await js(`(() => { const i = document.querySelector('input[placeholder^="Search"]'); i.value = "~/workspace/beta"; i.dispatchEvent(new Event("input")); })()`);
  check(await waitFor(async () => (await text()).includes("Use this folder")), "typing a path offers 'Use this folder'");
  await click(".pick.custom");
  check((await text()).includes("Will start in: ~/workspace/beta"), "the exact target folder is shown before starting");
  await click("button.primary.wide", "Start");
  check(await waitFor(async () => (await js("location.hash")).includes("/s/claude-beta"), 20000), "session starts from a typed path");
  const betaCwd = await waitFor(() => { try { return execFileSync("tmux", ["-L", SOCK, "display", "-p", "-t", "=claude-beta:", "#{pane_current_path}"], { encoding: "utf8" }).trim(); } catch { return null; } });
  check(betaCwd === fs.realpathSync(path.join(fx.workspace, "beta")), "…and runs in that folder (not a default one)");

  // ---------- 5e. relay connection silently dies (e.g. relay redeployed) ----------
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  await waitFor(async () => (await text()).includes("Live sessions"));
  proxy.silenceExisting();
  await go(`${RELAY}/#/`);
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  check(await waitFor(async () => (await text()).includes("claude-alpha"), 45000), "after a silently dead relay connection, the phone's page recovers by itself");
  check(fs.readFileSync(path.join(HOME, "audit.log"), "utf8").includes('"event":"cloud-reconnect"'), "the laptop detected the dead connection and reconnected");

  // ---------- 6. kill switch + revoke ----------
  ra("lock");
  check(await waitFor(async () => (await text()).includes("Locked from the laptop")), "ra lock cuts the phone off immediately");
  ra("unlock");
  const devId = ra("cloud", "devices").trim().split(/\s+/)[0];
  ra("cloud", "revoke", devId);
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  check(await waitFor(async () => (await text()).includes("doesn't recognise this device")), "after ra cloud revoke the phone is refused");

  // ---------- 7. pair again from the website: the laptop approves, codes must match ----------
  const raFails = (...a) => { try { ra(...a); return false; } catch { return true; } };
  check(await click("button", "Pair this device again"), "a removed pairing offers 'Pair this device again' (no ra pair needed)");
  check(await waitFor(async () => (await text()).includes("This device's name")), "…which opens the website pairing page");
  const askPair = async (name) => {
    await waitFor(async () => !(await js(`document.querySelector(".pair-code")`)) || null, 5000);
    await js(`(() => { const i = document.querySelector("main input"); i.value = ${JSON.stringify(name)}; return true; })()`);
    await click("button.primary", "Pair this device");
    return waitFor(async () => (await js(`document.querySelector(".pair-code")?.textContent ?? ""`)).replace(/\s/g, "") || null, 20000);
  };
  const code1 = await askPair("Denied Phone");
  check(/^\d{6}$/.test(code1 ?? ""), "the website shows a 6-digit code to compare");
  check((await text()).includes("ra approve"), "with no desktop window available it says to run ra approve on the laptop");
  check(raFails("approve", "000000") && !ra("cloud", "devices").includes("Denied Phone"), "approving with a code that doesn't match is refused");
  ra("deny");
  check(await waitFor(async () => (await text()).includes("denied on the laptop")), "ra deny refuses the request and the website says so");
  const code2 = await askPair("Website Phone");
  check(!!code2 && code2 !== code1, "a new request gets a new code");
  const shown = (() => { try { return ra("approve"); } catch (e) { return String(e.stdout ?? "") + String(e.stderr ?? ""); } })();
  check(shown.includes(`${code2.slice(0, 3)} ${code2.slice(3)}`) && shown.includes("Website Phone"), "ra approve shows the requesting device's name and the same code");
  ra("approve", code2);
  check(await waitFor(async () => (await text()).includes("Finish with fingerprint")), "after approval the website asks for one tap to create the passkey");
  await click("button", "Finish with fingerprint");
  check(await waitFor(async () => (await js("location.hash")) === `#/m/${cloudCfg.machineId}` && (await text()).includes("claude-alpha"), 25000), "after approval (and the fingerprint) the device is paired and sees the sessions");
  check(ra("cloud", "devices").includes("Website Phone"), "the laptop lists it under the name chosen on the website");
  check(fs.readFileSync(path.join(HOME, "audit.log"), "utf8").includes('"event":"pair-request-denied"'), "denied requests are audited");

  // ---------- 8. rename, re-link without duplicates, remove ----------
  const me = () => fetch(`${RELAY}/api/me`, { headers: { cookie } }).then((r) => r.json());
  await js(`window.prompt = () => "Work Laptop"`);
  await click("button", "Rename");
  check(await waitFor(async () => (await me()).machines?.[0]?.name === "Work Laptop"), "Rename on the website renames the laptop");
  const relogin = startProc("node", [path.join(ROOT, "dist/cli.js"), "cloud", "login", RELAY], { env, cwd: HOME });
  let reloginOut = "";
  relogin.stdout.on("data", (d) => (reloginOut += d));
  relogin.stderr.on("data", (d) => (reloginOut += d));
  const relinkUrl = await waitFor(() => reloginOut.match(/(http\S+#\/link\?code=\S+)/)?.[1]);
  await go(relinkUrl);
  check(await waitFor(async () => (await text()).includes("already on your account")), "linking the same laptop again says it reconnects the existing entry");
  check((await js(`document.querySelector("main input").value`)) === "Work Laptop", "…and keeps the name it was renamed to");
  await click("button", "Link this laptop");
  check(await waitFor(() => reloginOut.includes("daemon connected"), 30000), "re-link finishes and the daemon reconnects");
  const after = await me();
  check(after.machines?.length === 1 && after.machines[0].id === cloudCfg.machineId && after.machines[0].name === "Work Laptop", "re-linking doesn't add a second laptop with the same name");
  await go(`${RELAY}/#/m/${cloudCfg.machineId}`);
  check(await waitFor(async () => (await text()).includes("claude-alpha"), 25000), "the device paired before still works after the re-link (same laptop key)");
  await js("window.confirm = () => true");
  await click("button", "Remove from account");
  check(await waitFor(async () => (await me()).machines?.length === 0), "Remove from account removes a laptop from the list");
  check(await waitFor(async () => (await js("location.hash")) === "#/" && !(await text()).includes("Work Laptop")), "…and the website goes back to the (now empty) list");

  await sleep(2100);
  const audit2 = fs.readFileSync(path.join(HOME, "audit.log"), "utf8");
  check(audit2.includes("CLOUD_"), "remote input is in the laptop's audit log");
  check(!relayLog.includes("CLOUD_"), "the relay never logged the plaintext command");
  cdpWs.close();
} catch (e) {
  console.error(e);
  failures++;
} finally {
  for (const p of procs) try { p.kill(); } catch {}
  try { execFileSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore" }); } catch {}
  await sleep(500);
  fs.rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
