// Install/remove round-trips for the files `ra setup` edits, in a throwaway HOME.
// Run: npm run build && node test/integrations.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ra-integ-"));
process.env.HOME = HOME;
process.env.SHELL = "/bin/zsh";
const integ = await import("../dist/integrations.js");

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) failures++;
};
const read = (p) => fs.readFileSync(path.join(HOME, p), "utf8");
const write = (p, s) => (fs.mkdirSync(path.dirname(path.join(HOME, p)), { recursive: true }), fs.writeFileSync(path.join(HOME, p), s));

try {
  // shell
  write(".zshrc", "export FOO=1\nalias ll='ls -l'\n");
  check(!integ.shellInstalled(), "shell: not installed initially");
  integ.installShell();
  check(integ.shellInstalled() && read(".zshrc").startsWith("export FOO=1\nalias ll='ls -l'\n"), "shell: installed, existing lines kept");
  check(fs.existsSync(path.join(HOME, ".zshrc.ra-backup")), "shell: backup written");
  integ.removeShell();
  check(!integ.shellInstalled() && read(".zshrc").includes("alias ll='ls -l'") && !read(".zshrc").includes("remote-assistant"), "shell: removed cleanly");

  // claude: merge with user's existing hooks and settings
  const existing = {
    model: "opus",
    permissions: { allow: ["Bash(ls:*)"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit.sh" }] }] },
  };
  write(".claude/settings.json", JSON.stringify(existing, null, 2));
  integ.installClaudeHooks();
  integ.installClaudeHooks(); // idempotent
  let s = JSON.parse(read(".claude/settings.json"));
  check(integ.claudeHooksInstalled(), "claude: hooks installed");
  check(s.model === "opus" && s.permissions.allow[0] === "Bash(ls:*)", "claude: other settings untouched");
  check(s.hooks.Stop.length === 2 && s.hooks.Stop[0].hooks[0].command === "say done", "claude: user's Stop hook kept, ra added once");
  check(s.hooks.PreToolUse[0].hooks[0].command === "audit.sh", "claude: unrelated hooks untouched");
  integ.removeClaudeHooks();
  s = JSON.parse(read(".claude/settings.json"));
  check(JSON.stringify(s) === JSON.stringify(existing), "claude: removal restores the original exactly");

  write(".claude/settings.json", "{ not json");
  let threw = false;
  try { integ.installClaudeHooks(); } catch { threw = true; }
  check(threw && read(".claude/settings.json") === "{ not json", "claude: invalid JSON is never overwritten");

  // codex: top-level key must precede tables
  write(".codex/config.toml", 'model = "o3"\n\n[mcp_servers.x]\ncommand = "y"\n');
  check(integ.codexNotifyState() === "none", "codex: none initially");
  integ.installCodexNotify();
  const toml = read(".codex/config.toml");
  check(integ.codexNotifyState() === "ours" && toml.indexOf("notify") < toml.indexOf("[mcp_servers.x]"), "codex: notify added before any [table]");
  integ.removeCodexNotify();
  check(read(".codex/config.toml") === 'model = "o3"\n\n[mcp_servers.x]\ncommand = "y"\n', "codex: removal restores the original");
  write(".codex/config.toml", 'notify = ["my-notifier"]\n');
  check(integ.codexNotifyState() === "other", "codex: detects a user's own notify program");
} catch (e) {
  console.error(e);
  failures++;
} finally {
  fs.rmSync(HOME, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
