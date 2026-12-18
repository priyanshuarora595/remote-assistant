/** Optional integrations that `ra setup` can install and `ra teardown` removes again. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BEGIN = "# >>> remote-assistant >>>";
const END = "# <<< remote-assistant <<<";

function backup(file: string) {
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.ra-backup`);
}

// ---------------------------------------------------------------------------
// Shell: make claude/codex/gemini start inside ra sessions
// ---------------------------------------------------------------------------
export function shellRcFile(): string {
  const shell = path.basename(process.env.SHELL ?? "zsh");
  const home = os.homedir();
  if (shell === "bash") return fs.existsSync(path.join(home, ".bashrc")) ? path.join(home, ".bashrc") : path.join(home, ".bash_profile");
  return path.join(home, ".zshrc");
}

export function shellInstalled(): boolean {
  try {
    const rc = fs.readFileSync(shellRcFile(), "utf8");
    return rc.includes(BEGIN) || rc.includes("ra shell-init");
  } catch {
    return false;
  }
}

export function installShell(): string {
  const rc = shellRcFile();
  backup(rc);
  const block = `\n${BEGIN}\n# Run AI CLIs inside sessions you can reach from your phone (bypass: RA_BYPASS=1 claude)\ncommand -v ra >/dev/null && eval "$(ra shell-init)"\n${END}\n`;
  fs.appendFileSync(rc, block);
  return rc;
}

export function removeShell(): boolean {
  const rc = shellRcFile();
  if (!fs.existsSync(rc)) return false;
  const s = fs.readFileSync(rc, "utf8");
  const re = new RegExp(`\\n?${BEGIN}[\\s\\S]*?${END}\\n?`, "g");
  if (!re.test(s)) return false;
  backup(rc);
  fs.writeFileSync(rc, s.replace(re, "\n"));
  return true;
}

// ---------------------------------------------------------------------------
// Claude Code: Notification + Stop hooks -> ra notify
// ---------------------------------------------------------------------------
const CLAUDE_SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
const CLAUDE_EVENTS = ["Notification", "Stop"];
const RA_HOOK = { type: "command", command: "ra notify" };

export function claudePresent(): boolean {
  return fs.existsSync(path.join(os.homedir(), ".claude"));
}

function readClaude(): any {
  if (!fs.existsSync(CLAUDE_SETTINGS)) return {};
  return JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, "utf8")); // throws on invalid JSON: never overwrite it then
}

const hasRaHook = (groups: any[]) =>
  Array.isArray(groups) && groups.some((g) => (g?.hooks ?? []).some((h: any) => h?.command === RA_HOOK.command));

export function claudeHooksInstalled(): boolean {
  try {
    const s = readClaude();
    return CLAUDE_EVENTS.every((e) => hasRaHook(s.hooks?.[e]));
  } catch {
    return false;
  }
}

export function installClaudeHooks(): string {
  const s = readClaude();
  s.hooks ??= {};
  for (const e of CLAUDE_EVENTS) {
    s.hooks[e] ??= [];
    if (!hasRaHook(s.hooks[e])) s.hooks[e].push({ hooks: [{ ...RA_HOOK }] });
  }
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS), { recursive: true });
  backup(CLAUDE_SETTINGS);
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(s, null, 2) + "\n");
  return CLAUDE_SETTINGS;
}

export function removeClaudeHooks(): boolean {
  let s: any;
  try {
    s = readClaude();
  } catch {
    return false;
  }
  let changed = false;
  for (const e of CLAUDE_EVENTS) {
    const groups = s.hooks?.[e];
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g: any) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => h?.command !== RA_HOOK.command) }))
      .filter((g: any) => g.hooks.length);
    if (kept.length !== groups.length || JSON.stringify(kept) !== JSON.stringify(groups)) changed = true;
    if (kept.length) s.hooks[e] = kept;
    else delete s.hooks[e];
  }
  if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
  if (!changed) return false;
  backup(CLAUDE_SETTINGS);
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(s, null, 2) + "\n");
  return true;
}

// ---------------------------------------------------------------------------
// Codex CLI: notify = ["ra", "notify"]
// ---------------------------------------------------------------------------
const CODEX_CONFIG = path.join(os.homedir(), ".codex", "config.toml");
const CODEX_LINE = `notify = ["ra", "notify"]  # added by remote-assistant`;

export function codexPresent(): boolean {
  return fs.existsSync(path.join(os.homedir(), ".codex"));
}

/** "ours" | "other" (a different notify program is configured) | "none" */
export function codexNotifyState(): "ours" | "other" | "none" {
  try {
    const s = fs.readFileSync(CODEX_CONFIG, "utf8");
    const m = s.match(/^\s*notify\s*=.*$/m);
    if (!m) return "none";
    return m[0].includes('"ra"') ? "ours" : "other";
  } catch {
    return "none";
  }
}

export function installCodexNotify(): string {
  const s = fs.existsSync(CODEX_CONFIG) ? fs.readFileSync(CODEX_CONFIG, "utf8") : "";
  backup(CODEX_CONFIG);
  fs.mkdirSync(path.dirname(CODEX_CONFIG), { recursive: true });
  // Top-level TOML keys must come before any [table], so prepend.
  fs.writeFileSync(CODEX_CONFIG, `${CODEX_LINE}\n${s}`);
  return CODEX_CONFIG;
}

export function removeCodexNotify(): boolean {
  if (!fs.existsSync(CODEX_CONFIG)) return false;
  const s = fs.readFileSync(CODEX_CONFIG, "utf8");
  const next = s.split("\n").filter((l) => !(l.includes('"ra"') && /^\s*notify\s*=/.test(l))).join("\n");
  if (next === s) return false;
  backup(CODEX_CONFIG);
  fs.writeFileSync(CODEX_CONFIG, next);
  return true;
}
