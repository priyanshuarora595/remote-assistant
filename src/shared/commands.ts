/**
 * Every `ra` command, grouped. One list for both `ra help` (src/cli.ts) and the website's Help page
 * (web/cloud/main.ts), so the two can't drift apart. No imports: it runs in Node and the browser.
 */
export interface CommandHelp {
  /** The command as typed, with <placeholders> and [optional] parts. */
  cmd: string;
  desc: string;
}
export interface CommandGroup {
  title: string;
  /** One line shown under the title on the website. */
  intro?: string;
  items: CommandHelp[];
}

export const COMMAND_GROUPS: CommandGroup[] = [
  {
    title: "Run programs",
    intro: "Start Claude Code, Codex, Gemini CLI or anything else in a session your phone can reach.",
    items: [
      { cmd: "ra claude", desc: "Start Claude Code in a new session and attach (any command works: ra codex, ra gemini, …)" },
      { cmd: "ra run [--name N] [--detach] -- <command>", desc: "Run any command in a session, optionally named or in the background" },
      { cmd: "ra ls", desc: "List sessions" },
      { cmd: "ra attach [name]", desc: "Attach this terminal to a session (detach again: Ctrl-b d)" },
      { cmd: "ra kill <name>", desc: "End a session" },
    ],
  },
  {
    title: "Phones & security",
    intro: "Pairing a phone is easiest from the website: open the laptop there and tap “Pair this device”.",
    items: [
      { cmd: "ra approve", desc: "Approve a “Pair this device” request (if no window popped up); check the 6-digit code matches" },
      { cmd: "ra deny", desc: "Refuse a pairing request" },
      { cmd: "ra pair", desc: "Show a QR code to pair a phone instead (single use, 10 minutes)" },
      { cmd: "ra devices", desc: "Phones and browsers paired with this laptop" },
      { cmd: "ra revoke <id>", desc: "Unpair one and disconnect it now" },
      { cmd: "ra lock", desc: "Kill switch: disconnect every phone and refuse them" },
      { cmd: "ra unlock", desc: "Allow phones again after ra lock" },
    ],
  },
  {
    title: "Folders the phone may use",
    items: [
      { cmd: "ra projects", desc: "Folders the phone can start new sessions in" },
      { cmd: "ra projects add <folder>", desc: "Allow the sub-folders of <folder> (e.g. ~/code)" },
      { cmd: "ra projects remove <folder>", desc: "Stop allowing them" },
    ],
  },
  {
    title: "Health & updates",
    items: [
      { cmd: "ra doctor", desc: "Check that everything works, with a fix for anything that doesn't" },
      { cmd: "ra status", desc: "Daemon and relay connection status" },
      { cmd: "ra update", desc: "Update to the latest release" },
      { cmd: "ra version", desc: "Show the installed version" },
      { cmd: "ra service restart", desc: "Restart the background daemon" },
      { cmd: "ra service install|uninstall", desc: "Start the daemon at login, or stop doing that (launchd on macOS, systemd on Linux)" },
      { cmd: "ra serve", desc: "Run the daemon in the foreground instead" },
    ],
  },
  {
    title: "Setup & removal",
    items: [
      { cmd: "ra setup [--relay URL] [--yes] [--no-service]", desc: "Guided setup: relay, link, service, folders, phone (safe to re-run)" },
      { cmd: "ra cloud login <relay-url>", desc: "Link this laptop to your account on a relay (ra setup does this)" },
      { cmd: "ra cloud status", desc: "Relay link and connected phones" },
      { cmd: "ra cloud logout", desc: "Unlink this laptop and forget its paired phones" },
      { cmd: "ra teardown", desc: "Stop and remove the service, shell and agent integrations; keeps the app and data" },
      { cmd: "ra uninstall", desc: "Remove everything: the above, plus the laptop from your account, its data and the ra command" },
    ],
  },
  {
    title: "Integrations",
    items: [
      { cmd: "ra notify [message]", desc: "Mark the current session as needing you (used by agent hooks)" },
      { cmd: "ra shell-init", desc: "Shell functions that make claude/codex/gemini start inside ra (bypass once: RA_BYPASS=1 claude)" },
    ],
  },
];

/** The groups as plain text for `ra help`. */
export function commandHelpText(width = 30): string {
  return COMMAND_GROUPS.map(
    (g) =>
      `${g.title}\n` +
      g.items.map((i) => (i.cmd.length < width ? `  ${i.cmd.padEnd(width)} ${i.desc}` : `  ${i.cmd}\n  ${" ".repeat(width)} ${i.desc}`)).join("\n")
  ).join("\n\n");
}
