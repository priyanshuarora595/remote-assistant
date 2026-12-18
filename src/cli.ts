#!/usr/bin/env node
import qrcode from "qrcode-terminal";
import { loadConfig, saveConfig, paths } from "./config.js";
import { attachInteractive, createSession, killSession, listSessions, sessionExists } from "./tmux.js";
import { loadCloud, removeCloud } from "./cloud/store.js";
import { checkRelay, defaultMachineName, lastBackup, linkLaptop } from "./cloud/link.js";
import { admin, installService, restartService, uninstallService } from "./system.js";

const HELP = `ra — remote-assistant: run terminal programs in sessions you can control from your phone

Get started
  ra setup [--relay URL] [--yes] [--no-service]   Guided setup: relay, link, service, folders, phone
  ra doctor                    Check that everything is working
  ra teardown [--purge]        Undo ra setup
  ra update                    Update to the latest release (one-line installs)
  ra version                   Show the installed version

Run programs
  ra <command> [args...]       Run any command in a new session and attach (e.g. ra claude, ra codex)
  ra run [--name N] [--detach] -- <command> [args...]
  ra ls                        List sessions
  ra attach [name]             Attach this terminal to a session (detach: Ctrl-b d)
  ra kill <name>               End a session

Phones & security
  ra pair [device-name]        Show a QR to pair a phone with this laptop (10 min, single use)
  ra approve / ra deny         Answer a pairing request made from the website (if no window popped up)
  ra devices                   Phones paired with this laptop
  ra revoke <id>               Unpair a phone and disconnect it now
  ra lock / ra unlock          Kill switch: disconnect all phones and refuse them until unlocked
  ra status                    Daemon and relay status

Relay link
  ra cloud login <relay-url>   Link this laptop to your account on a relay (ra setup does this)
  ra cloud status              Relay connection and connected phones
  ra cloud logout              Unlink this laptop and forget paired phones

Starting sessions from the phone
  ra projects                  Folders the phone can start sessions in
  ra projects add <folder>     Allow sub-folders of <folder> (e.g. ~/code)
  ra projects remove <folder>  Stop allowing them

Daemon
  ra serve                     Run the daemon in the foreground
  ra service install|uninstall|restart   Run the daemon at login (launchd on macOS, systemd on Linux)

Integrations
  ra notify [message|json]     Mark the current session as needing attention (for agent hooks)
  ra shell-init                Print shell functions that make claude/codex/gemini auto-run in ra
`;

function die(msg: string): never {
  console.error(`ra: ${msg}`);
  process.exit(1);
}

const ago = (t?: number) => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

function runCommand(argv: string[]) {
  let name: string | undefined;
  let detach = false;
  let i = 0;
  for (; i < argv.length; i++) {
    if (argv[i] === "--name") name = argv[++i];
    else if (argv[i] === "--detach" || argv[i] === "-d") detach = true;
    else if (argv[i] === "--") { i++; break; }
    else break;
  }
  const command = argv.slice(i);
  if (!command.length) die("nothing to run. Example: ra run -- claude");
  const s = createSession({
    name,
    cwd: process.cwd(),
    command,
    cols: process.stdout.columns,
    rows: process.stdout.rows,
  });
  if (detach || !process.stdout.isTTY) {
    console.log(`started session "${s}" (attach: ra attach ${s})`);
    return;
  }
  process.exit(attachInteractive(s));
}

async function readStdin(ms: number): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    let buf = "";
    const done = () => resolve(buf);
    setTimeout(done, ms).unref();
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

/** Turns hook payloads from different agents into one short human message. */
function summarize(raw: string): string {
  const text = raw.trim();
  if (!text) return "needs attention";
  try {
    const j = JSON.parse(text);
    if (j.hook_event_name === "Stop" || j.type === "agent-turn-complete" || j.hook_event_name === "AfterAgent")
      return "finished — waiting for you";
    return String(j.message ?? j.title ?? j.type ?? j.hook_event_name ?? "needs attention");
  } catch {
    return text;
  }
}

function service(action?: string) {
  if (action === "install") console.log(`installed and started\nlogs: ${installService()}`);
  else if (action === "uninstall") (uninstallService(), console.log("daemon service removed"));
  else if (action === "restart") (restartService(), console.log("daemon restarted"));
  else die("usage: ra service install|uninstall|restart");
}

