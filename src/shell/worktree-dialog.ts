// The one worktree dialog, rendered by the client from the Hub's published
// worktree JSON family (`/api/hub/worktrees`, see src/hub/worktree-api.ts).
//
// It replaces the retired server-rendered fragment flow: nothing here asks
// the Hub for presentation, and nothing here performs Git, registration or
// startup policy — every mutation is one bounded JSON operation whose
// refusal is an ordinary `{ok:false, error}` answer carrying the short
// actionable reason this module displays.
//
// Both entry points embed THIS module, unchanged:
//   * the workspace switcher (src/shell/switcher-checkouts.ts, with
//     checkout-model.ts) imports its named exports as ordinary ESM bindings;
//   * the Hub dashboard (src/hub/pages.ts) inlines `worktreeDialogScript`
//     as a plain, unbundled `<script>` tag.
// Runtime helpers stay in closed factory scopes. Canonical domain rules and
// contract parsers live in shared modules and are injected by stable property
// keys. Never concatenate independently minified functions expecting their
// lexical identifiers to match: each serialized factory must contain all its
// bindings or receive them as arguments. Production minifies identifiers, not
// property keys; the minified inline-script smoke test guards this seam.
//
// The API base is always supplied by the caller from `/api/hub/state`'s
// `worktreeApi` field: the Hub API lives outside a session's base path and
// is therefore never passed through appUrl() (the same rule hub-nav.ts
// documents). The one Hub URL spelled here is a workspace's page,
// `/s/<id>/`: the inlined dashboard copy cannot import hubWorkspaceUrl(), so
// shared/app-url-discipline.test.ts allowlists this file for it.

import { createWorktreeBranchRules } from "../shared/worktree-branches";
import { worktreeParsers, worktreeParsersScript, type WorktreeCheckout, type WorktreeLocalData } from "../shared/worktree-contract";

/** One checkout as the inventory describes it, reduced to what the dialog
 *  renders. `id` is the registered workspace id when there is one and the
 *  canonical checkout identity otherwise — both are references the JSON
 *  family resolves. */
export type WorktreeDialogRow = {
  id: string;
  name: string;
  path: string;
  branch: string;
  ownership: "main" | "uatu" | "external" | "uncertain";
  registered: boolean;
  running: boolean;
  availability?: "missing" | "replaced";
  checkout: string;
  workspaceId?: string;
  /** The main workspace this registration inherits from. Absent for a main
   *  checkout and for a linked checkout registered on its own. */
  parentWorkspaceId?: string;
  main: boolean;
  /** Recorded branch-creation history, when the Hub has any. Never inferred. */
  sourceRef?: string;
};

/** The repository the dialog acts on: the Hub-state row of the MAIN
 *  checkout, whose display name titles every child and whose credential
 *  summary is the policy children inherit. */
export type WorktreeDialogSource = {
  id: string;
  name: string;
  authentication?: string;
  signing?: string;
};

/** One item of openWorktreeMenu's menu: `id` keys it across setItems
 *  (default: its label), `danger` colours it, `choose` runs once the menu has
 *  closed. `divided` draws a line above it, and `unavailable` says why it
 *  cannot be chosen now: it is listed, and does nothing. */
export type WorktreeMenuItem = { id?: string; label: string; danger?: boolean; divided?: boolean; unavailable?: string; choose: () => void };

export type WorktreeDialogOptions = {
  /** `/api/hub/state`'s `worktreeApi` — the published family's base path. */
  api: string;
  source: WorktreeDialogSource;
  /** `discover` is the fork menu's "Add existing worktree" view: the compact
   *  list of checkouts Git lists for this repository that Uatu has NOT
   *  registered. There is no general inventory view — every registered
   *  checkout is managed from the switcher's and the dashboard's own rows. */
  view: "discover" | "create" | "delete" | "register" | "forget" | "result";
  mode?: "new" | "existing";
  /** The checkout a non-inventory view acts on. */
  id?: string;
  /** What the opener's own row calls `id`. Names the workspace in a forget
   *  whose repository can no longer be read (#504), so has no row for it. */
  label?: string;
  /** What the opener's own row knows about `id`'s folder, for a forget whose
   *  repository can no longer be read and so has no row to say it. */
  availability?: "missing" | "replaced";
  /** Forget of a main workspace: how many linked worktrees the opener lists
   *  under it. Used only when the repository can no longer be read; a
   *  readable inventory counts its own registered rows. */
  dependents?: number;
  /** Whether the opener's row is a Git checkout, by workspaceIsCheckout.
   *  Names a missing stand-in "checkout" or plain workspace folder, as the
   *  row itself says "Missing checkout" or "Missing folder": with the
   *  folder gone the Hub cannot tell which it was. */
  checkout?: boolean;
  message?: string;
  error?: boolean;
};

export type WorktreeDialogModel = {
  view: WorktreeDialogOptions["view"];
  source: WorktreeDialogSource & { path: string };
  rows: WorktreeDialogRow[];
  refs: { local: string[]; remote: string[] };
  selected?: WorktreeDialogRow;
  mode?: "new" | "existing";
  draft?: Record<string, string>;
  message?: string;
  error?: boolean;
  conflictId?: string;
  loading?: boolean;
  empty?: boolean;
  /** Delete: what a fresh preflight found. */
  requiresStop?: boolean;
  /** Delete: local data the removal would discard, which the user must
   *  acknowledge with the required checkbox. Absent for a clean tree. */
  localData?: WorktreeLocalData;
  blocked?: boolean;
  /** Forget: why the repository could not be read (its files may have been
   *  deleted outside Uatu), so `selected` stands in from the opener's row.
   *  Removing a registration needs no Git and touches no files. */
  unreadable?: string;
  /** Forget of a main workspace: its linked worktrees still registered in
   *  Uatu, which must be removed first. The Hub refuses otherwise. */
  dependents?: number;
  /** Forget of a stand-in whose folder is missing: whether the opener's row
   *  is a checkout, so it is named the way the row names it. */
  checkout?: boolean;
};

/** Defines every runtime helper the dialog needs, nested inside this one
 *  function, then assigns the public entry points onto `target` by property
 *  name. See the file header for why this shape is what makes
 *  `worktreeDialogScript` safe under minification. Installation does not touch
 *  the DOM; only invoking its UI entry points does. */
