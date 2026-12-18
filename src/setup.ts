/** `ra setup` (guided install), `ra doctor` (health check), `ra teardown` (undo). */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import readlinePromises from "node:readline/promises";
import qrcode from "qrcode-terminal";
import { loadConfig, saveConfig, paths } from "./config.js";
import { listSessions, SOCKET, TMUX_BIN, tmuxVersion } from "./tmux.js";
import * as integ from "./integrations.js";
import { loadCloud, removeCloud } from "./cloud/store.js";
import { checkRelay, defaultMachineName, linkLaptop, redeemLinkCode } from "./cloud/link.js";
import { listProjects, suggestedRoots, tilde } from "./projects.js";
import { claudeProjectDirs } from "./conversations.js";
import { admin, CLI_PATH, commandExists, daemonStatus, installService, serviceInstalledFor, serviceKind, startDetached, uninstallService, waitForDaemon } from "./system.js";

// ---------------------------------------------------------------------------
// terminal UI helpers
// ---------------------------------------------------------------------------
const color = (code: number) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = color(32), red = color(31), yellow = color(33), dim = color(2), bold = color(1), cyan = color(36);
const ok = (m: string) => console.log(`  ${green("✓")} ${m}`);
const bad = (m: string) => console.log(`  ${red("✗")} ${m}`);
const warn = (m: string) => console.log(`  ${yellow("!")} ${m}`);
const info = (m: string) => console.log(`    ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Opts {
  yes: boolean;
}

async function ask(o: Opts, q: string, def = true): Promise<boolean> {
  if (o.yes || !process.stdin.isTTY) return def;
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(`  ${cyan("?")} ${q} ${dim(def ? "[Y/n]" : "[y/N]")} `)).trim().toLowerCase();
    return a ? a.startsWith("y") : def;
  } finally {
    rl.close();
  }
}

async function askText(o: Opts, q: string, def: string): Promise<string> {
  if (o.yes || !process.stdin.isTTY) return def;
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`  ${cyan("?")} ${q} ${def ? dim(`[${def}]`) : ""} `)).trim() || def;
  } finally {
    rl.close();
  }
}

/** Polls `check` until true; the user can press Enter to skip. */
async function waitUntil(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 15 * 60_000): Promise<boolean> {
  if (await check()) return true;
  const interactive = process.stdin.isTTY;
  info(dim(`… waiting for ${label}${interactive ? " (Enter to skip)" : ""}`));
  let skipped = false;
  const rl = interactive ? readline.createInterface({ input: process.stdin }) : null;
  rl?.once("line", () => (skipped = true));
  const end = Date.now() + timeoutMs;
  try {
    while (!skipped && Date.now() < end) {
      await sleep(2000);
      if (await check()) return true;
    }
    return false;
  } finally {
    rl?.close();
  }
}

function qr(url: string) {
  qrcode.generate(url, { small: true }, (s) => console.log(s.replace(/^/gm, "    ")));
}

function header(n: number, total: number, title: string) {
  console.log(`\n${bold(cyan(`[${n}/${total}]`))} ${bold(title)}`);
}

/** Value of `--flag value` (or "" if the flag is given without a value). */
function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : "";
}

// ---------------------------------------------------------------------------
// ra setup
//   --relay <url>   relay to use (skips the question)
//   --yes           accept defaults
//   --no-service    don't install a background service (start the daemon detached instead; also for tests)
//   --link-code C   a pre-approved code from the website's "Add a laptop" page (used by the installer)
// ---------------------------------------------------------------------------
export async function setup(argv: string[]) {
  const o: Opts = { yes: argv.includes("--yes") || argv.includes("-y") };
  const noService = argv.includes("--no-service");
  const linkCode = flag(argv, "--link-code") || "";
  const TOTAL = 6;
  let n = 0;
  const step = (title: string) => header(++n, TOTAL, title);
  console.log(bold("\nremote-assistant setup"));
  console.log(dim("Control terminal sessions on this laptop from your phone, securely.\n") + dim("Safe to re-run any time: finished steps are only checked."));

  // 1 ── prerequisites
  step("Prerequisites");
  if (process.platform !== "darwin") warn("Only macOS is fully automated; elsewhere run `ra serve` under your init system (use --no-service).");
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= 22) ok(`Node.js ${process.versions.node}`);
  else return bad(`Node.js ${process.versions.node} — need 22 or newer (brew install node@22)`);
  if (!tmuxVersion()) {
    if (commandExists("brew") && (await ask(o, "tmux is missing. Install it with Homebrew?"))) spawnSync("brew", ["install", "tmux"], { stdio: "inherit" });
    if (!tmuxVersion()) return bad("tmux is required (the one-line installer bundles it; or: brew install tmux)");
  }
  ok(`tmux ${tmuxVersion()}${process.env.RA_BUNDLE_DIR ? dim(" (bundled)") : ""}`);

  // 2 ── relay
  step("Relay (the website your phone opens)");
  const existing = loadCloud();
  let relayUrl = flag(argv, "--relay") || flag(argv, "--cloud") || existing?.relay || "";
  if (!relayUrl) {
    info(`Deploy your own relay for free (docs/CLOUD.md), or use the URL you were given.`);
    relayUrl = await askText(o, "Relay URL", "");
    if (!relayUrl) return bad("A relay URL is needed: ra setup --relay https://ra-relay.<you>.workers.dev");
  }
  let relay: string;
  try {
    relay = await checkRelay(relayUrl);
  } catch (e) {
    return bad((e as Error).message);
  }
  ok(`Relay reachable: ${bold(relay)}`);

  // 3 ── link this laptop
  step("Link this laptop to your account");
  let linked = existing && existing.relay === relay && !linkCode ? existing : null;
  if (linked) ok(`Already linked as ${bold(linked.machineName)}`);
  else if (linkCode) {
    // Pre-approved on the website by a signed-in user: no QR or approval step here.
    try {
      linked = await redeemLinkCode(relay, linkCode, defaultMachineName());
    } catch (e) {
      return bad(`linking failed: ${(e as Error).message}. Create a new command on the website (Add a laptop) and run it again.`);
    }
    ok(`Linked to your account as ${bold(linked.machineName)}`);
  } else {
    const name = await askText(o, "Name for this laptop", defaultMachineName());
    info(`On your phone (or any browser): open this link, ${bold("create an account or sign in")}, then tap ${bold("Link this laptop")}:`);
    let skipped = false;
    const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin }) : null;
    rl?.once("line", () => (skipped = true));
    try {
      linked = await linkLaptop(relay, name, (url, code, mins) => {
        qr(url);
        info(`${dim(url)}\n    code ${bold(code)} · expires in ${mins} min · ${dim("waiting… (Enter to skip)")}`);
      }, () => skipped);
    } catch (e) {
      return bad(`linking failed: ${(e as Error).message}`);
    } finally {
      rl?.close();
    }
    if (!linked) return bad("Not linked (skipped or expired). Re-run `ra setup` when ready.");
    ok(`Linked as ${bold(linked.machineName)}`);
  }

  // 4 ── background service + relay connection
  step("Background service");
  const st = await daemonStatus();
  const kind = serviceKind();
  if (noService || kind === "none") {
    if (!st) startDetached();
    if (!(await waitForDaemon(10000))) return bad(`The daemon didn't start — see ${paths.home}/daemon.log`);
    ok(st ? "Daemon running" : "Daemon started in the background");
    if (!noService) warn("No service manager (systemd) found, so it won't start again after a reboot. Run `ra serve` then, or enable systemd.");
  } else if (serviceInstalledFor() !== CLI_PATH || !st) {
    installService();
    if (!(await waitForDaemon())) return bad(`daemon didn't start — see ${paths.home}/daemon.log`);
    ok(`Daemon installed (starts automatically at login, ${kind})`);
  } else ok("Daemon running");
  await admin("POST", "/cloud/reload").catch(() => {});
  const connected = await waitUntil(async () => !!(await daemonStatus())?.cloud?.connected, "the laptop to connect to the relay", 30_000);
  if (!connected) return bad("The daemon couldn't connect to the relay. Check `ra cloud status` and the network.");
  ok("Connected to the relay (outbound only; no ports opened on this laptop)");

  // 5 ── folders + integrations
  step("Folders & integrations (optional, reversible with `ra teardown`)");
  await foldersAndIntegrations(o);

  // 6 ── phone
  step("Your phone");
  const devices = await admin<any[]>("GET", "/cloud/devices").catch(() => []);
  if (devices.length) ok(`Paired: ${devices.map((d) => d.name).join(", ")}`);
  if (!devices.length || (await ask(o, "Pair another phone now?", false))) {
    const name = await askText(o, "Name for the phone", "phone");
    const { url } = await admin<{ url: string }>("POST", "/cloud/pair", { name });
    info(`Scan with the phone's camera ${dim("(single use, expires in 10 minutes)")}. Sign in to the ${bold("same account")}, then tap ${bold("Pair")}:`);
    qr(url);
    info(dim("The QR carries a one-time secret and this laptop's key; the relay never sees them. Can't scan it? Open this on the phone:"));
    info(dim(url));
    const startCount = devices.length;
    const paired = await waitUntil(async () => (await admin<any[]>("GET", "/cloud/devices").catch(() => [])).length > startCount, "the phone to pair", 10 * 60_000);
    paired ? ok(`${name} paired`) : warn("Not paired yet — run `ra pair` whenever you're ready.");
  }

  const shellNote = integ.shellInstalled() ? "open a new terminal tab, then just run `claude`" : "run `ra claude`";
  console.log(`
${bold(green("You're set up."))}

  ${bold("On the laptop")}   cd into a project and ${shellNote}
                   (any command works: ${cyan("ra codex")}, ${cyan("ra run -- npm test")})
  ${bold("On the phone")}    open ${cyan(relay)} → sign in → your laptop
                   tip: browser menu → "Add to Home screen" for an app icon
                   • live sessions: tap to watch · ${bold("Control")} + fingerprint to type · ${bold("End")} to stop
                   • Claude conversations (incl. VS Code): follow live · ${bold("Continue on phone")}
                   • ${bold("+ New")}: start Claude / Codex / Gemini in a project folder
  ${bold("Panic button")}    ${cyan("ra lock")}   (undo: ra unlock)
  ${bold("Something off?")}  ${cyan("ra doctor")}
`);
}

