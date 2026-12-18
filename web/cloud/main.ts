import "@xterm/xterm/css/xterm.css";
import "../src/style.css";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api, NotLoggedIn, type Session } from "../src/api";
import { ago, h } from "../src/dom";
import { openTerminal } from "../src/terminal";
import { cloudTransport, conversationBackend, endSession, launchOptions, openChannel, pair, releaseControl, requestPairing, startRemoteSession, takeControl } from "./channel";
import { openLaunchForm } from "../src/launch";
import { conversationSection, openConversation, type ConvSummary } from "../src/conversations";
import { deletePairing, getPairing } from "./keystore";
import { randomB64u } from "../../src/shared/e2e";
import { COMMAND_GROUPS } from "../../src/shared/commands";

interface Machine {
  id: string;
  name: string;
  created: number;
  last_seen: number | null;
  online: boolean;
}
interface Me {
  user: { id: string; username: string; email: string | null } | null;
  emailEnabled?: boolean;
  machines?: Machine[];
}

const app = document.getElementById("app")!;
let teardown: (() => void) | null = null;
/** Control grants by machine, as reported by the laptop. */
const grants = new Map<string, number>();
const RETURN_KEY = "ra-return-to";
/** Last conversation list per laptop, to open a conversation with its details. */
const convCache = new Map<string, ConvSummary[]>();

function mount(...nodes: Node[]) {
  teardown?.();
  teardown = null;
  app.replaceChildren(...nodes);
}
const errorBox = (e: unknown) => h("p", { class: "error" }, e instanceof Error ? e.message : String(e));
const logo = () => h("div", { class: "logo" }, ">_");
const origin = location.origin;

// ---------------------------------------------------------------------------
// Account: sign up / sign in with a passkey
// ---------------------------------------------------------------------------
type AuthMode = "signin" | "signup" | "recover";

/** Asks the relay to email a code, then shows a box to enter it. Resolves with the verify result. */
function emailCodeStep(purpose: string, email: string, status: HTMLElement): Promise<{ ticket?: string; ok?: true }> {
  return new Promise((resolve, reject) => {
    const code = h("input", { inputMode: "numeric", autocomplete: "one-time-code", maxLength: 6, placeholder: "6-digit code" });
    const go = h("button", { class: "primary" }, "Verify code");
    const resend = h("button", { class: "ghost small" }, "Send a new code");
    const msg = h("div");
    const send = async () => {
      msg.replaceChildren(h("p", { class: "muted small" }, "Sending…"));
      try {
        await api("/api/email/start", { purpose, email });
        msg.replaceChildren(h("p", { class: "muted small" }, `If ${email} can receive it, a code is on its way (check spam too). It expires in 10 minutes.`));
      } catch (e) {
        msg.replaceChildren(errorBox(e));
      }
    };
    go.onclick = async () => {
      go.disabled = true;
      try {
        resolve(await api("/api/email/verify", { purpose, email, code: code.value.trim() }));
      } catch (e) {
        msg.replaceChildren(errorBox(e));
        go.disabled = false;
        if (/expired|Too many/.test(String((e as Error).message))) code.value = "";
      }
    };
    resend.onclick = send;
    status.replaceChildren(h("label", { class: "field" }, "Code from your email", code), go, resend, msg);
    send().catch(reject);
    code.focus();
  });
}

function authView(reason?: string, mode: AuthMode = "signin", emailEnabled = true) {
  const status = h("div");
  const done = () => {
    const back = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    if (back && back !== location.hash) location.hash = back;
    else route();
  };
  const tabs = h(
    "div",
    { class: "chips" },
    ...(["signin", "signup"] as const).map((m) =>
      h("button", { class: `chip-btn${mode === m ? " selected" : ""}`, onclick: () => authView(reason, m, emailEnabled) }, m === "signin" ? "Sign in" : "Create account")
    )
  );
  const body: Node[] = [];

  if (mode === "signin") {
    const btn = h("button", { class: "primary" }, "Sign in with passkey");
    btn.onclick = async () => {
      btn.disabled = true;
      status.replaceChildren();
      try {
        const { flowId, options } = await api<any>("/api/account/login/options", {});
        const response = await startAuthentication({ optionsJSON: options });
        await api("/api/account/login/verify", { flowId, response });
        done();
      } catch (e) {
        status.replaceChildren(errorBox(e));
        btn.disabled = false;
      }
    };
    body.push(btn, h("button", { class: "ghost small", onclick: () => authView(reason, "recover", emailEnabled) }, "Lost your passkey?"));
  } else if (mode === "signup") {
    const username = h("input", { placeholder: "choose a username", autocapitalize: "off", autocomplete: "username", spellcheck: false, maxLength: 32 });
    const email = h("input", { type: "email", placeholder: "you@example.com", autocapitalize: "off", autocomplete: "email", maxLength: 254 });
    const btn = h("button", { class: "primary" }, "Email me a code");
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const v = await emailCodeStep("signup", email.value.trim(), status);
        status.replaceChildren(h("p", { class: "muted" }, "Email verified. Now create your passkey (fingerprint / face)…"));
        const { flowId, options } = await api<any>("/api/account/register/options", { username: username.value, ticket: v.ticket });
        const response = await startRegistration({ optionsJSON: options });
        await api("/api/account/register/verify", { flowId, response });
        done();
      } catch (e) {
        status.replaceChildren(errorBox(e));
        btn.disabled = false;
      }
    };
    body.push(
      h("label", { class: "field" }, "Username", username),
      h("label", { class: "field" }, "Email (for account recovery — must be yours)", email),
      emailEnabled ? btn : h("p", { class: "error" }, "This relay can't send email yet, so new accounts can't be created. (Its owner needs to configure email.)")
    );
  } else {
    const email = h("input", { type: "email", placeholder: "the email on your account", autocapitalize: "off", autocomplete: "email" });
    const btn = h("button", { class: "primary" }, "Email me a recovery code");
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const v = await emailCodeStep("recover", email.value.trim(), status);
        status.replaceChildren(h("p", { class: "muted" }, "Verified. Create a new passkey (fingerprint / face)…"));
        const { flowId, options } = await api<any>("/api/account/recover/options", { ticket: v.ticket });
        const response = await startRegistration({ optionsJSON: options });
        await api("/api/account/recover/verify", { flowId, response });
        done();
      } catch (e) {
        status.replaceChildren(errorBox(e));
        btn.disabled = false;
      }
    };
    body.push(
      h("h2", { class: "section-title" }, "Recover your account"),
      h("p", { class: "muted small" }, "We'll email a code to the address on your account. You'll create a new passkey; old ones stop working and other browsers are signed out. Your laptops keep their phone pairings. If this phone can't open a laptop afterwards, tap it → Pair this device."),
      h("label", { class: "field" }, "Email", email),
      emailEnabled ? btn : h("p", { class: "error" }, "This relay can't send email yet, so recovery isn't available."),
      h("button", { class: "ghost small", onclick: () => authView(reason, "signin", emailEnabled) }, "Back to sign in")
    );
  }

  mount(
    h(
      "main",
      { class: "center" },
      logo(),
      h("h1", {}, "Remote Assistant"),
      h("p", { class: "muted" }, reason ?? "Watch and control terminal sessions on your laptop from your phone. End-to-end encrypted: this website can't read or type into your sessions."),
      mode === "recover" ? null : tabs,
      ...body,
      status,
      h("p", { class: "muted small", style: "margin-top:24px" }, h("a", { href: "#/help" }, "How it works & commands"))
    )
  );
}