export function installWorktreeDialog<T extends Record<string, unknown>>(
  target: T,
  branches: ReturnType<typeof createWorktreeBranchRules>,
  parsers: typeof worktreeParsers,
) {
  const { WORKTREE_BRANCH_NAME_MAX_LENGTH, worktreeBranchProblem, validWorktreeBranch, initialWorktreeBase, localTrackingBranch, worktreeDestinationCandidates } = branches;
  async function readResponse<T>(response: Response, parse: (value: unknown) => T): Promise<T> {
    if (!response.ok) throw new Error("Request failed. Nothing was retried automatically.");
    try { return parse(await response.json()); }
    catch { throw new Error("Invalid worktree response. Close and retry. Nothing was retried automatically."); }
  }

  /** F7 (2026-09-19 live test): the refs "Existing branch" may offer. A
   *  branch some checkout already has is not a choice — the Hub refuses a
   *  worktree on it ("That branch is already checked out…"), so listing it
   *  can only produce that refusal. A remote ref whose derived local
   *  tracking name already exists locally is excluded for the same reason:
   *  the existing rule makes that a conflict, never a reset, so this dialog
   *  could never create it either. "From a new branch" is deliberately
   *  unaffected — a checked-out base is perfectly valid to branch FROM. */
  function worktreeExistingRefs(
    rows: { branch?: string }[],
    refs: { local: string[]; remote: string[] },
  ): { local: string[]; remote: string[] } {
    const occupied = new Set(rows
      .map(row => row.branch)
      .filter((branch): branch is string => typeof branch === "string" && branch !== ""));
    const locals = new Set(refs.local);
    return {
      local: refs.local.filter(ref => !occupied.has(ref)),
      remote: refs.remote.filter(ref => {
        const tracking = localTrackingBranch(ref);
        return !occupied.has(tracking) && !locals.has(tracking);
      }),
    };
  }

  /** F11 (2026-09-19 live test): the fork glyph — a long sideways trunk
   *  with a branch curving off it — that the dashboard's fork controls draw
   *  (hub/pages.ts reads it by this plain name off `window` from its inlined
   *  copy of this module). The switcher's `+ New worktree` is a text control and
   *  does not use it. */
  const worktreeForkIcon = '<svg viewBox="0 0 32 20" width="30" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4" cy="6" r="2.4"/><circle cx="28" cy="6" r="2.4"/><circle cx="28" cy="15" r="2.4"/><path d="M6.4 6h19.2M6.4 6.8c7 1.5 8 8.2 15 8.2h4.2"/></svg>';

  function worktreeEscape(value: unknown): string {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // Verbatim from the retired server-rendered presentation: the dialog looks
  // the same because it IS the same stylesheet, now shipped with the client.
  function worktreeDialogStyle(): string {
    return `<style>
.wt-content{line-height:1.5;font-size:calc(var(--dialog-text-size,.88rem)*var(--wt-scale))}.wt-content p{margin:.4rem 0}.wt-form>p{margin:0}.wt-combo{position:relative;display:block}.wt-combo svg{position:absolute;right:.6rem;top:50%;translate:0 -50%;pointer-events:none;color:var(--text-subtle)}.wt-form .wt-combo input{padding-right:2rem;text-overflow:ellipsis}
.wt-branches{max-height:264px;overflow:auto;border:1px solid var(--border-soft);border-radius:8px}.wt-branch{display:flex;gap:8px;align-items:center;padding:10px 12px;min-height:var(--touch-target,44px);cursor:pointer}.wt-branch span:first-child{flex:1;overflow-wrap:anywhere}.wt-branch small{font-size:var(--touch-label,11px);border:1px solid var(--border-medium);padding:1px 5px;border-radius:4px;color:var(--text-subtle)}.wt-branch[data-active]{background:var(--surface-hover,#8882)}.wt-branch[aria-selected=true]{box-shadow:inset 3px 0 var(--accent);color:var(--accent)}.wt-branch[aria-selected=true]:after{content:'✓'}.wt-creation h2{margin-bottom:.75rem}
.wt-content *{box-sizing:border-box}.wt-heading{margin:0 0 .4rem;font-size:calc(var(--dialog-title-size,1rem)*var(--wt-scale));font-weight:600;line-height:1.4;overflow-wrap:anywhere}.wt-lead,.wt-muted{color:var(--text-subtle)}.wt-muted{font-size:calc(.85rem*var(--wt-scale));overflow-wrap:anywhere}.wt-content .wt-invalid{color:var(--danger);margin:-.6rem 0 0}
.wt-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;justify-content:flex-end;margin:1rem 0 0}.wt-form .wt-actions{margin:.25rem 0 0}.wt-card .wt-actions,.wt-notice .wt-actions{justify-content:flex-start;margin-top:.6rem}.wt-card{padding:1rem;border:1px solid var(--border-soft);border-radius:8px;margin:8px 0}.wt-card h3{margin:0;font-size:calc(.9rem*var(--wt-scale));overflow-wrap:anywhere}.wt-card-top{display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap}.wt-path{font:calc(.8rem*var(--wt-scale)) var(--mono-font-family);overflow-wrap:anywhere}
.wt-card-path{font:calc(.8rem*var(--wt-scale)) var(--mono-font-family);color:var(--text-subtle);display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.wt-form p{overflow-wrap:anywhere}
.wt-button,.wt-content button{display:inline-flex;align-items:center;justify-content:center;min-height:var(--dialog-button-height,2.25rem);border:1px solid var(--border-medium);border-radius:.375rem;padding:.3rem .85rem;background:var(--surface,transparent);color:inherit;text-decoration:none;font:inherit;font-size:calc(.85rem*var(--wt-scale));font-weight:600}.wt-button.primary,.wt-content button.primary{background:light-dark(#0969da,#1f6feb);border-color:light-dark(#0969da,#1f6feb);color:white}.wt-content button:disabled{opacity:.5;cursor:wait}.wt-content button.danger{background:light-dark(#d1242f,#da3633);border-color:light-dark(#d1242f,#da3633);color:white}.wt-content button.danger:hover{background:light-dark(#b91c25,#b62324)}
.wt-notice{padding:.75rem;border:1px solid var(--accent);border-radius:.375rem;margin:.75rem 0;overflow-wrap:anywhere}.wt-notice.error{border-color:var(--danger)}.wt-form{display:grid;gap:.75rem}.wt-form label{display:grid;gap:.35rem;font-weight:600;font-size:calc(.9rem*var(--wt-scale))}.wt-form label.check{display:flex;align-items:start;font-weight:400}.wt-form input:not([type=checkbox]),.wt-form select{width:100%;min-width:0;min-height:var(--dialog-button-height,2.25rem);background:var(--surface,#fff);color:inherit;border:1px solid var(--border-medium);border-radius:5px;padding:.55rem;font-weight:400}.wt-content :focus-visible{outline:var(--focus-ring,2px solid var(--accent));outline-offset:2px}.wt-content [hidden]{display:none!important}
</style>`;
  }

  /** The row's lifecycle label. Availability outranks registration: a missing
   *  or replaced path is never reported as merely stopped. */
  function worktreeRowState(row: WorktreeDialogRow): string {
    if (row.availability === "missing") return "Missing checkout";
    if (row.availability === "replaced") return "Identity conflict — path replaced";
    if (!row.registered) return "Not registered";
    return row.running ? "Running" : "Stopped";
  }

  /** The one muted provenance line a non-main checkout carries, wherever it
   *  is shown: the dashboard's rows (dashboard-page.ts) and this dialog's register
   *  list. The switcher's Checkouts rows (switcher-checkouts.ts) show none. Ownership outranks recorded
   *  history, because "from main" on a tree Uatu did not create would claim
   *  provenance Uatu does not have; `origin unknown` is therefore reserved
   *  for a Uatu-owned branch with no recorded creation history. Never
   *  inferred from names or paths — the Hub's verified provenance decides. */
  function worktreeProvenanceLabel(row: { ownership?: string; sourceRef?: string }): string {
    if (row.ownership === "external") return "External worktree";
    if (row.ownership === "uncertain") return "Ownership uncertain";
    return row.sourceRef ? `from ${row.sourceRef}` : "origin unknown";
  }

  /** Whether a registration is a Git checkout, as far as Hub state says
   *  without running Git: a linked worktree, a main checkout that can host
   *  worktrees, a main workspace with worktrees still registered under it,
   *  one in a repository family, or one whose HEAD the Hub read (a branch, or
   *  detached; a `.git` file's checkout included). Anything else — a folder
   *  deleted outside Uatu included, whose `.git` and HEAD went with it
   *  (#504) — is a folder, never claimed to be a checkout. The one rule for
   *  that wording and for the guarded Remove from Uatu on the dashboard's
   *  rows (dashboard-page.ts), and for the switcher's repository groups
   *  (checkout-model.ts) and row actions (switcher-checkouts.ts). */
  function workspaceIsCheckout(
    workspace: { id: string; parentId?: string; createWorktree?: boolean; repositoryId?: string; branch?: string; detached?: boolean },
    workspaces: readonly { parentId?: string }[],
  ): boolean {
    return Boolean(workspace.parentId) || workspace.createWorktree === true
      || workspace.repositoryId !== undefined || workspace.branch !== undefined || workspace.detached === true
      || workspaces.some(candidate => candidate.parentId === workspace.id);
  }

  /** What a registered workspace's row may do to its checkout, from Hub state
   *  alone. The one rule for the dashboard's rows (dashboard-page.ts) and the
   *  switcher's row menus (switcher-checkouts.ts); the Hub re-checks every operation.
   *  `delete` is offered only for a present, Uatu-created linked worktree
   *  (running or not: its dialog stops it first). `forget` is the guarded
   *  Remove from Uatu dialog for a stopped Git checkout, or for any missing or
   *  replaced registration (running or not: the forget route stops it first);
   *  a plain folder's unguarded Remove from Hub stays the dashboard's own.
   *  Each is the dialog's own options, so both surfaces open the same view
   *  with the same facts. `refresh` re-reads Hub state for a missing or
   *  replaced path; nothing is ever recreated. `label` names the workspace
   *  as its opener's row names it. */
  function worktreeRowActions(
    workspace: { id: string; running: boolean; parentId?: string; createWorktree?: boolean; repositoryId?: string; branch?: string; detached?: boolean; ownership?: string; availability?: "missing" | "replaced" },
    workspaces: readonly { parentId?: string }[],
    label: string,
  ): {
    delete?: Pick<WorktreeDialogOptions, "view" | "id">;
    forget?: Pick<WorktreeDialogOptions, "view" | "id" | "label" | "availability" | "dependents" | "checkout">;
    refresh: boolean;
  } {
    const checkout = workspaceIsCheckout(workspace, workspaces);
    const unavailable = workspace.availability !== undefined;
    return {
      ...(workspace.parentId && workspace.ownership === "uatu" && !unavailable ? { delete: { view: "delete" as const, id: workspace.id } } : {}),
      ...((checkout || unavailable) && (!workspace.running || unavailable)
        ? {
          forget: {
            view: "forget" as const,
            id: workspace.id,
            label,
            ...(workspace.availability === undefined ? {} : { availability: workspace.availability }),
            // What the row knows travels with it: the dialog cannot read a
            // repository whose folder is gone, and must not offer to remove a
            // main workspace while worktrees still inherit its settings.
            ...(workspace.parentId ? {} : { dependents: workspaces.filter(child => child.parentId === workspace.id).length }),
            checkout,
          },
        }
        : {}),
      refresh: unavailable,
    };
  }

  /** Retry refresh, as both surfaces run it (worktreeRowActions' `refresh`).
   *  A linked worktree, or a replaced registration, is first asked of its
   *  source's inventory (`api`, Hub state's `worktreeApi`), which re-checks
   *  identity authoritatively, past the Hub's two-second presentation cache,
   *  so a restored checkout clears on this retry. A failed probe is
   *  tolerated: `refresh` (the surface's own Hub state read) runs anyway. */
  async function retryWorktreeRefresh<T>(
    api: string | undefined,
    workspace: { id: string; parentId?: string; availability?: "missing" | "replaced" },
    refresh: () => Promise<T>,
  ): Promise<T> {
    if (api && (workspace.parentId || workspace.availability === "replaced")) {
      await fetch(`${api}?source=${encodeURIComponent(workspace.parentId ?? workspace.id)}`).catch(() => undefined);
    }
    return refresh();
  }

  /** Maps one inventory checkout onto the dialog's row. `sourceName` titles
   *  the repository's own main checkout; a child IS its branch. */
  function worktreeRowFrom(checkout: Record<string, unknown>, sourceName: string): WorktreeDialogRow {
    const branch = typeof checkout.branch === "string" ? checkout.branch : "";
    const workspaceId = typeof checkout.workspaceId === "string" ? checkout.workspaceId : undefined;
    const parentWorkspaceId = typeof checkout.parentWorkspaceId === "string" ? checkout.parentWorkspaceId : undefined;
    const checkoutId = String(checkout.checkoutId ?? "");
    const main = checkout.main === true;
    return {
      id: workspaceId ?? checkoutId,
      name: main ? sourceName || branch || "Repository" : branch || "detached",
      path: String(checkout.path ?? ""),
      branch,
      ownership: checkout.ownership === "main" || checkout.ownership === "uatu"
        || checkout.ownership === "external" || checkout.ownership === "uncertain"
        ? checkout.ownership : "uncertain",
      registered: checkout.registered === true,
      running: checkout.running === true,
      ...(checkout.availability === "missing" || checkout.availability === "replaced"
        ? { availability: checkout.availability as "missing" | "replaced" }
        : {}),
      checkout: checkoutId,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(parentWorkspaceId === undefined ? {} : { parentWorkspaceId }),
      main,
      ...(typeof checkout.sourceRef === "string" && checkout.sourceRef !== ""
        ? { sourceRef: checkout.sourceRef }
        : {}),
    };
  }

  /** The one row action a state deserves, plus the recovery text an
   *  unavailable checkout replaces it with. Nothing here recreates anything:
   *  a missing or replaced path only ever offers another authoritative read. */
  function worktreeRowPrimary(row: WorktreeDialogRow): string {
    const h = worktreeEscape;
    if (row.availability) {
      return `<p role="alert">${h(worktreeRowState(row))}. Restore the original folder outside UatuCode, then retry refresh. Nothing will be recreated.</p>`
        + `<button data-action="refresh">Retry refresh</button>`;
    }
    if (!row.registered) {
      return `<button class="primary" data-action="view" data-view="register" data-id="${h(row.id)}">${row.ownership === "uatu" ? "Try adding again" : "Add worktree"}</button>`;
    }
    if (row.running) {
      return `<a class="wt-button primary" href="/s/${encodeURIComponent(row.id)}/" data-opening>Open</a>`;
    }
    return `<button class="primary" data-action="start" data-id="${h(row.id)}">Start and open</button>`;
  }

  /** The whole view as markup. Pure over the model, so every unit test drives
   *  the same renderer the browser runs. */
  function renderWorktreeView(m: WorktreeDialogModel): string {
    const h = worktreeEscape;
    const conflict = m.conflictId === undefined ? undefined : m.rows.find(row =>
      row.id === m.conflictId || row.checkout === m.conflictId || row.path === m.conflictId);
    const notice = m.message === undefined || m.message === ""
      ? ""
      : `<div class="wt-notice${m.error ? " error" : ""}" role="${m.error ? "alert" : "status"}" tabindex="-1">${h(m.message)}${conflict ? `<div class="wt-actions">${worktreeRowPrimary(conflict)}</div>` : ""}</div>`;
    const identity = m.selected
      ? `<p style="overflow-wrap:anywhere"><strong>${h(m.source.name)}${m.selected.branch ? ` / ${h(m.selected.branch)}` : ""}</strong></p>`
      : "";
    const cancel = '<button type="button" data-cancel>Cancel</button>';
    // Until the first authoritative answer lands, a view shows its own title
    // and nothing else: no form the user can type a draft into that the first
    // render would then replace.
    const pending = '<p role="status">Loading worktree inventory…</p>';
    // A compact view's loading state keeps Cancel reachable and names what it
    // is waiting for, rather than leaving the user with nothing clickable.
    const pendingWith = (text: string) => `<p role="status">${h(text)}</p><div class="wt-actions">${cancel}</div>`;
    // The inventory read (or, for delete, its own preflight) can fail after a
    // compact view has already committed to a specific checkout. When that
    // leaves no matching row, the form must never render silently disabled —
    // it must not render at all, replaced by the actionable reason.
    const notFound = (fallback: string) =>
      `<p role="alert" tabindex="-1">${h(m.message ?? fallback)}</p><div class="wt-actions">${cancel}</div>`;
    let body = "";
    if (m.view === "discover") {
      // "Add existing worktree": ONLY the checkouts Git lists for this
      // repository that Uatu has not registered — a tree created outside
      // Uatu, or a Uatu-created checkout whose registration did not
      // complete. Everything already registered is managed from the rows
      // the switcher and the dashboard already show (including Retry
      // refresh for a missing or replaced path: inline on the dashboard, in
      // the row's menu in the switcher), so there is no
      // general inventory view, no Refresh/Create toolbar and no main row.
      const unregistered = m.rows.filter(row => !row.registered && !row.main);
      body = `<section data-compact><h2 class="wt-heading" tabindex="-1">Add existing worktree</h2>`
        + `<p class="wt-lead">Worktrees of <strong>${h(m.source.name)}</strong> that Git lists and UatuCode does not have yet. Adding one leaves its files where they are.</p>`;
      body += m.loading
        ? pendingWith("Loading worktree inventory…")
        : unregistered.length === 0
          ? `${m.error ? "" : '<p role="status">Every worktree Git lists is already in UatuCode.</p>'}<div class="wt-actions">${cancel}</div>`
          : unregistered.map(r => `<article class="wt-card" data-workspace="${h(r.id)}"><div class="wt-card-top"><h3>${h(r.branch || r.name)}</h3></div><p class="wt-muted">${h(worktreeProvenanceLabel(r))}</p><p class="wt-card-path" title="${h(r.path)}">${h(r.path)}</p><div class="wt-actions">${worktreeRowPrimary(r)}</div></article>`).join("")
            + `<div class="wt-actions">${cancel}</div>`;
      body += `</section>`;
    } else if (m.view === "create") {
      const draft = m.draft ?? {};
      const existing = m.mode === "existing";
      // Existing mode offers only branches no checkout holds; New mode keeps
      // every ref, because branching FROM a checked-out base is legal.
      const offered = existing ? worktreeExistingRefs(m.rows, m.refs) : m.refs;
      const branches = [
        ...offered.local.map(ref => ({ ref, kind: "local" })),
        ...offered.remote.map(ref => ({ ref, kind: "remote" })),
      ];
      // (d) Nothing left to choose: say why, and leave Create disabled —
      // it is only ever enabled by committing an option.
      const noneOffered = existing && branches.length === 0;
      // The initial base rule applies ONLY to a freshly opened New dialog:
      // a draft that came back from a fetch or a refused create keeps exactly
      // what the user chose, including an explicitly cleared choice.
      const selection = draft.selection ?? (m.draft || existing ? "" : initialWorktreeBase([...m.refs.local], [...m.refs.remote]));
      const query = draft.query ?? branches.find(({ ref, kind }) => `${kind}:${ref}` === selection)?.ref ?? "";
      const heading = `New worktree in ${m.source.name}`;
      const name = existing ? "" : `<label>New branch name<input name="branch" value="${h(draft.branch ?? "")}" required></label>`
        // updateWorktreeCreate() keeps this in sync with the input as the
        // user types; it starts hidden.
        + `<p class="wt-muted wt-invalid" data-branch-name-hint role="status" hidden></p>`;
      const options = branches.map(({ ref, kind }, index) =>
        `<div id="wt-branch-${index}" class="wt-branch" role="option" aria-selected="${selection === `${kind}:${ref}`}" data-value="${h(`${kind}:${ref}`)}" data-search="${h(ref)}"><span>${h(ref)}</span><small>${kind === "remote" ? "Remote" : "Local"}</small></div>`).join("");
      const field = `<input type="hidden" name="selection" value="${h(selection)}">`
        + `<div style="display:flex;gap:8px;align-items:end"><label style="flex:1;min-width:0">${existing ? "Existing branch" : "Create from"}<span class="wt-combo"><input name="query" value="${h(query)}" data-branch-search role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="wt-branch-list" placeholder="Search branches…" autocomplete="off"><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m2.5 4.5 3.5 3.5 3.5-3.5"/></svg></span></label>`
        + `<button type="button" data-fetch aria-label="Fetch remote branches" title="Fetch remote branches" style="padding:8px;min-width:var(--dialog-button-height)"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1"/></svg></button></div>`
        + `<div id="wt-branch-list" class="wt-branches" role="listbox" aria-label="Branches">${options}<p data-branch-empty class="wt-muted" role="status"${noneOffered ? "" : " hidden"} style="padding:12px">${noneOffered ? "Every branch is already checked out. Create a new branch instead." : "No matching branches"}</p></div>`
        // W11: "Existing branch" silently commits mode:"remote-tracking" for a
        // remote selection. bindWorktreeBranches() fills this in, and keeps it
        // in sync, whenever the committed selection is a remote ref — using
        // the exact same derivation the Hub uses server-side.
        + (existing ? `<p class="wt-muted" data-remote-hint hidden></p>` : "")
        // Where the files will be, before they are written: filled in by
        // updateWorktreeCreate() with the Hub's own rule.
        + (m.source.path ? `<p id="wt-destination" class="wt-muted" data-destination data-main="${h(m.source.path)}" data-taken="${h(JSON.stringify(m.rows.map(row => row.path)))}"></p>` : "");
      body = `<section class="wt-creation" data-creation><h2 class="wt-heading" tabindex="-1" style="overflow-wrap:anywhere">${h(heading)}</h2>`
        + (m.loading ? pending : `<form class="wt-form" data-operation="create" data-pending="Creating…">${name}${field}<div class="wt-actions">${cancel}<button class="primary" data-create disabled>Create worktree</button></div></form>`)
        + `</section>`;
    } else if (m.view === "delete") {
      const running = m.requiresStop === true;
      // Local data is disclosed, never silently discarded: one entry per
      // present category, in a fixed order, then a required checkbox. The
      // form validates in submitDelete (`novalidate`), so an unchecked
      // submit says why in place instead of a browser bubble.
      const data = m.localData;
      // A path Git reports with a trailing `/` is a whole folder — one entry
      // however much it holds — so it is labelled as such.
      const sampleItem = (sample: string) => sample.endsWith("/")
        ? `<li><code>${h(sample)}</code> <span class="wt-muted" data-folder>(folder, with everything in it)</span></li>`
        : `<li><code>${h(sample)}</code></li>`;
      const category = (label: string, entry: { count: number; sample: readonly string[] } | undefined) => {
        if (!entry) return "";
        const more = entry.count - entry.sample.length;
        return `<li>${label}<ul>${entry.sample.map(sampleItem).join("")}</ul>${more > 0 ? `<span class="wt-muted">and ${more} more</span>` : ""}</li>`;
      };
      const warning = data === undefined ? "" : `<div class="wt-notice error" data-local-data><p><strong>These files and folders will be permanently deleted with the worktree, including everything inside each listed folder, and cannot be recovered.</strong> Commits on the branch are kept.</p><ul>`
        + category(`Uncommitted changes (${data.tracked?.count ?? 0})`, data.tracked)
        + category(`Untracked files (${data.untracked?.count ?? 0})`, data.untracked)
        + category(`Ignored files and folders (${data.ignored?.count ?? 0}), such as build output or local settings like <code>.env</code>`, data.ignored)
        + `</ul></div><label class="check"><input type="checkbox" name="acknowledge" required>Permanently delete these files with the worktree.</label>`;
      body = `<section data-compact><h2 class="wt-heading" tabindex="-1">Delete worktree?</h2>${identity}`
        + (m.loading ? pendingWith("Checking worktree…") : m.blocked
          ? `<p role="alert" tabindex="-1">${h(m.message ?? "Only a verified UatuCode-created checkout can be deleted. Restore or verify it outside UatuCode.")}</p><div class="wt-actions">${cancel}</div>`
          : `<form class="wt-form" data-operation="delete" data-pending="Rechecking worktree safety…" novalidate><p>${running ? "Its UatuCode terminal and agent sessions will stop, then the worktree’s files will be removed. The Git branch will be kept." : "The worktree’s files will be removed. The Git branch will be kept."}</p>${warning}${notice}<div class="wt-actions">${cancel}<button class="danger">${running ? "Stop and delete" : "Delete worktree"}</button></div></form>`)
        + `</section>`;
    } else if (m.view === "register") {
      const retry = m.selected?.ownership === "uatu";
      body = `<section data-compact><h2 class="wt-heading" tabindex="-1">Add existing worktree</h2>${identity}`
        + (m.loading ? pendingWith("Loading checkout…") : !m.selected ? notFound("That workspace could not be found. Close and try again.")
          : `<form class="wt-form" data-operation="register" data-pending="Checking and adding the worktree…"><p>UatuCode adds ${h(m.selected.branch || "it")} where it is: its files do not move and no conversations are copied. It uses the credentials assigned to <strong>${h(m.source.name)}</strong> in Settings (authentication: ${h(m.source.authentication ?? "none")}; signing: ${h(m.source.signing ?? "none")}) and keeps its own terminals and conversations.</p><label class="check"><input type="checkbox" name="start">Start it once added</label><div class="wt-actions">${cancel}<button class="primary">${retry ? "Try adding again" : "Add worktree"}</button></div></form>`)
        + `</section>`;
    } else if (m.view === "forget") {
      // One statement of what is true on disk, in the body: an unreadable
      // repository says why (the Hub's own reason, never repeated in a
      // notice above the title), and a checkout whose folder is already gone
      // is not promised that its files "remain".
      // A stand-in its opener reports missing is named as its row names it
      // ("Missing checkout" / "Missing folder"): the Hub's reason cannot say
      // whether a folder that is gone held a repository. A listed row is a
      // checkout by definition. Removal stops a running workspace first.
      const removal = "This stops the workspace and removes it from UatuCode, together with its credential assignments and your saved view of it.";
      const gone = m.selected?.availability === "missing"
        ? `This ${m.unreadable !== undefined && m.checkout !== true ? "workspace" : "checkout"}'s folder is already gone.`
        : undefined;
      const consequence = gone !== undefined
        ? `${gone} ${removal} <strong>Nothing on disk is changed.</strong>`
        : m.unreadable !== undefined
          ? `${h(m.unreadable)} ${removal} <strong>No files are changed.</strong>`
          : `${removal} <strong>Your files and branch stay on disk.</strong>`;
      const dependents = m.dependents ?? 0;
      // The Hub refuses to remove a main workspace while worktrees inherit
      // its settings; say so before offering a confirmation it would refuse.
      const blocker = dependents === 1
        ? "This repository still has 1 worktree registered in UatuCode. Remove it from UatuCode first; it inherits this repository's settings."
        : `This repository still has ${dependents} worktrees registered in UatuCode. Remove them from UatuCode first; they inherit this repository's settings.`;
      body = `<section data-compact><h2 class="wt-heading" tabindex="-1">Remove from UatuCode</h2>${identity}`
        + (m.loading ? pendingWith("Loading checkout…") : !m.selected ? notFound("That workspace could not be found. Close and try again.")
          : dependents > 0 ? `<p role="alert" tabindex="-1">${h(blocker)}</p><div class="wt-actions">${cancel}</div>`
          : `<form class="wt-form" data-operation="forget" data-pending="Stopping and removing the workspace…"><p>${consequence}</p>${notice}<div class="wt-actions">${cancel}<button>Remove from UatuCode</button></div></form>`)
        + `</section>`;
    } else {
      body = `<section data-compact><h2 class="wt-heading" tabindex="-1">Open worktree</h2>${identity}`
        + (m.loading ? pendingWith("Loading checkout…") : `<form class="wt-form" data-operation="open" data-pending="Opening workspace…"><div class="wt-actions">${cancel}<button class="primary">Retry Open</button></div></form>`)
        + `</section>`;
    }
    // Every view is compact now: the fork menu opens exactly the view the
    // user asked for, and each one ends in Cancel or its own committed
    // operation. No view links "Back to worktrees" — there is no general
    // inventory to go back to.
    return `${worktreeDialogStyle()}<div class="wt-content"><div id="operation-status" class="wt-notice" role="status" tabindex="-1" hidden></div>${m.view === "delete" || m.view === "forget" ? "" : notice}${body}</div>`;
  }

  function updateWorktreeCreate(root: ParentNode): void {
    const button = root.querySelector<HTMLButtonElement>("[data-create]");
    if (!button) return;
    const name = root.querySelector<HTMLInputElement>('[name="branch"]');
    const selection = root.querySelector<HTMLInputElement>('[name="selection"]');
    // Why Create is disabled, said as soon as the typed name is unusable. An
    // untouched field says nothing.
    const hint = root.querySelector<HTMLElement>('[data-branch-name-hint]');
    if (hint) {
      const problem = name?.value ? worktreeBranchProblem(name.value) : null;
      hint.hidden = !problem;
      hint.textContent = problem ?? "";
    }
    const destination = root.querySelector<HTMLElement>("[data-destination]");
    if (destination) {
      // The branch to check out: the new name, or the one an existing choice
      // stands for. Until there is one, the folder all of them go in.
      const ref = selection?.value.slice(selection.value.indexOf(":") + 1) ?? "";
      const branch = name ? name.value : selection?.value.startsWith("remote:") ? localTrackingBranch(ref) : ref;
      const [preferred, fallback] = worktreeDestinationCandidates(destination.dataset.main!, branch);
      const taken = JSON.parse(destination.dataset.taken!) as string[];
      const text = validWorktreeBranch(branch) ? `Creates ${taken.includes(preferred) ? fallback : preferred}`
        : `Creates a folder in ${preferred.replace(/[/\\][^/\\]*$/, "")}`;
      if (destination.textContent !== text) destination.textContent = text;
    }
    button.disabled = Boolean((root as Element).hasAttribute?.("data-operation-busy") || root.querySelector('[data-operation-busy]')) || !selection?.value || Boolean(name && !validWorktreeBranch(name.value));
  }

  function bindWorktreeBranches(root: ParentNode): void {
    const input = root.querySelector<HTMLInputElement>("[data-branch-search]");
    if (!input) return;
    const options = [...root.querySelectorAll<HTMLElement>('[role="option"]')];
    options.forEach(option => option.setAttribute("aria-label", `${option.querySelector("span")!.textContent} ${option.querySelector("small")!.textContent}`));
    const selected = root.querySelector<HTMLInputElement>('[name="selection"]')!;
    const submit = root.querySelector<HTMLButtonElement>('[data-create]')!;
    const empty = root.querySelector<HTMLElement>('[data-branch-empty]')!;
    const listbox = root.querySelector<HTMLElement>('[role="listbox"]')!;
    const expand = (open: boolean) => {
      listbox.hidden = !open;
      input.setAttribute("aria-expanded", String(open));
      if (!open) input.removeAttribute("aria-activedescendant");
    };
    let active = -1;
    const visible = () => options.filter(option => !option.hidden);
    const activate = (index: number) => {
      const list = visible(); active = list.length ? (index + list.length) % list.length : -1;
      options.forEach(option => option.removeAttribute("data-active"));
      const option = list[active];
      if (option) { option.setAttribute("data-active", "true"); input.setAttribute("aria-activedescendant", option.id); option.scrollIntoView?.({ block: "nearest" }); }
      else input.removeAttribute("aria-activedescendant");
    };
    const remoteHint = root.querySelector<HTMLElement>('[data-remote-hint]');
    // W11: "Existing branch" commits mode:"remote-tracking" for a remote
    // selection with no copy saying so. Name the local branch it will create —
    // derived exactly like the Hub derives it — whenever the committed
    // selection is a remote ref.
    const updateRemoteHint = () => {
      if (!remoteHint) return;
      const value = selected.value;
      const prefix = "remote:";
      if (!value.startsWith(prefix)) { remoteHint.hidden = true; remoteHint.textContent = ""; return; }
      const ref = value.slice(prefix.length);
      remoteHint.hidden = false;
      remoteHint.textContent = `Creates local branch ${localTrackingBranch(ref)} tracking ${ref}.`;
    };
    const choose = (option: HTMLElement) => {
      selected.value = option.dataset.value!;
      input.value = option.dataset.search!;
      options.forEach(item => item.setAttribute("aria-selected", String(item === option)));
      updateWorktreeCreate(root);
      updateRemoteHint();
      // A committed value is not a filter. Reopening allows reviewing all refs.
      options.forEach(item => item.hidden = false);
      empty.hidden = true;
      expand(false);
    };
    const filter = () => {
      const query = input.value.toLocaleLowerCase().replace(/\s/g, "");
      for (const option of options) {
        let cursor = 0;
        for (const char of option.dataset.search!.toLocaleLowerCase()) if (char === query[cursor]) cursor++;
        option.hidden = cursor < query.length;
      }
      empty.hidden = visible().length > 0;
      expand(true);
      activate(0);
    };
    input.addEventListener("input", () => {
      selected.value = "";
      options.forEach(option => option.setAttribute("aria-selected", "false"));
      updateWorktreeCreate(root);
      updateRemoteHint();
      filter();
    });
    const reopen = () => {
      if (selected.value) { options.forEach(option => option.hidden = false); empty.hidden = true; expand(true); activate(options.findIndex(option => option.dataset.value === selected.value)); }
      else filter();
    };
    input.addEventListener("focus", reopen);
    input.addEventListener("click", reopen);
    input.addEventListener("keydown", event => {
      if (event.key === "Escape" && !listbox.hidden) { event.preventDefault(); event.stopPropagation(); expand(false); }
      if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); if (listbox.hidden) reopen(); else activate(active + (event.key === "ArrowDown" ? 1 : -1)); }
      if (event.key === "Enter") { event.preventDefault(); if (!listbox.hidden) { const option = visible()[active]; if (option) choose(option); } }
    });
    // Canceling `pointerdown` keeps the input focused, so the list does not
    // collapse (and the footer does not move) between press and release.
    // WebKit, however, treats a canceled `pointerdown` from a TOUCH as
    // "this gesture is not a tap" and never synthesizes the mouse
    // compatibility events — including `click`. On iOS Safari that made every
    // option and every footer button in this dialog inert: tapping a branch
    // never committed it (Create stayed disabled forever) and tapping Cancel
    // did nothing. The guard is therefore applied to mouse pointers only,
    // which is the only input that has the blur-between-down-and-up problem.
    const keepFocus = (event: PointerEvent) => { if (event.pointerType === "mouse") event.preventDefault(); };
    // A tap therefore blurs the input, which collapses the list — and a
    // collapsed (display:none) option never receives the `click` WebKit would
    // otherwise synthesize, so `click` alone can never commit a branch on
    // touch. Commit on `pointerup` instead, for the option the press started
    // on; a drag that scrolls the list fires `pointercancel` and commits
    // nothing. `click` stays for mouse, keyboard-synthesized clicks and DOM
    // stubs with no pointer events; choosing twice is idempotent.
    let pressed: HTMLElement | null = null;
    let picked: HTMLElement | null = null;
    options.forEach(option => {
      option.addEventListener("pointerdown", event => { pressed = option; keepFocus(event as PointerEvent); });
      option.addEventListener("pointercancel", () => { pressed = null; });
      option.addEventListener("pointerup", event => {
        if (pressed !== option) return;
        pressed = null;
        // Refocusing on touch would reopen the on-screen keyboard over the
        // dialog the user has just finished with.
        if ((event as PointerEvent).pointerType === "mouse") input.focus();
        else { picked = option; input.blur(); }
        choose(option);
      });
      // The list has folded by now and the footer has moved up under the
      // finger, so the tap's own click would press Cancel. The branch is
      // already chosen: end the gesture here.
      option.addEventListener("touchend", event => {
        if (picked === option && event.cancelable) event.preventDefault();
        picked = null;
      });
      option.addEventListener("click", () => { input.focus(); choose(option); });
    });
    root.querySelectorAll<HTMLElement>(".wt-actions button").forEach(button => {
      button.addEventListener("pointerdown", event => keepFocus(event as PointerEvent));
      for (const end of ["click", "pointercancel"]) button.addEventListener(end, () => { pressingFooter = false; });
    });
    // A touch moves the focus just before its click. Folding the list then
    // would lift the footer out from under the finger and lose the tap.
    let pressingFooter = false;
    // A press released elsewhere has no click: it is over with the next press or key.
    const view = input.closest("section") ?? root;
    view.addEventListener("pointerdown", event => { pressingFooter = (event.target as Element).closest(".wt-actions button") !== null; });
    view.addEventListener("keydown", () => { pressingFooter = false; }, true);
    input.addEventListener("blur", () => { if (!pressingFooter) expand(false); });
    const initial = options.find(option => option.dataset.value === selected.value);
    if (initial) choose(initial);
    else { selected.value = ""; filter(); }
    root.querySelector('[name="branch"]')?.addEventListener("input", () => updateWorktreeCreate(root));
    updateWorktreeCreate(root);
  }

  /** The one committed-operation confirmation: `Created <branch>`, a
   *  deletion, a removal. It sits at the bottom, clear of navigation: the
   *  Hub's logo, links and Back are at the top, and a touch workspace's tab
   *  bar is below it. Its colour
   *  is the app's success palette (`--success` for the border and
   *  `--success-soft` for the tint behind it, both defined by both
   *  stylesheets: src/styles.css for the SPA and SHARED_STYLE for the Hub's
   *  own pages), with `--text-strong` on it — comfortably past AA in either
   *  scheme, and never dependent on a `color-mix()` of a `light-dark()`
   *  token, which does not follow the used color scheme in every engine.
   *  Same content,
   *  same open/Dismiss buttons, same role=status in both surfaces, because
   *  both run THIS function. */
  function showWorktreeConfirmation(message: string, open?: (button: HTMLButtonElement) => void, openLabel = "Start and open"): void {
    document.querySelector("[data-worktree-confirmation]")?.remove();
    const notice = document.createElement("div");
    notice.dataset.worktreeConfirmation = "";
    notice.dataset.tone = "success";
    notice.setAttribute("role", "status");
    // At the bottom, clear of the way back and the navigation at the top of
    // either page, and centred between the side insets. Both stylesheets
    // define --usable-*; the workspace's touch layout says in --toast-bottom
    // what its tab bar and composer take.
    notice.style.cssText = "position:fixed;z-index:2100;bottom:calc(16px + var(--toast-bottom,var(--usable-bottom,0px)));left:calc(50% + (var(--usable-left,0px) - var(--usable-right,0px)) / 2);transform:translateX(-50%);box-sizing:border-box;width:max-content;max-width:calc(100vw - 32px - var(--usable-left,0px) - var(--usable-right,0px));display:flex;align-items:center;gap:12px;padding:10px 14px;border:1px solid var(--success,#2da44e);border-radius:8px;background:var(--success-soft,#dafbe1);color:var(--text-strong,#1f2328);box-shadow:0 4px 24px #0003;font:calc(14px / var(--rest-scale,1))/1.43 system-ui";
    const check = document.createElement("span");
    check.textContent = "\u2713";
    check.setAttribute("aria-hidden", "true");
    check.style.cssText = "flex-shrink:0;font-weight:700;color:var(--success-strong,var(--success,#1a7f37))";
    notice.append(check);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let held = false;
    const label = document.createElement("span"); label.textContent = message; label.style.cssText = "min-width:0;overflow-wrap:anywhere"; notice.append(label);
    if (open) { const button = document.createElement("button"); button.type = "button"; button.textContent = openLabel; button.style.cssText = "flex-shrink:0;min-width:var(--touch-target,44px);min-height:var(--touch-target,44px);padding:8px;border:0;background:transparent;color:inherit;cursor:pointer;font:inherit;font-weight:600;text-decoration:underline"; button.onclick = () => { held = true; clearTimeout(timer); open(button); }; notice.append(button); }
    const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.textContent = "\u00d7"; dismiss.setAttribute("aria-label", "Dismiss confirmation"); dismiss.style.cssText = "flex-shrink:0;min-width:var(--touch-target,44px);min-height:var(--touch-target,44px);border:0;background:transparent;color:inherit;font:inherit;cursor:pointer"; dismiss.onclick = () => notice.remove(); notice.append(dismiss);
    document.body.append(notice);
    // It leaves on its own, but never from under a pointer or keyboard focus,
    // nor while Open is at work or reporting why it failed.
    const linger = () => { clearTimeout(timer); if (!held) timer = setTimeout(() => notice.remove(), 8000); };
    const stay = () => clearTimeout(timer);
    notice.addEventListener("pointerenter", stay);
    notice.addEventListener("focusin", stay);
    notice.addEventListener("pointerleave", () => { if (!notice.contains(document.activeElement)) linger(); });
    notice.addEventListener("focusout", event => { if (!notice.contains(event.relatedTarget as Node | null)) linger(); });
    linger();
  }

  /** The three-item creation/discovery menu a main checkout's fork control
   *  opens. Nothing is mutated here; each item only opens the dialog in its
   *  view/mode — "Add existing worktree" is the one entry point, from both the
   *  switcher and the dashboard, to the checkouts Git lists that Uatu has not
   *  registered. Returns the menu, so an owner that hosts it (the
   *  switcher) can tell its own popup from the page behind; `onChoose` runs
   *  when an item is chosen, before the dialog opens. The menu is mounted
   *  in `container` (the page's body unless given): a modal owner (the
   *  switcher's aria-modal panel) passes itself, so the menu stays inside
   *  its accessible boundary. */
  function openWorktreeFork(
    // `onOpen` hears of the menu before it takes focus, so an owner that
    // guards focus (the switcher) knows the menu is its own.
    options: { api: string; source: WorktreeDialogSource; onChoose?: () => void; onOpen?: (menu: HTMLElement, close: (restore?: boolean) => void) => void; container?: HTMLElement },
    anchor: HTMLElement,
    returnFocus: HTMLElement = anchor,
  ): HTMLElement {
    const items: { id: string; label: string; view: "create" | "discover"; mode?: "new" | "existing" }[] = [
      { id: "create-new", label: "From a new branch", view: "create", mode: "new" },
      { id: "create-existing", label: "From an existing branch", view: "create", mode: "existing" },
      { id: "discover", label: "Add existing worktree", view: "discover" },
    ];
    return openWorktreeMenu({
      label: "New worktree",
      items: items.map(item => ({
        id: item.id,
        label: item.label,
        choose: () => {
          options.onChoose?.();
          openWorktreeDialog({ api: options.api, source: options.source, view: item.view, mode: item.mode }, returnFocus);
        },
      })),
      ...(options.onOpen ? { onOpen: (menu, _setItems, close) => options.onOpen!(menu, close) } : {}),
      ...(options.container ? { container: options.container } : {}),
    }, anchor);
  }

  /** A small menu under `anchor` (a button with `aria-haspopup="menu"`): the
   *  fork menu above, and the switcher's row actions. Each item closes the
   *  menu, then runs `choose`. ArrowUp/ArrowDown wrap, Home and End jump,
   *  Escape and Tab close it onto `anchor`, and a press outside closes it.
   *  Returns the menu; `onOpen` and `container` are openWorktreeFork's.
   *  `onOpen` is also handed `setItems`, which brings an open menu to a new
   *  list (an owner whose facts changed while it was open): items still
   *  offered keep their nodes, focus stays on the same item or moves to the
   *  first, and an empty list closes the menu onto `anchor`. */
  function openWorktreeMenu(
    options: {
      label: string;
      items: WorktreeMenuItem[];
      onOpen?: (menu: HTMLElement, setItems: (items: WorktreeMenuItem[]) => void, close: (restore?: boolean) => void) => void;
      container?: HTMLElement;
      restoreFocus?: (anchor: HTMLElement) => void;
    },
    anchor: HTMLElement,
  ): HTMLElement {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", options.label);
    menu.style.cssText = "position:fixed;z-index:2000;width:calc(232px / var(--rest-scale,1));padding:6px;border:1px solid var(--border-medium,#888);border-radius:10px;background:var(--surface,#fff);color:var(--text-strong,inherit);box-shadow:0 8px 32px #0003;font-size:calc(14px / var(--rest-scale,1));font-family:inherit";
    anchor.setAttribute("aria-expanded", "true");
    const controller = new AbortController();
    const restoreAnchorFocus = options.restoreFocus ?? (target => target.focus());
    const close = (restore = false) => { controller.abort(); menu.remove(); anchor.setAttribute("aria-expanded", "false"); if (restore) restoreAnchorFocus(anchor); };
    const itemKey = (item: WorktreeMenuItem) => item.id ?? item.label;
    const itemButton = (item: WorktreeMenuItem, existing?: HTMLButtonElement): HTMLButtonElement => {
      let button = existing;
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "menuitem");
        const shown = button;
        button.addEventListener("focus", () => shown.style.background = "var(--surface-hover,#8882)");
        button.addEventListener("blur", () => shown.style.background = "transparent");
      }
      button.dataset.menuItemId = itemKey(item);
      const text = item.label + (item.unavailable ?? "");
      if (button.textContent !== text) {
        button.textContent = item.label;
        if (item.unavailable) {
          const reason = document.createElement("span");
          reason.textContent = item.unavailable;
          reason.style.cssText = "display:block;font-size:.86em;color:var(--text-subtle)";
          button.append(reason);
        }
      }
      for (const [name, value] of [["aria-disabled", item.unavailable && "true"], ["aria-label", item.unavailable && item.label], ["aria-description", item.unavailable]] as const) {
        if (value) button.setAttribute(name, value); else button.removeAttribute(name);
      }
      button.style.cssText = `display:block;text-align:left;width:100%;min-height:var(--touch-target,44px);padding:10px;border:0;border-radius:6px;background:${button === document.activeElement ? "var(--surface-hover,#8882)" : "transparent"};color:${item.unavailable ? "var(--text-subtle)" : item.danger ? "var(--danger,#cf222e)" : "inherit"};font:inherit;cursor:${item.unavailable ? "default" : "pointer"}`;
      button.onclick = () => {
        if (item.unavailable) return;
        close();
        item.choose();
      };
      return button;
    };
    // The items with their lines between them, each line kept by its item.
    const lines = new Map<string, HTMLElement>();
    const withLines = (items: WorktreeMenuItem[], buttons: HTMLButtonElement[]) => items.flatMap((item, index) => {
      if (!item.divided || index === 0) return [buttons[index]!];
      const line = lines.get(itemKey(item)) ?? document.createElement("div");
      lines.set(itemKey(item), line);
      line.setAttribute("role", "separator");
      line.style.cssText = "margin:6px 4px;border-top:1px solid var(--border-soft,#8883)";
      return [line, buttons[index]!];
    });
    menu.append(...withLines(options.items, options.items.map(item => itemButton(item))));
    let fit = () => {};
    const setItems = (items: WorktreeMenuItem[]) => {
      if (!menu.isConnected) return;
      const hadFocus = menu.contains(document.activeElement);
      if (items.length === 0) { close(hadFocus); return; }
      const shown = new Map([...menu.querySelectorAll<HTMLButtonElement>("button")].map(button => [button.dataset.menuItemId ?? button.textContent ?? "", button]));
      const next = items.map(item => itemButton(item, shown.get(itemKey(item))));
      const nodes = withLines(items, next);
      for (const node of [...menu.children]) if (!nodes.includes(node as HTMLElement)) node.remove();
      // Kept items stay where they are; only new ones are placed, so the
      // focused item is never detached.
      nodes.forEach((node, index) => {
        const at = menu.children[index];
        if (at !== node) menu.insertBefore(node, at ?? null);
      });
      fit();
      if (hadFocus && !menu.contains(document.activeElement)) next[0]!.focus();
    };
    (options.container ?? document.body).append(menu);
    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.right, innerWidth - 8) - menu.offsetWidth)}px`;
    // Under the button, clear of the home indicator too (the switcher's sheet
    // opens it low); above it where that does not fit; beside it, or scrolling
    // on the roomier side, where neither does. Never over the button. The
    // stylesheet knows the insets, so whether it fits is read off the result.
    const top = "calc(8px + var(--usable-top, 0px) + var(--titlebar-inset, 0px))";
    const bottom = (height: number) => `calc(${innerHeight - height - 8}px - var(--usable-bottom, 0px))`;
    const above = () => `max(${top}, ${rect.top - 4 - menu.offsetHeight}px)`;
    let opensUp = false;
    menu.style.top = `min(${rect.bottom + 4}px, ${bottom(menu.offsetHeight)})`;
    if (menu.getBoundingClientRect().top < rect.bottom + 3) {
      menu.style.top = above();
      opensUp = menu.getBoundingClientRect().bottom <= rect.top - 3;
      if (!opensUp && rect.left - 4 - menu.offsetWidth >= 8) {
        menu.style.left = `${rect.left - 4 - menu.offsetWidth}px`;
        menu.style.boxSizing = "border-box";
        menu.style.overflowY = "auto";
        menu.style.maxHeight = `calc(${bottom(0)} - ${top})`;
        menu.style.top = `max(${top}, ${bottom(menu.offsetHeight)})`;
      } else if (!opensUp) {
        opensUp = rect.top > innerHeight - rect.bottom;
        menu.style.boxSizing = "border-box";
        menu.style.overflowY = "auto";
        menu.style.maxHeight = opensUp ? `calc(${rect.top - 4}px - ${top})` : `calc(${bottom(0)} - ${rect.bottom + 4}px)`;
        menu.style.top = opensUp ? above() : `${rect.bottom + 4}px`;
      }
    }
    // A new list grows or shrinks away from the button.
    fit = () => { if (opensUp) menu.style.top = above(); };
    options.onOpen?.(menu, setItems, close);
    menu.querySelector("button")!.focus();
    menu.addEventListener("keydown", event => {
      const buttons = [...menu.querySelectorAll("button")];
      const count = buttons.length;
      // W12: ArrowUp used to advance exactly like ArrowDown (fine with two
      // items, wrong with three); Tab used to let the menu item it removes
      // keep focus, dropping it into the document. Both are fixed the same
      // way — an explicit index for every key, and an explicit return of
      // focus to the anchor whenever the menu closes from the keyboard.
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        // No item focused (index -1, only reachable before the menu's own
        // initial-focus takes effect): ArrowDown starts at the first item and
        // ArrowUp starts at the last, like an ordinary roving-tabindex menu.
        const next = event.key === "Home" ? 0
          : event.key === "End" ? count - 1
          : event.key === "ArrowUp" ? (index < 0 ? count - 1 : (index - 1 + count) % count)
          : (index < 0 ? 0 : (index + 1) % count);
        buttons[next]!.focus();
      }
      if (event.key === "Tab") { event.preventDefault(); close(true); }
    });
    document.addEventListener("pointerdown", event => { if (!menu.contains(event.target as Node)) close(); }, { signal: controller.signal });
    window.addEventListener("pagehide", () => close(), { signal: controller.signal });
    return menu;
  }

  /** The shadow-DOM dialog itself. It owns navigation between views, focus,
   *  the busy fence and the one JSON request each transition or operation
   *  makes — and nothing else. */
  function openWorktreeDialog(options: WorktreeDialogOptions, returnFocus: HTMLElement | (() => void)): void {
    const api = options.api;
    const source = options.source;
    if (!api) return;
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "Worktrees");
    // A modal dialog is laid out in its inset box. That box is the usable
    // area, so the dialog is centred between the insets, as every other
    // dialog is (the --dialog-* tokens both stylesheets define). --wt-scale
    // brings its rem sizes to points where the page rests below scale 1; the
    // Hub's pages have grown rem itself and say so with --rem-scale.
    dialog.style.cssText = "--wt-scale:var(--rem-scale,calc(1 / var(--rest-scale,1)));inset:calc(var(--usable-top,0px) + var(--titlebar-inset,0px)) var(--usable-right,0px) var(--usable-bottom,0px) var(--usable-left,0px);width:min(calc(var(--dialog-width,28rem)*var(--wt-scale)),calc(100vw - 2rem - var(--usable-left,0px) - var(--usable-right,0px)));max-height:calc(100dvh - 2rem - var(--titlebar-inset,0px) - var(--usable-top,0px) - var(--usable-bottom,0px));margin:auto;padding:0;overflow:auto;border:1px solid var(--border-medium);border-radius:var(--dialog-radius,.5rem);background:var(--surface-raised,var(--surface));color:var(--text-strong);box-shadow:var(--dialog-shadow)";
    // Each page gives it the backdrop its other confirmations have.
    dialog.setAttribute("data-worktree-dialog", "");
    const host = document.createElement("div");
    dialog.append(host);
    const root = host.attachShadow({ mode: "open" });
    // No dialog chrome: every view is compact and carries its own single
    // <h2>, which focuses it and labels the dialog, and its own Cancel. The
    // retired general inventory was the only wide view, and the only one
    // that needed a separate title bar and Close button.
    // The page's rule that keeps a focused field from zooming iOS does not
    // reach into a shadow root, so the fields here carry their own copy
    // (shared/zoom-free-text). `--zoom-free-text` is inherited from the root.
    root.innerHTML = `<style>:host{font-size:calc(14px / var(--rest-scale,1));font-family:inherit}main{padding:var(--dialog-padding,1.25rem)}button,input,select{font:inherit;padding:8px;max-width:100%;box-sizing:border-box}@media (any-pointer:coarse){input:not([type=checkbox],[type=radio],[type=hidden]),select,textarea{font-size:max(var(--zoom-free-text,16px),1em)}}a{color:inherit}button,a{cursor:pointer}[hidden]{display:none!important}</style><main></main>`;
    const main = root.querySelector("main")!;
    const close = () => dialog.close();

    let busy = false;
    // Read-only navigation is single-flight too, but unlike a mutation it
    // must leave Cancel/Escape available while inventory or preflight waits.
    let navigating = false;
    let discoverInvalidated = false;
    let revision = 0;
    let checkouts: WorktreeCheckout[] = [];
    let refs: { local: string[]; remote: string[] } = { local: [], remote: [] };
    let view = options.view;
    let mode = options.mode;
    let selectedId = options.id;
    let draft: Record<string, string> | undefined;
    let message = options.message;
    let error = options.error === true;
    let conflictId: string | undefined;
    let loading = true;
    let requiresStop = false;
    let localData: WorktreeLocalData | undefined;
    let blocked = false;
    // The last inventory answer was an error (not a transport failure): the
    // repository itself could not be read, for this reason.
    let unreadable: string | undefined;

    dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
    const controller = new AbortController();
    window.addEventListener("pagehide", close, { signal: controller.signal });
    dialog.addEventListener("close", () => {
      controller.abort();
      revision++;
      dialog.remove();
      // An owner whose opener can go while the dialog is open (the
      // switcher's row, once its checkout is deleted) says where focus goes.
      if (typeof returnFocus === "function") returnFocus();
      else returnFocus.focus();
    }, { once: true });

    function model(): WorktreeDialogModel {
      const rows = checkouts.map(checkout => worktreeRowFrom(checkout, source.name));
      const mainRow = rows.find(row => row.main) ?? rows.find(row => row.id === source.id);
      const listed = selectedId === undefined ? undefined : rows.find(row => row.id === selectedId);
      // A forget is the one view that needs no Git: when the repository
      // cannot be read at all (#504), the opener's own row stands in, and the
      // Hub still checks the id against its registry before removing it.
      const standInId = listed === undefined && view === "forget" && unreadable !== undefined ? selectedId : undefined;
      const standIn = standInId !== undefined;
      const isMain = standInId === source.id;
      const selected: WorktreeDialogRow | undefined = standInId === undefined ? listed : {
        id: standInId,
        name: isMain ? source.name : options.label ?? standInId,
        path: "",
        branch: isMain ? "" : options.label ?? "",
        ownership: isMain ? "main" : "uncertain",
        registered: true,
        running: false,
        checkout: "",
        ...(isMain ? {} : { workspaceId: standInId }),
        ...(options.availability === undefined ? {} : { availability: options.availability }),
        main: isMain,
      };
      // Forget of a main workspace: the worktrees still registered under it,
      // by the Hub's own rule (assertNoRegisteredWorktreeDependents): a
      // registration whose parent is this workspace. A linked checkout
      // registered on its own through Add workspace inherits nothing and does
      // not count. A readable inventory lists them itself; an unreadable one
      // has no rows, so the opener's own count stands in.
      const dependents = view !== "forget" || !selected?.main ? 0
        : standIn ? options.dependents ?? 0
          : rows.filter(row => row.registered && row.parentWorkspaceId === selected.id).length;
      // The stand-in's body states the inventory's reason itself.
      const shown = standIn && message === unreadable ? undefined : message;
      return {
        view,
        source: { ...source, path: mainRow?.path ?? "" },
        rows,
        refs,
        ...(selected === undefined ? {} : { selected }),
        ...(mode === undefined ? {} : { mode }),
        ...(draft === undefined ? {} : { draft }),
        ...(shown === undefined ? {} : { message: shown }),
        error: shown === undefined ? false : error,
        ...(conflictId === undefined ? {} : { conflictId }),
        loading,
        empty: rows.every(row => row.main),
        requiresStop,
        ...(localData === undefined ? {} : { localData }),
        blocked,
        ...(standIn ? { unreadable } : {}),
        ...(standIn && options.checkout !== undefined ? { checkout: options.checkout } : {}),
        ...(dependents > 0 ? { dependents } : {}),
      };
    }

    function render(): void {
      main.innerHTML = renderWorktreeView(model());
      // The view's own single heading labels the dialog, whatever it is.
      const title = main.querySelector<HTMLElement>("h2");
      if (title) dialog.setAttribute("aria-label", title.textContent!);
      bindWorktreeBranches(main);
      place();
      // An actionable reason outranks everything. Otherwise a form view puts
      // the caret where the user types; the register list, which has no
      // field, focuses its heading rather than its Cancel button. A deletion
      // starts on Cancel, before the checkbox that agrees to a loss.
      (main.querySelector<HTMLElement>("[role=alert]")
        ?? (view === "discover" ? title : main.querySelector<HTMLElement>(view === "delete" ? "[data-cancel]" : "input:not([type=hidden]), [data-cancel]")))?.focus();
    }

    // The branch list opens inside the dialog. Centred by its own margins the
    // dialog would grow both ways and move the field from under a press, so
    // its top is fixed where it is centred with the list open.
    function place(): void {
      const topWith = (margin: string) => { dialog.style.margin = margin; return dialog.offsetTop; };
      const list = main.querySelector<HTMLElement>("#wt-branch-list");
      if (!list) { dialog.style.margin = "auto"; return; }
      const closed = list.hidden;
      list.hidden = false;
      const top = topWith("auto") - topWith("0px auto auto");
      list.hidden = closed;
      dialog.style.margin = top > 0 ? `${top}px auto auto` : "auto";
    }
    window.addEventListener("resize", place, { signal: controller.signal });

    async function request<T>(path: string, parse: (value: unknown) => T, body?: Record<string, unknown>): Promise<T> {
      let response: Response;
      try {
        response = body === undefined
          ? await fetch(path, { signal: controller.signal, headers: { accept: "application/json" } })
          : await fetch(path, {
            method: "POST",
            signal: controller.signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sourceWorkspaceId: source.id, ...body }),
          });
      } catch (failure) {
        // W4: an aborted request (the dialog closing mid-flight) is left as
        // itself — every caller already checks controller.signal.aborted and
        // discards it silently. Any other transport failure (offline, DNS,
        // CORS, …) is the browser's raw "Failed to fetch"; replace it with the
        // same actionable sentence a non-2xx response gets.
        if (controller.signal.aborted) throw failure;
        throw new Error("Request failed. Nothing was retried automatically.");
      }
      return readResponse(response, parse);
    }

    // The authoritative inventory read. A transport failure is reported as an
    // ordinary in-dialog alert, never as an empty repository.
    async function loadInventory(): Promise<boolean> {
      const current = ++revision;
      loading = checkouts.length === 0;
      main.setAttribute("aria-busy", "true");
      try {
        const payload = await request(`${api}?source=${encodeURIComponent(source.id)}`, parsers.parseWorktreeInventoryResponse);
        if (current !== revision) return false;
        const inventory = payload.inventory;
        checkouts = [...inventory.checkouts];
        const listed = inventory.refs;
        refs = {
          local: [...listed.local],
          remote: [...listed.remote],
        };
        unreadable = undefined;
        if (inventory.status === "error") {
          message = inventory.error?.message ?? "Worktree inventory unavailable. Close and retry.";
          unreadable = message;
          error = true;
        }
        return true;
      } catch (failure) {
        if (controller.signal.aborted || current !== revision) return false;
        unreadable = undefined;
        message = failure instanceof Error ? failure.message : String(failure);
        error = true;
        return false;
      } finally {
        loading = false;
        if (current === revision) main.removeAttribute("aria-busy");
      }
    }

    // Deletion's consequences are never assumed: a fresh read-only preflight
    // decides between Delete, Stop and delete, and a blocker.
    async function loadPreflight(): Promise<void> {
      const row = model().selected;
      requiresStop = false;
      localData = undefined;
      blocked = false;
      if (!row) { blocked = true; message = "No worktree of this repository matches that name."; error = true; return; }
      try {
        const outcome = await request(`${api}/preflight-delete`, parsers.parseWorktreeDeletionPreflight, { reference: row.id });
        if (outcome.ok === true) {
          requiresStop = outcome.requiresStop === true;
          localData = outcome.localData;
        } else { message = outcome.error.message; error = true; }
      } catch (failure) {
        if (controller.signal.aborted) return;
        message = failure instanceof Error ? failure.message : String(failure);
        error = true;
      }
      blocked = error || row.ownership !== "uatu" || Boolean(row.availability);
    }

    async function go(next: WorktreeDialogOptions["view"], id?: string, nextMode?: "new" | "existing"): Promise<void> {
      if (busy || navigating || controller.signal.aborted) return;
      navigating = true;
      try {
        view = next;
        selectedId = id;
        mode = nextMode;
        draft = undefined;
        message = undefined;
        error = false;
        conflictId = undefined;
        requiresStop = false;
        localData = undefined;
        blocked = false;
        await loadInventory();
        if (!controller.signal.aborted && view === "delete") await loadPreflight();
        if (!controller.signal.aborted) render();
      } finally {
        navigating = false;
        // The completed read may predate an invalidation received while it
        // was in flight. Drain one coalesced read, without reopening a form
        // or competing with first-click navigation or a mutation.
        if (discoverInvalidated) {
          discoverInvalidated = false;
          if (view === "discover" && !busy && !controller.signal.aborted) void go("discover");
        }
      }
    }

    function startBusy(pending: string): HTMLElement {
      busy = true;
      main.setAttribute("data-operation-busy", "");
      main.querySelectorAll<HTMLButtonElement>("button").forEach(button => button.disabled = true);
      const status = main.querySelector<HTMLElement>("#operation-status")!;
      status.hidden = false;
      status.setAttribute("role", "status");
      status.textContent = pending;
      status.focus();
      return status;
    }

    function endBusy(): void {
      busy = false;
      main.removeAttribute("data-operation-busy");
      main.querySelectorAll<HTMLButtonElement>("button").forEach(button => button.disabled = false);
      updateWorktreeCreate(main);
    }

    function fail(status: HTMLElement, failure: unknown): void {
      if (controller.signal.aborted) return;
      status.setAttribute("role", "alert");
      status.textContent = failure instanceof Error ? failure.message : String(failure);
    }

    // A committed operation: the dialog closes, every open page is told, and
    // the outcome is a small confirmation whose button says what the row it
    // is about says, `Start and open` or, once `started`, `Open`: never an
    // automatic switch. `removedId` names a workspace this operation
    // unregistered: if this page is showing it, the existing safe exit is a
    // navigation back to the source rather than a toast over a dead session.
    function committed(text: string, openId?: string, removedId?: string, started = false): void {
      const openLabel = started ? "Open" : "Start and open";
      close();
      window.dispatchEvent(new CustomEvent("uatu:worktrees-changed", { detail: { createdId: openId } }));
      if (removedId !== undefined && location.pathname.startsWith(`/s/${encodeURIComponent(removedId)}/`)) {
        location.assign(`/s/${encodeURIComponent(source.id)}/`);
        return;
      }
      showWorktreeConfirmation(text, openId === undefined ? undefined : async button => {
        button.disabled = true;
        button.textContent = "Opening…";
        try {
          const response = await fetch(`${api}/open`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sourceWorkspaceId: source.id, reference: openId, start: true }),
          });
          if (!response.ok) throw new Error("Could not start the workspace. Try again.");
          const outcome = await readResponse(response, value => parsers.parseWorktreeEndpointResult(value, "start"));
          if (outcome.ok === true && outcome.started === true) {
            location.assign(`/s/${encodeURIComponent(openId)}/`);
            return;
          }
          const reason = (outcome.ok ? outcome.startError : outcome.error)?.message
            ?? "Could not open workspace. Retry Open.";
          button.closest("[data-worktree-confirmation]")?.remove();
          openWorktreeDialog({ api, source, view: "result", id: openId, message: reason, error: true }, returnFocus);
        } catch (failure) {
          button.parentElement!.querySelector("span")!.textContent = failure instanceof Error ? failure.message : String(failure);
          button.disabled = false; button.textContent = openLabel;
        }
      }, openLabel);
    }

    async function startWorkspace(id: string): Promise<void> {
      const status = startBusy("Starting workspace… Opening when ready.");
      try {
        const outcome = await request(`${api}/open`, value => parsers.parseWorktreeEndpointResult(value, "start"), { reference: id, start: true });
        if (outcome.ok === true && outcome.started === true) {
          location.assign(`/s/${encodeURIComponent(id)}/`);
          return;
        }
        const reason = (outcome.ok ? outcome.startError : outcome.error)?.message
          ?? "The workspace could not be started.";
        endBusy();
        view = "result"; selectedId = id; mode = undefined; draft = undefined;
        message = reason; error = true; conflictId = undefined;
        render();
        return;
      } catch (failure) {
        fail(status, failure);
      }
      endBusy();
    }

    // The creation draft exactly as it stands in the DOM. Read field by field
    // rather than through FormData, so the same code path is drivable in a
    // DOM stub and so an empty field is simply absent, like the retired
    // flow's query-string draft.
    function creationDraft(): Record<string, string> {
      const value = (name: string) => main.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value ?? "";
      return {
        ...(value("branch") ? { branch: value("branch") } : {}),
        ...(value("query") ? { query: value("query") } : {}),
        ...(value("selection") ? { selection: value("selection") } : {}),
      };
    }

    async function submitCreate(form: HTMLFormElement): Promise<void> {
      draft = creationDraft();
      const selection = draft.selection ?? "";
      const separator = selection.indexOf(":");
      const kind = selection.slice(0, separator);
      const ref = selection.slice(separator + 1);
      if ((kind !== "local" && kind !== "remote") || ref === "") {
        message = "Select an available branch."; error = true; conflictId = undefined;
        render();
        return;
      }
      const branch = (draft.branch ?? "").trim();
      if (mode !== "existing" && branch === "") {
        message = "Enter a name for the new branch."; error = true; conflictId = undefined;
        render();
        return;
      }
      const status = startBusy(form.dataset.pending ?? "Working…");
      try {
        const outcome = await request(`${api}/create`, value => parsers.parseWorktreeEndpointResult(value, "create"), mode === "existing"
          ? { mode: kind === "remote" ? "remote-tracking" : "existing-local", base: { kind, ref } }
          : { mode: "new-branch", branch, base: { kind, ref } });
        if (outcome.ok === true) {
          const checkout = outcome.checkout;
          committed(checkout?.branch ? `Created ${checkout.branch}` : "Worktree created.", checkout?.workspaceId);
          return;
        }
        const detail = outcome.error;
        const retained = outcome.retainedCheckout;
        endBusy();
        // Git created the tree and a later step did not: the retry acts on
        // THAT checkout, never on a second creation.
        if (retained) {
          view = "register";
          selectedId = retained.workspaceId ?? retained.checkoutId;
          mode = undefined; draft = undefined; conflictId = undefined;
          message = detail.message;
          error = true;
          await loadInventory();
          if (!controller.signal.aborted) render();
          return;
        }
        message = detail.message;
        error = true;
        conflictId = detail.conflictCheckoutId;
        // The occupying checkout must be offered by its CURRENT state, so the
        // inventory is re-read before the conflict's own action is rendered.
        if (conflictId !== undefined) await loadInventory();
        if (!controller.signal.aborted) render();
        return;
      } catch (failure) {
        fail(status, failure);
      }
      endBusy();
    }

    async function submitFetch(): Promise<void> {
      if (!main.querySelector('form[data-operation="create"]')) return;
      // Name, query and a still-valid choice all survive a fetch untouched.
      const kept = creationDraft();
      const status = startBusy("Fetching remote branches…");
      try {
        const outcome = await request(`${api}/fetch`, parsers.parseWorktreeRefsResponse, {});
        const listed = outcome.refs;
        if (listed) refs = { local: [...listed.local], remote: [...listed.remote] };
        endBusy();
        draft = kept;
        conflictId = undefined;
        if (outcome.ok !== true) {
          message = outcome.error.message;
          error = true;
          render();
          return;
        }
        // A selection that disappeared is cleared rather than substituted; the
        // name and the query survive untouched.
        // The same filter the list is rendered with, so a choice the fetch
        // turned into an occupied branch is cleared rather than left
        // committed against a list that no longer offers it.
        const offered = mode === "existing" ? worktreeExistingRefs(checkouts.map(checkout => worktreeRowFrom(checkout, source.name)), refs) : refs;
        const available = new Set([...offered.local.map(ref => `local:${ref}`), ...offered.remote.map(ref => `remote:${ref}`)]);
        if (kept.selection !== undefined && !available.has(kept.selection)) {
          delete draft.selection;
          message = "That branch is no longer available. Choose another branch.";
          error = true;
        } else {
          message = undefined;
          error = false;
        }
        render();
        return;
      } catch (failure) {
        fail(status, failure);
      }
      endBusy();
    }

    async function submitDelete(form: HTMLFormElement): Promise<void> {
      const row = model().selected;
      if (!row) return;
      // Disclosed local data needs the explicit tick; the fingerprint that
      // tick sends acknowledges exactly what was shown. A clean tree sends
      // none, and the button alone authorizes it.
      if (localData !== undefined && form.querySelector<HTMLInputElement>('[name="acknowledge"]')?.checked !== true) {
        message = "Confirm to continue. Nothing changed.";
        error = true;
        render();
        return;
      }
      const status = startBusy(form.dataset.pending ?? "Working…");
      try {
        const outcome = await request(`${api}/delete`, value => parsers.parseWorktreeEndpointResult(value, "delete"), {
          reference: row.id,
          confirm: true,
          stop: requiresStop,
          ...(localData === undefined ? {} : { localDataFingerprint: localData.fingerprint }),
        });
        if (outcome.ok === true) {
          committed("Worktree deleted. Branch kept.", undefined, row.id);
          return;
        }
        endBusy();
        const refusal = outcome.error;
        if (refusal.code === "local-data") {
          // The local data is not what this dialog showed: review it again
          // from a fresh preflight, which re-renders the updated warning with
          // an unticked box — or the blocker it now finds instead.
          message = undefined;
          error = false;
          await loadPreflight();
          if (controller.signal.aborted) return;
          if (!blocked) {
            message = refusal.message;
            error = true;
          }
          render();
          return;
        }
        message = refusal.message;
        error = true;
        blocked = true;
        render();
        return;
      } catch (failure) {
        fail(status, failure);
      }
      endBusy();
    }

    async function submitRegister(form: HTMLFormElement): Promise<void> {
      const row = model().selected;
      if (!row) return;
      const start = form.querySelector<HTMLInputElement>('[name="start"]')?.checked === true;
      const status = startBusy(form.dataset.pending ?? "Working…");
      try {
        const outcome = await request(`${api}/register`, value => parsers.parseWorktreeEndpointResult(value, "register"), { reference: row.id, start });
        if (outcome.ok === true) {
          const checkout = outcome.checkout;
          committed(checkout?.branch ? `${checkout.ownership === "uatu" ? "Created" : "Added"} ${checkout.branch}` : "Worktree added.", checkout?.workspaceId, undefined, outcome.started);
          return;
        }
        endBusy();
        message = outcome.error.message;
        error = true;
        render();
        return;
      } catch (failure) {
        fail(status, failure);
      }
      endBusy();
    }

    async function submitForget(form: HTMLFormElement): Promise<void> {
      const row = model().selected;
      if (!row) return;
      // Said as it was shown: a folder already gone was not "kept".
      const outcomeText = row.availability === "missing"
        ? "Removed from UatuCode. Its folder was already gone; nothing on disk was changed."
        : model().unreadable !== undefined
          ? "Removed from UatuCode. No files were changed."
          : "Removed from UatuCode. Your files and branch stay on disk.";
      const status = startBusy(form.dataset.pending ?? "Working…");
      try {
        const outcome = await request(`${api}/forget`, value => parsers.parseWorktreeEndpointResult(value, "forget"), { reference: row.id });
        if (outcome.ok === true) {
          committed(outcomeText, undefined, row.id);
          return;
        }
        endBusy();
        message = outcome.error.message;
        error = true;
        render();
        return;
      } catch (failure) {
        fail(status, failure);
      }
      endBusy();
    }

    main.addEventListener("click", event => {
      const target = event.target as Element;
      if (target.closest("[data-cancel]")) { if (!busy) close(); return; }
      if (target.closest("[data-fetch]")) { if (!busy && !navigating) void submitFetch(); return; }
      const action = target.closest<HTMLElement>("[data-action]");
      if (action) {
        if (busy || navigating) return;
        const kind = action.dataset.action;
        // "Retry refresh" re-reads authoritative inventory and re-renders
        // the view the user is in (it is reachable from an occupancy
        // refusal's own row), never a navigation elsewhere and never a
        // recreation.
        if (kind === "refresh") {
          void (async () => { await loadInventory(); if (!controller.signal.aborted) render(); })();
          return;
        }
        if (kind === "start") { void startWorkspace(action.dataset.id!); return; }
        if (kind === "view") {
          void go(action.dataset.view as WorktreeDialogOptions["view"], action.dataset.id, action.dataset.mode as "new" | "existing" | undefined);
        }
        return;
      }
      const link = target.closest<HTMLAnchorElement>("a[data-opening]");
      if (!link) return;
      if (busy || navigating) { event.preventDefault(); return; }
      busy = true;
      const status = main.querySelector<HTMLElement>("#operation-status")!;
      status.hidden = false;
      status.textContent = "Opening workspace…";
      status.focus();
    });

    main.addEventListener("submit", event => {
      event.preventDefault();
      if (busy || navigating) return;
      const form = event.target as HTMLFormElement;
      const operation = form.dataset.operation;
      if (operation === "create") void submitCreate(form);
      else if (operation === "delete") void submitDelete(form);
      else if (operation === "register") void submitRegister(form);
      else if (operation === "forget") void submitForget(form);
      else if (operation === "open") void startWorkspace(model().selected?.id ?? selectedId ?? "");
    });

    // A committed change elsewhere refreshes only the register list. Reads
    // already in flight coalesce one trailing refresh; forms and mutations,
    // and the active document, terminal and conversation, remain untouched.
    window.addEventListener("uatu:worktrees-invalidated", () => {
      if (busy || view !== "discover" || controller.signal.aborted) return;
      if (navigating) discoverInvalidated = true;
      else void go("discover");
    }, { signal: controller.signal });

    document.body.append(dialog);
    dialog.showModal();
    render();
    void go(view, selectedId, mode).then(() => {
      // An entry point that opened straight into a message (a failed start)
      // keeps it; `go` clears state for ordinary navigation only.
      if (options.message !== undefined && message === undefined) {
        message = options.message;
        error = options.error === true;
        render();
      }
    });
    // Dashboard owns its stream; the SPA already owns one. Expose the dialog
    // scope, not another transport, and use its abort signal for cleanup.
    window.dispatchEvent(new CustomEvent("uatu:worktree-dialog-opened", { detail: { source: source.id, signal: controller.signal } }));
  }

  return Object.assign(target, {
    WORKTREE_BRANCH_NAME_MAX_LENGTH,
    validWorktreeBranch,
    initialWorktreeBase,
    localTrackingBranch,
    worktreeExistingRefs,
    worktreeForkIcon,
    worktreeEscape,
    worktreeDialogStyle,
    worktreeRowState,
    worktreeProvenanceLabel,
    workspaceIsCheckout,
    worktreeRowActions,
    retryWorktreeRefresh,
    worktreeRowFrom,
    worktreeRowPrimary,
    renderWorktreeView,
    updateWorktreeCreate,
    bindWorktreeBranches,
    showWorktreeConfirmation,
    openWorktreeDialog,
    openWorktreeFork,
    openWorktreeMenu,
  });
}

// Populated once at module load, purely to give every ordinary ESM importer
// (checkout-model.ts, switcher-checkouts.ts and the tests) a normal named
// binding. No DOM is touched by this call — only function/const definitions
// and property assignment — so it is just as safe to run inside the Hub's
// server process (which never invokes the DOM-touching members) as in a
// browser.
const runtime = installWorktreeDialog({} as Record<string, unknown>, createWorktreeBranchRules(), worktreeParsers);

export const WORKTREE_BRANCH_NAME_MAX_LENGTH = runtime.WORKTREE_BRANCH_NAME_MAX_LENGTH;
export const validWorktreeBranch = runtime.validWorktreeBranch;
export const initialWorktreeBase = runtime.initialWorktreeBase;
export const localTrackingBranch = runtime.localTrackingBranch;
export const worktreeForkIcon = runtime.worktreeForkIcon;
export const worktreeEscape = runtime.worktreeEscape;
export const worktreeDialogStyle = runtime.worktreeDialogStyle;
export const worktreeRowState = runtime.worktreeRowState;
export const worktreeProvenanceLabel = runtime.worktreeProvenanceLabel;
export const workspaceIsCheckout = runtime.workspaceIsCheckout;
export const worktreeRowActions = runtime.worktreeRowActions;
export const retryWorktreeRefresh = runtime.retryWorktreeRefresh;
export const worktreeRowFrom = runtime.worktreeRowFrom;
export const worktreeRowPrimary = runtime.worktreeRowPrimary;
export const renderWorktreeView = runtime.renderWorktreeView;
export const updateWorktreeCreate = runtime.updateWorktreeCreate;
export const bindWorktreeBranches = runtime.bindWorktreeBranches;
export const showWorktreeConfirmation = runtime.showWorktreeConfirmation;
export const openWorktreeDialog = runtime.openWorktreeDialog;
export const openWorktreeFork = runtime.openWorktreeFork;
export const openWorktreeMenu = runtime.openWorktreeMenu;

// The one script the Hub dashboard (src/hub/pages.ts) inlines verbatim into
// a plain, unbundled `<script>` tag, so a page load gets the exact same
// dialog the workspace switcher (src/shell/switcher-checkouts.ts) imports as a normal
// module — regardless of how aggressively the app.ts bundle that also
// contains this module gets minified. See installWorktreeDialog's own doc
// comment for why this particular shape (one function, self-invoked,
// assigning its public surface onto `window` by property name) survives
// minification where the former per-function `.toString()` array did not.
export const worktreeDialogScript = `(${installWorktreeDialog.toString()})(window,(${createWorktreeBranchRules.toString()})(),${worktreeParsersScript});`;
