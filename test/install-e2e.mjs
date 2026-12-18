// The one-line installer, end to end, as a new user would do it — nothing preinstalled:
//   website sign-up → "Add a laptop" → run the command (macOS, throwaway HOME, PATH without
//   Homebrew/Node) → linked + connected → this browser pairs automatically → "You're set up";
//   the same command on Debian (Docker); a reused code; a tampered download; `ra update`.
// Needs: build/release/ra-darwin-arm64.tar.gz and ra-linux-arm64.tar.gz (scripts/build-bundle.sh),
// Google Chrome, Docker. Run: node test/install-e2e.mjs
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ROOT, makeChecker, sleep, startChrome, startRelay, waitFor } from "./harness.mjs";

const { check, failures, fail } = makeChecker();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ra-install-"));
const PORT = 19900 + Math.floor(Math.random() * 50);
const STATIC_PORT = PORT + 60;
const SOCK = `ra-install-${process.pid}`;
const REL = path.join(ROOT, "build/release");
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const procs = [];

/** A release folder: copies of the given bundles + SHA256SUMS. */
function makeRelease(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, src] of Object.entries(files)) fs.copyFileSync(src, path.join(dir, name));
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), Object.keys(files).map((n) => `${sha(path.join(dir, n))}  ${n}`).join("\n") + "\n");
}

