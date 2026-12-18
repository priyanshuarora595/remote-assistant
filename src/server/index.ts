/**
 * The ra daemon. It opens no network ports:
 *   - an admin API on a Unix socket (owner-only), used by the `ra` CLI and agent hooks;
 *   - one OUTBOUND, end-to-end encrypted connection to the cloud relay (see ../cloud/connector.ts).
 */
import fs from "node:fs";
import net from "node:net";
import Fastify from "fastify";
import { loadConfig, paths, ensureHome } from "../config.js";
import { ensureTmuxConf, sessionExists } from "../tmux.js";
import { CloudConnector } from "../cloud/connector.js";
import { loadDevices } from "../cloud/store.js";
import { audit } from "./audit.js";
import { attention } from "./sessions.js";

const isLocked = () => fs.existsSync(paths.lockFile);

export async function startServer() {
  ensureHome();
  ensureTmuxConf();
  await assertNotAlreadyRunning();
  const cfg = loadConfig();
  const patterns = cfg.waitingPatterns.map((p) => new RegExp(p, "i"));

  const cloud = { current: CloudConnector.fromDisk(cfg, patterns) };
  const reloadCloud = async () => {
    cloud.current?.stop();
    cloud.current = CloudConnector.fromDisk(loadConfig(), patterns);
    await cloud.current?.start();
  };
  await cloud.current?.start();

  // ---- admin API (Unix socket, owner-only; never reachable from the network) ----
  const admin = Fastify({ logger: false, bodyLimit: 64 * 1024 });

  admin.post("/lock", async () => {
    fs.writeFileSync(paths.lockFile, new Date().toISOString() + "\n", { mode: 0o600 });
    cloud.current?.closeAll(4423);
    audit("lock");
    return { locked: true };
  });
  admin.post("/unlock", async () => {
    try { fs.unlinkSync(paths.lockFile); } catch {}
    audit("unlock");
    return { locked: false };
  });
  admin.post<{ Body: { session?: string; message?: string } }>("/notify", async (req) => {
    const s = req.body?.session;
    if (!s || !sessionExists(s)) return { ok: false };
    attention.set(s, { message: String(req.body?.message ?? "needs attention").slice(0, 300), at: Date.now() });
    return { ok: true };
  });

  admin.post("/cloud/reload", async () => (await reloadCloud(), { ok: true, cloud: cloud.current?.status() ?? null }));
  admin.post<{ Body: { name?: string; pid?: string; secret?: string } }>("/cloud/pair", async (req, reply) => {
    if (!cloud.current) return reply.code(409).send({ error: "not linked to a relay (run: ra setup)" });
    if (isLocked()) return reply.code(423).send({ error: "locked (run: ra unlock)" });
    const given = req.body?.pid && req.body?.secret ? { pid: req.body.pid, secret: req.body.secret } : undefined;
    try {
      return cloud.current.createPairing(req.body?.name || "phone", given);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  admin.get("/cloud/requests", async () => cloud.current?.pendingRequests() ?? []);
  admin.post<{ Params: { id: string; action: string } }>("/cloud/requests/:id/:action", async (req, reply) => {
    if (!cloud.current) return reply.code(409).send({ error: "not linked to a relay" });
    const { id, action } = req.params;
    const ok = action === "approve" ? await cloud.current.approveRequest(id) : action === "deny" ? cloud.current.denyRequest(id) : false;
    return ok ? { ok: true } : reply.code(404).send({ error: "no such pending request (it may have expired)" });
  });
  admin.get("/cloud/devices", async () => loadDevices().map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt })));
  admin.delete<{ Params: { id: string } }>("/cloud/devices/:id", async (req, reply) => {
    const d = cloud.current?.revokeDevice(req.params.id);
    if (!d) return reply.code(404).send({ error: "no such device" });
    return { removed: d.name };
  });
  admin.get("/status", async () => ({ locked: isLocked(), cloud: cloud.current?.status() ?? null }));

  try { fs.unlinkSync(paths.adminSocket); } catch {}
  const oldUmask = process.umask(0o177);
  try {
    await admin.listen({ path: paths.adminSocket });
  } finally {
    process.umask(oldUmask);
  }
  fs.chmodSync(paths.adminSocket, 0o600);
  fs.writeFileSync(paths.pidFile, String(process.pid), { mode: 0o600 });

  console.log(`remote-assistant daemon running${isLocked() ? "   [LOCKED — run: ra unlock]" : ""}`);
  console.log(cloud.current ? `cloud relay: ${cloud.current.status().relay}` : "not linked to a relay yet (run: ra setup)");
  audit("daemon-start", { relay: cloud.current?.status().relay ?? null });

  const shutdown = () => {
    cloud.current?.stop();
    try { fs.unlinkSync(paths.adminSocket); } catch {}
    try { fs.unlinkSync(paths.pidFile); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function assertNotAlreadyRunning(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(paths.adminSocket)) return resolve();
    const c = net.connect(paths.adminSocket);
    c.on("connect", () => {
      c.destroy();
      reject(new Error("daemon already running (admin socket is live)"));
    });
    c.on("error", () => resolve()); // stale socket
  });
}
