/** Claude conversations found on the laptop: list cards + a live, read-only chat view. */
import { ago, h } from "./dom";

export interface ConvSummary {
  id: string;
  title: string;
  cwd: string;
  project: string;
  updatedAt: number;
  source: "vscode" | "terminal" | "other";
  openElsewhere: boolean;
  raSession: string | null;
}

export interface ConvEntry {
  role: "user" | "assistant" | "tool" | "result";
  text: string;
  tool?: string;
  error?: boolean;
}

export interface ConvChunk {
  id: string;
  title: string;
  cwd: string;
  entries: ConvEntry[];
  offset: number;
  reset: boolean;
  truncated: boolean;
}

export interface ConvBackend {
  read(after?: number): Promise<ConvChunk>;
  /** Resumes the conversation in an ra session (after a passkey check if needed); returns its name. */
  resume(): Promise<string>;
  close(): void;
}

const sourceLabel = (s: ConvSummary["source"]) => (s === "vscode" ? "VS Code" : s === "terminal" ? "terminal" : "Claude");

export function conversationSection(list: ConvSummary[], href: (c: ConvSummary) => string): HTMLElement {
  if (!list.length) return h("div");
  return h(
    "section",
    { class: "conv-section" },
    h("h2", { class: "section-title" }, "Claude conversations"),
    h("p", { class: "muted small" }, "Everything recent on this laptop — VS Code panels and terminals too. Tap to follow live."),
    h(
      "div",
      { class: "list" },
      ...list.map((c) =>
        h(
          "a",
          { class: `card ${c.raSession ? "status-running" : c.openElsewhere ? "status-waiting" : "status-idle"}`, href: href(c) },
          h(
            "div",
            { class: "card-top" },
            h("span", { class: "dot" }),
            h("strong", {}, c.title),
          ),
          h(
            "div",
            { class: "card-top muted small", style: "margin-top:4px" },
            h("span", { class: "chip" }, c.raSession ? "live in ra" : sourceLabel(c.source)),
            h("span", {}, c.project),
            h("span", { class: "spacer" }),
            h("span", {}, ago(c.updatedAt))
          ),
          c.openElsewhere && h("div", { class: "attention" }, `open in ${sourceLabel(c.source)} right now`)
        )
      )
    )
  );
}

export function openConversation(
  root: HTMLElement,
  summary: Partial<ConvSummary> & { id: string },
  backend: ConvBackend,
  opts: { backHref: string; sessionHref: (name: string) => string; onAuthLost: () => void }
): () => void {
  const chat = h("div", { class: "chat" });
  const titleEl = h("strong", { class: "title" }, summary.title ?? "Conversation");
  const status = h("div", { class: "banner hidden" });
  const warn = summary.openElsewhere
    ? h("p", { class: "attention small" }, `Still open in ${sourceLabel(summary.source ?? "other")}. Continuing here starts a second copy; close it there first.`)
    : null;
  const btn = h(
    "button",
    { class: "primary wide" },
    summary.raSession ? "Open live session" : "Continue on phone"
  );
  btn.onclick = async () => {
    if (summary.raSession) return void (location.hash = opts.sessionHref(summary.raSession));
    if (summary.openElsewhere && !confirm("This conversation looks open on the laptop. Continue here anyway? (Close it there first to avoid two copies.)")) return;
    btn.disabled = true;
    btn.textContent = "Starting on the laptop…";
    try {
      const name = await backend.resume();
      location.hash = opts.sessionHref(name);
    } catch (e) {
      showStatus(e instanceof Error ? e.message : String(e));
      btn.disabled = false;
      btn.textContent = "Continue on phone";
    }
  };

  root.replaceChildren(
    h(
      "div",
      { class: "term-page" },
      h("header", { class: "bar" }, h("a", { class: "back", href: opts.backHref }, "‹"), titleEl, h("span", { class: "spacer" }), h("span", { class: "muted small" }, "read-only · live")),
      status,
      chat,
      h("div", { class: "bottom" }, h("div", { class: "control" }, warn, btn))
    )
  );

  function showStatus(msg: string) {
    status.textContent = msg;
    status.classList.remove("hidden");
  }

  function render(e: ConvEntry): HTMLElement {
    if (e.role === "tool") return h("div", { class: "msg tool" }, h("span", { class: "tool-name" }, `▸ ${e.tool}`), " ", e.text);
    if (e.role === "result") {
      const el = h("pre", { class: `msg result${e.error ? " error" : ""}`, title: "tap to expand" }, e.text || "(no output)");
      el.onclick = () => el.classList.toggle("open");
      return el;
    }
    return h("div", { class: `msg ${e.role}` }, e.text);
  }

  let offset: number | undefined;
  let timer = 0;
  let stopped = false;
  const nearBottom = () => chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;

  const poll = async () => {
    if (stopped) return;
    try {
      const stick = offset === undefined || nearBottom();
      const chunk = await backend.read(offset);
      status.classList.add("hidden");
      if (chunk.title) titleEl.textContent = chunk.title;
      if (chunk.reset) {
        chat.replaceChildren(
          ...(chunk.truncated ? [h("p", { class: "muted small center-text" }, "Earlier messages not shown")] : []),
          ...chunk.entries.map(render)
        );
      } else chat.append(...chunk.entries.map(render));
      offset = chunk.offset;
      if (stick) chat.scrollTop = chat.scrollHeight;
    } catch (e) {
      if ((e as Error)?.name === "NotLoggedIn") return opts.onAuthLost();
      showStatus(e instanceof Error ? e.message : String(e));
    }
    if (!stopped) timer = window.setTimeout(poll, document.hidden ? 10000 : 2000);
  };
  poll();

  return () => {
    stopped = true;
    clearTimeout(timer);
    backend.close();
  };
}