async function cloud(sub: string | undefined, rest: string[]) {
  switch (sub) {
    case "login": {
      const existing = loadCloud();
      const relayArg = rest.find((a) => /^https?:\/\//.test(a)) ?? existing?.relay;
      if (!relayArg) die("usage: ra cloud login <relay-url>   e.g. https://ra-relay.you.workers.dev");
      const relay = await checkRelay(relayArg);
      if (existing && existing.relay !== relay) {
        console.log(`This laptop is linked to ${existing.relay} as "${existing.machineName}". Linking it to ${relay} disconnects it from there,\nand phones paired with it will need to pair again (the old link is backed up first).`);
        if (!process.stdin.isTTY) die("not a terminal: run ra cloud logout first if you really want to switch relays");
        const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
        const a = (await rl.question(`Move this laptop to ${relay}? [y/N] `)).trim().toLowerCase();
        rl.close();
        if (!a.startsWith("y")) return console.log("kept the existing link; nothing changed");
      }
      const nameIdx = rest.indexOf("--name");
      const name = nameIdx >= 0 ? rest[nameIdx + 1] : defaultMachineName();
      const linked = await linkLaptop(relay, name, (url, code, mins) => {
        console.log(`\nLink this laptop to your account. On your phone or any browser, open:\n`);
        qrcode.generate(url, { small: true });
        console.log(`  ${url}\n  code: ${code}  (expires in ${mins} min)\n\nWaiting for approval…`);
      });
      if (!linked) die("the link code expired — run ra cloud login again");
      console.log(`✓ linked as "${linked.machineName}"`);
      if (lastBackup) console.log(`  previous link and paired phones backed up to ${lastBackup}`);
      try {
        await admin("POST", "/cloud/reload");
        console.log("✓ daemon connected to the relay\n\nNext: on your phone, open the website, tap this laptop → Pair this device\n(or run  ra pair  here and scan the QR code). Phones already paired with this laptop keep working.");
      } catch {
        console.log("Start the daemon to connect: ra service install   (or: ra serve)\nThen pair your phone: ra pair");
      }
      return;
    }
    case "status": {
      const c = loadCloud();
      if (!c) return console.log("not linked (ra cloud login <relay-url>)");
      const st = await admin("GET", "/status").catch(() => null);
      return console.log(JSON.stringify({ relay: c.relay, machine: c.machineName, daemon: st ? st.cloud : "not running" }, null, 2));
    }
    case "devices": {
      const ds = await admin<any[]>("GET", "/cloud/devices");
      if (!ds.length) return console.log("no phones paired (pair one from the website: open this laptop → Pair this device, or run ra pair)");
      for (const d of ds) console.log(`${d.id.slice(0, 10)}  ${d.name.padEnd(20)} paired ${ago(d.createdAt)}, last used ${ago(d.lastUsedAt)}`);
      return;
    }
    case "revoke":
      if (!rest[0]) die("usage: ra revoke <device-id>   (ids: ra devices)");
      return console.log(await admin("DELETE", `/cloud/devices/${encodeURIComponent(rest[0])}`));
    case "logout":
      removeCloud();
      await admin("POST", "/cloud/reload").catch(() => {});
      return console.log("unlinked; paired phones forgotten. (Remove the laptop from your account on the website too.)");
    default:
      die("usage: ra cloud login|status|logout   (phones: ra pair, ra devices, ra revoke)");
  }
}

async function main() {
  const [cmd = "ls", ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);

    case "setup":
      return (await import("./setup.js")).setup(rest);

    case "doctor":
      return (await import("./setup.js")).doctor();

    case "teardown":
      return (await import("./setup.js")).teardown(rest);

    case "serve": {
      const { startServer } = await import("./server/index.js");
      return startServer();
    }

    case "service":
      return service(rest[0]);

    case "update":
      return (await import("./update.js")).update();

    case "version":
    case "--version":
    case "-v":
      return console.log((await import("./update.js")).currentVersion());

    case "cloud":
      return cloud(rest[0], rest.slice(1));

    case "projects": {
      const { listProjects, tilde, expandHome } = await import("./projects.js");
      const { claudeProjectDirs } = await import("./conversations.js");
      const fs = await import("node:fs");
      const os = await import("node:os");
      const cfg = loadConfig();
      const [sub, arg] = rest;
      if (sub === "add" || sub === "remove") {
        if (!arg) die(`usage: ra projects ${sub} <folder>`);
        let real: string;
        try {
          real = fs.realpathSync(expandHome(arg));
        } catch {
          return die(`no such folder: ${arg}`);
        }
        if (sub === "add") {
          if (real === fs.realpathSync(os.homedir()) || real === "/") die("too broad: pick the folder that holds your projects, e.g. ~/code");
          cfg.projectRoots = [...new Set([...cfg.projectRoots.map(expandHome).map((p) => { try { return fs.realpathSync(p); } catch { return p; } }), real])];
        } else {
          cfg.projectRoots = cfg.projectRoots.filter((p) => { try { return fs.realpathSync(expandHome(p)) !== real; } catch { return true; } });
        }
        saveConfig(cfg);
        console.log(`${sub === "add" ? "added" : "removed"} ${tilde(real)}`);
      }
      const roots = loadConfig().projectRoots;
      const list = listProjects(loadConfig(), claudeProjectDirs());
      console.log(`Project roots: ${roots.length ? roots.map(tilde).join(", ") : "(none — add one: ra projects add ~/code)"}`);
      console.log(`The phone can start sessions in ${list.length} folder(s)${list.length ? ":" : "."}`);
      for (const p of list.slice(0, 25)) console.log(`  ${p.recent ? "•" : " "} ${p.label}`);
      if (list.length > 25) console.log(`  … and ${list.length - 25} more`);
      if (list.some((p) => p.recent)) console.log("  (• = used recently with Claude Code or ra)");
      return;
    }

    case "pair": {
      const r = await admin<{ url: string }>("POST", "/cloud/pair", { name: rest.join(" ") || "phone" });
      console.log("Scan with your phone (single use, expires in 10 minutes):\n");
      qrcode.generate(r.url, { small: true });
      console.log(`\n${r.url}\n\nThe part after '#' contains a one-time secret and this laptop's key — it never reaches the relay.`);
      return;
    }

    case "run":
      return runCommand(rest);

    case "ls":
    case "list": {
      const ss = listSessions();
      if (!ss.length) return console.log("no sessions. Start one: ra claude   (or: ra run -- <any command>)");
      const rows = ss.map((s) => [s.name, s.agent, s.cwd.replace(process.env.HOME ?? "", "~"), ago(s.activityAt), s.attachedClients ? `${s.attachedClients} attached` : ""]);
      const w = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
      for (const r of rows) console.log(r.map((v, c) => v.padEnd(w[c])).join("  "));
      return;
    }

    case "attach":
    case "a": {
      let name = rest[0];
      if (!name) {
        const ss = listSessions();
        if (ss.length !== 1) die(ss.length ? "several sessions; name one (see: ra ls)" : "no sessions");
        name = ss[0].name;
      }
      if (!sessionExists(name)) die(`no session "${name}"`);
      process.exit(attachInteractive(name));
    }

    case "kill":
      if (!rest[0]) die("usage: ra kill <name>");
      killSession(rest[0]);
      return console.log(`killed ${rest[0]}`);

    case "approve":
    case "deny": {
      const pending = await admin<{ id: string; name: string; code: string; ageSeconds: number }[]>("GET", "/cloud/requests");
      if (!pending.length) return console.log("no pairing requests waiting (start one on the website: open the laptop → Pair this device)");
      const r = pending[0];
      const code = `${r.code.slice(0, 3)} ${r.code.slice(3)}`;
      if (cmd === "approve") {
        console.log(`"${r.name}" wants to pair with this laptop. Code on that device: ${code}`);
        if (process.stdin.isTTY) {
          const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
          const a = (await rl.question("Does the code match, and is it your device? [y/N] ")).trim().toLowerCase();
          rl.close();
          if (!a.startsWith("y")) {
            await admin("POST", `/cloud/requests/${r.id}/deny`);
            return console.log("denied");
          }
        } else if (rest[0]?.replace(/\s/g, "") !== r.code) die("not a terminal: confirm by typing the 6-digit code the device shows: ra approve <code>");
        await admin("POST", `/cloud/requests/${r.id}/approve`);
        return console.log(`approved: finish on "${r.name}" (it asks for your fingerprint)`);
      }
      await admin("POST", `/cloud/requests/${r.id}/deny`);
      return console.log(`denied "${r.name}"`);
    }

    case "devices":
      return cloud("devices", rest);

    case "revoke":
      return cloud("revoke", rest);

    case "lock":
      await admin("POST", "/lock");
      return console.log("LOCKED: all phone sessions ended, logins refused. Undo with: ra unlock");

    case "unlock":
      await admin("POST", "/unlock");
      return console.log("unlocked");

    case "status": {
      const s = await admin("GET", "/status");
      return console.log(JSON.stringify(s, null, 2));
    }

    case "notify": {
      // Called from agent hooks: must be fast and must never break the agent.
      try {
        const session = process.env.RA_SESSION;
        if (!session) return;
        const arg = rest.join(" ");
        const message = summarize(arg || (await readStdin(500)));
        await admin("POST", "/notify", { session, message }, 1500);
      } catch {}
      return;
    }

    case "shell-init": {
      const tools = rest.length ? rest : ["claude", "codex", "gemini"];
      console.log(`# remote-assistant: start these tools inside ra sessions (bypass: RA_BYPASS=1 <tool>)
for __ra_cmd in ${tools.join(" ")}; do
  eval "\${__ra_cmd}() { if [[ -n \\$RA_SESSION || -n \\$RA_BYPASS || ! -t 1 ]]; then command \${__ra_cmd} \\"\\$@\\"; else ra run -- \${__ra_cmd} \\"\\$@\\"; fi }"
done
unset __ra_cmd`);
      return;
    }

    default:
      if (cmd.startsWith("-")) die(`unknown option ${cmd}\n\n${HELP}`);
      return runCommand([cmd, ...rest]);
  }
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
