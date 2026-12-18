import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { NotLoggedIn } from "./api";
import { h } from "./dom";

/** One terminal connection (an end-to-end encrypted channel through the relay). */
export interface TermConn {
  send(m: object): void;
  close(): void;
  readonly state: "connecting" | "open" | "closed";
}

export interface TermTransport {
  open(
    p: { name: string; rw: boolean; cols: number; rows: number },
    on: { open(): void; message(m: any): void; close(code: number, reason: string): void }
  ): TermConn;
}

interface Hooks {
  transport: TermTransport;
  onAuthLost: () => void;
  takeControl: () => Promise<{ writeUntil: number }>;
  releaseControl: () => Promise<unknown>;
  /** Stops the session's program and closes the session (control mode only). */
  endSession: (name: string) => Promise<unknown>;
  /** Where to go after the session ends. */
  backHref?: string;
}

/** Keys that are awkward or impossible on a phone keyboard. */
const KEYS: { label: string; seq: (t: Terminal) => string; title?: string }[] = [
  { label: "Esc", seq: () => "\x1b" },
  { label: "Tab", seq: () => "\t" },
  { label: "⇧Tab", seq: () => "\x1b[Z", title: "Shift-Tab (e.g. Claude mode switch)" },
  { label: "↑", seq: (t) => (t.modes.applicationCursorKeysMode ? "\x1bOA" : "\x1b[A") },
  { label: "↓", seq: (t) => (t.modes.applicationCursorKeysMode ? "\x1bOB" : "\x1b[B") },
  { label: "←", seq: (t) => (t.modes.applicationCursorKeysMode ? "\x1bOD" : "\x1b[D") },
  { label: "→", seq: (t) => (t.modes.applicationCursorKeysMode ? "\x1bOC" : "\x1b[C") },
  { label: "⏎", seq: () => "\r" },
  { label: "^C", seq: () => "\x03", title: "Ctrl-C" },
  { label: "^D", seq: () => "\x04", title: "Ctrl-D" },
  { label: "y", seq: () => "y" },
  { label: "n", seq: () => "n" },
  { label: "1", seq: () => "1" },
  { label: "2", seq: () => "2" },
  { label: "3", seq: () => "3" },
  { label: "/", seq: () => "/" },
];

