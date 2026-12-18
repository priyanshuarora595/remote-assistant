// Shared plumbing for browser tests: a local relay (wrangler dev, email in "log" mode) and headless
// Chrome driven over CDP with a virtual passkey authenticator.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeChecker() {
  let failures = 0;
  const check = (c, m) => {
    console.log(`${c ? "PASS" : "FAIL"}  ${m}`);
    if (!c) failures++;
  };
  return { check, failures: () => failures, fail: () => failures++ };
}

export async function waitFor(fn, ms = 15000, every = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(every);
  }
  return null;
}

/** Local relay on `port`, fresh state, email printed to its log. */
export async function startRelay(port, stateDir, env = process.env, vars = {}, extraArgs = []) {
  // Test-only secret and log-mode email: no dependency on a local relay/.dev.vars.
  const varArgs = Object.entries({ EMAIL_PROVIDER: "log", SESSION_SECRET: "test-only-secret-0123456789abcdef0123456789", ...vars }).flatMap(([k, v]) => ["--var", `${k}:${v}`]);
  const proc = spawn("npx", ["wrangler", "dev", "--port", String(port), "--persist-to", stateDir, ...varArgs, ...extraArgs], {
    cwd: path.join(ROOT, "relay"),
    env: { ...env, WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const url = `http://localhost:${port}`;
  const up = await waitFor(() => fetch(`${url}/api/me`).then((r) => r.ok), 60000);
  return {
    proc,
    url,
    up: !!up,
    log: () => log,
    /** Latest 6-digit code emailed to `email` (log mode). */
    lastCode: (email) => {
      const re = new RegExp(`to=${email.replace(/[.+]/g, "\\$&")} [^\\n]*\\n(?:Your (?:recovery )?code: )(\\d{6})`, "g");
      let m, last = null;
      while ((m = re.exec(log))) last = m[1];
      return last;
    },
    mails: (email) => log.split("[email] ").filter((x) => x.startsWith(`to=${email} `)),
  };
}

export async function startChrome(cdpPort) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "ra-chrome-"));
  const proc = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${prof}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  const tabs = await waitFor(() => fetch(`http://127.0.0.1:${cdpPort}/json`).then((r) => r.json()), 20000);
  const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => ws.on("open", r));
  let id = 0;
  const pending = new Map();
  ws.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.id && pending.has(m.id)) (pending.get(m.id)(m), pending.delete(m.id));
  });
  const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expr) => (await cdp("Runtime.evaluate", { expression: expr, userGesture: true, awaitPromise: true, returnByValue: true })).result?.result?.value;
  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp("WebAuthn.enable");
  const addAuthenticator = async () =>
    (await cdp("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })).result.authenticatorId;
  const browser = {
    proc,
    cdp,
    js,
    addAuthenticator,
    authenticator: await addAuthenticator(),
    text: () => js("document.body.innerText"),
    go: async (url) => (await cdp("Page.navigate", { url }), await sleep(800)),
    click: (sel, contains) =>
      js(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(sel)})]; const el = els.find(e => ${contains ? `e.textContent.includes(${JSON.stringify(contains)})` : "true"}); if (!el) return false; el.click(); return true; })()`),
    fill: (sel, value) =>
      js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input")); return true; })()`),
    cookies: async (url) => (await cdp("Network.getCookies", { urls: [url] })).result.cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    /** Stops Chrome and deletes its throwaway profile (once Chrome has exited). */
    close: async () => {
      ws.close();
      const exited = new Promise((r) => (proc.exitCode !== null ? r() : (proc.once("exit", r), setTimeout(r, 3000))));
      proc.kill();
      await exited;
      fs.rmSync(prof, { recursive: true, force: true });
    },
  };
  return browser;
}