/** Folders the phone may start sessions in (generic: suggest what exists here) + shell/agent hooks. */
async function foldersAndIntegrations(o: Opts) {
  const cfgNow = loadConfig();
  if (cfgNow.projectRoots.length) ok(`Phone can start sessions under: ${cfgNow.projectRoots.map(tilde).join(", ")} ${dim("(change: ra projects add|remove)")}`);
  else {
    info(dim("Which folders may the phone start new sessions in? (Folders you've used Claude Code or ra in are always offered.)"));
    const picked: string[] = [];
    for (const r of suggestedRoots()) if (await ask(o, `Projects under ${bold(tilde(r))}?`)) picked.push(r);
    if (picked.length) {
      saveConfig({ ...cfgNow, projectRoots: picked });
      ok(`Phone can start sessions under: ${picked.map(tilde).join(", ")}`);
    } else info(dim("No project roots set. Add one any time: ra projects add <folder>"));
  }

  if (integ.shellInstalled()) ok(`Shell: claude/codex/gemini start inside ra sessions (${integ.shellRcFile()})`);
  else if (await ask(o, `Make ${bold("claude")}, ${bold("codex")} and ${bold("gemini")} start inside phone-reachable sessions automatically? (edits ${integ.shellRcFile()})`)) {
    ok(`Added to ${integ.installShell()} — takes effect in new terminal tabs`);
  } else info(dim("skipped — use `ra claude` etc. explicitly"));

  if (integ.claudePresent()) {
    if (integ.claudeHooksInstalled()) ok("Claude Code hooks: phone shows when Claude needs you / finishes");
    else if (await ask(o, "Add Claude Code hooks so the phone shows when Claude needs you or finishes? (edits ~/.claude/settings.json, backup kept)")) {
      try {
        ok(`Claude Code hooks added (${integ.installClaudeHooks()})`);
      } catch (e) {
        warn(`couldn't update Claude settings (${(e as Error).message}); see hooks/README.md`);
      }
    } else info(dim("skipped — status still comes from screen detection"));
  }
  if (integ.codexPresent()) {
    const s = integ.codexNotifyState();
    if (s === "ours") ok("Codex notify hook");
    else if (s === "other") warn("Codex already has a `notify` program; add `ra notify` to it manually (hooks/README.md)");
    else if (await ask(o, "Add the Codex notify hook? (edits ~/.codex/config.toml, backup kept)")) ok(`Codex notify added (${integ.installCodexNotify()})`);
  }
}