export function openTerminal(root: HTMLElement, name: string, initialWriteUntil: number, hooks: Hooks): () => void {
  let writeUntil = initialWriteUntil;
  let rw = false;
  let conn: TermConn | null = null;
  let disposed = false;
  let retry = 0;
  let retryTimer = 0;

  // ---------- DOM ----------
  const modeBtn = h("button", { class: "small" });
  const endBtn = h("button", { class: "small ghost danger hidden", title: "End this session" }, "End");
  endBtn.onclick = async () => {
    if (!confirm(`End "${name}"?\n\nThe program running in it is stopped. Claude conversations are saved and can be continued later.`)) return;
    endBtn.disabled = true;
    try {
      await hooks.endSession(name);
      disposed = true;
      conn?.close();
      location.hash = hooks.backHref ?? "#/";
    } catch (e) {
      endBtn.disabled = false;
      if (e instanceof NotLoggedIn) return hooks.onAuthLost();
      flash(e instanceof Error ? e.message : String(e));
    }
  };
  const modeLabel = h("span", { class: "muted small" });
  const termEl = h("div", { class: "term" });
  const banner = h("div", { class: "banner hidden" });

  const keysRow = h(
    "div",
    { class: "keys" },
    ...KEYS.map((k) =>
      h(
        "button",
        {
          class: "key",
          title: k.title ?? k.label,
          // pointerdown + preventDefault keeps the phone keyboard from closing.
          onpointerdown: (e: Event) => e.preventDefault(),
          onclick: () => sendInput(k.seq(term)),
        },
        k.label
      )
    )
  );

  const composer = h("textarea", {
    class: "composer",
    rows: 1,
    placeholder: "Type a message or command…",
    autocapitalize: "off",
    autocomplete: "off",
    spellcheck: false,
    enterKeyHint: "send",
  });
  const sendBtn = h("button", { class: "primary send", onclick: () => submitComposer() }, "Send");
  composer.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitComposer();
    }
  });
  composer.addEventListener("input", () => {
    composer.style.height = "auto";
    composer.style.height = Math.min(composer.scrollHeight, 140) + "px";
  });

  const controlRow = h("div", { class: "control" }, keysRow, h("div", { class: "compose-row" }, composer, sendBtn));
  const takeBtn = h("button", { class: "primary wide", onclick: () => doTakeControl() }, "Take control (passkey)");
  const viewRow = h("div", { class: "control" }, takeBtn);

  const scrollBtns = h(
    "div",
    { class: "scroll-btns" },
    h("button", { class: "ghost small", title: "Scroll up", onclick: () => sendCtl({ t: "s", dir: "up" }) }, "▲"),
    h("button", { class: "ghost small", title: "Scroll down", onclick: () => sendCtl({ t: "s", dir: "down" }) }, "▼"),
    h("button", { class: "ghost small", title: "Back to live", onclick: () => sendCtl({ t: "s", dir: "exit" }) }, "live")
  );

  const bottom = h("div", { class: "bottom" });
  root.replaceChildren(
    h(
      "div",
      { class: "term-page" },
      h(
        "header",
        { class: "bar" },
        h("a", { class: "back", href: "#/" }, "‹"),
        h("strong", { class: "title" }, name),
        h("span", { class: "spacer" }),
        modeLabel,
        endBtn,
        modeBtn
      ),
      banner,
      h("div", { class: "term-wrap" }, termEl, scrollBtns),
      bottom
    )
  );

  // ---------- xterm ----------
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: window.innerWidth < 500 ? 12 : 14,
    scrollback: 2000,
    cursorBlink: false,
    disableStdin: true,
    allowProposedApi: false,
    macOptionIsMeta: true,
    theme: { background: "#0b0d10", foreground: "#d8dee9", cursor: "#7ee0a0", selectionBackground: "#3b4252" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(termEl);
  term.onData((d) => rw && sendInput(d));

  const doFit = () => {
    try {
      fit.fit();
    } catch {}
    sendCtl({ t: "r", c: term.cols, r: term.rows });
  };
  let fitTimer = 0;
  const ro = new ResizeObserver(() => {
    clearTimeout(fitTimer);
    fitTimer = window.setTimeout(doFit, 80);
  });
  ro.observe(termEl);

  // ---------- connection ----------
  function sendCtl(m: object) {
    if (conn?.state === "open") conn.send(m);
  }
  function sendInput(d: string) {
    if (!rw) return flash("View only — take control to type.");
    sendCtl({ t: "i", d });
  }

  function submitComposer() {
    const text = composer.value;
    if (!rw) return;
    if (text) {
      const multiline = text.includes("\n");
      // Bracketed paste so multi-line text isn't submitted line by line.
      sendInput(multiline && term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
      // Small gap so TUIs (Claude/Codex/Gemini) treat Enter as "submit", not part of a paste.
      setTimeout(() => sendInput("\r"), 80);
    } else {
      sendInput("\r");
    }
    composer.value = "";
    composer.style.height = "auto";
  }

  function connect(wantRw: boolean) {
    clearTimeout(retryTimer);
    const prev = conn;
    conn = null;
    prev?.close();
    try {
      fit.fit();
    } catch {}
    const me: { c: TermConn | null } = { c: null };
    me.c = conn = hooks.transport.open(
      { name, rw: wantRw, cols: term.cols, rows: term.rows },
      {
        open() {
          retry = 0;
          hideBanner();
        },
        message(m) {
          if (m.t === "o") term.write(m.d);
          else if (m.t === "mode") setMode(m.rw, m.writeUntil);
          else if (m.t === "exit") showBanner("Session ended.");
          else if (m.t === "err" && m.code === "readonly") flash("View only — take control to type.");
          else if (m.t === "err" && m.message) showBanner(m.message);
        },
        close(code, reason) {
          if (conn !== me.c || disposed) return;
          if (code === 4401) return hooks.onAuthLost();
          if (code === 4404) {
            showBanner("This session no longer exists.");
            return setTimeout(() => (location.hash = "#/"), 1500);
          }
          if (code === 4423) return showBanner("Locked from the laptop (ra unlock to allow access).");
          if (code === 4403) return showBanner("This phone is no longer paired with the laptop.");
          if (code === 1000 && reason === "session ended") return showBanner("Session ended.");
          if (code === 4001) {
            // control expired or released: reconnect read-only
            setMode(false, 0);
            return connect(false);
          }
          retry++;
          showBanner(reason === "laptop offline" ? "Laptop is offline — waiting for it…" : "Disconnected — reconnecting…");
          retryTimer = window.setTimeout(() => connect(rw), Math.min(10000, 500 * 2 ** retry));
        },
      }
    );
  }

  // ---------- control mode ----------
  let countdown = 0;
  function setMode(isRw: boolean, until: number) {
    rw = isRw;
    writeUntil = until;
    term.options.disableStdin = !rw;
    bottom.replaceChildren(rw ? controlRow : viewRow);
    modeBtn.textContent = rw ? "Release" : "Control";
    modeBtn.className = rw ? "small ghost" : "small";
    modeBtn.onclick = rw ? releaseControl : doTakeControl;
    endBtn.classList.toggle("hidden", !rw);
    clearInterval(countdown);
    const tick = () => {
      const left = Math.max(0, writeUntil - Date.now());
      modeLabel.textContent = rw ? `control · ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")}` : "view only";
    };
    tick();
    if (rw) countdown = window.setInterval(tick, 1000);
    requestAnimationFrame(doFit);
  }

  async function doTakeControl() {
    try {
      if (Date.now() >= writeUntil) {
        const me2 = await hooks.takeControl();
        writeUntil = me2.writeUntil;
      }
      connect(true);
    } catch (e) {
      if (e instanceof NotLoggedIn) return hooks.onAuthLost();
      flash(e instanceof Error ? e.message : String(e));
    }
  }

  async function releaseControl() {
    await hooks.releaseControl().catch(() => {});
    writeUntil = 0;
    setMode(false, 0);
    connect(false);
  }

  // ---------- banners ----------
  let flashTimer = 0;
  function flash(msg: string) {
    showBanner(msg);
    clearTimeout(flashTimer);
    flashTimer = window.setTimeout(hideBanner, 2500);
  }
  function showBanner(msg: string) {
    banner.textContent = msg;
    banner.classList.remove("hidden");
  }
  function hideBanner() {
    banner.classList.add("hidden");
  }

  // Phone woke up / tab came back: reconnect immediately if needed.
  const onVis = () => {
    if (!document.hidden && (!conn || conn.state === "closed")) connect(rw);
  };
  document.addEventListener("visibilitychange", onVis);

  setMode(false, writeUntil);
  connect(Date.now() < writeUntil);

  return () => {
    disposed = true;
    clearTimeout(retryTimer);
    clearInterval(countdown);
    document.removeEventListener("visibilitychange", onVis);
    ro.disconnect();
    conn?.close();
    term.dispose();
  };
}
