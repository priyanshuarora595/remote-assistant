// Fake Claude Code data + a stand-in `claude` binary, so tests never touch real conversations.
import fs from "node:fs";
import path from "node:path";

export const CONV_ID = "0f8e7d6c-1234-4abc-9def-0123456789ab";

/** Creates <root>/claude/projects/... with one conversation, a project dir and a fake claude on PATH. */
export function makeClaudeFixture(root) {
  const project = path.join(root, "py-project");
  const claudeDir = path.join(root, "claude");
  const projDir = path.join(claudeDir, "projects", project.replace(/[^A-Za-z0-9]/g, "-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const base = { cwd: project, entrypoint: "claude-vscode", sessionId: CONV_ID, isSidechain: false };
  const line = (o) => JSON.stringify({ ...base, timestamp: new Date().toISOString(), ...o }) + "\n";
  const file = path.join(projDir, `${CONV_ID}.jsonl`);
  fs.writeFileSync(
    file,
    line({ type: "user", message: { role: "user", content: "Please fix the flaky parser test" } }) +
      line({ type: "user", message: { role: "user", content: [{ type: "text", text: "<system-reminder>HIDDEN_REMINDER</system-reminder>" }] } }) +
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN_THOUGHTS" }, { type: "text", text: "I'll run the tests first." }, { type: "tool_use", name: "Bash", input: { command: "pytest -x tests/test_parser.py" } }] } }) +
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "1 failed, 12 passed", is_error: true }] } }) +
      JSON.stringify({ type: "ai-title", aiTitle: "Fix flaky parser test", sessionId: CONV_ID }) + "\n" +
      line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "HIDDEN_SUBAGENT" }] } })
  );
  // Prints each argument on its own line so tests can check exactly what the laptop passed.
  fs.writeFileSync(path.join(bin, "claude"), '#!/bin/bash\necho "FAKE-CLAUDE $* in $(pwd)"\nfor a in "$@"; do echo "ARG<$a>"; done\necho "ENV-PROMPT<${RA_FIRST_PROMPT-unset}>"\nexec bash --norc --noprofile\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "codex"), '#!/bin/bash\necho "FAKE-CODEX $*"\nexec bash --norc --noprofile\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "gemini"), '#!/bin/bash\necho "gemini: FAKE LOGIN ERROR - please sign in" >&2\nexit 1\n', { mode: 0o755 });
  // A project root with two projects and a symlink that points outside it.
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspace, "alpha", ".git"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "beta"), { recursive: true });
  fs.symlinkSync("/etc", path.join(workspace, "evil-link"));
  return {
    root,
    project,
    workspace,
    claudeDir,
    bin,
    append: (text) => fs.appendFileSync(file, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } })),
    /** Environment for the daemon: fake Claude data, fake claude first on PATH, isolated HOME. */
    env: (base) => ({ ...base, CLAUDE_CONFIG_DIR: claudeDir, PATH: `${bin}:${base.PATH}`, HOME: root, SHELL: "/bin/zsh" }),
  };
}