// ---------------------------------------------------------------------------
// ra doctor
// ---------------------------------------------------------------------------
export async function doctor() {
  let failures = 0;
  const fail = (m: string, fix: string) => {
    failures++;
    bad(`${m}\n      ${dim("fix: " + fix)}`);
  };
  console.log(bold("\nremote-assistant doctor\n"));
  const cfg = loadConfig();

  const tv = tmuxVersion();
  tv ? ok(`tmux ${tv}${process.env.RA_BUNDLE_DIR ? " (bundled)" : ""}`) : fail("tmux missing", "reinstall with the one-line installer, or: brew install tmux");

  const c = loadCloud();
  c ? ok(`linked to ${c.relay} as "${c.machineName}"`) : fail("this laptop isn't linked to a relay", "ra setup");

  const svc = serviceInstalledFor();
  const kind = serviceKind();
  if (kind === "none") warn("no service manager (systemd): the daemon won't restart after a reboot (run `ra serve`)");
  else svc === CLI_PATH ? ok(`${kind} service installed`) : fail(svc ? `${kind} service points at a different install` : `${kind} service not installed`, "ra setup");

  const st = await daemonStatus();
  if (!st) fail("daemon not running", `ra service restart   (logs: ${paths.home}/daemon.log)`);
  else {
    ok("daemon running");
    if (st.locked) warn("daemon is LOCKED (phones refused) — ra unlock");
    if (c) {
      if (!st.cloud) fail("cloud login exists but the daemon isn't using it", "ra service restart");
      else st.cloud.connected ? ok("connected to the relay") : fail(`not connected to the relay: ${st.cloud.lastError ?? "connecting…"}`, "check the network; re-link with ra cloud login");
      const phones = await admin<any[]>("GET", "/cloud/devices").catch(() => []);
      phones.length ? ok(`${phones.length} phone(s) paired: ${phones.map((d) => d.name).join(", ")}`) : fail("no phone paired", "ra pair");
    }
  }

  const folders = listProjects(cfg, claudeProjectDirs()).length;
  cfg.projectRoots.length
    ? ok(`phone can start sessions in ${folders} folder(s) (roots: ${cfg.projectRoots.map(tilde).join(", ")})`)
    : warn(`no project roots: the phone can only start sessions in ${folders} recently used folder(s) (add: ra projects add <folder>)`);
  integ.shellInstalled() ? ok("shell integration") : warn("shell integration off (use `ra claude`, or re-run ra setup)");
  if (integ.claudePresent()) integ.claudeHooksInstalled() ? ok("Claude Code hooks") : warn("Claude Code hooks not installed (optional)");

  const sessions = listSessions();
  info(dim(`${sessions.length} ra session(s)${sessions.length ? ": " + sessions.map((s) => s.name).join(", ") : ""}`));
  console.log(failures ? `\n${red(`${failures} problem(s) found.`)}` : `\n${green("All good.")}`);
  process.exitCode = failures ? 1 : 0;
}