// ---------------------------------------------------------------------------
// Account: recovery email + delete everything
// ---------------------------------------------------------------------------
function accountView(me: Me) {
  const u = me.user!;
  const status = h("div");
  const emailBox = h("div");
  if (u.email) emailBox.replaceChildren(h("p", {}, "Recovery email: ", h("strong", {}, u.email)));
  else {
    const email = h("input", { type: "email", placeholder: "you@example.com", autocapitalize: "off", autocomplete: "email" });
    const btn = h("button", { class: "primary" }, "Verify this email");
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await emailCodeStep("add-email", email.value.trim(), status);
        route();
      } catch (e) {
        status.replaceChildren(errorBox(e));
        btn.disabled = false;
      }
    };
    emailBox.replaceChildren(
      h("p", { class: "attention" }, "Add a recovery email — without it, losing your passkey means losing the account."),
      h("label", { class: "field" }, "Email", email),
      me.emailEnabled ? btn : h("p", { class: "muted small" }, "(This relay can't send email yet.)")
    );
  }

  const del = h("button", { class: "ghost danger" }, "Delete my account and all its data");
  del.onclick = async () => {
    if (!u.email) return status.replaceChildren(errorBox("Add and verify a recovery email first — it's used to confirm deletion."));
    del.disabled = true;
    try {
      const v = await emailCodeStep("delete", u.email, status);
      const typed = prompt(`This permanently deletes "${u.username}", its passkeys and all its linked laptops from the relay.\n\nType your username to confirm:`);
      if (typed === null) throw new Error("Cancelled");
      const r = await api<{ laptopsRemoved: number }>("/api/account/delete", { ticket: v.ticket, username: typed });
      mount(
        h(
          "main",
          { class: "center" },
          logo(),
          h("h1", {}, "Account deleted"),
          h("p", {}, `Your account, passkeys and ${r.laptopsRemoved} linked laptop(s) were removed from the relay. A confirmation was emailed to you.`),
          h("p", { class: "muted small" }, "On each laptop, remove the leftover link with: ra cloud logout. Your passkey may still be listed in your phone's password manager — you can delete it there."),
          h("a", { href: "#/" }, "Done")
        )
      );
    } catch (e) {
      status.replaceChildren(errorBox(e));
      del.disabled = false;
    }
  };

  mount(
    h(
      "div",
      { class: "page" },
      h("header", { class: "bar" }, h("a", { class: "back", href: "#/" }, "‹"), h("h1", {}, "Account")),
      h("p", {}, "Signed in as ", h("strong", {}, u.username)),
      emailBox,
      h("button", { class: "ghost", onclick: async () => (await api("/api/account/logout", {}), (location.hash = "#/"), route()) }, "Sign out"),
      h("h2", { class: "section-title" }, "Danger zone"),
      h("p", { class: "muted small" }, "Deleting removes your account, passkeys and linked laptops from this relay. We'll email a code to confirm. (Laptops keep their own local files until you run `ra cloud logout` there.)"),
      del,
      status
    )
  );
}

function needAuth(reason: string) {
  sessionStorage.setItem(RETURN_KEY, location.hash);
  authView(reason);
}

