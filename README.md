# remote-assistant (`ra`)

Watch and control terminal sessions on your laptop from your phone: Claude Code, Codex, Gemini CLI,
or any command. Everything runs on the laptop; the phone is a remote screen and keyboard.

```
Phone (web app)  ──►  Relay (your Cloudflare Worker, free)  ◄──  Laptop: ra daemon ── tmux sessions
                              routes ciphertext only                 outbound connection only
       └────────────────── end-to-end encrypted: the relay can't read or type ──────────────────┘
```

## What you can do from the phone

- **Live sessions:** see every `ra` session with its status (*running*, *needs you*, *idle*,
  *exited*) and a preview. Tap one to watch it live.
- **Control:** tap **Control**, then confirm with your fingerprint or face. You can type with the
  compose box and the key bar (`Esc`, `Tab`, `⇧Tab`, arrows, `^C`, `y`/`n`, `1`/`2`/`3`), scroll back,
  or **End** the session.
- **Claude conversations:** every recent Claude Code conversation on the laptop is listed,
  including ones in VS Code panels or other terminals. You can follow one live, read-only, then tap
  **Continue on phone** to resume it in an `ra` session.
- **+ New:** start Claude Code, Codex or Gemini CLI in a project folder. You can pick a Claude mode
  (Default, Plan, Accept edits) and send a first message.
- **Alerts:** with the optional hooks, the list shows *needs you* the moment Claude asks for
  permission or finishes.

## Setup