function run(cmd, env, { input } = {}) {
  const p = spawn("sh", ["-c", cmd], { env, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  if (input !== undefined) p.stdin.end(input);
  return { p, out: () => out, done: new Promise((r) => p.on("close", (code) => r(code))) };
}

const cleanEnv = (home) => ({ HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/zsh", LANG: "en_US.UTF-8", RA_INSTALL_NO_SERVICE: "1", RA_TMUX_SOCKET: SOCK });
const killDaemon = (home) => { try { process.kill(Number(fs.readFileSync(path.join(home, ".remote-assistant/daemon.pid"), "utf8")), "SIGTERM"); } catch {} };

let relay, b, server;
const homes = [];
try {
  for (const f of ["ra-darwin-arm64.tar.gz", "ra-linux-arm64.tar.gz"]) if (!fs.existsSync(path.join(REL, f))) throw new Error(`missing ${f}: run scripts/build-bundle.sh`);
  // Release server (what GitHub Releases does in production).
  const www = path.join(TMP, "www");
  makeRelease(path.join(www, "v1"), { "ra-darwin-arm64.tar.gz": path.join(REL, "ra-darwin-arm64.tar.gz"), "ra-linux-arm64.tar.gz": path.join(REL, "ra-linux-arm64.tar.gz") });
  server = http.createServer((req, res) => {
    const f = path.join(www, path.normalize(decodeURIComponent(req.url.split("?")[0])).replace(/^(\.\.[/\\])+/, ""));
    if (!f.startsWith(www) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200); fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(STATIC_PORT, "0.0.0.0", r));

  relay = await startRelay(PORT, path.join(TMP, "relay"), process.env, { RA_RELEASE_BASE: `http://localhost:${STATIC_PORT}/v1` });
  check(relay.up, "relay up");
  const R = relay.url;

  // ---------- website: sign up, then "Add a laptop" ----------
  b = await startChrome(PORT + 120);
  await b.go(R);
  await b.click("button.chip-btn", "Create account");
  await waitFor(async () => (await b.text()).includes("Email me a code"));
  await b.fill('input[placeholder="choose a username"]', "newuser");
  await b.fill('input[type="email"]', "new@example.com");
  await b.click("button.primary", "Email me a code");
  const code = await waitFor(() => relay.lastCode("new@example.com"));
  await waitFor(async () => (await b.text()).includes("Code from your email"));
  await b.fill('input[autocomplete="one-time-code"]', code);
  await b.click("button.primary", "Verify code");
  await waitFor(async () => (await b.text()).includes("Laptops"), 20000);
  await b.click("a[href='#/add'] button");
  await waitFor(async () => (await b.text()).includes("Create install commands"));
  await b.fill('input[aria-label="Laptop name"]', "Studio Mac");
  await b.fill(`input[aria-label="This device's name"]`, "Test iPhone");
  await b.click("button.primary", "Create install commands");
  const cmd = await waitFor(async () => { const t = await b.js("document.querySelector('pre.cmd')?.textContent ?? ''"); return t.startsWith("curl") ? t : null; });
  const m = cmd?.match(/^curl -fsSL (http:\/\/localhost:\d+)\/install \| sh -s -- ([A-Z0-9]{5}-[A-Z0-9]{5}) ([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/);
  check(!!m, "website shows a one-line, personalised install command (with this browser's pairing token)");
  check((await b.text()).includes("single-use code · expires in"), "…single use, with a countdown");

  // ---------- macOS: run it with nothing preinstalled ----------
  const home1 = path.join(TMP, "mac-home"); fs.mkdirSync(home1); homes.push(home1);
  const inst = run(cmd, cleanEnv(home1));
  check(!!(await waitFor(() => inst.out().includes("verified sha256"), 60000)), "installer downloads and verifies the bundle (PATH has no Node or Homebrew)");
  check(!!(await waitFor(() => inst.out().includes("Linked to your account"), 60000)), "the pre-approved code links the laptop, no approval step");
  check(!!(await waitFor(() => inst.out().includes("Connected to the relay"), 60000)), "background daemon starts and connects");
  check(/tmux 3\.8a.*\(bundled\)/.test(inst.out()), "uses the bundled tmux");
  check(await waitFor(async () => /Studio Mac is linked/.test(await b.text()), 20000), "the website notices the new laptop on its own, with the name chosen there");
  check(await waitFor(async () => (await b.text()).includes("Finish with fingerprint"), 60000), "…and pairs this browser automatically (one tap for the passkey)");
  await b.click("button", "Finish with fingerprint");
  check(await waitFor(async () => (await b.text()).includes("is linked and this device is paired"), 30000), "the website confirms: linked and paired");
  check(!!(await waitFor(() => inst.out().includes("You're set up"), 30000)), "setup notices the automatic pairing and finishes");
  await inst.done;
  check(!/#\/pair\?/.test(inst.out()), "no QR code or `ra pair` step was needed");

  const ra = path.join(home1, ".local/bin/ra");
  check(fs.lstatSync(ra).isSymbolicLink() && fs.readFileSync(path.join(home1, ".zshrc"), "utf8").includes("remote-assistant PATH"), "`ra` is in ~/.local/bin and on PATH for new terminals");
  const status = JSON.parse(execFileSync(ra, ["status"], { env: cleanEnv(home1), encoding: "utf8" }));
  check(status.cloud?.connected === true, "`ra status` from the installed command: connected");
  execFileSync(ra, ["run", "--name", "from-install", "--detach", "--", "sh", "-c", "sleep 60"], { env: cleanEnv(home1), cwd: home1 });
  check(execFileSync(ra, ["devices"], { env: cleanEnv(home1), encoding: "utf8" }).includes("Test iPhone"), "the laptop lists the browser under the name chosen on the website");
  const machineId = JSON.parse(fs.readFileSync(path.join(home1, ".remote-assistant/cloud.json"), "utf8")).machineId;
  await b.go(`${R}/#/m/${machineId}`);
  check(await waitFor(async () => (await b.text()).includes("from-install"), 20000), "a session started with the installed `ra` shows on the phone");

  // ---------- the same code again: refused ----------
  const home2 = path.join(TMP, "reuse-home"); fs.mkdirSync(home2); homes.push(home2);
  const again = run(cmd, cleanEnv(home2));
  await again.done;
  check(/invalid, used or expired/.test(again.out()) && !fs.existsSync(path.join(home2, ".remote-assistant/cloud.json")), "a used install code is refused");

  // ---------- tampered download: refused before anything is installed ----------
  makeRelease(path.join(www, "bad"), { "ra-darwin-arm64.tar.gz": path.join(REL, "ra-darwin-arm64.tar.gz") });
  const sums = fs.readFileSync(path.join(www, "bad/SHA256SUMS"), "utf8");
  fs.appendFileSync(path.join(www, "bad/ra-darwin-arm64.tar.gz"), "tampered");
  fs.writeFileSync(path.join(www, "bad/SHA256SUMS"), sums);
  const home3 = path.join(TMP, "tamper-home"); fs.mkdirSync(home3); homes.push(home3);
  const bad = run(`curl -fsSL ${R}/install | sh -s --`, { ...cleanEnv(home3), RA_INSTALL_BASE: `http://localhost:${STATIC_PORT}/bad` });
  await bad.done;
  check(/checksum mismatch/.test(bad.out()) && !fs.existsSync(path.join(home3, ".remote-assistant/app/current")), "a tampered download is rejected and nothing is installed");

  // ---------- ra update ----------
  const stage = path.join(TMP, "v2stage");
  fs.mkdirSync(stage);
  execFileSync("tar", ["-xzf", path.join(REL, "ra-darwin-arm64.tar.gz"), "-C", stage]);
  fs.writeFileSync(path.join(stage, "ra/VERSION"), "0.1.1-test\n");
  execFileSync("tar", ["-czf", path.join(TMP, "ra-darwin-arm64.tar.gz"), "-C", stage, "ra"]);
  makeRelease(path.join(www, "v2"), { "ra-darwin-arm64.tar.gz": path.join(TMP, "ra-darwin-arm64.tar.gz") });
  const info = path.join(home1, ".remote-assistant/app/install.json");
  fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(fs.readFileSync(info, "utf8")), base: `http://localhost:${STATIC_PORT}/v2` }));
  const up = run(`${ra} update`, cleanEnv(home1));
  await up.done;
  check(/installed 0\.1\.1-test/.test(up.out()) && execFileSync(ra, ["version"], { env: cleanEnv(home1), encoding: "utf8" }).trim() === "0.1.1-test", "`ra update` verifies, installs and switches to the new version");
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  check(fs.existsSync(path.join(home1, `.remote-assistant/app/versions/${pkgVersion}`)), "…keeping the previous version for rollback");
  check(!!(await waitFor(() => { try { return JSON.parse(execFileSync(ra, ["status"], { env: cleanEnv(home1), encoding: "utf8" })).cloud?.connected; } catch { return false; } }, 20000)), "…and the daemon comes back on the new version");

  // ---------- Linux (Debian in Docker): the same one-liner ----------
  const linuxCmd = (await b.js(`fetch("/api/link/invite", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(r => r.json()).then(j => j.command)`));
  const fwd = path.join(TMP, "fwd"); fs.mkdirSync(fwd);
  execFileSync("tar", ["-xzf", path.join(REL, "ra-linux-arm64.tar.gz"), "-C", fwd]);
  // Inside the container, localhost:<port> forwards to this Mac (relay + release server).
  const forward = `/fwd/ra/node/bin/node -e 'const n=require("net");for(const p of [${PORT},${STATIC_PORT}])n.createServer(c=>{const u=n.connect(p,"host.docker.internal");c.pipe(u);u.pipe(c);c.on("error",()=>{});u.on("error",()=>{})}).listen(p,"127.0.0.1")' &`;
  const script = `set -e; apt-get update -qq >/dev/null && apt-get install -y -qq curl ca-certificates >/dev/null; ${forward} sleep 1;
    export SHELL=/bin/bash;
    (${linuxCmd} > /tmp/install.log 2>&1 &);
    for i in $(seq 1 120); do grep -q "phone to pair" /tmp/install.log && break; sleep 1; done; cat /tmp/install.log;
    echo "== STATUS"; /root/.local/bin/ra status; /root/.local/bin/ra run --name on-linux --detach -- sh -c "sleep 30"; /root/.local/bin/ra ls`;
  const lx = run(`docker run --rm --platform linux/arm64 -v ${fwd}:/fwd debian:bookworm-slim bash -c '${script.replace(/'/g, "'\\''")}'`, process.env);
  await lx.done;
  const lo = lx.out();
  check(/verified sha256/.test(lo) && /Linked to your account/.test(lo), "Linux: the same one-liner downloads, verifies and links");
  check(/Connected to the relay/.test(lo) && /"connected": true/.test(lo), "Linux: daemon connected (no systemd in the container: started in the background, with a note)");
  check(/no service manager|systemd/i.test(lo), "Linux: explains it won't restart after reboot without systemd");
  check(/on-linux/.test(lo), "Linux: sessions run with the bundled tmux");
  if (failures()) console.log("---- linux output ----\n" + lo.slice(-3000));
} catch (e) {
  console.error(e);
  fail();
} finally {
  for (const h of homes) killDaemon(h);
  for (const p of procs) try { p.kill(); } catch {}
  try { execFileSync(path.join(ROOT, "build/tmux-darwin-arm64/tmux"), ["-L", SOCK, "kill-server"], { stdio: "ignore" }); } catch {}
  await b?.close();
  relay?.proc.kill();
  server?.close();
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failures() ? `\n${failures()} FAILED` : "\nall passed");
process.exit(failures() ? 1 : 0);
