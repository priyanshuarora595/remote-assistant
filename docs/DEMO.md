# Demo runbook

About 7 minutes: following and controlling a laptop's Claude Code from a phone, through an
end-to-end encrypted relay.

## Before the demo

- [ ] `ra doctor` reports **All good**: relay connected, a phone paired, project roots set.
- [ ] Phone: the relay site is on the home screen (browser menu → *Add to Home screen*), and you've
      signed in once today.
- [ ] Claude hooks installed (`ra setup`, step 5), so the phone shows **needs you** the moment
      Claude asks for permission.
- [ ] Laptop: run `caffeinate -dis &` so it can't sleep, and turn on Do Not Disturb.
- [ ] Put the phone on the projector:
  - **Android:** `brew install scrcpy`, enable USB debugging, run `scrcpy`.
  - **iPhone:** connect by cable → QuickTime → *New Movie Recording* → camera: your iPhone.
- [ ] Pick a project with a small, safe task, e.g. "add a unit test for X and run the tests".
- [ ] Optional: have a Claude conversation open in a VS Code panel, for step 4.

## The demo

| # | Laptop | Phone | Say |
|---|---|---|---|
| 1 | `cd ~/code/demo-project && ra claude`, give it the task | — | "This is just Claude Code, inside a session my phone can reach." |
| 2 | — | Open the app, then your laptop | "The laptop opens no ports. It connects out to my relay, and everything's encrypted end to end, so the relay can't read any of this." |
| 3 | — | Session list: **running**, then **needs you** | "It tells me when Claude is waiting for me." |
| 4 | — | Scroll to **Claude conversations**, open the VS Code one | "It even finds conversations running in VS Code. I can follow them live." |
| 5 | — | Open the live session: **view only** | "By default I can only watch." |
| 6 | — | **Control** → fingerprint → approve with `1` / `y` | "Typing needs a fresh fingerprint, and the laptop itself checks it." |
| 7 | Screen updates live | Type a follow-up → **Send** | "Same session on both screens." |
| 8 | — | **+ New** → pick a folder → **Plan** → first message → Start | "I can start a new Claude from my phone, but only in folders the laptop allows, and never with permissions skipped." |
| 9 | `ra lock` | Disconnected instantly | "Kill switch. Lost phone? One command." |
| 10 | `ra unlock` · `tail -3 ~/.remote-assistant/audit.log` | — | "Everything done remotely is logged on the laptop." |

## If something goes wrong

| Symptom | Fix |
|---|---|
| Stuck at *Connecting securely…* | `ra service restart` on the laptop (it also recovers by itself within about 2 min) |
| *Laptop is offline* | `ra doctor`; check the laptop is awake and online |
| *View only — take control to type* | Tap **Control** and confirm the fingerprint |
| Session not in the list | It was started outside `ra`: find it under *Claude conversations* → **Continue on phone** |
| + New: folder refused | `ra projects add <folder>` on the laptop |
| Anything else | `ra doctor` |

## After the demo

```bash
ra ls                 # see what's running
ra kill <name>        # end demo sessions (or End on the phone)
ra devices            # remove any borrowed phone: ra revoke <id> (or on that phone: Laptop settings → Unpair)
```
