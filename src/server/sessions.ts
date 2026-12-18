/** Session list/status and terminal attach, used by the cloud connector. */
import * as pty from "node-pty";
import { capture, listSessions, TMUX_BIN, tmuxArgs, tmuxEnv } from "../tmux.js";

export interface Attention {
  message: string;
  at: number;
}

/** "Needs attention" state: set by `ra notify` (agent hooks), cleared on new output or input. */
export const attention = new Map<string, Attention>();

export type Status = "running" | "waiting" | "idle" | "exited";

export function sessionStatus(name: string, activityAt: number, patterns: RegExp[], exited = false) {
  const att = attention.get(name);
  // Output well after the notification means the agent moved on.
  if (att && activityAt > att.at + 3000) attention.delete(name);
  const screen = capture(name, 20);
  const lines = screen.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  const preview = lines.slice(-3).join("\n").slice(-300);
  let status: Status;
  // An explicit signal from an agent hook beats heuristics.
  if (exited) status = "exited";
  else if (attention.has(name)) status = "waiting";
  else if (Date.now() - activityAt < 4000) status = "running";
  else if (patterns.some((p) => p.test(lines.slice(-12).join("\n")))) status = "waiting";
  else status = "idle";
  return { status, preview, attention: attention.get(name) ?? null };
}

export function listWithStatus(patterns: RegExp[]) {
  return listSessions().map((s) => ({ ...s, ...sessionStatus(s.name, s.activityAt, patterns, s.exited) }));
}

export const clampSize = (v: unknown, d: number) => Math.min(500, Math.max(10, Number(v) || d));

/** A tmux client in a pseudo-terminal; read-only unless `rw`. */
export function attachPty(name: string, rw: boolean, cols: unknown, rows: unknown): pty.IPty {
  return pty.spawn(TMUX_BIN, tmuxArgs(["attach-session", "-t", `=${name}`, ...(rw ? [] : ["-f", "read-only"])]), {
    name: "xterm-256color",
    cols: clampSize(cols, 80),
    rows: clampSize(rows, 24),
    env: { ...tmuxEnv(), TERM: "xterm-256color" },
  });
}
