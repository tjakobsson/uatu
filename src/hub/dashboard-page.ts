/**
 * The Hub dashboard page's browser logic: rendering the Sessions and
 * Workspaces rows from `/api/hub/state` (with their Start, Stop, Rename,
 * Remove, Open and worktree actions), the periodic and event-driven
 * refresh, and the worktree live subscription an open worktree dialog uses.
 *
 * Embedded into the authenticated pages' script the way `dashboard-groups.ts`
 * is: `createDashboard` is stringified, so it must stay self-contained. It
 * may reference nothing outside its own body except erased types. Everything
 * it needs from the page (the DOM, the page script's shared helpers, the
 * inlined worktree dialog module's entry points) arrives as `page`, by
 * property name, which minification keeps.
 *
 * `start()` is what the page runs on the dashboard; `refresh(force)` is the
 * one render path, exposed for tests.
 */

export type DashboardWorkspace = {
  id: string;
  displayName?: string;
  path?: string;
  running?: boolean;
  /** An agent there is at work, or waits for the user's answer. */
  working?: boolean;
  awaiting?: boolean;
  shells?: { label: string; attached?: boolean }[];
  parentId?: string;
  repositoryId?: string;
  branch?: string;
  detached?: boolean;
  createWorktree?: boolean;
  availability?: "missing" | "replaced";
  credentialAssignments?: { authentication?: string[]; signing?: string[] };
  credentialRestartRequired?: boolean;
};

export type DashboardHubState = { version?: string; worktreeApi?: string; workspaces: DashboardWorkspace[] };

/** A row's button. One shown in More has `standIn`: the More button, which is
 *  on screen when the item is not. */
type RowControl = HTMLButtonElement & { standIn?: HTMLButtonElement };

type RowButton = { label: string; ariaLabel?: string; className?: string; onClick(button: RowControl): unknown };

type RowLink = { text: string; label: string; href: string };

type FocusAnchor = object;

type WorktreeTarget = { api: string; source: { id: string; name: string; authentication?: string; signing?: string } };

/** What the dashboard needs from the page it is embedded in. */
export type DashboardPage = {
  window: Window & typeof globalThis;
  document: Document;
  /** The page's one announced read of `/api/hub/state`; null when refused. */
  readHubState(): Promise<DashboardHubState | null>;
  loadDashboardCredentials(): Promise<unknown>;
  /** Publishes the rendered workspace list to the page's other helpers. */
  setWorkspaces(workspaces: DashboardWorkspace[]): void;
  /** Whether an action is in flight (the page's `uiBusy`), and its reset. */
  isBusy(): boolean;
  resetBusy(): void;
  el(tag: "button", className?: string | null, text?: string): RowControl;
  el(tag: string, className?: string | null, text?: string): HTMLElement;
  row(spec: {
    title: string;
    href?: string;
    path?: string;
    detail?: string;
    detailLink?: RowLink;
    activity?: string;
    owner?: [attribute: string, value: string];
    live?: boolean;
    workspace?: DashboardWorkspace;
    buttons?: RowButton[];
  }): HTMLElement;
  hubDialog(options: { title: string; input?: { label: string; value: string; maxLength?: number }; confirm: string }): Promise<string | true | null>;
  askConfirm(options: { title: string; body?: string[]; confirm: string; danger?: boolean }): Promise<boolean>;
  stopConsequences(workspace: DashboardWorkspace): string[];
  copyPathAction(workspace: DashboardWorkspace): RowButton[];
  hasCredentialAssignments(assignments: DashboardWorkspace["credentialAssignments"]): boolean;
  assignCredentialsUrl(workspace: DashboardWorkspace): string;
  /** What a rebuilt list needs to give a control its focus back, and doing so. */
  focusAnchor(node: Element): FocusAnchor;
  restoreFocus(anchor: FocusAnchor | null): void;
  /** Focus for the Start of a workspace that has just stopped. */
  focusStart(id: string): boolean;
  announce(text: string): void;
  renderInto(container: HTMLElement, rows: HTMLElement[], emptyText: string): void;
  withBusy(button: HTMLButtonElement, busyLabel: string, action: () => Promise<unknown>): Promise<unknown>;
  api(path: string, body?: unknown): Promise<unknown>;
  actionErrorFor(control: HTMLElement): HTMLElement;
  setLocalError(target: HTMLElement, message: string): void;
  sessionUrl(id: string): string;
  openSession(id: string): void;
  startRegisteredWorkspace(workspace: DashboardWorkspace, button: HTMLButtonElement): Promise<unknown>;
  workspaceLabel(workspace: DashboardWorkspace): string;
  workspacePolicyOwner(workspace: DashboardWorkspace): DashboardWorkspace;
  renderDashboardGroups: {
    (workspaces: DashboardWorkspace[], nodes: Map<string, HTMLElement>): void;
    /** Unfolds the group of a worktree that was just added. */
    reveal(id: string): void;
  };
  // The inlined worktree dialog module (src/shell/worktree-dialog.ts).
  worktreeRowActions(workspace: DashboardWorkspace, workspaces: DashboardWorkspace[], label: string): { forget?: object; delete?: unknown; refresh?: unknown };
  workspaceIsCheckout(workspace: DashboardWorkspace, workspaces: DashboardWorkspace[]): boolean;
  retryWorktreeRefresh(api: string, workspace: DashboardWorkspace, refresh: () => Promise<unknown>): unknown;
  worktreeProvenanceLabel(workspace: DashboardWorkspace): string;
  worktreeForkIcon: string;
  openWorktreeDialog(options: object, opener: HTMLElement): unknown;
  openWorktreeFork(target: WorktreeTarget, opener: HTMLElement): unknown;
};