// ---------------------------------------------------------------------------
// Laptops on this account
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Help: how-tos and every ra command (same list as `ra help`)
// ---------------------------------------------------------------------------
const WEBSITE_HELP: { title: string; how: string }[] = [
  { title: "Add a laptop", how: "Laptops → + Add a laptop → name it → copy the command into the laptop's Terminal. This device pairs itself." },
  { title: "Pair another phone", how: "On that phone: sign in → tap the laptop → Pair this device. Approve on the laptop after checking the 6-digit code matches." },
  { title: "Type into a session", how: "Open the session → Control → fingerprint / face. Control lasts 10 minutes." },
  { title: "Start a session", how: "Open the laptop → + New → pick a program and an allowed folder." },
  { title: "Rename, unpair or remove a laptop", how: "Open the laptop → Laptop settings (at the bottom)." },
  { title: "Lost your passkey", how: "Sign in → Lost your passkey? → emailed code → create a new one. Then Pair this device again on each laptop." },
  { title: "Uninstall from a laptop", how: "Run ra uninstall in its Terminal: it also removes the laptop from your account." },
];

function helpView(signedIn: boolean) {
  const copyBtn = (text: string) => {
    const b = h("button", { class: "ghost small copy", "aria-label": `Copy ${text}` }, "Copy");
    b.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = "Copied ✓";
      } catch {
        b.textContent = "Select it";
      }
      setTimeout(() => (b.textContent = "Copy"), 1500);
    };
    return b;
  };
  const rows: { el: HTMLElement; text: string }[] = [];
  const groups = COMMAND_GROUPS.map((g) => {
    const items = g.items.map((i) => {
      // Copy the runnable part: placeholders like <name> and [optional] bits are for reading.
      const runnable = i.cmd.replace(/\s*\[[^\]]*\]/g, "").replace(/\s*<[^>]*>.*$/, "").replace(/\|.*$/, "").trim();
      const el = h("div", { class: "cmd-row" }, h("div", { class: "cmd-line" }, h("code", {}, i.cmd), copyBtn(runnable)), h("p", { class: "muted small" }, i.desc));
      rows.push({ el, text: `${i.cmd} ${i.desc} ${g.title}`.toLowerCase() });
      return el;
    });
    const sec = h("section", { class: "help-group" }, h("h2", { class: "section-title" }, g.title), g.intro ? h("p", { class: "muted small" }, g.intro) : null, ...items);
    return { sec, items };
  });
  const filter = h("input", { type: "search", placeholder: "Search commands (e.g. pair, update, remove)", "aria-label": "Search commands" }) as HTMLInputElement;
  const none = h("p", { class: "muted hidden" }, "No command matches. Try another word, or run ra help on the laptop.");
  filter.oninput = () => {
    const q = filter.value.trim().toLowerCase();
    for (const r of rows) r.el.classList.toggle("hidden", !!q && !r.text.includes(q));
    for (const g of groups) g.sec.classList.toggle("hidden", g.items.every((el) => el.classList.contains("hidden")));
    none.classList.toggle("hidden", rows.some((r) => !r.el.classList.contains("hidden")));
  };
  mount(
    h(
      "div",
      { class: "page" },
      h("header", { class: "bar" }, h("a", { class: "back", href: "#/" }, "‹"), h("h1", {}, "Help")),
      h("h2", { class: "section-title" }, "On this website"),
      h("div", { class: "help-how" }, ...WEBSITE_HELP.map((x) => h("div", { class: "card" }, h("strong", {}, x.title), h("p", { class: "muted small" }, x.how)))),
      h("h2", { class: "section-title", style: "margin-top:28px" }, "Commands on the laptop"),
      h("p", { class: "muted small" }, "Type these in the laptop's Terminal. ", h("code", {}, "ra help"), " shows the same list there."),
      filter,
      none,
      ...groups.map((g) => g.sec),
      h("footer", { class: "muted small foot" }, h("a", { href: "#/" }, signedIn ? "‹ Back to your laptops" : "‹ Sign in"))
    )
  );
}

async function machinesView(me: Me) {
  const ms = me.machines ?? [];
  const cards = await Promise.all(
    ms.map(async (m) => {
      const paired = !!(await getPairing(m.id));
      return h(
        "a",
        { class: `card ${m.online ? "status-running" : "status-idle"}`, href: paired ? `#/m/${m.id}` : `#/howto-pair/${m.id}` },
        h(
          "div",
          { class: "card-top" },
          h("span", { class: "dot" }),
          h("strong", {}, m.name),
          h("span", { class: "spacer" }),
          h("span", { class: "muted small" }, m.online ? "online" : `offline${m.last_seen ? ` · seen ${ago(m.last_seen)} ago` : ""}`)
        ),
        h("div", { class: "muted small cwd" }, paired ? "paired with this device" : "not paired with this device — tap to pair")
      );
    })
  );
  mount(
    h(
      "div",
      { class: "page" },
      h(
        "header",
        { class: "bar" },
        h("h1", {}, "Laptops"),
        h("span", { class: "spacer" }),
        h("a", { href: "#/help" }, h("button", { class: "ghost small" }, "Help")),
        h("a", { href: "#/account" }, h("button", { class: "ghost small" }, "Account"))
      ),
      !me.user!.email && h("a", { href: "#/account", class: "card status-waiting", style: "display:block;margin-bottom:10px" }, h("strong", {}, "Add a recovery email"), h("div", { class: "muted small" }, "Without one, losing your passkey means losing the account.")),
      h("div", { class: "list" }, ...(cards.length ? cards : [h("div", { class: "empty" }, h("p", {}, "No laptops linked yet."))])),
      h("a", { href: "#/add", style: "display:block; margin-top:14px" }, h("button", { class: "primary wide" }, "+ Add a laptop")),
      h("footer", { class: "muted small foot" }, `Signed in as ${me.user!.username}`)
    )
  );
}

