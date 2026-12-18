import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** All state lives in one private directory (mode 0700). Override with RA_HOME. */
export const HOME = process.env.RA_HOME ?? path.join(os.homedir(), ".remote-assistant");

export const paths = {
  home: HOME,
  config: path.join(HOME, "config.json"),
  audit: path.join(HOME, "audit.log"),
  adminSocket: path.join(HOME, "admin.sock"),
  tmuxConf: path.join(HOME, "tmux.conf"),
  lockFile: path.join(HOME, "LOCKED"),
  projectHistory: path.join(HOME, "projects.json"),
  pidFile: path.join(HOME, "daemon.pid"),
};

export interface Config {
  /** How long "control mode" (typing, starting/ending sessions) lasts after a passkey check. */
  writeGrantMinutes: number;
  /** Regexes (case-insensitive) that mean "this terminal is waiting for you". */
  waitingPatterns: string[];
  /**
   * Folders whose sub-folders the phone may start sessions in (set by `ra setup` / `ra projects add`).
   * Folders where you've already used Claude Code or ra are allowed too.
   */
  projectRoots: string[];
  /** Limit on running sessions when starting one from the phone. */
  maxSessions: number;
}

export const DEFAULT_CONFIG: Config = {
  writeGrantMinutes: 10,
  projectRoots: [],
  maxSessions: 10,
  waitingPatterns: [
    "\\(y/n\\)",
    "\\[y/n\\]",
    "do you want to",
    "proceed\\?",
    "allow (once|always)",
    "approve",
    "press enter",
    "waiting for (your )?input",
    "❯ *1\\.",
  ],
};

export function ensureHome(): void {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.chmodSync(HOME, 0o700);
}

export function loadConfig(): Config {
  ensureHome();
  if (!fs.existsSync(paths.config)) return { ...DEFAULT_CONFIG, projectRoots: [] };
  const raw = JSON.parse(fs.readFileSync(paths.config, "utf8"));
  // Keep only known settings (older versions stored local-mode settings that no longer exist).
  const known = Object.fromEntries(Object.entries(raw).filter(([k]) => k in DEFAULT_CONFIG));
  return { ...DEFAULT_CONFIG, ...known } as Config;
}

export function saveConfig(cfg: Config): void {
  ensureHome();
  writePrivate(paths.config, JSON.stringify(cfg, null, 2) + "\n");
}

/** Atomic write with owner-only permissions. */
export function writePrivate(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