// ---------------------------------------------------------------------------
// ra teardown
// ---------------------------------------------------------------------------
export async function teardown(argv: string[]) {
  const o: Opts = { yes: argv.includes("--yes") || argv.includes("-y") };
  const purge = argv.includes("--purge");
  console.log(bold("\nremote-assistant teardown\n"));
  if (!(await ask(o, "Stop the daemon and remove everything ra setup installed?", false))) return;

  uninstallService();
  ok("daemon service removed");
  if (integ.removeShell()) ok(`shell integration removed from ${integ.shellRcFile()}`);
  if (integ.removeClaudeHooks()) ok("Claude Code hooks removed");
  if (integ.removeCodexNotify()) ok("Codex notify removed");
  const c = loadCloud();
  if (c && (await ask(o, `Unlink this laptop from ${c.relay} and forget its paired phones?`, false))) {
    removeCloud();
    ok("unlinked (also remove the laptop from your account on the website)");
  }
  const sessions = listSessions();
  if (sessions.length && (await ask(o, `End ${sessions.length} running ra session(s) (${sessions.map((s) => s.name).join(", ")})?`, false))) {
    spawnSync(TMUX_BIN, ["-L", SOCKET, "kill-server"], { stdio: "ignore" });
    ok("sessions ended");
  }
  if (purge && (await ask(o, `Delete ${paths.home} (config, cloud link, paired phones, audit log)?`, false))) {
    fs.rmSync(paths.home, { recursive: true, force: true });
    ok(`${paths.home} deleted`);
  } else info(dim(`kept ${paths.home} — use --purge to delete it`));
  info(dim("To remove the `ra` command: npm unlink -g remote-assistant"));
}
