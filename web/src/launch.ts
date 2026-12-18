/** "New session" form: pick a program, a folder (from the laptop's list) and an optional first message. */
import { h } from "./dom";

export interface LaunchOptions {
  agents: { id: string; label: string; installed: boolean; modes: { id: string; label: string; hint: string }[] }[];
  projects: { path: string; name: string; label: string; recent: boolean }[];
  /** Typed folders are accepted anywhere inside these (laptop re-checks). */
  roots: string[];
  running: number;
  maxSessions: number;
}

export interface StartRequest {
  agent: string;
  project: string;
  mode: string;
  prompt: string;
  name: string;
}

export interface LaunchBackend {
  options(): Promise<LaunchOptions>;
  /** Starts the session (after a passkey check if needed) and returns its name. */
  start(req: StartRequest): Promise<string>;
}

export function openLaunchForm(root: HTMLElement, backend: LaunchBackend, opts: { backHref: string; sessionHref: (name: string) => string }): () => void {
  const body = h("div", { class: "page launch" }, h("p", { class: "muted" }, "Asking the laptop what it can run…"));
  root.replaceChildren(
    h("div", { class: "term-page" }, h("header", { class: "bar" }, h("a", { class: "back", href: opts.backHref }, "‹"), h("strong", { class: "title" }, "New session")), h("div", { class: "scroll" }, body))
  );
  let disposed = false;

  backend
    .options()
    .then((o) => !disposed && render(o))
    .catch((e) => !disposed && body.replaceChildren(h("p", { class: "error" }, e instanceof Error ? e.message : String(e))));

  function render(o: LaunchOptions) {
    const installed = o.agents.filter((a) => a.installed);
    if (!installed.length) {
      body.replaceChildren(h("p", { class: "error" }, "None of Claude Code, Codex or Gemini CLI is installed on this laptop (as seen by your login shell)."));
      return;
    }
    let agent = installed[0];
    let mode = agent.modes[0].id;
    // Nothing is pre-selected: the folder must be an explicit, visible choice.
    let project = "";
    let projectLabel = "";

    const agentRow = h("div", { class: "chips" });
    const modeBox = h("div");
    const search = h("input", { placeholder: "Search, or type a path like ~/code/my-app", autocapitalize: "off", autocorrect: "off", spellcheck: false });
    const target = h("p", { class: "target" });
    const list = h("div", { class: "pick-list" });
    const prompt = h("textarea", { class: "composer", rows: 3, placeholder: "e.g. Fix the failing tests in the parser module", maxLength: 8000 });
    const name = h("input", { placeholder: "automatic", autocapitalize: "off", spellcheck: false, maxLength: 40 });
    const status = h("div");
    const start = h("button", { class: "primary wide" }, "Start");

    const renderAgents = () =>
      agentRow.replaceChildren(
        ...o.agents.map((a) =>
          h(
            "button",
            {
              class: `chip-btn${a.id === agent.id ? " selected" : ""}`,
              disabled: !a.installed,
              title: a.installed ? a.label : `${a.label} isn't installed on the laptop`,
              onclick: () => {
                agent = a;
                mode = a.modes[0].id;
                renderAgents();
                renderModes();
              },
            },
            a.installed ? a.label : `${a.label} (not installed)`
          )
        )
      );

    const renderModes = () => {
      if (agent.modes.length < 2) return modeBox.replaceChildren();
      const hint = h("p", { class: "muted small" }, agent.modes.find((m) => m.id === mode)?.hint ?? "");
      modeBox.replaceChildren(
        h("label", { class: "field" }, "Mode"),
        h(
          "div",
          { class: "chips" },
          ...agent.modes.map((m) =>
            h("button", { class: `chip-btn${m.id === mode ? " selected" : ""}`, onclick: () => ((mode = m.id), renderModes()) }, m.label)
          )
        ),
        hint
      );
    };

    const select = (path: string, label: string) => {
      project = path;
      projectLabel = label;
      renderProjects();
    };

    const renderTarget = () => {
      target.replaceChildren(project ? h("span", {}, "Will start in: ", h("strong", {}, projectLabel)) : h("span", { class: "muted" }, "Pick a folder above."));
      start.disabled = !project;
    };

    const renderProjects = () => {
      const raw = search.value.trim();
      const q = raw.toLowerCase();
      const typedPath = /^(~|\/)/.test(raw) ? raw.replace(/\/+$/, "") || "/" : "";
      const shown = o.projects.filter((p) => !q || p.label.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)).slice(0, 80);
      const rows: Node[] = [];
      // A typed path is offered as its own explicit choice (unless it's exactly a listed folder).
      if (typedPath && !shown.some((p) => p.label === typedPath || p.path === typedPath)) {
        rows.push(
          h(
            "button",
            { class: `pick custom${project === typedPath ? " selected" : ""}`, onclick: () => select(typedPath, typedPath) },
            h("strong", {}, "Use this folder"),
            h("div", { class: "muted small" }, typedPath),
            h("div", { class: "muted small" }, o.roots.length ? `Allowed inside: ${o.roots.join(", ")} (plus the folders listed)` : "No project roots set on the laptop yet — only listed folders are allowed. Add one there: ra projects add ~/code")
          )
        );
      }
      rows.push(
        ...shown.map((p) =>
          h(
            "button",
            { class: `pick${p.path === project ? " selected" : ""}`, onclick: () => select(p.path, p.label) },
            h("strong", {}, p.name),
            p.recent && h("span", { class: "chip" }, "recent"),
            h("div", { class: "muted small" }, p.label)
          )
        )
      );
      if (!rows.length)
        rows.push(h("p", { class: "muted small" }, o.projects.length ? "No matching folders. Type a full path (starting with ~ or /) to use one that isn't listed." : "No folders yet. Type a path, or on the laptop run `ra projects add <folder>`."));
      list.replaceChildren(...rows);
      renderTarget();
    };
    search.addEventListener("input", renderProjects);

    start.onclick = async () => {
      if (!project) return renderTarget();
      start.disabled = true;
      start.textContent = "Starting on the laptop…";
      status.replaceChildren();
      try {
        const session = await backend.start({ agent: agent.id, project, mode, prompt: prompt.value, name: name.value.trim() });
        location.hash = opts.sessionHref(session);
      } catch (e) {
        status.replaceChildren(h("p", { class: "error" }, e instanceof Error ? e.message : String(e)));
        start.textContent = "Start";
        renderTarget();
      }
    };

    renderAgents();
    renderModes();
    renderProjects();
    const parts: (Node | false)[] = [
      h("label", { class: "field" }, "Program"),
      agentRow,
      modeBox,
      h("label", { class: "field" }, "Folder"),
      search,
      list,
      h("label", { class: "field" }, "First message (optional)", prompt),
      h("label", { class: "field" }, "Session name (optional)", name),
      target,
      o.running >= o.maxSessions && h("p", { class: "error" }, `${o.running} sessions are running (limit ${o.maxSessions}). End one first.`),
      start,
      status,
      h("p", { class: "muted small" }, "Starting a session needs control mode (a fingerprint check the laptop verifies). It's recorded in the laptop's audit log."),
    ];
    body.replaceChildren(...parts.filter((p): p is Node => !!p));
  }

  return () => {
    disposed = true;
  };
}
