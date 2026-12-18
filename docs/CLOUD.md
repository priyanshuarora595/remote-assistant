# The relay

The relay is a small Cloudflare Worker (in [`relay/`](../relay)) that the phone opens as a website.
It holds accounts and the list of linked laptops, and passes **end-to-end encrypted** messages between
a laptop and its paired phones. It runs on Cloudflare's **free plan**. It sends email (sign-up,
recovery and deletion codes) through a free email provider.

## Deploy a relay

You need a free Cloudflare account (https://dash.cloudflare.com/sign-up). The Workers free plan
needs no card.

1. **Create your `workers.dev` address (once).** In the dashboard open **Workers & Pages**.
   Opening it the first time creates your subdomain. If you skip this, the deploy fails with
   `You need a workers.dev subdomain` (code 10063).
2. **Deploy**, from the repo folder:
   ```bash
   cd relay && npx wrangler login && cd ..
   openssl rand -base64 48 | (cd relay && npx wrangler secret put SESSION_SECRET)
   npm run relay:deploy
   ```
   It prints your relay URL, e.g. `https://ra-relay.<your-subdomain>.workers.dev`.
3. **Email** (needed for sign-up, account recovery and account deletion). Pick a free provider:
   - **Brevo** (no domain needed, 300 emails/day free). Sign up at brevo.com, verify your sender
     address under *Senders*, then create an API key under *SMTP & API*.
   - **Resend** (3,000 emails/month free, needs a domain you own). Add and verify the domain, then
     create an API key.

   - **Gmail (or any SMTP server)**, free, about 500 emails/day on a personal account.
     1. Turn on 2-Step Verification for the Google account.
     2. Create an **App Password** at https://myaccount.google.com/apppasswords. It's 16 letters;
        Google doesn't accept your normal password over SMTP.
     3. **Use a dedicated Gmail account for the relay**, not your personal one. An app password
        can also *read* that mailbox, so keep it on an account that holds nothing else.

   Then store the settings as secrets. Secrets aren't committed and can't be read back, even by you.
   ```bash
   cd relay
   # Brevo / Resend:
   npx wrangler secret put EMAIL_PROVIDER     # brevo  (or: resend)
   npx wrangler secret put EMAIL_FROM         # Remote Assistant <you@example.com>
   npx wrangler secret put EMAIL_API_KEY      # the provider's API key

   # …or Gmail / SMTP:
   npx wrangler secret put EMAIL_PROVIDER     # smtp
   npx wrangler secret put SMTP_HOST          # smtp.gmail.com
   npx wrangler secret put SMTP_PORT          # 465   (TLS; or 587 for STARTTLS)
   npx wrangler secret put SMTP_USER          # relay.account@gmail.com
   npx wrangler secret put SMTP_PASS          # the 16-letter app password
   npx wrangler secret put EMAIL_FROM         # Remote Assistant <relay.account@gmail.com>
   ```
   For SMTP, the relay always uses TLS (port 465) or upgrades with STARTTLS (587). With Gmail the
   *From* address must be that account (or one of its verified aliases).
   No redeploy is needed. Until email is configured, existing accounts can sign in, but new
   accounts and recovery are disabled. Codes sent from a free address can land in spam, so tell
   people to check there.
4. **Check it:** open the URL. You should see the *Remote Assistant* sign-in page.
   - A brand-new subdomain can show `ERR_SSL_VERSION_OR_CIPHER_MISMATCH` for a few minutes while
     Cloudflare issues its certificate. Just wait.
   - If an action says *SESSION_SECRET is not configured*, repeat the `secret put` line.

Then add laptops from the website (**+ Add a laptop**), or run `ra setup` on a laptop and give it this URL.

### Releases and the one-line installer

The relay serves the installer at `/install`. It downloads bundles from the **GitHub Releases** of
the repo set in `relay/wrangler.jsonc` (`"vars": { "RA_RELEASE_REPO": "owner/repo" }`). To publish
a release, bump the version and push a matching tag:

```bash
npm version 0.3.0 --no-git-tag-version && git commit -am "Release 0.3.0"
git tag v0.3.0 && git push origin main v0.3.0
```

`.github/workflows/release.yml` then builds four bundles (macOS Apple Silicon and Intel, Linux x64
and arm64). Each holds the app, its own Node.js runtime and a self-contained tmux. Every bundle is
smoke-tested on its own platform, and the workflow attaches them to the release with a
`SHA256SUMS` file. The installer and `ra update` refuse any download whose checksum doesn't match.
Building locally: `scripts/build-tmux.sh` (`build-tmux-linux.sh` via Docker), then
`scripts/build-bundle.sh <target>`.

### Updating the relay

`npm run relay:deploy` again. Deploying restarts the relay. Laptops notice through a heartbeat and
reconnect within about two minutes, and open phone pages reconnect by themselves.

### Running it locally (no Cloudflare account)

Put this in `relay/.dev.vars` (git-ignored):
```
SESSION_SECRET=<any 32+ characters>
EMAIL_PROVIDER=log
```
With `EMAIL_PROVIDER=log`, emails, codes included, are printed to the relay's console instead of sent.

```bash
npm run relay:dev                              # relay + phone app on http://localhost:8787
ra setup --relay http://localhost:8787         # in another terminal
```

Passkeys work on `localhost` in a desktop browser.

## Accounts

| | How it works |
|---|---|
| **Sign-up** | Username + email. A 6-digit code is emailed, and entering it proves the address is yours. Then you create a passkey (fingerprint / face). Each email can belong to only one account. |
| **Sign-in** | Passkey only. No password exists. |
| **Lost passkey** | *Lost your passkey?* → emailed code → create a new passkey. Old passkeys stop working, every browser signed in before is signed out, and a notice is emailed. Laptops keep their phone pairings. A *new* phone (or one whose passkey was deleted) pairs with *Pair this device* on the website, which someone at the laptop must approve, because email access alone never reaches a laptop. |
| **Delete account** | *Account* → *Delete my account*. Needs: signed in + emailed code + typing your username. It removes the account, passkeys and linked laptops from the relay, disconnects those laptops immediately, and emails a confirmation. Laptops keep their local files until `ra uninstall` (or `ra cloud logout`). |
| **Older accounts without an email** | The app asks you to add one (*Account* page, verified by code). |

**Codes:**
- 6 digits, valid 10 minutes, single use.
- 5 wrong tries burn the code.
- Stored only as a keyed hash, so a leaked database can't be brute-forced offline.

**No account probing:** "send code" gives the same answer whether or not an email has an account.
Signing up with a taken email sends that address a heads-up instead of a code.

**Rate limits** (per client IP, stored as a keyed hash, never the raw address):

| What | Limit |
|---|---|
| Emails sent to one address | 3 per 15 min (`RATE_EMAIL_PER_ADDRESS`) |
| Emails requested from one IP | 10 per hour (`RATE_EMAIL_PER_IP`) |
| Code checks | 30 per 15 min |
| Passkey sign-in / sign-up attempts | 30 per 10 min |
| Laptop link codes | 10 per 10 min; approvals 20 per 10 min |
| Connections | phone 300 / laptop 60 per 10 min |
| Account deletion | 5 per hour |

### What the relay stores

| Data | Notes |
|---|---|
| Username, email, random account ID | Email in plain text (needed to send codes) |
| Passkey **public** keys | Can verify a sign-in, can't create one |
| Laptops: name, owner, last seen, a **hash** of the laptop's token | |
| Pending codes and tickets | Keyed hashes, expire in 10–15 min |
| Rate-limit counters | Keyed hashes of IPs and emails, expire with their window |

It stores **no terminal output, no typed text, no Claude conversations and no encryption keys**.
Deleting an account removes all of its rows.

## Security model

```
Phone (web app)  ──wss──►  Relay (Worker + Durable Objects)  ◄──wss──  Laptop (ra daemon)
  device key                accounts, routing                           machine key, tmux
        └──────────────── end-to-end encrypted (relay sees ciphertext) ───────────────┘
```

| Can the relay (or someone who stole its database)… | |
|---|---|
| see which account owns which laptops, and when they're online | yes |
| read terminal output, typed input or Claude conversations | **no**: AES-256-GCM keys come from ECDH between the phone's and laptop's keys |
| pair a new phone with your laptop | **no**: pairing needs either a one-time secret the relay never sees (the QR's `#fragment`, or the token your browser added to the install command), or **approval at the laptop** after checking a 6-digit code. That code is derived from both devices' keys with a commit-reveal exchange, so a relay that swaps in its own keys makes the two screens show different codes (a 1-in-a-million guess per try, and the laptop allows 6 requests an hour) |
| grant typing, start sessions, or resume conversations | **no**: the laptop itself verifies a passkey check first |
| impersonate your laptop to your phone | **no**: the phone pins the laptop's key at pairing (from the QR, from a reply authenticated by the install token, or checked by the 6-digit code) |
| block or delay traffic | yes (detected, not preventable) |

The laptop also keeps its own protections:
- view-only by default, with a passkey check needed for control;
- only Claude Code, Codex or Gemini can be started, and only in allowed folders;
- `ra lock`, `ra revoke`;
- the audit log.

**Known gap of a web app:** the phone's code is downloaded from the relay. Someone who fully took
over *your* relay could serve modified code to capture keys the next time you open the page. A
stolen database or logged traffic, on the other hand, reveals nothing. A native app closes this gap.

The protocol is in [`src/shared/e2e.ts`](../src/shared/e2e.ts). It's a Noise-KK-style handshake with
forward secrecy, built on WebCrypto with no dependencies. **It hasn't been externally reviewed yet.**

## Free-tier budget

Idle connections cost nothing (WebSocket hibernation). Terminal output is batched (25 ms) to keep
message counts low, and the laptop's heartbeat is one message a minute. Cloudflare's free daily
request allowance covers personal use and a small team comfortably. Check the current limits on
Cloudflare's pricing page before inviting many people.

## Troubleshooting

| Symptom | Cause, fix |
|---|---|
| Deploy: `You need a workers.dev subdomain` | Open **Workers & Pages** in the dashboard once, then deploy again |
| Phone: `ERR_SSL_VERSION_OR_CIPHER_MISMATCH` | New subdomain, certificate still being issued. Wait a few minutes. |
| Sign-up / recovery: *This relay can't send email yet* | Configure email (Deploy, step 3) |
| No code arrives | Check spam; wait for the rate limit (3 per address per 15 min); check the provider's dashboard |
| *Couldn't send the email* with Gmail | Wrong or revoked app password, or 2-Step Verification is off. Create a new app password and run `wrangler secret put SMTP_PASS` again. |
| Phone: *This laptop was removed from your account* | The laptop or account was deleted on the website. On the laptop: `ra setup` to link again |
| Phone: stuck at *Connecting securely…* | The laptop reconnects automatically within about 2 min. To speed it up: `ra service restart`. Check with `ra doctor`. |
| Phone: *Laptop is offline* | The laptop is asleep or the daemon isn't running: `ra doctor` |
| Phone: *doesn't recognise this device* | It was unpaired (`ra revoke`). Tap **Pair this device again** and approve on the laptop. |
| *Pair this device*: no window appears on the laptop | No desktop session (SSH, Linux without zenity). Run `ra approve` in the laptop's terminal. Requests expire after 2 minutes. |
| Pairing: *Pairing failed or expired* | The QR is single-use and expires in 10 minutes. Run `ra pair` again, or use *Pair this device* on the website. |
| Two laptops with the same name | Left over from versions before 0.2, where re-linking added a new entry. Open the stale one (it stays offline) → *Remove from account*. Re-linking now updates the existing entry. |
| Install page: *couldn't pair automatically* | Keep the *Add a laptop* page open until the install finishes. Otherwise tap **Pair this device** and approve on the laptop. |
| + New: *outside the folders the phone may use* | Allow it on the laptop: `ra projects add <folder>` |

## Before inviting other people

- [ ] External review of `src/shared/e2e.ts`, or switch to an audited Noise implementation
- [x] Rate limiting (sign-up, sign-in, codes, links, connections)
- [x] Account recovery by email; account deletion
- [ ] **Multiple devices per account:** add a second passkey from a signed-in device (e.g. a laptop
      browser and a phone, or an iPhone and an Android phone). Passkeys already sync within one
      ecosystem (Google / iCloud).
- [x] Remove, rename and re-pair laptops from the website; re-linking without duplicates
- [ ] Web Push notifications (payload without terminal content)
- [ ] Terms, privacy policy, a security contact
- [ ] Native mobile app
