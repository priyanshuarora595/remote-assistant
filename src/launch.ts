/**
 * Starting a new session from the phone. The laptop decides everything security-relevant:
 *   - only the agents below (no free-form commands, no plain shell);
 *   - only folders from listProjects() (re-checked by real path here, at start time);
 *   - only the listed permission modes (never "skip permissions");
 *   - the first message is passed as an environment variable, never pasted into a shell command.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.js";
import { claudeProjectDirs } from "./conversations.js";
import { expandHome, folderAllowed, listProjects, rootPaths, tilde, type Project } from "./projects.js";
import { createSession, listSessions, sanitizeName, uniqueName } from "./tmux.js";

interface AgentSpec {
  label: string;
  bin: string;
  /** Allowed modes -> extra CLI args (fixed strings only). */
  modes: Record<string, { label: string; hint: string; args: string[] }>;
  /** How to pass a first message; `$P` is substituted with a quoted shell variable. */
  promptArgs: string[];
}

const DEFAULT_MODE = { label: "Default", hint: "asks before making changes", args: [] as string[] };

export const AGENTS: Record<string, AgentSpec> = {
  claude: {
    label: "Claude Code",
    bin: "claude",
    modes: {
      default: DEFAULT_MODE,
      plan: { label: "Plan", hint: "researches and proposes a plan; changes nothing until you approve", args: ["--permission-mode", "plan"] },
      acceptEdits: { label: "Accept edits", hint: "edits files without asking; still asks before running commands", args: ["--permission-mode", "acceptEdits"] },
    },
    promptArgs: ["--", "$P"],
  },
  codex: { label: "Codex", bin: "codex", modes: { default: DEFAULT_MODE }, promptArgs: ["--", "$P"] },
  // Gemini CLI: -i / --prompt-interactive runs the prompt and stays interactive.
  gemini: { label: "Gemini CLI", bin: "gemini", modes: { default: DEFAULT_MODE }, promptArgs: ["-i", "$P"] },
};

const loginShell = () => (process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh");

let agentCache: { at: number; found: Record<string, string> } | null = null;

/** Which agents are installed, as seen by the user's login shell (the daemon's own PATH is minimal). */
export function detectAgents(): Record<string, string> {
  if (agentCache && Date.now() - agentCache.at < 60_000) return agentCache.found;
  const found: Record<string, string> = {};
  try {
    const names = Object.values(AGENTS).map((a) => a.bin).join(" ");
    let out = "";
    try {
      out = execFileSync(loginShell(), ["-lic", `unset -f ${names} 2>/dev/null; for c in ${names}; do p=$(command -v "$c" 2>/dev/null) && printf '\\nRA_AGENT %s %s\\n' "$c" "$p"; done; exit 0`], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (e: any) {
      out = String(e?.stdout ?? ""); // some shell setups exit non-zero; the marker lines are still valid
    }
    // `unset -f`: ra's shell integration wraps these names in functions; we want the real programs.
    // Shell start-up files may print greetings or escape codes: only trust our own marker lines.
    for (const m of out.matchAll(/^RA_AGENT (\S+) (\/\S+)$/gm)) found[m[1]] = m[2];
  } catch {}
  agentCache = { at: Date.now(), found };
  return found;
}

export function launchOptions(cfg: Config) {
  const installed = detectAgents();
  return {
    agents: Object.entries(AGENTS).map(([id, a]) => ({
      id,
      label: a.label,
      installed: !!installed[a.bin],
      modes: Object.entries(a.modes).map(([mid, m]) => ({ id: mid, label: m.label, hint: m.hint })),
    })),
    projects: listProjects(cfg, claudeProjectDirs()) as Project[],
    /** Typed folders are accepted anywhere inside these. */
    roots: rootPaths(cfg).map(tilde),
    running: listSessions().filter((s) => !s.exited).length,
    maxSessions: cfg.maxSessions,
  };
}

export interface StartRequest {
  agent: string;
  project: string;
  mode?: string;
  prompt?: string;
  name?: string;
}

export class LaunchError extends Error {}

export function startSession(cfg: Config, req: StartRequest): { session: string; cwd: string; agent: string } {
  const spec = Object.prototype.hasOwnProperty.call(AGENTS, req.agent) ? AGENTS[req.agent] : undefined;
  if (!spec) throw new LaunchError("That program can't be started from the phone");
  const modeId = req.mode || "default";
  const mode = Object.prototype.hasOwnProperty.call(spec.modes, modeId) ? spec.modes[modeId] : undefined;
  if (!mode) throw new LaunchError("That mode isn't allowed");
  if (!detectAgents()[spec.bin]) throw new LaunchError(`${spec.label} isn't installed on this laptop`);

  // The folder must be one the laptop itself offers, compared by real path (no ../ or symlink escapes).
  const requested = expandHome(String(req.project ?? "").trim());
  if (!requested || !path.isAbsolute(requested)) throw new LaunchError("Give a full folder path, e.g. ~/code/my-app");
  let real: string;
  try {
    real = fs.realpathSync(requested);
    if (!fs.statSync(real).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new LaunchError(`No such folder on the laptop: ${tilde(requested)}`);
  }
  if (!folderAllowed(cfg, real, listProjects(cfg, claudeProjectDirs()))) {
    const roots = rootPaths(cfg).map(tilde);
    throw new LaunchError(
      `${tilde(real)} is outside the folders the phone may use${roots.length ? ` (${roots.join(", ")})` : ""}. ` +
        `To allow it, run on the laptop: ra projects add ${tilde(path.dirname(real))}`
    );
  }

  if (listSessions().filter((s) => !s.exited).length >= cfg.maxSessions)
    throw new LaunchError(`Already ${cfg.maxSessions} sessions running — end one first`);

  const prompt = typeof req.prompt === "string" ? req.prompt.slice(0, 8000) : "";
  const words = [spec.bin, ...mode.args, ...(prompt.trim() ? spec.promptArgs.map((a) => (a === "$P" ? '"$P"' : a)) : [])];
  // The prompt travels in an environment variable and is unset before exec, so it never becomes
  // shell syntax and doesn't linger in the agent's environment.
  const script = `P="$RA_FIRST_PROMPT"; unset RA_FIRST_PROMPT; exec ${words.join(" ")}`;
  const base = req.name ? sanitizeName(req.name) : `${spec.bin}-${path.basename(real)}`;
  const session = createSession({
    name: uniqueName(base),
    cwd: real,
    agent: spec.bin,
    command: [loginShell(), "-lic", script],
    env: { ...process.env, RA_FIRST_PROMPT: prompt, HOME: process.env.HOME ?? os.homedir() },
    keepOnExit: true,
  });
  return { session, cwd: real, agent: req.agent };
}