/** Shows a "Finish" button in `box` and resolves when it's tapped (the passkey prompt needs a fresh tap). */
const tapToFinish = (box: HTMLElement, lead: string) =>
  new Promise<void>((resolve) => {
    const b = h("button", { class: "primary wide" }, "Finish with fingerprint / face");
    b.onclick = () => {
      b.disabled = true;
      resolve();
    };
    box.replaceChildren(h("p", {}, h("strong", {}, lead)), b);
  });

const defaultDeviceName = () => (/iPhone/i.test(navigator.userAgent) ? "iPhone" : /iPad/i.test(navigator.userAgent) ? "iPad" : /Android/i.test(navigator.userAgent) ? "Android phone" : /Mac/i.test(navigator.userAgent) ? "Mac browser" : "Browser");

/** Pair this browser with a laptop from the website: the laptop shows an approval window. */
function howToPair(machineId: string, me: Me) {
  const m = me.machines?.find((x) => x.id === machineId);
  const name = m?.name ?? "this laptop";
  const device = h("input", { value: defaultDeviceName(), maxLength: 40, "aria-label": "This device's name" });
  const status = h("div");
  const codeBox = h("div", { class: "card hidden pair-code-card" });
  const btn = h("button", { class: "primary wide" }, "Pair this device");
  btn.onclick = async () => {
    btn.disabled = true;
    device.disabled = true;
    status.replaceChildren(h("p", { class: "muted" }, `Asking ${name}…`));
    try {
      await requestPairing(machineId, name, device.value.trim() || defaultDeviceName(), {
        code: (code, ui) => {
          codeBox.classList.remove("hidden");
          codeBox.replaceChildren(
            h("p", { class: "muted small" }, "Code"),
            h("p", { class: "pair-code" }, `${code.slice(0, 3)} ${code.slice(3)}`),
            ui === "dialog"
              ? h("p", {}, `On ${name}, a window asks you to approve this device. Check it shows the same code, then click `, h("strong", {}, "Pair"), ".")
              : h("p", {}, `On ${name}, open Terminal and run `, h("code", {}, "ra approve"), " — check it shows the same code."),
            h("p", { class: "muted small" }, ui === "dialog" ? "No window on the laptop? Run ra approve in its Terminal instead." : "Waiting up to 2 minutes.")
          );
          status.replaceChildren();
        },
        status: (t) => status.replaceChildren(h("p", { class: "muted" }, t)),
        confirm: () => {
          codeBox.classList.add("hidden");
          return tapToFinish(status, `✓ Approved on ${name}.`);
        },
      });
      // This page may already be at #/m/<id> (shown there while unpaired): re-render in that case.
      if (location.hash === `#/m/${machineId}`) route();
      else location.hash = `#/m/${machineId}`;
    } catch (e) {
      codeBox.classList.add("hidden");
      codeBox.replaceChildren();
      status.replaceChildren(errorBox(e));
      btn.disabled = false;
      device.disabled = false;
    }
  };
  mount(
    h(
      "main",
      { class: "center" },
      h("a", { href: "#/", class: "muted" }, "‹ Laptops"),
      h("h1", {}, `Pair with ${name}`),
      h("p", { class: "muted" }, "This browser isn't paired with that laptop yet (or its pairing was removed). Pairing gives this browser its own key, and someone at the laptop has to approve it."),
      h("label", { class: "field" }, "This device's name", device),
      btn,
      codeBox,
      status,
      h(
        "details",
        { class: "muted small", style: "margin-top:12px" },
        h("summary", {}, "Other ways to pair"),
        h("p", {}, "On the laptop run ", h("code", {}, "ra pair"), " and scan the QR code it shows with this device's camera.")
      ),
      laptopSettings(machineId, name, false)
    )
  );
}

/** Rename / unpair / remove — shown on a laptop's page. */
function laptopSettings(machineId: string, name: string, paired: boolean): HTMLElement {
  const status = h("div");
  const rename = h("button", { class: "small" }, "Rename");
  rename.onclick = async () => {
    const next = prompt("New name for this laptop:", name)?.trim();
    if (!next || next === name) return;
    try {
      await api("/api/machines/rename", { id: machineId, name: next });
      route();
    } catch (e) {
      status.replaceChildren(errorBox(e));
    }
  };
  const unpair = h("button", { class: "small" }, "Unpair this device");
  unpair.onclick = async () => {
    if (!confirm(`Forget the pairing with ${name} in this browser? You can pair again from this page.`)) return;
    await deletePairing(machineId);
    route();
  };
  const remove = h("button", { class: "small danger" }, "Remove from account");
  remove.onclick = async () => {
    if (!confirm(`Remove “${name}” from your account?\n\nIt disconnects right away and disappears from this list. To use it again, add it again with “+ Add a laptop”. On the laptop itself you can clean up with: ra teardown`)) return;
    try {
      await api("/api/machines/delete", { id: machineId });
      await deletePairing(machineId).catch(() => {});
      location.hash = "#/";
    } catch (e) {
      status.replaceChildren(errorBox(e));
    }
  };
  return h(
    "section",
    { class: "laptop-settings" },
    h("h2", { class: "section-title" }, "Laptop settings"),
    h("div", { class: "chips" }, rename, paired ? unpair : null, remove),
    status
  );
}