**1. A relay (once per person or team, free).** Deploy it to your Cloudflare account; see
[docs/CLOUD.md](docs/CLOUD.md#deploy-a-relay). You get a URL like
`https://ra-relay.<your-subdomain>.workers.dev`.

**2. Each new user (about 2 minutes), with no repo, Node or Homebrew needed:**

1. Open the relay's website (on your phone or any browser), create an account, and tap
   **+ Add a laptop**. Name the laptop and this device, then tap **Create install commands**.
2. Copy the **Quick install** command (single use, valid 10 minutes) and paste it into the
   laptop's Terminal (**macOS or Linux**):
   ```bash
   curl -fsSL https://ra-relay.<your-subdomain>.workers.dev/install | sh -s -- K7QF2-MXP9A <pairing-token>
   ```
3. It downloads the bundle for this machine and checks its SHA-256. It installs into
   `~/.remote-assistant` (no admin password), links the laptop to your account, and starts it in
   the background.
4. Keep the website open: it pairs itself with the laptop. Tap **Finish with fingerprint / face**.
   Done, with no QR code. Add more phones later with **Pair this device** (below).

If the quick install doesn't work on a machine, the same page offers **Install from source**: it
builds from this repo with the laptop's own Node.js 22+ and tmux (installing them if needed).

The bundle includes its own Node.js and tmux. Updates: **`ra update`**. Health check:
**`ra doctor`**. Remove everything (including the laptop from your account): **`ra uninstall`**.

On Linux the daemon runs as a systemd user service. Without systemd (some containers, WSL) it
starts in the background, and `ra serve` brings it back after a reboot. **Windows** is planned
(phase 2).

<details><summary>Developers: run from a source checkout</summary>

```bash
git clone https://github.com/priyanshuarora595/remote-assistant.git && cd remote-assistant
./install.sh            # npm install, build, `npm link`, then `ra setup` (asks for the relay URL)
```

`ra setup` steps: prerequisites → relay URL → link the laptop (QR + approval on the website) →
background service → folders & integrations → pair a phone (*Pair this device* on the website,
approved on the laptop; or a QR code). Use `--yes` to accept defaults and
`--no-service` to run the daemon yourself.
</details>

## Daily use

```bash
ra claude                     # = claude, but reachable from the phone (any command works)
ra codex resume --last        # arguments pass through
ra run --name tests -- npm test -- --watch
ra ls                         # list sessions
ra attach <name>              # attach this terminal (detach: Ctrl-b d)
ra kill <name>                # end a session
```

With the shell integration (offered by `ra setup`, or `eval "$(ra shell-init)"` in `~/.zshrc`),
typing plain `claude`, `codex` or `gemini` starts them inside `ra` automatically. Bypass it with
`RA_BYPASS=1 claude`.

**A session already running elsewhere**, e.g. a VS Code panel, can't be attached directly. Either
follow it on the phone under *Claude conversations* and tap **Continue on phone**, or quit it and
run `ra claude --continue` in that folder.

### Which folders the phone can start sessions in

Nothing here assumes a folder layout. The phone is offered:
- folders where you've used Claude Code or `ra`;
- anything inside the **project roots** you allow (`ra setup` suggests common ones that exist on
  your machine).

```bash
ra projects                   # what the phone can see
ra projects add ~/code        # allow everything under ~/code (typed paths included)
ra projects remove ~/code
```

The laptop re-checks the real path on every start: no `../` or symlink escapes, never your home
folder itself.

## Managing laptops and phones

- **Pair another phone** (or re-pair after deleting its passkey): open the website on it, tap the
  laptop → **Pair this device**. The laptop shows a window (or run `ra approve` in its terminal);
  check that it shows the same 6-digit code as the phone, then approve.
- **Rename, unpair or remove a laptop:** open it on the website → *Laptop settings*. *Remove from
  account* also works for laptops that are off or gone; to remove it from the laptop itself too, run `ra uninstall` there (that also removes it from the account).
- **Reinstalling or re-linking** the same laptop (`ra setup`, `ra cloud login`, or the install command
  again) updates its existing entry instead of adding a duplicate, and paired phones keep working.

## Security

| | |
|---|---|
| **Accounts** | No passwords: passkeys only, plus a verified email for **recovery** (emailed code → new passkey; old ones revoked, everyone signed out) and **deletion** (code + typing your username removes everything from the relay). Rate-limited, and nobody can probe which emails have accounts. See [docs/CLOUD.md](docs/CLOUD.md#accounts). |
| **No open ports** | The daemon listens on nothing. It makes one outbound connection to the relay; the CLI talks to it over a Unix socket (`0600`). |
| **End-to-end encryption** | Phone and laptop agree on AES-256-GCM keys (ECDH P-256 + HKDF) that the relay never has. Replayed, reordered or tampered messages are rejected. |
| **Pairing** | An account login alone gets nothing: each phone or browser is paired with each laptop. Three ways, none of which the relay can fake: **(1)** the browser where you created the install command pairs automatically, with a secret it generated itself and put in the command (never sent to the relay); **(2)** *Pair this device* on the website, which the laptop must **approve** after you check that both screens show the same 6-digit code; **(3)** scanning the QR from `ra pair` (secret in the URL `#fragment`, which browsers never send to servers). |
| **The laptop decides** | View-only by default. Typing, starting and ending sessions, and resuming conversations need a fresh passkey check that **the laptop verifies**. That grant lasts 10 minutes. |
| **Starting sessions** | Only Claude Code, Codex and Gemini CLI; no plain shell. Only allowed folders. Claude modes limited to Default, Plan and Accept edits (never skip-permissions). The first message is passed as data, never as shell code. |
| **Kill switch** | `ra lock` disconnects every phone immediately and refuses them until `ra unlock`. `ra revoke <id>` unpairs a phone. |
| **Audit log** | `~/.remote-assistant/audit.log` (`0600`) records pairings, control grants, every input typed remotely, and sessions started, ended or resumed. Terminal output is never stored. |
| **Resilience** | The laptop heartbeats the relay and reconnects automatically if the connection silently dies, e.g. after a relay redeploy. |

The one known gap of a web app: the phone's code is downloaded from the relay, so whoever fully
controls the relay could serve modified code. Run your own relay. A native app is on the roadmap.
Details are in [docs/CLOUD.md](docs/CLOUD.md#security-model).

## Commands

`ra help` lists every command; the website has the same list under **Help**, with copy buttons
and how-tos.

```
ra setup | doctor | update            set up, check, update
ra teardown | uninstall               undo setup (keeps the app) | remove everything
ra <cmd> | run | ls | attach | kill   sessions
ra pair | devices | revoke <id>       phones (or "Pair this device" on the website)
ra approve | deny                     answer a "Pair this device" request from the website
ra lock | unlock | status             kill switch and status
ra projects [add|remove <folder>]     folders the phone may start sessions in
ra cloud login <url> | status | logout   relay link (ra setup does this)
ra serve | service install|uninstall|restart   the daemon
ra notify | shell-init                integrations (hooks/README.md)
```

## Configuration: `~/.remote-assistant/config.json`

| Key | Default | |
|---|---|---|
| `projectRoots` | `[]` | Folders whose contents the phone may start sessions in (`ra projects`) |
| `maxSessions` | `10` | Limit when starting sessions from the phone |
| `writeGrantMinutes` | `10` | How long control lasts after a passkey check |
| `waitingPatterns` | see file | Regexes that mark a session as *needs you* |

Restart the daemon after editing: `ra service restart`.

## Development

```bash
npm run build          # daemon/CLI (tsc) + phone app (vite → relay/public)
npm test               # crypto, integrations, core (sessions, launch rules, conversations), re-link safety
npm run test:browser   # headless Chrome against a local relay: full flow + accounts (sign-up, recovery, deletion, limits)
npm run test:install   # the one-line installer end to end on macOS + Linux (Docker); build bundles first
node test/install-source-e2e.mjs   # the build-from-source installer, macOS + Linux (Docker)
npm run relay:dev      # local relay + phone app on http://localhost:8787
npm run relay:deploy   # deploy the relay (Cloudflare)
```

Layout:
- `src/cli.ts`: the `ra` command.
- `src/setup.ts`: setup, doctor, teardown and uninstall.
- `src/shared/commands.ts`: every command, for `ra help` and the website's Help page.
- `src/server/`: the daemon (admin socket, session status, audit log).
- `src/cloud/`: relay connector, pairing (QR, install token, approval on the laptop) and linking.
- `src/shared/e2e.ts`: end-to-end encryption.
- `src/launch.ts`, `src/projects.ts`: starting sessions and allowed folders.
- `src/conversations.ts`: Claude conversation discovery.
- `relay/`: the Cloudflare Worker, including the installer it serves (`relay/src/install.ts`).
- `scripts/`: release bundles (`build-tmux.sh`, `build-bundle.sh`); `.github/workflows/release.yml` publishes them.
- `web/`: the phone app.
- `hooks/`: agent integrations.

## Roadmap

- Multiple devices per account (add a second passkey from a signed-in device)
- Web Push notifications when a session needs you, with no terminal content in the payload
- Favourite folders and saved presets for **+ New**; Codex and Gemini conversation discovery
- External review of the encryption protocol (or switching to an audited Noise implementation)
- Native mobile app