export function createDashboard(page: DashboardPage) {
  const {
    window, document, readHubState, loadDashboardCredentials, setWorkspaces, isBusy, resetBusy,
    el, row, hubDialog, askConfirm, stopConsequences, copyPathAction, hasCredentialAssignments,
    assignCredentialsUrl, focusAnchor, restoreFocus, focusStart, announce, renderInto, withBusy, api, actionErrorFor, setLocalError, sessionUrl, openSession,
    startRegisteredWorkspace, workspaceLabel, workspacePolicyOwner, renderDashboardGroups,
    worktreeRowActions, workspaceIsCheckout, retryWorktreeRefresh, worktreeProvenanceLabel,
    worktreeForkIcon, openWorktreeDialog, openWorktreeFork,
  } = page;

  // A workspace's terminals in words, naming what runs in each; nothing when it
  // has none, or when the Hub could not count them.
  function shellSummary(shells: DashboardWorkspace["shells"]) {
    const count = (list: { label: string }[], state: string) => list.length
      ? list.length + (list.length === 1 ? " terminal " : " terminals ") + state + " (" + list.map(shell => shell.label).join(", ") + ")"
      : "";
    const all = shells || [];
    return [count(all.filter(shell => shell.attached), "open"), count(all.filter(shell => !shell.attached), "running in the background")].filter(Boolean).join(" · ");
  }
  function credentialAssignmentSummary(assignments: DashboardWorkspace["credentialAssignments"]) {
    const authentication = assignments?.authentication || [];
    const signing = assignments?.signing || [];
    const parts: string[] = [];
    if (authentication.length) parts.push("🔑 Auth: " + authentication.join(", "));
    if (signing.length) parts.push("✎ Signing: " + signing.join(", "));
    return parts.join(" · ") || "⊘ No credentials assigned";
  }
  // Row summary of a workspace's effective credential policy. A linked
  // worktree's own credentialAssignments field is empty by design (the state API
  // never claims a child holds assignments), so its row summarises the parent's
  // assignments and discloses the inheritance rather than reporting "no
  // credentials" on a working checkout.
  function workspaceCredentialSummary(w: DashboardWorkspace) {
    const owner = workspacePolicyOwner(w);
    const summary = credentialAssignmentSummary(owner.credentialAssignments)
      + (owner === w ? "" : " · inherited from " + workspaceLabel(owner));
    return w.credentialRestartRequired ? summary + " · Restart required" : summary;
  }
  // Which workspaces have no credentials is worth a line only on a Hub that
  // assigns them: elsewhere it would say the same on every row.
  function showsCredentials(w: DashboardWorkspace, workspaces: DashboardWorkspace[]) {
    return Boolean(w.credentialRestartRequired) || workspaces.some(entry => hasCredentialAssignments(entry.credentialAssignments));
  }
  // Offered on a row that states it has none. A linked worktree has its
  // parent's, which that row offers.
  function assignCredentialsLink(w: DashboardWorkspace) {
    if (w.parentId || hasCredentialAssignments(w.credentialAssignments)) return undefined;
    return { text: "Assign credentials", label: "Assign credentials to " + workspaceLabel(w), href: assignCredentialsUrl(w) };
  }
  // The same from More, whether or not the row has the line.
  function assignCredentialsAction(w: DashboardWorkspace): RowButton[] {
    const link = w.availability ? undefined : assignCredentialsLink(w);
    return link ? [{ label: link.text, ariaLabel: link.label, onClick: () => { window.location.href = link.href; } }] : [];
  }
  // Rename workspace changes only the mutable display name — safe while the
  // session is running or stopped; the id, URL, and folder are untouched.
  async function renameWorkspace(w: DashboardWorkspace, button: HTMLButtonElement, refreshView: () => Promise<unknown>) {
    const next = await hubDialog({
      title: 'Rename workspace "' + workspaceLabel(w) + '"',
      input: { label: "Workspace name", value: workspaceLabel(w), maxLength: 64 },
      confirm: "Rename",
    });
    if (next === null) return;
    const errorTarget = actionErrorFor(button);
    setLocalError(errorTarget, "");
    await withBusy(button, "Renaming…", async () => {
      try {
        await api("/api/hub/workspaces/" + encodeURIComponent(w.id) + "/display-name", { displayName: next });
        await refreshView();
      } catch (error) { setLocalError(errorTarget, (error as Error).message); }
    });
  }

  // The dashboard has no session channel. While a worktree dialog is open,
  // its source owns the page's one brokered stream (never one per repository).
  // Reconnect with the same cursor-free subscription; every attach brings fresh
  // invalidation. The dialog alone decides whether its view is idle.
  function initDashboardWorktreeLive() {
    let active: { source: string; signal: AbortSignal } | null = null;
    let stream: EventSource | null = null;
    let retryTimer: number | null = null;
    let failures = 0;
    let pageHidden = false;
    const suspend = () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      retryTimer = null;
      if (stream) stream.close();
      stream = null;
    };
    const resume = () => {
      if (!active || active.signal.aborted || pageHidden || document.visibilityState === "hidden" || retryTimer !== null) return;
      if (stream?.readyState === 2) { stream.close(); stream = null; }
      if (stream) return;
      const source = active.source;
      const current = new window.EventSource("/api/hub/live?ws=" + encodeURIComponent(source) + "&subs=" + encodeURIComponent(JSON.stringify([{ topic: "worktrees" }])));
      stream = current;
      current.addEventListener("open", () => { if (stream === current) failures = 0; });
      current.addEventListener("error", () => {
        if (stream !== current) return;
        // Match live-channel's capped exponential retry. Close first so the
        // browser's native retry cannot race ours, including terminal CLOSED.
        current.close();
        stream = null;
        if (!active || active.signal.aborted || pageHidden || document.visibilityState === "hidden") return;
        failures = Math.min(failures + 1, 5);
        retryTimer = window.setTimeout(() => { retryTimer = null; resume(); }, Math.min(1000 * 2 ** (failures - 1), 15000));
      });
      current.addEventListener("live", event => {
        if (stream !== current || active?.source !== source) return;
        let envelope;
        try { envelope = JSON.parse((event as MessageEvent).data); } catch { return; }
        if (envelope?.ws === source && envelope.topic === "worktrees" && envelope.event?.kind === "data") {
          window.dispatchEvent(new Event("uatu:worktrees-invalidated"));
        }
      });
    };
    window.addEventListener("uatu:worktree-dialog-opened", event => {
      suspend();
      const scope = (event as CustomEvent<{ source: string; signal: AbortSignal }>).detail;
      active = scope;
      failures = 0;
      scope.signal.addEventListener("abort", () => {
        if (active !== scope) return;
        active = null;
        suspend();
      }, { once: true });
      resume();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") { suspend(); return; }
      // Standalone iOS can wake after pagehide without emitting pageshow.
      // Visible is itself a return signal, even if no dialog was open before it.
      pageHidden = false;
      resume();
    });
    window.addEventListener("pagehide", () => { pageHidden = true; suspend(); });
    window.addEventListener("pageshow", () => { pageHidden = false; resume(); });
    window.addEventListener("online", resume);
  }

  async function refresh(force?: boolean) {
    if (!force && isBusy()) return;
    if (!force && document.querySelector('dialog[open], [role="menu"]')) return;
    let state;
    try {
      state = await readHubState();
    } catch { return; }
    if (!state) return;
    // A dialog or menu may have opened while the request was out; a repaint would pull
    // the row out from under it.
    if (!force && (isBusy() || document.querySelector('dialog[open], [role="menu"]'))) return;

    // Capture at render time, not before the request: the user may have moved
    // focus while it was in flight. Rebuilt rows are matched by owner + action.
    const focused = document.activeElement;
    const anchor = focused instanceof window.HTMLElement && focused.closest('#sessions, #workspaces') ? focusAnchor(focused) : null;

    const versionLine = document.getElementById("hub-version")!;
    const builtAt = new Date(versionLine.dataset.built || "");
    const built = Number.isNaN(builtAt.getTime()) ? "" : builtAt.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
    versionLine.textContent = (state.version || "") + (state.version && built ? " · built " + built : "");
    const workspaces = state.workspaces || [];
    setWorkspaces(workspaces);

    // Without the grouped rows there is no More, so every row keeps the line.
    const grouped = Boolean(state.worktreeApi);
    const credentials = (w: DashboardWorkspace) => !grouped || showsCredentials(w, workspaces) ? { detail: workspaceCredentialSummary(w), detailLink: assignCredentialsLink(w) } : {};
    const running = state.workspaces.filter(w => w.running);
    renderInto(
      document.getElementById("sessions")!,
      running.map(w => row({
        title: workspaceLabel(w),
        href: sessionUrl(w.id),
        path: w.path,
        ...credentials(w),
        activity: shellSummary(w.shells),
        owner: ["data-workspace", w.id],
        live: true,
        workspace: w,
        buttons: [
          {
            label: "Open",
            ariaLabel: "Open " + workspaceLabel(w),
            className: "primary",
            onClick: () => openSession(w.id),
          },
          {
            label: "Stop",
            ariaLabel: "Stop " + workspaceLabel(w),
            className: "danger",
            onClick: async pressed => {
              const button = pressed.standIn || pressed;
              if (!(await askConfirm({ title: 'Stop workspace "' + workspaceLabel(w) + '"?', body: stopConsequences(w), confirm: "Stop workspace", danger: true }))) return;
              const errorTarget = actionErrorFor(button);
              setLocalError(errorTarget, "");
              await withBusy(button, "Stopping…", async () => {
                try { await api("/api/hub/sessions/" + encodeURIComponent(w.id) + "/stop"); await refresh(true); focusStart(w.id); announce(workspaceLabel(w) + " stopped"); }
                catch (error) { setLocalError(errorTarget, (error as Error).message); }
              });
            },
          },
          {
            label: "Rename workspace",
            ariaLabel: "Rename workspace " + workspaceLabel(w),
            onClick: button => renameWorkspace(w, button.standIn || button, () => refresh(true)),
          },
          ...copyPathAction(w),
          ...(grouped ? assignCredentialsAction(w) : []),
        ],
      })),
      "No workspaces running. Start one below.",
    );

    const stopped = state.workspaces.filter(w => !w.running);
    const rows = [
      ...stopped.map(w => row({
        title: workspaceLabel(w),
        path: w.path,
        ...credentials(w),
        owner: ["data-workspace", w.id],
        live: false,
        workspace: w,
        buttons: [
          {
            label: "Start and open",
            ariaLabel: "Start and open " + workspaceLabel(w),
            className: "primary",
            onClick: button => startRegisteredWorkspace(w, button),
          },
          {
            label: "Rename workspace",
            ariaLabel: "Rename workspace " + workspaceLabel(w),
            onClick: button => renameWorkspace(w, button.standIn || button, () => refresh(true)),
          },
          {
            // Unregisters only; the folder stays on disk.
            label: "Remove from UatuCode",
            ariaLabel: "Remove " + workspaceLabel(w) + " from UatuCode",
            onClick: async button => {
              const errorTarget = actionErrorFor(button.standIn || button);
              setLocalError(errorTarget, "");
              try {
                await api("/api/hub/workspaces/" + encodeURIComponent(w.id) + "/forget");
                await refresh();
                announce(workspaceLabel(w) + " removed from UatuCode. Its folder is unchanged.");
              } catch (error) { setLocalError(errorTarget, (error as Error).message); }
            },
          },
          ...copyPathAction(w),
          ...(grouped ? assignCredentialsAction(w) : []),
        ],
      })),
    ];
    renderInto(
      document.getElementById("workspaces")!,
      rows,
      "No stopped workspaces. Use Add workspace to add one.",
    );
    if (state.worktreeApi) {
      const worktreeApi = state.worktreeApi;
      const nodes = new Map<string, HTMLElement>();
      for (const [container, entries] of [["sessions", running], ["workspaces", stopped]] as const) {
        const rendered = document.getElementById(container)!.querySelectorAll<HTMLElement>(".row");
        entries.forEach((w, index) => {
          const node = rendered[index]; if (!node) return;
          nodes.set(w.id, node); node.setAttribute("data-workspace", w.id);
          // The JSON family's presence AND value: state.worktreeApi is both
          // the capability signal and the family's base path. Every worktree
          // view is rendered here by the same client module the in-workspace
          // switcher embeds; nothing navigates to a server-rendered page.
          const parent = workspacePolicyOwner(w);
          const target = {
            api: worktreeApi,
            source: {
              id: parent.id,
              name: workspaceLabel(parent),
              authentication: ((parent.credentialAssignments || {}).authentication || []).join(", ") || undefined,
              signing: ((parent.credentialAssignments || {}).signing || []).join(", ") || undefined,
            },
          };
          const actions = node.querySelector<HTMLElement>(".row-actions")!;
          const action = (label: string, view: string) => {
            const button = el("button", null, label);
            if (view === "delete") button.className = "danger";
            button.onclick = () => openWorktreeDialog({ ...target, view, id: w.id }, button.standIn || button);
            actions.append(button); return button;
          };
          // F9: no per-repository Configure button. It only ever navigated to
          // the Hub's own Settings page, which the site navigation already
          // reaches; parent credentials and shared policy are managed there,
          // for every repository, as they always were.
          let forget = actions.querySelector<RowControl>('[aria-label^="Remove "]');
          // A workspace still running when its folder was deleted (its child
          // can outlive an unlinked cwd) is a running row, which has no Remove
          // button of its own. It is offered one: the forget route stops the
          // workspace before unregistering it, as its dialog says. On any other
          // running row the action is listed in More with what it waits for.
          if (!forget) {
            forget = el("button", null, "Remove from UatuCode");
            forget.setAttribute("aria-label", "Remove " + workspaceLabel(w) + " from UatuCode");
            if (!w.availability) forget.dataset.unavailable = "Stop the workspace first";
            actions.append(forget);
          }
          // Capability is Hub-wide, not proof that this row is a repository.
          // Docs folders must keep the ordinary unregister path, which needs
          // no Git inventory. Repository families retain the guarded dialog.
          // So does a row whose folder is gone (#504): with no .git left the
          // Hub cannot tell a repository from a docs folder, and either way the
          // dialog's confirmation says that no files are changed. The rule is
          // the inlined module's worktreeRowActions, which the switcher's row
          // menus use too.
          const allowed = worktreeRowActions(w, workspaces, workspaceLabel(w));
          const checkout = workspaceIsCheckout(w, workspaces);
          if (forget && allowed.forget) {
            const removal = forget;
            removal.textContent = "Remove from UatuCode";
            removal.setAttribute("aria-label", "Remove " + workspaceLabel(w) + " from UatuCode");
            removal.onclick = () => openWorktreeDialog({ ...target, ...allowed.forget }, removal.standIn || removal);
          }
          if (w.availability) {
            // A top-level row with no worktree and no .git left may have been
            // a plain docs folder; it is not called a checkout.
            const noun = checkout ? "checkout" : "folder";
            const state = w.availability === "missing" ? "Missing " + noun : "Identity conflict — path replaced";
            const warning = el("p", "action-error", state + ". Restore the original " + noun + " externally, then retry, or remove it from UatuCode. Nothing will be recreated.");
            warning.setAttribute("role", "alert");
            // W3: appended to .row directly, the warning took width as a flex
            // item in .row's row-direction flexbox and squeezed .row-main
            // (min-width:0) to min-content, breaking the title/path down to
            // one character per line. .row-main is itself a column flexbox,
            // so a paragraph appended there takes the full width for free and
            // the title/path column keeps its size.
            node.querySelector(".row-main")!.append(warning);
            const start = actions.querySelector('[aria-label^="Start "]'); if (start) start.remove();
            const openAction = actions.querySelector('[aria-label^="Open "]'); if (openAction) openAction.remove();
            // The title link is row()'s unclassed <a> nested inside the
            // `.row-title` div (never an `a.row-title`); a missing or
            // replaced checkout's title must not navigate.
            const title = node.querySelector(".row-title a"); if (title) title.removeAttribute("href");
          }
          // Retry refresh is the shared rule's, as in the switcher's row menus;
          // the warning above is this row's own.
          if (allowed.refresh) {
            const retry = el("button", null, "Retry refresh");
            retry.onclick = () => retryWorktreeRefresh(worktreeApi, w, () => refresh(true));
            actions.append(retry);
          }
          if (w.parentId) {
            // The same muted provenance rule the register list uses
            // (worktreeProvenanceLabel, from the inlined dialog module):
            // a tree Uatu did not create reads "External worktree", never
            // "origin unknown".
            const provenance = el("span", "worktree-provenance", worktreeProvenanceLabel(w));
            provenance.style.cssText = "font-size:0.6875rem;font-weight:400;color:var(--text-subtle);overflow-wrap:anywhere";
            (node.querySelector(".row-place") || node.querySelector(".row-title"))!.prepend(provenance);
            // F8: no inset. The Active-groups repository heading and the
            // main checkout's own row already place a child, exactly as
            // the switcher's repository headings do, so every row in a
            // group shares one left edge and nothing is drawn as a tree.
            node.dataset.parent = w.parentId;
            const rename = actions.querySelector('[aria-label^="Rename workspace"]'); if (rename) rename.remove();
            if (allowed.delete) action("Delete worktree", "delete");
          } else if (w.createWorktree === true) {
            const fork = el("button"); fork.setAttribute("aria-label", "New worktree in " + workspaceLabel(w)); fork.setAttribute("aria-haspopup", "menu");
            fork.innerHTML = worktreeForkIcon + "<span>New worktree</span>";
            fork.className = "add-worktree";
            fork.onclick = () => openWorktreeFork(target, fork.standIn || fork); actions.append(fork);
          }
        });
      }
      renderDashboardGroups(workspaces, nodes);
    }
    restoreFocus(anchor);
  }

  function start() {
    initDashboardWorktreeLive();
    window.addEventListener("pageshow", event => {
      if (!event.persisted) return;
      for (const overlay of document.querySelectorAll(".nav-overlay")) overlay.remove();
      resetBusy();
      refresh(true);
    });
    loadDashboardCredentials().catch(() => {});
    refresh();
    window.addEventListener("uatu:worktrees-changed", event => {
      const created = (event as CustomEvent<{ createdId?: string } | null>).detail?.createdId;
      if (created) renderDashboardGroups.reveal(created);
      refresh(true);
    });
    window.setInterval(refresh, 5000);
  }

  return { start, refresh };
}
