// Re-linking safety: same laptop keeps its key and phones; anything else backs up, then clears;
// setup never moves a laptop to another relay without asking. Uses fake relays (no wrangler).
// Run: npm run build:server && node test/link.mjs
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ra-link-"));
process.env.RA_HOME = HOME;
let failures = 0;
const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failures++; };

/** A fake relay: /api/me, and /api/link/redeem answering with the next queued machine. */
function fakeRelay() {
  const queue = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/me") return res.end(JSON.stringify({ user: null }));
      if (req.url === "/api/link/redeem") return res.end(JSON.stringify(queue.shift()));
      res.statusCode = 404;
      res.end("{}");
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, url: `http://localhost:${server.address().port}`, queue })));
}

const A = await fakeRelay();
const B = await fakeRelay();
try {
  const link = await import(path.join(ROOT, "dist/cloud/link.js"));
  const store = await import(path.join(ROOT, "dist/cloud/store.js"));
  const phone = { id: "p1", name: "Phone", dpub: "x", cred: { id: "c", publicKey: "k", counter: 0 }, createdAt: 1 };
  const backups = () => (fs.existsSync(path.join(HOME, "backups")) ? fs.readdirSync(path.join(HOME, "backups")) : []);

  A.queue.push({ machineId: "m1", token: "t1", name: "Mac" });
  const c1 = await link.redeemLinkCode(A.url, "AAAAA-AAAAA", "Mac");
  check(c1.machineId === "m1" && !link.lastBackup && backups().length === 0, "first link: nothing to back up");
  store.saveDevices([phone]);

  A.queue.push({ machineId: "m1", token: "t2", name: "Mac" });
  const c2 = await link.redeemLinkCode(A.url, "BBBBB-BBBBB", "Mac");
  check(c2.machineKey.publicB64 === c1.machineKey.publicB64 && store.loadDevices().length === 1, "re-linking the same laptop keeps its key and paired phones");
  check(!link.lastBackup && backups().length === 0, "…and needs no backup");

  A.queue.push({ machineId: "m2", token: "t3", name: "Mac" });
  const c3 = await link.redeemLinkCode(A.url, "CCCCC-CCCCC", "Mac");
  check(c3.machineKey.publicB64 !== c1.machineKey.publicB64 && store.loadDevices().length === 0, "a different entry (e.g. another account) gets a new key and its old pairings are cleared");
  const bk = link.lastBackup;
  check(!!bk && JSON.parse(fs.readFileSync(path.join(bk, "cloud.json"), "utf8")).machineId === "m1" && JSON.parse(fs.readFileSync(path.join(bk, "cloud-devices.json"), "utf8"))[0].name === "Phone", "…after backing up the old link and phones");
  check((fs.statSync(path.join(bk, "cloud.json")).mode & 0o777) === 0o600, "…owner-only");

  check(link.linkedElsewhere(B.url)?.relay === A.url && link.linkedElsewhere(A.url) === null, "detects a link to a different relay");
  store.saveDevices([phone]);
  // Async: the fake relays live in this process and must keep answering.
  const out = await new Promise((r) => {
    const p = execFile("node", [path.join(ROOT, "dist/cli.js"), "setup", "--relay", B.url, "--link-code", "DDDDD-DDDDD", "--no-service"], { env: { ...process.env, RA_HOME: HOME } }, (_e, so, se) => r(String(so) + String(se)));
    p.stdin.end();
  });
  if (!out.includes("Kept the existing link")) console.log(out.slice(-1500));
  check(out.includes("already linked to") && out.includes("Kept the existing link"), "setup with a command for another relay asks first, and without a yes it changes nothing");
  check(store.loadCloud().relay === A.url && store.loadCloud().machineId === "m2" && store.loadDevices().length === 1, "…the existing link and paired phones are untouched");

  B.queue.push({ machineId: "m9", token: "t9", name: "Mac" });
  const c4 = await link.redeemLinkCode(B.url, "EEEEE-EEEEE", "Mac");
  check(c4.relay === B.url && store.loadDevices().length === 0 && !!link.lastBackup && fs.existsSync(path.join(link.lastBackup, "cloud-devices.json")), "moving to another relay (once confirmed) backs up, then clears the old pairings");
} catch (e) {
  console.error(e);
  failures++;
} finally {
  A.server.close();
  B.server.close();
  fs.rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