// ---------------------------------------------------------------------------
// Approve linking a laptop (ra cloud login)
// ---------------------------------------------------------------------------
async function linkView(code: string) {
  let info: { name: string; relink?: boolean };
  try {
    info = await api<{ name: string; relink?: boolean }>(`/api/link/info?code=${encodeURIComponent(code)}`);
  } catch (e) {
    if (e instanceof NotLoggedIn) return needAuth("Sign in (or create an account) to link your laptop.");
    return mount(h("main", { class: "center" }, h("h1", {}, "Link a laptop"), errorBox(e), h("a", { href: "#/" }, "‹ Home")));
  }
  const name = h("input", { value: info.name, maxLength: 60 });
  const status = h("div");
  const btn = h(
    "button",
    {
      class: "primary",
      onclick: async () => {
        btn.disabled = true;
        try {
          const r = await api<{ machineId: string }>("/api/link/approve", { code, name: name.value.trim() || info.name });
          mount(
            h(
              "main",
              { class: "center" },
              logo(),
              h("h1", {}, "Laptop linked"),
              h("p", {}, "Last step: pair this device with it, so it can open sessions."),
              h("a", { href: `#/m/${r.machineId}` }, h("button", { class: "primary wide" }, "Pair this device")),
              h("p", { class: "muted small" }, "Someone at the laptop approves it (or run ra pair there and scan its QR code)."),
              h("a", { href: "#/" }, "Go to my laptops ›")
            )
          );
        } catch (e) {
          status.replaceChildren(errorBox(e));
          btn.disabled = false;
        }
      },
    },
    "Link this laptop"
  );
  mount(
    h(
      "main",
      { class: "center" },
      logo(),
      h("h1", {}, "Link a laptop"),
      h("p", { class: "muted" }, `Code ${code}. Only approve this if you just ran "ra cloud login" on your own laptop.`),
      info.relink ? h("p", { class: "muted" }, `This laptop is already on your account: approving reconnects that entry (no duplicate), and devices paired with it keep working.`) : null,
      h("label", { class: "field" }, "Laptop name", name),
      btn,
      status
    )
  );
}

// ---------------------------------------------------------------------------
// Pair this phone with a laptop (QR from `ra pair`)
// ---------------------------------------------------------------------------
function pairView(q: URLSearchParams) {
  const p = { machineId: q.get("m") ?? "", machinePub: q.get("k") ?? "", pid: q.get("p") ?? "", secret: q.get("s") ?? "", machineName: q.get("n") ?? "laptop" };
  if (!p.machineId || !p.machinePub || !p.pid || !p.secret) return mount(h("main", { class: "center" }, errorBox("This pairing link is incomplete. Run `ra pair` again.")));
  const name = h("input", { value: /Android/i.test(navigator.userAgent) ? "Android phone" : /iPhone|iPad/i.test(navigator.userAgent) ? "iPhone" : "Browser", maxLength: 60 });
  const status = h("p", { class: "muted" });
  const btn = h(
    "button",
    {
      class: "primary",
      onclick: async () => {
        btn.disabled = true;
        try {
          await pair(p, name.value.trim() || "phone", (s) => (status.textContent = s));
          history.replaceState(null, "", `/#/m/${p.machineId}`); // drop the secret from the URL
          route();
        } catch (e) {
          status.replaceChildren(errorBox(e));
          btn.disabled = false;
        }
      },
    },
    `Pair with ${p.machineName}`
  );
  mount(
    h(
      "main",
      { class: "center" },
      logo(),
      h("h1", {}, `Pair with ${p.machineName}`),
      h("p", { class: "muted" }, "This phone gets its own key for that laptop, plus a passkey the laptop checks before you can type. Keep the laptop's terminal open until it's done."),
      h("label", { class: "field" }, "This phone's name", name),
      btn,
      status
    )
  );
}

