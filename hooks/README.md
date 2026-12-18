# Agent hooks (optional)

Every session works without hooks: the daemon detects "waiting for you" from the screen
(`waitingPatterns` in `~/.remote-assistant/config.json`). Hooks make it exact and instant.

All hooks call `ra notify`. Inside an ra session `$RA_SESSION` is set, so the daemon knows which
session to flag. Outside ra sessions `ra notify` does nothing and exits 0, so it is safe to
configure globally. It never blocks the agent (1.5 s timeout, errors swallowed).

| Tool        | Where                         | Snippet |
|-------------|-------------------------------|---------|
| Claude Code | `~/.claude/settings.json`     | [claude-settings.json](claude-settings.json): merge the `hooks` key |
| Codex CLI   | `~/.codex/config.toml`        | [codex-config.toml](codex-config.toml) |
| Gemini CLI  | `~/.gemini/settings.json`     | If your version supports hooks, point its notification / after-agent hook at `ra notify`. Otherwise screen detection covers it. |
| Anything    | your script                   | `ra notify "build finished"` |

`ra notify` accepts a plain message, or a JSON payload as an argument or on stdin. It recognises
Claude (`hook_event_name`, `message`) and Codex (`type: agent-turn-complete`) payloads.
