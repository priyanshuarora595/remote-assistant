/**
 * Which folders the phone may start sessions in. Nothing here assumes a folder layout:
 *   1. folders where ra sessions have run (history kept by ra),
 *   2. folders where Claude Code has been used (from its conversations),
 *   3. sub-folders of the project roots the user configured (`ra setup` / `ra projects add`).
 * The laptop re-derives this list on every start, so the phone can only pick from it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths, type Config } from "./config.js";

export interface Project {
  path: string;
  name: string;
  /** Path with ~ for display. */
  label: string;
  recent: boolean;
  lastUsed?: number;
}

const MAX_HISTORY = 200;
const MAX_PROJECTS = 300;
const SKIP_DIRS = new Set(["node_modules", "venv", ".venv", "__pycache__", "dist", "build", "target", "vendor", "Library", "Applications"]);

/** Common places people keep code; `ra setup` suggests the ones that exist on this machine. */
export const ROOT_SUGGESTIONS = ["code", "projects", "Projects", "src", "dev", "Developer", "workspace", "repos", "git", "GitHub", "Documents/GitHub", "work"];

export const tilde = (p: string) => {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};

export function expandHome(p: string) {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function realDir(p: string): string | null {
  try {
    const r = fs.realpathSync(p);
    return fs.statSync(r).isDirectory() ? r : null;
  } catch {
    return null;
  }
}

/** The home folder itself and filesystem roots are too broad to start sessions in. */
function tooBroad(real: string) {
  const home = realDir(os.homedir()) ?? os.homedir();
  return real === home || real === path.parse(real).root || real === path.dirname(home);
}

// ---------- ra history ----------
function readHistory(): { path: string; lastUsed: number }[] {
  try {
    return JSON.parse(fs.readFileSync(paths.projectHistory, "utf8"));
  } catch {
    return [];
  }
}

/** Remember a folder an ra session ran in. Never throws. */
export function recordProject(dir: string) {
  try {
    const real = realDir(dir);
    if (!real || tooBroad(real)) return;
    const list = readHistory().filter((x) => x.path !== real);
    list.unshift({ path: real, lastUsed: Date.now() });
    fs.writeFileSync(paths.projectHistory, JSON.stringify(list.slice(0, MAX_HISTORY), null, 2), { mode: 0o600 });
  } catch {}
}

// ---------- roots ----------
function scanRoot(root: string, add: (p: string) => void) {
  let count = 0;
  const walk = (dir: string, depth: number) => {
    if (count > MAX_PROJECTS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const p = path.join(dir, e.name);
      const isRepo = fs.existsSync(path.join(p, ".git"));
      // Every direct child of a root is a project; deeper folders only if they're git repos.
      if (depth === 1 || isRepo) (add(p), count++);
      if (!isRepo && depth < 3) walk(p, depth + 1);
    }
  };
  walk(root, 1);
}

export function listProjects(cfg: Config, claudeDirs: { path: string; lastUsed: number }[] = []): Project[] {
  const out = new Map<string, Project>();
  const add = (p: string, recent: boolean, lastUsed?: number) => {
    const real = realDir(p);
    if (!real || tooBroad(real)) return;
    const prev = out.get(real);
    if (prev) {
      prev.recent ||= recent;
      if (lastUsed && (!prev.lastUsed || lastUsed > prev.lastUsed)) prev.lastUsed = lastUsed;
      return;
    }
    out.set(real, { path: real, name: path.basename(real), label: tilde(real), recent, lastUsed });
  };
  for (const h of readHistory()) add(h.path, true, h.lastUsed);
  for (const c of claudeDirs) add(c.path, true, c.lastUsed);
  for (const r of cfg.projectRoots) {
    const root = realDir(expandHome(r));
    if (root) scanRoot(root, (p) => add(p, false));
  }
  return [...out.values()]
    .sort((a, b) => Number(b.recent) - Number(a.recent) || (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.label.localeCompare(b.label))
    .slice(0, MAX_PROJECTS);
}

/** Real paths of the configured roots that exist. */
export function rootPaths(cfg: Config): string[] {
  return cfg.projectRoots.map((r) => realDir(expandHome(r))).filter((r): r is string => !!r);
}

/**
 * May the phone start a session in this (real) folder? Yes if it's offered in the list, or anywhere
 * inside a configured project root. Never the home folder itself or a filesystem root.
 */
export function folderAllowed(cfg: Config, real: string, listed: Project[]): boolean {
  if (tooBroad(real)) return false;
  if (listed.some((p) => p.path === real)) return true;
  return rootPaths(cfg).some((root) => real === root || real.startsWith(root + path.sep));
}

/** Root suggestions that exist on this machine. */
export function suggestedRoots(): string[] {
  return ROOT_SUGGESTIONS.map((r) => path.join(os.homedir(), r)).filter((p) => realDir(p));
}
