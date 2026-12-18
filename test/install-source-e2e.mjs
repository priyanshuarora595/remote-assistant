// The build-from-source fallback installer (/install-source), end to end:
//   - the website offers it next to the bundle command, with the same code;
//   - macOS with Node + tmux already present: reuses them, builds, links, pairs;
//   - a bare Debian (no Node, tmux or compilers): installs tmux + compilers with apt, Node from
//     the Node mirror (checksum-verified), builds node-pty, links, connects;
//   - a failing bundle install points at this fallback with the user's code.
// Uses local stand-ins for GitHub (source archive) and nodejs.org (Node mirror).
// Needs: Google Chrome, Docker, network for npm/apt, build/cache/node-v22.23.4-linux-arm64.tar.gz
// (left by scripts/build-bundle.sh linux-arm64). Run: node test/install-source-e2e.mjs
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ROOT, makeChecker, sleep, startChrome, startRelay, waitFor } from "./harness.mjs";

const { check, failures, fail } = makeChecker();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ra-srcinst-"));
const PORT = 19700 + Math.floor(Math.random() * 50);
const STATIC_PORT = PORT + 70;
const SOCK = `ra-srcinst-${process.pid}`;
const NODE_V = "22.23.4";
const procs = [];
const homes = [];

function run(cmd, env) {
  const p = spawn("sh", ["-c", cmd], { env, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(p);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return { p, out: () => out, done: new Promise((r) => p.on("close", r)) };
}
const killDaemon = (home) => { try { process.kill(Number(fs.readFileSync(path.join(home, ".remote-assistant/daemon.pid"), "utf8")), "SIGTERM"); } catch {} };

let relay, b, server;
try {
  const cache = path.join(ROOT, "build/cache");
  if (!fs.existsSync(path.join(cache, `node-v${NODE_V}-linux-arm64.tar.gz`))) throw new Error("missing Node cache: run scripts/build-bundle.sh linux-arm64 once");

  // Stand-ins: a "GitHub" source archive of this checkout, and a "nodejs.org" mirror.
  const www = path.join(TMP, "www");
  const srcTop = path.join(TMP, "srcstage", "remote-assistant-test");
  fs.mkdirSync(srcTop, { recursive: true });
  for (const f of ["package.json", "package-lock.json", "tsconfig.json", "README.md"]) fs.copyFileSync(path.join(ROOT, f), path.join(srcTop, f));
  for (const d of ["src", "scripts"]) fs.cpSync(path.join(ROOT, d), path.join(srcTop, d), { recursive: true });
  fs.mkdirSync(path.join(www, `node/v${NODE_V}`), { recursive: true });
  execFileSync("tar", ["--no-xattrs", "-czf", path.join(www, "src.tar.gz"), "-C", path.join(TMP, "srcstage"), "remote-assistant-test"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  fs.copyFileSync(path.join(cache, `node-v${NODE_V}-linux-arm64.tar.gz`), path.join(www, `node/v${NODE_V}/node-v${NODE_V}-linux-arm64.tar.gz`));
  fs.copyFileSync(path.join(cache, `SHASUMS256-${NODE_V}.txt`), path.join(www, `node/v${NODE_V}/SHASUMS256.txt`));
  server = http.createServer((req, res) => {
    const f = path.join(www, path.normalize(decodeURIComponent(req.url.split("?")[0])).replace(/^(\.\.[/\\])+/, ""));
    if (!f.startsWith(www) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200); fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(STATIC_PORT, "0.0.0.0", r));
  const SRC_URL = `http://localhost:${STATIC_PORT}/src.tar.gz`;
  const NODE_DIST = `http://localhost:${STATIC_PORT}/node`;

  relay = await startRelay(PORT, path.join(TMP, "relay"), process.env, { RA_RELEASE_BASE: `http://localhost:${STATIC_PORT}/no-release-here`, RA_RELEASE_REPO: "example/remote-assistant" });
  check(relay.up, "relay up");
  const R = relay.url;

  // ---------- website ----------
  b = await startChrome(PORT + 140);
  await b.go(R);
  await b.click("button.chip-btn", "Create account");
  await waitFor(async () => (await b.text()).includes("Email me a code"));
  await b.fill('input[placeholder="choose a username"]', "srcuser");
  await b.fill('input[type="email"]', "src@example.com");
  await b.click("button.primary", "Email me a code");
  const code = await waitFor(() => relay.lastCode("src@example.com"));
  await waitFor(async () => (await b.text()).includes("Code from your email"));
  await b.fill('input[autocomplete="one-time-code"]', code);
  await b.click("button.primary", "Verify code");
  await waitFor(async () => (await b.text()).includes("Laptops"), 20000);
  await b.click("a[href='#/add'] button");
  await waitFor(async () => (await b.text()).includes("Create install commands"));
  await b.click("button.primary", "Create install commands");
  await waitFor(async () => (await b.js("document.querySelector('pre.cmd')?.textContent ?? ''")).startsWith("curl"));
  const page = await b.text();
  check(page.includes("Quick install") && page.includes("Recommended") && page.includes("Install from source") && page.includes("If quick install doesn't work"), "the page shows two clearly labelled options");
  check(page.includes("Copy quick install command") && page.includes("Copy source install command"), "…each with its own copy button");
  const cmds = await b.js("[...document.querySelectorAll('pre.cmd')].map(p => p.textContent)");
  const [linkCode, pairToken] = cmds[0].split(" ").slice(-2);
  check(cmds.length === 2 && cmds[1] === `curl -fsSL ${R}/install-source | sh -s -- ${linkCode} ${pairToken}`, "website offers the source install as a fallback, same code and pairing token");

  // ---------- a failing bundle install suggests the fallback ----------
  const homeB = path.join(TMP, "bundle-fail"); fs.mkdirSync(homeB); homes.push(homeB);
  const bf = run(cmds[0], { HOME: homeB, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" });
  await bf.done;
  check(bf.out().includes("Install from source instead") && bf.out().includes(`/install-source | sh -s -- ${linkCode} ${pairToken}`), "when the bundle can't be downloaded, the installer prints the source command with the code and token");

  // ---------- macOS: Node + tmux already installed (a developer's laptop) ----------
  const home1 = path.join(TMP, "mac-home"); fs.mkdirSync(home1); homes.push(home1);
  const env1 = { HOME: home1, PATH: "/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/zsh", LANG: "en_US.UTF-8", RA_INSTALL_NO_SERVICE: "1", RA_TMUX_SOCKET: SOCK, RA_SOURCE_URL: SRC_URL };
  const inst = run(cmds[1], env1);
  check(!!(await waitFor(() => inst.out().includes("using Node v22"), 60000)), "macOS: reuses the laptop's Node 22");
  check(!!(await waitFor(() => inst.out().includes("Linked to your account"), 300000)), "macOS: builds from source and links with the same code");
  check(!!(await waitFor(() => inst.out().includes("Connected to the relay"), 60000)), "macOS: daemon connected");
  check(!/bundled/.test(inst.out()) && /tmux 3\./.test(inst.out()), "macOS: uses the laptop's own tmux");
  check(await waitFor(async () => (await b.text()).includes("Finish with fingerprint"), 60000), "macOS: the website pairs itself automatically (one tap)");
  await b.click("button", "Finish with fingerprint");
  check(!!(await waitFor(() => inst.out().includes("You're set up"), 30000)), "macOS: automatic pairing completes, setup finishes");
  await inst.done;
  const ra1 = path.join(home1, ".local/bin/ra");
  check(execFileSync(ra1, ["version"], { env: env1, encoding: "utf8" }).includes("(from source)"), "`ra version` reports a source install");
  check(JSON.parse(execFileSync(ra1, ["status"], { env: env1, encoding: "utf8" })).cloud?.connected === true, "`ra status`: connected");

  // ---------- bare Debian: nothing installed ----------
  const linuxCmd = await b.js(`fetch("/api/link/invite", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(r => r.json()).then(j => j.sourceCommand)`);
  const fwd = path.join(TMP, "fwd"); fs.mkdirSync(fwd);
  execFileSync("tar", ["-xzf", path.join(ROOT, `build/cache/node-v${NODE_V}-linux-arm64.tar.gz`), "-C", fwd]);
  const fwdNode = `/fwd/node-v${NODE_V}-linux-arm64/bin/node`;
  const forward = `${fwdNode} -e 'const n=require("net");for(const p of [${PORT},${STATIC_PORT}])n.createServer(c=>{const u=n.connect(p,"host.docker.internal");c.pipe(u);u.pipe(c);c.on("error",()=>{});u.on("error",()=>{})}).listen(p,"127.0.0.1")' &`;
  const script = `set -e; apt-get update -qq >/dev/null && apt-get install -y -qq curl ca-certificates >/dev/null;
    echo "== before: node=$(command -v node || echo none) tmux=$(command -v tmux || echo none) g++=$(command -v g++ || echo none)";
    ${forward} sleep 1;
    export SHELL=/bin/bash RA_SOURCE_URL=${SRC_URL} RA_NODE_DIST=${NODE_DIST};
    (${linuxCmd} > /tmp/install.log 2>&1 &);
    for i in $(seq 1 600); do grep -qE "phone to pair|install: " /tmp/install.log && break; sleep 1; done; cat /tmp/install.log;
    echo "== STATUS"; /root/.local/bin/ra status; /root/.local/bin/ra version; /root/.local/bin/ra run --name src-linux --detach -- sh -c "sleep 30"; /root/.local/bin/ra ls`;
  const lx = run(`docker run --rm --platform linux/arm64 -v ${fwd}:/fwd debian:bookworm-slim bash -c '${script.replace(/'/g, "'\\''")}'`, process.env);
  await lx.done;
  const lo = lx.out();
  check(/before: node=none tmux=none g\+\+=none/.test(lo), "Debian: starts with no Node, tmux or compilers");
  check(/installing tmux build-essential python3 \(apt/.test(lo), "Debian: installs tmux + compilers with apt");
  check(/downloading Node 22\.23\.4/.test(lo), "Debian: downloads Node (checksum-verified)");
  check(/Linked to your account/.test(lo) && /Connected to the relay/.test(lo) && /"connected": true/.test(lo), "Debian: builds node-pty, links and connects");
  check(/\(from source\)/.test(lo) && /src-linux/.test(lo), "Debian: `ra` works and sessions run");
  if (failures()) console.log("---- linux output ----\n" + lo.slice(-4000));
} catch (e) {
  console.error(e);
  fail();
} finally {
  for (const h of homes) killDaemon(h);
  for (const p of procs) try { p.kill(); } catch {}
  try { execFileSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore", env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH}` } }); } catch {}
  await b?.close();
  relay?.proc.kill();
  server?.close();
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failures() ? `\n${failures()} FAILED` : "\nall passed");
process.exit(failures() ? 1 : 0);
