// Laptop-side core: sessions, the daemon's admin socket, starting sessions (all the refusals),
// Claude conversation discovery/resume. No relay or browser needed (see cloud-e2e.mjs for those).
// Run: npm run build && node test/core.mjs
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { CONV_ID, makeClaudeFixture } from "./fixtures.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ra-core-"));
const SOCK = `ra-core-${process.pid}`;
const fx = makeClaudeFixture(path.join(HOME, "fx"));
// Everything below runs against a throwaway HOME, ra home, tmux server and fake Claude data.
const env = fx.env({ ...process.env, RA_HOME: path.join(HOME, "ra"), RA_TMUX_SOCKET: SOCK });
Object.assign(process.env, env);
const ra = (...a) => execFileSync("node", [path.join(ROOT, "dist/cli.js"), ...a], { env, encoding: "utf8", cwd: HOME });
const tmux = (...a) => execFileSync("tmux", ["-L", SOCK, ...a], { encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failures++; };
async function waitFor(fn, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await sleep(200); } return null; }
const pane = (name) => tmux("capture-pane", "-p", "-J", "-S", "-60", "-t", `=${name}:`);
const adminCall = (method, p, body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : undefined;
  const req = http.request({ socketPath: path.join(env.RA_HOME, "admin.sock"), method, path: p, headers: data ? { "content-type": "application/json" } : {} }, (res) => {
    let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(b || "{}") }));
  });
  req.on("error", reject); req.end(data);
});

