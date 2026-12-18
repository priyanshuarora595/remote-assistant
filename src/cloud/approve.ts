/**
 * Asks the person at the laptop to approve a device that wants to pair from the website.
 * macOS: a native dialog. Linux desktops: zenity, when available. Otherwise (headless, or
 * RA_APPROVE_UI=none) the request waits for `ra approve` / `ra deny` in a terminal.
 * The device name and code are passed as arguments, never spliced into script text.
 */
import { execFile, spawnSync } from "node:child_process";

export type Answer = "approve" | "deny" | "timeout" | "unavailable";

const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

function hasCommand(cmd: string) {
  return spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;
}

export function approvalUiAvailable(): boolean {
  if (process.env.RA_APPROVE_UI === "none") return false;
  if (process.platform === "darwin") return true;
  if (process.platform === "linux") return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && hasCommand("zenity");
  return false;
}

export function askApproval(name: string, code: string, ttlMs: number): Promise<Answer> {
  if (!approvalUiAvailable()) return Promise.resolve("unavailable");
  const seconds = Math.max(10, Math.floor(ttlMs / 1000) - 5);
  const message =
    `“${name}” wants to pair with this laptop, so it can watch and control your terminal sessions through Remote Assistant.\n\n` +
    `Code shown on that device:   ${spaced(code)}\n\n` +
    `Only click Pair if the codes match and the device is yours.`;

  return new Promise((resolve) => {
    if (process.platform === "darwin") {
      const script = [
        "on run argv",
        `display dialog (item 1 of argv) with title "Remote Assistant — pair a device" buttons {"Deny", "Pair"} default button "Deny" cancel button "Deny" with icon caution giving up after ${seconds}`,
        "end run",
      ];
      execFile("osascript", [...script.flatMap((l) => ["-e", l]), message], { timeout: ttlMs }, (err, stdout) => {
        if (err) return resolve("deny"); // Deny (cancel button) or the dialog was closed
        if (/gave up:true/.test(stdout)) return resolve("timeout");
        resolve(/button returned:Pair/.test(stdout) ? "approve" : "deny");
      });
      return;
    }
    const markup = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    execFile(
      "zenity",
      ["--question", "--title=Remote Assistant — pair a device", `--text=${markup}`, "--ok-label=Pair", "--cancel-label=Deny", `--timeout=${seconds}`, "--width=420"],
      { timeout: ttlMs },
      (err) => {
        const code = (err as { code?: number } | null)?.code;
        resolve(!err ? "approve" : code === 5 ? "timeout" : "deny");
      }
    );
  });
}