// ---------------------------------------------------------------------------
// Sessions on one laptop (encrypted channel)
// ---------------------------------------------------------------------------
async function sessionsView(machineId: string, me: Me) {
  const m = me.machines?.find((x) => x.id === machineId);
  const rec = await getPairing(machineId);
  if (!m) return mount(h("main", { class: "center" }, errorBox("This laptop isn't on your account."), h("a", { href: "#/" }, "‹ Laptops")));
  if (!rec) return howToPair(machineId, me);

  const list = h("div", { class: "list" }, h("p", { class: "muted" }, "Connecting securely…"));
  const convBox = h("div");
  mount(
    h(
      "div",
      { class: "page" },
      h("header", { class: "bar" }, h("a", { class: "back", href: "#/" }, "‹"), h("h1", {}, m.name), h("span", { class: "spacer" }), h("a", { class: "new-btn", href: `#/m/${machineId}/new` }, h("button", { class: "small" }, "+ New"))),
      h("h2", { class: "section-title" }, "Live sessions"),
      list,
      convBox,
      laptopSettings(machineId, m.name, true),
      h("footer", { class: "muted small foot" }, "🔒 end-to-end encrypted · start sessions on the laptop with ", h("code", {}, "ra <command>"), " · ", h("a", { href: "#/help" }, "Commands & help"))
    )
  );

  let timer = 0;
  let convTimer = 0;
  let stopped = false;
  let ch: ReturnType<typeof openChannel> | null = null;
  const cached = convCache.get(machineId);
  if (cached) convBox.replaceChildren(conversationSection(cached, (c) => convHref(machineId, c)));
  const connect = () => {
    ch = openChannel(machineId, {
      open: () => (ch!.send({ t: "list" }), ch!.send({ t: "convs" })),
      waiting: (off) => off && list.replaceChildren(h("p", { class: "muted" }, "Laptop is offline. Waiting for it…")),
      message: (msg) => {
        if (msg.t === "convs") {
          convCache.set(machineId, msg.list);
          convBox.replaceChildren(conversationSection(msg.list as ConvSummary[], (c) => convHref(machineId, c)));
          convTimer = window.setTimeout(() => ch?.send({ t: "convs" }), document.hidden ? 30000 : 10000);
          return;
        }
        if (msg.t !== "sessions") return;
        grants.set(machineId, msg.writeUntil ?? 0);
        renderSessions(list, machineId, msg.list as Session[]);
        timer = window.setTimeout(() => ch?.send({ t: "list" }), document.hidden ? 15000 : 3000);
      },
      close: (code, reason) => {
        if (stopped) return;
        if (code === 4403) {
          const again = h("button", { class: "primary" }, "Pair this device again");
          again.onclick = async () => { await deletePairing(machineId); route(); };
          return list.replaceChildren(errorBox("The laptop doesn't recognise this device any more (its pairing was removed)."), again);
        }
        if (code === 4410) return list.replaceChildren(errorBox("This laptop was removed from your account."));
        if (code === 4423) list.replaceChildren(errorBox("Locked from the laptop (run `ra unlock` there)."));
        else list.replaceChildren(h("p", { class: "muted" }, reason === "laptop offline" ? "Laptop went offline. Waiting…" : "Reconnecting…"));
        timer = window.setTimeout(connect, 3000);
      },
    });
  };
  connect();
  teardown = () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(convTimer);
    ch?.close();
  };
}

const convHref = (machineId: string, c: ConvSummary) =>
  c.raSession ? `#/m/${machineId}/s/${encodeURIComponent(c.raSession)}` : `#/m/${machineId}/c/${c.id}`;

async function ensureControl(machineId: string) {
  if ((grants.get(machineId) ?? 0) > Date.now()) return;
  const g = await takeControl(machineId);
  grants.set(machineId, g.writeUntil);
}

function renderSessions(list: HTMLElement, machineId: string, sessions: Session[]) {
  if (!sessions.length) {
    list.replaceChildren(h("div", { class: "empty" }, h("p", {}, "No sessions on this laptop."), h("pre", {}, "ra claude\nra codex\nra run -- npm test")));
    return;
  }
  const order = { waiting: 0, running: 1, idle: 2, exited: 3 } as const;
  sessions.sort((a, b) => order[a.status] - order[b.status] || b.activityAt - a.activityAt);
  list.replaceChildren(
    ...sessions.map((s) =>
      h(
        "a",
        { class: `card status-${s.status}`, href: `#/m/${machineId}/s/${encodeURIComponent(s.name)}` },
        h(
          "div",
          { class: "card-top" },
          h("span", { class: "dot" }),
          h("strong", {}, s.name),
          h("span", { class: "chip" }, s.agent),
          h("span", { class: "spacer" }),
          h("span", { class: "muted small" }, `${s.status === "waiting" ? "needs you" : s.status === "exited" ? "exited — tap to see why" : s.status} · ${ago(s.activityAt)}`)
        ),
        h("div", { class: "muted small cwd" }, s.cwd),
        s.attention && h("div", { class: "attention" }, s.attention.message),
        s.preview && h("pre", { class: "preview" }, s.preview)
      )
    )
  );
}