let daemon;
try {
  // ---------- sessions + daemon ----------
  ra("run", "--name", "demo", "--detach", "--", "bash", "--norc", "--noprofile");
  check(ra("ls").includes("demo"), "ra run creates a listed session");
  daemon = spawn("node", [path.join(ROOT, "dist/cli.js"), "serve"], { env, stdio: "ignore" });
  check(!!(await waitFor(() => fs.existsSync(path.join(env.RA_HOME, "admin.sock")))), "daemon starts (no relay linked yet)");
  check((fs.statSync(path.join(env.RA_HOME, "admin.sock")).mode & 0o777) === 0o600, "admin socket is owner-only");
  check((fs.statSync(env.RA_HOME).mode & 0o777) === 0o700, "ra home folder is owner-only");
  const st = (await adminCall("GET", "/status")).json;
  check(st.locked === false && st.cloud === null, "status: unlocked, not linked");
  check((await adminCall("POST", "/cloud/pair", { name: "x" })).status === 409, "pairing refused until the laptop is linked to a relay");
  execFileSync("node", [path.join(ROOT, "dist/cli.js"), "notify", "needs permission"], { env: { ...env, RA_SESSION: "demo" } });
  check(true, "ra notify inside a session runs (and never fails a hook)");
  execFileSync("node", [path.join(ROOT, "dist/cli.js"), "notify", "x"], { env }); // outside a session: silently ignored
  ra("lock");
  check(fs.existsSync(path.join(env.RA_HOME, "LOCKED")) && (await adminCall("GET", "/status")).json.locked, "ra lock engages the kill switch");
  ra("unlock");
  check(!(await adminCall("GET", "/status")).json.locked, "ra unlock releases it");

  // ---------- starting sessions (laptop-side rules) ----------
  ra("projects", "add", fx.workspace);
  const { loadConfig, saveConfig } = await import(path.join(ROOT, "dist/config.js"));
  const launch = await import(path.join(ROOT, "dist/launch.js"));
  const { listWithStatus } = await import(path.join(ROOT, "dist/server/sessions.js"));
  const cfg = () => loadConfig();
  const opts = launch.launchOptions(cfg());
  const alpha = fs.realpathSync(path.join(fx.workspace, "alpha"));
  check(opts.agents.find((a) => a.id === "claude")?.installed && opts.agents.find((a) => a.id === "claude").modes.map((m) => m.id).join() === "default,plan,acceptEdits", "options: agents found via the login shell, Claude's allowed modes");
  check(opts.projects.some((p) => p.path === alpha) && opts.projects.some((p) => p.name === "beta"), "folders come from the configured root");
  check(!opts.projects.some((p) => p.name === "evil-link"), "symlinks pointing outside a root aren't offered");
  // Shell integration installed => claude/codex/gemini are shell functions; detection must still find the programs.
  fs.writeFileSync(path.join(fx.root, ".zshrc"), `eval "$(node ${path.join(ROOT, "dist/cli.js")} shell-init)"\n`);
  const detected = execFileSync("node", ["-e", `import(${JSON.stringify(path.join(ROOT, "dist/launch.js"))}).then((l) => console.log(JSON.stringify(l.detectAgents())))`], { env, encoding: "utf8" });
  check(JSON.parse(detected).claude === path.join(fx.bin, "claude"), "agents are still detected when ra's shell integration wraps them in functions");
  fs.rmSync(path.join(fx.root, ".zshrc"));

  const evil = `fix it $(touch ${HOME}/PWNED) \`touch ${HOME}/PWNED2\` "quoted" 'single' ; rm -rf nothing\nsecond line`;
  const s1 = launch.startSession(cfg(), { agent: "claude", project: alpha, mode: "plan", prompt: evil, name: "phone-start" });
  check(s1.session === "phone-start", "start Claude in plan mode with a first message");
  const p1 = await waitFor(() => { const s = pane("phone-start"); return s.includes("ENV-PROMPT") ? s : null; });
  check(!!p1 && p1.includes("ARG<--permission-mode>") && p1.includes("ARG<plan>") && p1.includes(`in ${alpha}`), "agent gets the mode flags and runs in the chosen folder");
  check(!!p1 && p1.includes("ARG<fix it $(touch") && p1.includes("'single' ; rm -rf nothing"), "first message arrives verbatim as one argument");
  check(!fs.existsSync(path.join(HOME, "PWNED")) && !fs.existsSync(path.join(HOME, "PWNED2")), "shell syntax in the first message is never executed");
  check(!!p1 && p1.includes("ENV-PROMPT<unset>"), "first message isn't left in the agent's environment");

  const refuse = (req, why, re) => {
    try { launch.startSession(cfg(), req); check(false, why); } catch (e) { check(e instanceof launch.LaunchError && (!re || re.test(e.message)), why); }
  };
  refuse({ agent: "claude", project: alpha, mode: "bypassPermissions" }, "skip-permissions mode refused");
  refuse({ agent: "claude", project: alpha, mode: "dontAsk" }, "dontAsk mode refused");
  refuse({ agent: "bash", project: alpha }, "plain shell refused");
  refuse({ agent: "__proto__", project: alpha }, "prototype tricks refused");
  refuse({ agent: "claude", project: "/etc" }, "folder outside the roots refused", /ra projects add/);
  refuse({ agent: "claude", project: path.join(fx.workspace, "evil-link") }, "symlink escape refused");
  refuse({ agent: "claude", project: path.join(alpha, "..", "..", "..") }, "../ escape refused");
  refuse({ agent: "claude", project: fx.root }, "home folder (too broad) refused");
  refuse({ agent: "claude", project: "relative/path" }, "relative path refused");
  refuse({ agent: "claude", project: "~/workspace/nope" }, "missing folder refused", /No such folder/);
  fs.mkdirSync(path.join(alpha, "packages", "api"), { recursive: true });
  check(launch.startSession(cfg(), { agent: "codex", project: path.join(alpha, "packages", "api"), name: "deep" }).session === "deep", "typed folder deep inside a root allowed");
  launch.startSession(cfg(), { agent: "codex", project: "~/workspace/beta", name: "tilde" });
  await sleep(500);
  check(tmux("display", "-p", "-t", "=tilde:", "#{pane_current_path}").trim() === fs.realpathSync(path.join(fx.workspace, "beta")), "~/ path expanded, session runs in that folder");

  launch.startSession(cfg(), { agent: "gemini", project: alpha, name: "broken" });
  const exited = await waitFor(() => listWithStatus([]).find((s) => s.name === "broken" && s.status === "exited"));
  check(!!exited && exited.preview.includes("FAKE LOGIN ERROR"), "a failing agent's session stays, status exited, error visible");
  saveConfig({ ...cfg(), maxSessions: listWithStatus([]).filter((s) => s.status !== "exited").length });
  refuse({ agent: "codex", project: alpha }, "session limit enforced", /sessions running/);
  saveConfig({ ...cfg(), maxSessions: 10 });

  // ---------- Claude conversations ----------
  const conv = await import(path.join(ROOT, "dist/conversations.js"));
  const list = conv.listConversations();
  const c = list.find((x) => x.id === CONV_ID);
  check(!!c && c.title === "Fix flaky parser test" && c.source === "vscode" && c.project === "py-project", "conversation discovered with title, source and project");
  const chunk = conv.readConversation(CONV_ID);
  const texts = chunk.entries.map((e) => e.text).join("\n");
  check(texts.includes("Please fix the flaky parser test") && texts.includes("pytest -x") && texts.includes("1 failed"), "reads prompts, tool calls and results");
  check(!/HIDDEN_(THOUGHTS|REMINDER|SUBAGENT)/.test(texts), "hides thinking, system reminders and sub-agents");
  check(conv.readConversation(CONV_ID, chunk.offset).entries.length === 0, "incremental read: nothing new");
  fx.append("LIVE_UPDATE_7");
  check(conv.readConversation(CONV_ID, chunk.offset).entries.some((e) => e.text === "LIVE_UPDATE_7"), "incremental read: only the new message");
  check(conv.readConversation("../../etc/passwd") === null, "conversation ids are validated (no path tricks)");
  const r = conv.resumeConversation(CONV_ID);
  const rp = await waitFor(() => { const s = pane(r.session); return s.includes("FAKE-CLAUDE") ? s : null; });
  check(!!rp && rp.includes(`--resume ${CONV_ID}`) && rp.includes(fx.project), "resume runs `claude --resume <id>` in the conversation's folder");
  check(conv.resumeConversation(CONV_ID).session === r.session, "resuming again reuses the running session");

  const audit = fs.readFileSync(path.join(env.RA_HOME, "audit.log"), "utf8");
  check(audit.includes('"event":"lock"') && audit.includes('"event":"unlock"'), "lock/unlock audited");
  check((fs.statSync(path.join(env.RA_HOME, "audit.log")).mode & 0o777) === 0o600, "audit log is owner-only");
} catch (e) {
  console.error(e);
  failures++;
} finally {
  daemon?.kill();
  try { execFileSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore" }); } catch {}
  fs.rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
