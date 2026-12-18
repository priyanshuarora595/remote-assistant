/**
 * Discovers Claude Code conversations on this laptop (wherever they run: VS Code panel, any
 * terminal, ra), lets a phone follow one read-only, and resumes one inside an ra session.
 *
 * Source: ~/.claude/projects/<dir>/<session-id>.jsonl. That format is internal to Claude Code and
 * may change, so parsing is defensive: anything unrecognised is skipped, never fatal.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSession, listSessions, uniqueName } from "./tmux.js";

const PROJECTS = () => path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_AGE_DAYS = 14;
const MAX_LIST = 30;
const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 256 * 1024;
const INITIAL_BYTES = 600 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const MAX_TEXT = 2000;
const MAX_RESULT = 600;
const MAX_RESPONSE_CHARS = 250_000;

export interface ConversationSummary {
  id: string;
  provider: "claude";
  title: string;
  cwd: string;
  project: string;
  updatedAt: number;
  /** Where it was last driven from. */
  source: "vscode" | "terminal" | "other";
  /** Recently active and a Claude process outside ra runs in the same folder: probably still open there. */
  openElsewhere: boolean;
  /** ra session already running this conversation (started via resume), if any. */
  raSession: string | null;
}

export interface Entry {
  role: "user" | "assistant" | "tool" | "result";
  text: string;
  tool?: string;
  error?: boolean;
  at?: string;
}

// ---------------------------------------------------------------------------
// file helpers
// ---------------------------------------------------------------------------
function readRange(file: string, start: number, length: number): string {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.max(0, length));
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function jsonLines(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {} // partial line at a chunk edge, or a format we don't know
  }
  return out;
}