// ---------------------------------------------------------------------------
// Add a laptop: a one-line, pre-approved install command
// ---------------------------------------------------------------------------
function addLaptopView(me: Me) {
  const known = new Set((me.machines ?? []).map((m) => m.id));
  const expiry = h("p", { class: "muted small" });
  const status = h("div", { class: "card", style: "margin-top:14px" }, h("p", { class: "muted" }, "Waiting for your laptop…"));
  const again = h("button", { class: "ghost small" }, "New code");
  const laptopName = h("input", { placeholder: "Leave blank to use the laptop's own name", maxLength: 60, "aria-label": "Laptop name" });
  const deviceName = h("input", { value: defaultDeviceName(), maxLength: 40, "aria-label": "This device's name" });
  const createBtn = h("button", { class: "primary wide" }, "Create install commands");
  const commands = h("div", { class: "hidden" });
  // Generated HERE and appended to the commands locally: the relay never sees it. The laptop uses it
  // to pair with this browser automatically, the same way a QR code would.
  let token: { pid: string; secret: string } | null = null;
  let code = "";
  let pairing = false;
  let expiresAt = 0;
  let timer = 0;
  let tick = 0;
  let stopped = false;

  /** One install option: what it is, who it's for, and its command with a Copy button. */
  const option = (o: { id: string; badge: string; title: string; lead: string; facts: string[]; copyLabel: string }) => {
    const box = h("pre", { class: "preview cmd" }, "Creating your command…");
    const copy = h("button", { class: o.id === "quick" ? "primary wide" : "wide" }, o.copyLabel);
    let text = "";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "Copied ✓ — paste it in the laptop's Terminal";
      } catch {
        // Clipboard blocked: select the text so it can be copied by hand.
        const range = document.createRange();
        range.selectNodeContents(box);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
        copy.textContent = "Select and copy the text above";
      }
    };
    const card = h(
      "div",
      { class: `card install-option install-${o.id}` },
      h("span", { class: "chip" }, o.badge),
      h("h2", { class: "section-title", style: "margin:8px 0 4px" }, o.title),
      h("p", { class: "muted small", style: "margin:0 0 8px" }, o.lead),
      h("ul", { class: "small", style: "padding-left:20px; margin:0 0 10px; line-height:1.6" }, ...o.facts.map((f) => h("li", {}, f))),
      box,
      copy
    );
    return { card, set: (cmd: string) => ((text = cmd), (box.textContent = cmd), (copy.disabled = false)), fail: (e: unknown) => box.replaceChildren(errorBox(e)), copy };
  };

  const quick = option({
    id: "quick",
    badge: "Recommended",
    title: "Quick install",
    lead: "Downloads a ready-made package for your laptop. Nothing else needs to be installed.",
    facts: ["About 1 minute", "No admin password", "Includes everything it needs (Node.js, tmux)", "Checks the download's checksum before installing"],
    copyLabel: "Copy quick install command",
  });
  const source = option({
    id: "source",
    badge: "If quick install doesn't work",
    title: "Install from source",
    lead: "Builds the app on your laptop using its own tools. Use this if the quick install fails or your laptop isn't supported by it.",
    facts: [
      "A few minutes (it compiles)",
      "May ask for your password, to install tmux (and compilers on Linux)",
      "Uses your Node.js 22+ and tmux if you have them",
      "Needs Homebrew on macOS if tmux is missing",
    ],
    copyLabel: "Copy source install command",
  });

  const create = async () => {
    quick.copy.disabled = source.copy.disabled = true;
    try {
      const r = await api<{ code: string; command: string; sourceCommand: string; expiresInSeconds: number }>("/api/link/invite", { name: laptopName.value.trim() });
      token = { pid: randomB64u(9), secret: randomB64u(32) };
      code = r.code;
      const t = `${token.pid}.${token.secret}`;
      quick.set(`${r.command} ${t}`);
      source.set(`${r.sourceCommand} ${t}`);
      quick.copy.textContent = "Copy quick install command";
      source.copy.textContent = "Copy source install command";
      expiresAt = Date.now() + r.expiresInSeconds * 1000;
      countdown();
    } catch (e) {
      quick.fail(e);
      source.fail(e);
    }
  };
  again.onclick = create;

  const countdown = () => {
    const left = Math.max(0, expiresAt - Date.now());
    expiry.textContent = !expiresAt ? "" : left ? `Both commands share one single-use code · expires in ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")}` : "Expired — tap New code.";
  };

  const poll = async () => {
    if (stopped) return;
    try {
      const now = await api<Me>("/api/me", undefined, { passive: true });
      // A reinstall on a laptop that's already listed keeps its entry: ask which laptop used our code.
      const used = code ? (await api<{ machineId: string | null }>(`/api/link/invite-status?code=${encodeURIComponent(code)}`, undefined, { passive: true }).catch(() => null))?.machineId : null;
      const added = (now.machines ?? []).find((m) => (used ? m.id === used : !known.has(m.id)));
      if (added && token && !pairing && added.online && (await getPairing(added.id))) {
        // Already paired with it (same laptop, reinstalled): nothing to do.
        status.replaceChildren(h("p", {}, h("strong", {}, `✓ ${added.name} is linked and this device is paired.`)), h("a", { href: `#/m/${added.id}` }, h("button", { class: "primary" }, `Open ${added.name} ›`)));
        return;
      }
      if (added && token && !pairing && added.online) {
        pairing = true;
        const tok = token;
        status.replaceChildren(h("p", {}, h("strong", {}, `✓ ${added.name} is linked.`)), h("p", { class: "muted" }, "Pairing this device…"));
        // The laptop registers our token right after it connects; retry briefly until it has.
        let last: unknown = null;
        for (let i = 0; i < 36 && !stopped; i++) {
          try {
            await pair(
              { machineId: added.id, machinePub: "", pid: tok.pid, secret: tok.secret, machineName: added.name },
              deviceName.value.trim() || defaultDeviceName(),
              (t) => status.replaceChildren(h("p", {}, h("strong", {}, `✓ ${added.name} is linked.`)), h("p", { class: "muted" }, t)),
              () => tapToFinish(status, `✓ ${added.name} is linked. Last step: create this device's passkey.`)
            );
            last = null;
            break;
          } catch (e) {
            last = e;
            if (/NotAllowed|not allowed|timed out|cancel|abort/i.test(String((e as Error)?.message ?? e))) break; // the person dismissed the fingerprint prompt
            await new Promise((r) => setTimeout(r, 5000));
          }
        }
        if (stopped) return;
        status.replaceChildren(
          last
            ? h("div", {}, h("p", {}, h("strong", {}, `✓ ${added.name} is linked.`)), h("p", { class: "muted" }, "This device couldn't pair automatically."), h("a", { href: `#/howto-pair/${added.id}` }, h("button", { class: "primary" }, "Pair this device")))
            : h("div", {}, h("p", {}, h("strong", {}, `✓ ${added.name} is linked and this device is paired.`)), h("a", { href: `#/m/${added.id}` }, h("button", { class: "primary" }, `Open ${added.name} ›`)))
        );
        return;
      }
      if (added && !pairing) status.replaceChildren(h("p", {}, h("strong", {}, `✓ ${added.name} is linked`)), h("p", { class: "muted" }, "Waiting for it to connect…"));
    } catch {}
    if (!stopped) timer = window.setTimeout(poll, 3000);
  };

  mount(
    h(
      "div",
      { class: "page" },
      h("header", { class: "bar" }, h("a", { class: "back", href: "#/" }, "‹"), h("h1", {}, "Add a laptop")),
      h("label", { class: "field" }, "Laptop name", laptopName),
      h("label", { class: "field" }, "This device's name (it pairs automatically)", deviceName),
      createBtn,
      commands,
      status,
      h("p", { class: "muted small", style: "margin-top:16px" }, "The code works once and only for your account. Only run commands you created yourself. Already installed? Run ra setup on the laptop.")
    )
  );
  commands.append(
    h("p", { style: "margin-top:14px" }, "Pick one option, copy its command, and paste it into ", h("strong", {}, "Terminal"), " on the laptop (", h("strong", {}, "macOS or Linux"), ")."),
    h("div", { class: "install-options" }, quick.card, source.card),
    h("div", { style: "display:flex; gap:10px; align-items:center; margin:10px 0 0" }, expiry, h("span", { class: "spacer" }), again),
    h(
      "ol",
      { class: "muted small", style: "padding-left:20px; line-height:1.6" },
      h("li", {}, "The command installs remote-assistant and links the laptop to your account."),
      h("li", {}, "Keep this page open: this device pairs with the laptop automatically (you'll confirm with your fingerprint)."),
      h("li", {}, "To add another phone later, open the laptop on that phone and tap “Pair this device”.")
    )
  );
  createBtn.onclick = async () => {
    createBtn.disabled = laptopName.disabled = deviceName.disabled = true;
    commands.classList.remove("hidden");
    createBtn.classList.add("hidden");
    await create();
    poll();
  };
  countdown();
  tick = window.setInterval(countdown, 1000);
  teardown = () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(tick);
  };
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------
async function route() {
  const hash = location.hash || "#/";
  const [path, qs] = hash.slice(1).split("?");
  const q = new URLSearchParams(qs ?? "");

  let me: Me;
  try {
    me = await api<Me>("/api/me");
  } catch (e) {
    return mount(h("main", { class: "center" }, errorBox(e)));
  }
  if (path === "/help") return helpView(!!me.user);
  if (!me.user) {
    if (path === "/link") return needAuth("Sign in (or create an account) to link your laptop.");
    if (path === "/pair") return needAuth("Sign in to the account your laptop is linked to, then pairing continues.");
    return authView(undefined, "signin", me.emailEnabled !== false);
  }

  if (path === "/account") return accountView(me);
  if (path === "/add") return addLaptopView(me);
  if (path === "/link") return linkView(q.get("code") ?? "");
  if (path === "/pair") return pairView(q);
  let m = path.match(/^\/howto-pair\/([^/]+)$/);
  if (m) return howToPair(m[1], me);
  m = path.match(/^\/m\/([^/]+)\/new$/);
  if (m) {
    const machineId = m[1];
    if (!(await getPairing(machineId))) return howToPair(machineId, me);
    mount(h("div"));
    teardown = openLaunchForm(app, {
      options: () => launchOptions(machineId),
      start: async (req) => {
        await ensureControl(machineId);
        return startRemoteSession(machineId, req);
      },
    }, { backHref: `#/m/${machineId}`, sessionHref: (name) => `#/m/${machineId}/s/${encodeURIComponent(name)}` });
    return;
  }
  m = path.match(/^\/m\/([^/]+)\/c\/([0-9a-f-]+)$/);
  if (m) {
    const [, machineId, convId] = m;
    if (!(await getPairing(machineId))) return howToPair(machineId, me);
    const summary = convCache.get(machineId)?.find((c) => c.id === convId) ?? { id: convId };
    mount(h("div"));
    teardown = openConversation(app, summary, conversationBackend(machineId, convId, () => ensureControl(machineId)), {
      backHref: `#/m/${machineId}`,
      sessionHref: (name) => `#/m/${machineId}/s/${encodeURIComponent(name)}`,
      onAuthLost: () => route(),
    });
    return;
  }
  m = path.match(/^\/m\/([^/]+)\/s\/(.+)$/);
  if (m) {
    const [, machineId, session] = m;
    if (!(await getPairing(machineId))) return howToPair(machineId, me);
    mount(h("div"));
    teardown = openTerminal(app, decodeURIComponent(session), grants.get(machineId) ?? 0, {
      transport: cloudTransport(machineId),
      onAuthLost: () => route(),
      takeControl: async () => {
        const g = await takeControl(machineId);
        grants.set(machineId, g.writeUntil);
        return g;
      },
      releaseControl: async () => {
        grants.delete(machineId);
        return releaseControl(machineId);
      },
      endSession: (name) => endSession(machineId, name),
      backHref: `#/m/${machineId}`,
    });
    // The terminal's back button goes to the session list of this laptop.
    app.querySelector<HTMLAnchorElement>("a.back")?.setAttribute("href", `#/m/${machineId}`);
    return;
  }
  m = path.match(/^\/m\/([^/]+)$/);
  if (m) return sessionsView(m[1], me);
  return machinesView(me);
}

function syncViewport() {
  const vv = window.visualViewport;
  document.documentElement.style.setProperty("--app-h", `${vv ? vv.height : window.innerHeight}px`);
}
window.visualViewport?.addEventListener("resize", syncViewport);
window.addEventListener("resize", syncViewport);
syncViewport();
window.addEventListener("hashchange", route);
route();