export function conversationFile(id: string): string | null {
  if (!ID_RE.test(id)) return null;
  try {
    for (const dir of fs.readdirSync(PROJECTS())) {
      const f = path.join(PROJECTS(), dir, `${id}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}

// ---------------------------------------------------------------------------
// listing
// ---------------------------------------------------------------------------
interface Meta {
  title: string;
  cwd: string;
  source: ConversationSummary["source"];
}
const metaCache = new Map<string, { mtime: number; size: number; meta: Meta | null }>();

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Text a human typed (not IDE context, command wrappers or system reminders). */
function humanText(s: string): string | null {
  const t = s.replace(/<(system-reminder|ide_opened_file|ide_selection|local-command-caveat)>[\s\S]*?<\/\1>/g, "").trim();
  if (!t || /^<(command-name|command-message|local-command-stdout|task-notification)/.test(t)) return null;
  return t;
}

function metaOf(file: string, stat: fs.Stats): Meta | null {
  const cached = metaCache.get(file);
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.meta;
  let title = "";
  let firstPrompt = "";
  let cwd = "";
  let entrypoint = "";
  const scan = (lines: any[], fromEnd: boolean) => {
    for (const d of fromEnd ? [...lines].reverse() : lines) {
      if (d?.type === "ai-title" && typeof d.aiTitle === "string" && !title) title = d.aiTitle;
      if ((d?.type === "user" || d?.type === "assistant") && !d.isSidechain) {
        if (typeof d.cwd === "string" && (!cwd || fromEnd)) cwd ||= d.cwd;
        if (typeof d.entrypoint === "string" && !entrypoint) entrypoint = d.entrypoint;
        if (!fromEnd && d.type === "user" && !firstPrompt) {
          const c = d.message?.content;
          const s = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n") : "";
          firstPrompt = humanText(s) ?? "";
        }
      }
    }
  };
  scan(jsonLines(readRange(file, Math.max(0, stat.size - TAIL_BYTES), TAIL_BYTES)), true);
  scan(jsonLines(readRange(file, 0, HEAD_BYTES)), false);
  const meta: Meta | null = cwd
    ? {
        title: clip((title || firstPrompt || "Untitled conversation").replace(/\s+/g, " "), 120),
        cwd,
        source: /vscode/i.test(entrypoint) ? "vscode" : /cli|sdk|terminal/i.test(entrypoint) ? "terminal" : "other",
      }
    : null; // no real messages yet
  metaCache.set(file, { mtime: stat.mtimeMs, size: stat.size, meta });
  return meta;
}

let procCache: { at: number; cwds: Set<string> } | null = null;

/** Working directories of Claude processes NOT running inside an ra session. */
function claudeCwdsOutsideRa(): Set<string> {
  if (procCache && Date.now() - procCache.at < 5000) return procCache.cwds;
  const cwds = new Set<string>();
  try {
    const ps = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 3000 });
    const pids = ps
      .split("\n")
      .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
      .filter((m): m is RegExpMatchArray => !!m && /(^|\/)claude(\s|$)/.test(m[2].split(" ")[0]))
      .map((m) => m[1]);
    for (const pid of pids) {
      try {
        const env = execFileSync("ps", ["-E", "-p", pid, "-o", "command="], { encoding: "utf8", timeout: 2000 });
        if (/\bRA_SESSION=/.test(env)) continue; // inside ra: reachable already
        const out = execFileSync("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 2000 });
        const cwd = out.split("\n").find((l) => l.startsWith("n"))?.slice(1);
        if (cwd) cwds.add(cwd);
      } catch {}
    }
  } catch {}
  procCache = { at: Date.now(), cwds };
  return cwds;
}

export function listConversations(): ConversationSummary[] {
  let files: { file: string; id: string; stat: fs.Stats }[] = [];
  const cutoff = Date.now() - MAX_AGE_DAYS * 86400_000;
  try {
    for (const dir of fs.readdirSync(PROJECTS())) {
      const d = path.join(PROJECTS(), dir);
      let names: string[] = [];
      try {
        names = fs.readdirSync(d);
      } catch {
        continue;
      }
      for (const n of names) {
        const id = n.replace(/\.jsonl$/, "");
        if (!n.endsWith(".jsonl") || !ID_RE.test(id)) continue;
        const stat = fs.statSync(path.join(d, n));
        if (stat.mtimeMs >= cutoff) files.push({ file: path.join(d, n), id, stat });
      }
    }
  } catch {
    return [];
  }
  files = files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, MAX_LIST);
  const busy = claudeCwdsOutsideRa();
  const ra = listSessions();
  const out: ConversationSummary[] = [];
  for (const f of files) {
    const meta = metaOf(f.file, f.stat);
    if (!meta) continue;
    const raSession = ra.find((s) => s.command.includes(f.id))?.name ?? null;
    out.push({
      id: f.id,
      provider: "claude",
      ...meta,
      project: path.basename(meta.cwd),
      updatedAt: f.stat.mtimeMs,
      openElsewhere: !raSession && busy.has(meta.cwd) && Date.now() - f.stat.mtimeMs < 15 * 60_000,
      raSession,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// reading a conversation (incremental)
// ---------------------------------------------------------------------------
function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : "")).join("\n");
  return "";
}

function toolSummary(name: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  return clip(typeof v === "string" ? v : JSON.stringify(input), 400);
}

export function parseEntries(lines: any[]): Entry[] {
  const out: Entry[] = [];
  for (const d of lines) {
    if (!d || d.isSidechain) continue;
    const at = typeof d.timestamp === "string" ? d.timestamp : undefined;
    const c = d.message?.content;
    if (d.type === "user") {
      if (typeof c === "string") {
        const t = humanText(c);
        if (t) out.push({ role: "user", text: clip(t, MAX_TEXT), at });
      } else if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === "text") {
            const t = humanText(String(b.text ?? ""));
            if (t) out.push({ role: "user", text: clip(t, MAX_TEXT), at });
          } else if (b?.type === "tool_result") {
            out.push({ role: "result", text: clip(resultText(b.content).trim(), MAX_RESULT), error: !!b.is_error, at });
          }
        }
      }
    } else if (d.type === "assistant" && Array.isArray(c)) {
      for (const b of c) {
        if (b?.type === "text" && String(b.text ?? "").trim()) out.push({ role: "assistant", text: clip(String(b.text).trim(), MAX_TEXT), at });
        else if (b?.type === "tool_use") out.push({ role: "tool", tool: String(b.name ?? "tool"), text: toolSummary(String(b.name), b.input), at });
      }
    }
  }
  return out;
}

export interface ConversationChunk {
  id: string;
  title: string;
  cwd: string;
  entries: Entry[];
  /** Pass back as `after` to get only newer entries. */
  offset: number;
  /** True if `entries` replaces what the phone has (first read, or the file was rewritten). */
  reset: boolean;
  /** True if older history was skipped. */
  truncated: boolean;
}

export function readConversation(id: string, after?: number): ConversationChunk | null {
  const file = conversationFile(id);
  if (!file) return null;
  const stat = fs.statSync(file);
  const meta = metaOf(file, stat);
  const reset = after === undefined || after > stat.size || after < 0;
  let start = reset ? Math.max(0, stat.size - INITIAL_BYTES) : after!;
  let text = readRange(file, start, Math.min(stat.size - start, CHUNK_BYTES));
  if (reset && start > 0) {
    const nl = text.indexOf("\n");
    start += nl + 1;
    text = text.slice(nl + 1);
  }
  // Only consume complete lines; a half-written last line is picked up next time.
  const lastNl = text.lastIndexOf("\n");
  const complete = lastNl >= 0 ? text.slice(0, lastNl + 1) : "";
  let entries = parseEntries(jsonLines(complete));
  // Keep the response small enough for one relay message.
  let size = 0;
  let cut = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    size += entries[i].text.length + 80;
    if (size > MAX_RESPONSE_CHARS) break;
    cut = i;
  }
  const truncated = (reset && start > 0) || cut > 0;
  entries = entries.slice(cut);
  return {
    id,
    title: meta?.title ?? "Conversation",
    cwd: meta?.cwd ?? "",
    entries,
    offset: start + Buffer.byteLength(complete, "utf8"),
    reset,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// resuming inside ra
// ---------------------------------------------------------------------------
export function resumeConversation(id: string): { session: string } {
  if (!ID_RE.test(id)) throw new Error("bad conversation id");
  const existing = listSessions().find((s) => s.command.includes(id));
  if (existing) return { session: existing.name };
  const file = conversationFile(id);
  if (!file) throw new Error("conversation not found");
  const meta = metaOf(file, fs.statSync(file));
  const cwd = meta?.cwd && fs.existsSync(meta.cwd) ? meta.cwd : os.homedir();
  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
  // Through a login+interactive shell so the user's PATH and environment apply (the daemon runs
  // under launchd). `id` is a validated UUID, so it is safe in the command string.
  const session = createSession({
    name: uniqueName(`claude-${path.basename(cwd)}`),
    cwd,
    agent: "claude",
    command: [shell, "-lic", `exec claude --resume ${id}`],
  });
  return { session };
}

/** Folders Claude Code has been used in (from each project's recent conversations), for the project picker. */
export function claudeProjectDirs(): { path: string; lastUsed: number }[] {
  const best = new Map<string, number>();
  try {
    for (const dir of fs.readdirSync(PROJECTS())) {
      const d = path.join(PROJECTS(), dir);
      let files: { file: string; stat: fs.Stats }[] = [];
      try {
        files = fs
          .readdirSync(d)
          .filter((n) => n.endsWith(".jsonl"))
          .map((n) => ({ file: path.join(d, n), stat: fs.statSync(path.join(d, n)) }))
          .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
          .slice(0, 20); // conversations may run in sub-folders of the opened folder
      } catch {
        continue;
      }
      for (const f of files) {
        const cwd = metaOf(f.file, f.stat)?.cwd;
        if (cwd && f.stat.mtimeMs > (best.get(cwd) ?? 0)) best.set(cwd, f.stat.mtimeMs);
      }
    }
  } catch {}
  return [...best].map(([p, lastUsed]) => ({ path: p, lastUsed }));
}
