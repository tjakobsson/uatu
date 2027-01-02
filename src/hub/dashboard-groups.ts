/** Capability-scoped presentation; rows retain their existing action handlers. */
export function createDashboardGroups(openMenu?: (options: { label: string; items: { label: string; danger?: boolean; divided?: boolean; unavailable?: string; choose: () => void }[] }, anchor: HTMLElement) => unknown) {
  type Workspace = { id: string; displayName?: string; branch?: string; detached?: boolean; parentId?: string; repositoryId?: string; running: boolean; createWorktree?: boolean; availability?: "missing" | "replaced" };
  const expanded = new Map<string, boolean>();
  const make = (tag: string, text = "", className = "") => {
    const node = document.createElement(tag); node.textContent = text; node.className = className; return node;
  };
  // Rare administration, folded into one labelled menu. The row's own buttons
  // keep their handlers and leave the page; `standIn` is what those handlers
  // show progress on, put errors beside and give focus back to.
  type Folded = HTMLButtonElement & { standIn?: HTMLElement };
  const labelOf = (button: HTMLElement) => button.getAttribute("aria-label") || button.textContent || "";
  const isRare = (button: HTMLElement) => /^(Rename workspace|Remove |Delete worktree|Copy path|Assign credentials)/.test(labelOf(button));
  // A missing or replaced checkout keeps what recovers it in the row, under
  // the warning that names it; the rest is in More as ever.
  const rareIn = (buttons: Folded[], unavailable: boolean) => buttons.filter(button => isRare(button) && !(unavailable && /^Remove /.test(labelOf(button))));
  // `tucks` stay in the row, where they have their own place while it is wide;
  // a narrow row hides them (the stylesheet's rule), and the menu, which asks
  // as it opens, leads with them.
  const fold = (buttons: Folded[], name: string, tucks: Folded[] = []) => {
    const more = make("button", "More") as HTMLButtonElement;
    more.type = "button";
    more.dataset.control = "more";
    more.setAttribute("aria-label", `More actions for ${name}`);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    for (const button of buttons) { button.remove(); button.standIn = more; }
    // What takes something away comes last, after a line; Remove at the end.
    const weight = (button: HTMLElement) => /^Remove /.test(labelOf(button)) ? 2 : /^Delete /.test(labelOf(button)) ? 1 : 0;
    const listed = [...buttons].sort((a, b) => weight(a) - weight(b));
    const line = listed.find(button => weight(button) > 0);
    for (const button of tucks) button.classList.add("tucks");
    more.onclick = () => openMenu?.({
      label: `Actions for ${name}`,
      items: [...tucks.filter(button => getComputedStyle(button).display === "none").map(button => ({
        label: button.classList.contains("danger") ? `${button.textContent} workspace` : button.textContent!,
        danger: button.classList.contains("danger"),
        choose: () => { more.focus({ preventScroll: true }); button.standIn = more; button.click(); delete button.standIn; },
      })), ...listed.map(button => ({
        label: button.textContent!,
        danger: button.classList.contains("danger"),
        divided: button === line,
        unavailable: button.dataset.unavailable,
        // Focused first, so a dialog the action opens hands focus back here.
        choose: () => { more.focus({ preventScroll: true }); button.click(); },
      }))],
    }, more);
    return more;
  };
  // Every checkout's row has the same places: what its state offers first
  // (Open and Stop, or Start and open), then New worktree where the row has
  // it, then More. Where the row is narrow, More takes in Stop and New
  // worktree, but a missing or replaced checkout keeps its Stop beside the
  // warning. What the row says about itself is below.
  const stops = (buttons: Folded[]) => buttons.filter(button => labelOf(button).startsWith("Stop "));
  const arrange = (row: HTMLElement, rare: Folded[], name: string, tucks: Folded[] = [], second = make("div", "", "row-actions")) => {
    if (rare.length) second.append(fold(rare, name, tucks));
    const below = make("div", "", "row-below");
    const about = row.querySelector(".row-main");
    below.append(second);
    if (about) below.append(about);
    row.append(below);
  };
  // A worktree just created from here: its folds are opened, its row marked
  // and brought into view once. The mark outlasts the periodic repaints.
  let created: { id: string; until?: number } | null = null;
  const reveal = (nodes: Map<string, HTMLElement>) => {
    if (!created || (created.until && Date.now() > created.until)) return;
    const node = nodes.get(created.id);
    if (!node) return;
    node.classList.add("is-new");
    if (created.until) return;
    created.until = Date.now() + 15000;
    for (let fold = node.closest("details"); fold; fold = fold.parentElement!.closest("details")) fold.setAttribute("open", "");
    // The middle, clear of the confirmation at the bottom and the bar at the top.
    node.scrollIntoView?.({ block: "center" });
    // The control the dialog gave focus back to went with the old rows: the
    // new one's own action has it, unless the user has moved on.
    if (document.activeElement === document.body) node.querySelector<HTMLElement>(":scope > .row-actions button")?.focus({ preventScroll: true });
  };
  const render = (workspaces: Workspace[], nodes: Map<string, HTMLElement>) => {
    const sessions = document.getElementById("sessions")!;
    const stopped = document.getElementById("workspaces")!;
    sessions.parentElement!.querySelector("h2")!.textContent = "Active";
    stopped.parentElement!.querySelector("h2")!.textContent = "Inactive";
    sessions.replaceChildren(); stopped.replaceChildren();
    const details = (key: string, label: string) => {
      const node = document.createElement("details"); node.dataset.disclosure = key;
      node.open = expanded.get(key) ?? false;
      node.append(make("summary", label));
      node.addEventListener("toggle", () => { if (node.isConnected) expanded.set(key, node.open); });
      return node;
    };
    for (const parent of workspaces.filter(w => !w.parentId)) {
      const main = nodes.get(parent.id); if (!main) continue;
      const children = workspaces.filter(w => w.parentId === parent.id && w.repositoryId === parent.repositoryId);
      const active = [parent, ...children].some(w => w.running);
      const group = make("section", "", "dashboard-repository"); group.dataset.repository = parent.id;
      const heading = make("div", "", "row dashboard-group-heading");
      heading.append(make("h3", parent.displayName || parent.id, "row-title"));
      const forks = make("div", "", "row-actions");
      const name = parent.displayName || parent.id;
      const buttons = [...main.querySelectorAll<HTMLButtonElement>(".row-actions button")];
      const fork = buttons.find(button => labelOf(button).startsWith("New worktree"));
      if (fork) forks.append(fork);
      const rare = rareIn(buttons, Boolean(parent.availability));
      // One checkout is one row: the repository's name leads it, and New
      // worktree joins its own actions. A second checkout brings the heading
      // back, with New worktree, over a row for each.
      const single = children.length === 0;
      if (!single) { group.classList.add("is-group"); heading.append(forks); group.append(heading); }
      // Under Active, a checkout that is not says so beside its name.
      const sayStopped = (row: HTMLElement, workspace: Workspace) => {
        if (active && !workspace.running && !workspace.availability) row.querySelector(".row-title")!.after(make("span", "Stopped", "row-state is-stopped"));
      };
      // W10: "Main checkout" is a truthful claim about repository ownership
      // — the Hub only sets createWorktree when this row's .git is a real
      // repository directory, i.e. when a fork control exists at all. A
      // linked worktree registered on its own through Add workspace (a .git
      // FILE) has no fork control and is not this repository's main
      // checkout; label it for what it is instead of promising a fork it
      // does not have.
      //
      // #504: a main checkout whose folder was deleted outside Uatu has no
      // `.git` left, so createWorktree is gone with it. While linked
      // worktrees are still registered under it, it is still their main
      // checkout. With none left nothing says which kind of checkout (or
      // plain folder) it was, so it carries no chip rather than a false one.
      const missing = parent.availability === "missing";
      const isMain = parent.createWorktree === true || (missing && children.length > 0);
      // Bug 2: this used to `replaceChildren(textNode, chip)` directly on
      // `.row-title` (the wrapping div), which discarded the `<a>` the row
      // itself renders for a RUNNING checkout (row(), pages.ts) — silently
      // turning a running main checkout's only navigation affordance into
      // plain unlinked text. Re-label the existing title element in place
      // (an `<a>` keeps its href; a `<strong>` stays a `<strong>`) instead
      // of replacing it, so a running repository's title is still the link
      // it is everywhere else in the dashboard.
      const titleRow = main.querySelector<HTMLElement>(".row-title")!;
      const titleEl = titleRow.querySelector<HTMLElement>("a, strong") ?? titleRow;
      // An ordinary folder has no branch and is no kind of checkout.
      const checkout = isMain || Boolean(parent.branch || parent.detached || parent.repositoryId);
      titleEl.textContent = parent.detached ? "Detached HEAD" : parent.branch || (checkout || missing ? "Branch unknown" : "Folder");
      const kind = isMain ? (single ? "" : "Main checkout") : checkout && !missing ? "Linked worktree" : "";
      if (kind) (main.querySelector(".row-place") ?? titleRow).prepend(make("span", kind, "chip"));
      // Every repository has a "main": out of context the link says whose.
      const nameLink = (link: HTMLElement | null, text: string) => { if (link?.tagName === "A") link.setAttribute("aria-label", text); };
      nameLink(titleEl, `${name}: ${titleEl.textContent}${isMain ? " (main checkout)" : ""}`);
      if (single && titleEl !== titleRow) {
        const branch = make("span", titleEl.textContent!, "row-branch");
        titleEl.textContent = name;
        const named = make("h3");
        named.setAttribute("aria-label", name);
        titleEl.replaceWith(named);
        named.append(titleEl);
        (main.querySelector(".row-place") ?? named.parentElement!).prepend(branch);
      }
      sayStopped(main, parent);
      arrange(main, rare, name, parent.availability ? [] : [...(single && fork ? [fork] : []), ...stops(buttons)], single ? forks : undefined);
      group.append(main);
      const count = children.filter(w => !w.running).length;
      const hidden = count ? details(`${parent.id}-stopped`, `${count} stopped worktree${count === 1 ? "" : "s"}`) : null;
      for (const child of children) {
        const row = nodes.get(child.id); if (!row) continue;
        const link = row.querySelector<HTMLElement>(".row-title a");
        nameLink(link, `${name}: ${link?.textContent} (worktree)`);
        sayStopped(row, child);
        const own = [...row.querySelectorAll<HTMLButtonElement>(".row-actions button")];
        arrange(row, rareIn(own, Boolean(child.availability)), link?.textContent || row.querySelector(".row-title")?.textContent || child.id, child.availability ? [] : stops(own));
        (hidden && !child.running ? hidden : group).append(row);
      }
      if (hidden) group.append(hidden);
      (active ? sessions : stopped).append(group);
    }
    if (!sessions.childElementCount) sessions.append(make("p", "No workspaces running. Start an inactive one below.", "empty"));
    if (!stopped.childElementCount) stopped.append(make("p", "No inactive workspaces.", "empty"));
    reveal(nodes);
  };
  return Object.assign(render, { fold, reveal: (id: string) => { created = { id }; } });
}

// W8: --surface-hover was never defined for the Hub's own pages (only the
// client SPA's stylesheet has it), so the heading band had no background at
// all, in either color scheme. --surface-muted is defined in pages.ts's
// SHARED_STYLE for both schemes and reads distinctly from .row:hover's
// --surface-subtle.
export const dashboardGroupsStyle = `
.dashboard-repository{border-bottom:1px solid var(--border-soft)}
.dashboard-repository:last-child{border-bottom:0}
/* A repository with worktrees is a box of its own, so what follows is not
   read as part of it. The rows give up the box's margin and border: their
   text and actions stay in the columns of the rows outside. */
.dashboard-repository.is-group{--inset:calc(.5rem + 1px);margin:.5rem;border:1px solid var(--border-medium);border-radius:.375rem;overflow:hidden}
.is-group .row{padding-inline:calc(1rem - var(--inset))}
.dashboard-group-heading{background:var(--surface-muted)}
.dashboard-group-heading{flex-wrap:wrap}
.dashboard-group-heading h3{margin:0;font-size:1.02rem}
.dashboard-group-heading .row-title{flex:1 1 auto;min-width:0}
.dashboard-group-heading .row-actions{margin-inline-start:auto}
.dashboard-repository summary{padding:.75rem calc(1rem - var(--inset,0px));cursor:pointer;box-sizing:border-box;color:var(--text-subtle)}
.dashboard-repository summary:focus-visible{outline-offset:-2px}
.dashboard-repository details[open]>summary{border-bottom:1px solid var(--border-soft)}
.row-title>h3{margin:0;min-width:0;font:inherit}
.row-branch{min-width:0;color:var(--text-strong);font-size:.78rem;overflow-wrap:anywhere}
.row-actions:empty{display:none}
/* They open a menu: the switcher's caret, one way. */
.add-worktree::after,[data-control=more]::after{content:"";flex-shrink:0;width:.3rem;height:.3rem;margin-inline:.05rem 0;border:solid currentColor;border-width:0 1.5px 1.5px 0;rotate:45deg;translate:0 -.1rem}
[data-control=more]{display:inline-flex;align-items:center;justify-content:center;gap:.25rem}
/* While its menu is open, a row is the one the menu is about. */
.row:has(>.row-actions>[aria-haspopup=menu][aria-expanded=true]),.row:has(>.row-below>.row-actions>[aria-haspopup=menu][aria-expanded=true]){background:var(--surface-muted)}
.row-actions>[aria-haspopup=menu][aria-expanded=true]:not(#_){border-color:var(--border-medium);background:var(--surface);color:var(--text-strong)}
.row-state.is-stopped{color:var(--text-subtle)}
.dashboard-repository .add-worktree svg{width:2rem;height:1.25rem}
.workspace-row>.row-title a,.workspace-row>.row-title strong{display:inline-flex;align-items:center;line-height:1.3}
@container(min-width:44rem){
/* Columns, the same on every row and heading: --act for Open and Stop, or
   Start and open across both; --fork for New worktree; --more. A row without
   New worktree leaves its place empty. */
.dashboard-repository>*{--act:9.25rem;--fork:11rem;--more:5rem}
.dashboard-repository .add-worktree,.dashboard-repository [data-control=more]{padding-inline:.5rem;border-color:transparent;background:transparent;color:var(--text-subtle)}
.dashboard-repository .add-worktree:hover,.dashboard-repository [data-control=more]:hover{background:var(--surface-muted);color:var(--text-strong)}
.dashboard-repository .add-worktree{min-width:var(--fork);justify-content:center}
.dashboard-repository [data-control=more]{min-width:var(--more)}
.dashboard-group-heading .row-actions{padding-inline-end:calc(var(--more) + .4rem)}
.workspace-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto auto;gap:.1rem .75rem}
.workspace-row>*{grid-row:1}
.workspace-row>.indicator-dot{grid-column:1}
.workspace-row>.row-title{grid-column:2;max-width:none}
.workspace-row>.row-state{grid-column:3}
.workspace-row>.row-actions{grid-column:4}
.workspace-row>.row-actions:has(>.primary){display:grid;grid-template-columns:1fr 1fr;min-width:var(--act)}
.workspace-row>.row-actions>button{padding-inline:.5rem}
.workspace-row>.row-actions>.primary:only-child{grid-column:1/-1}
.workspace-row:not(:has(>.row-actions>.primary))>.row-actions{grid-area:3/2/auto/-1;justify-content:flex-start;margin-bottom:.4rem}
.workspace-row .row-below{display:contents}
.workspace-row .row-below>.row-actions{grid-area:1/5;gap:.4rem;min-width:calc(var(--fork) + .4rem + var(--more))}
.workspace-row .row-below>.row-main{grid-area:2/2/auto/-1;flex-flow:row wrap;align-items:center;gap:.1rem 1rem;padding-left:0}
.workspace-row .row-main>p{flex:1 0 100%}
.workspace-row .row-place,.workspace-row .row-path{flex:0 1 auto;max-width:100%}
}
@container(max-width:43.99rem){
.dashboard-group-heading{column-gap:.5rem}
.dashboard-repository .row-actions{gap:.5rem}
.dashboard-repository .row-actions button{padding-inline:.5rem}
.dashboard-repository button.tucks{display:none}
.workspace-row{justify-content:flex-start;gap:.1rem .6rem;padding-left:2.05rem}
.is-group .workspace-row{padding-left:calc(2.05rem - var(--inset))}
.workspace-row>.indicator-dot{order:-1}
.workspace-row>.indicator-dot:not(#_){margin-inline:-1.05rem -.1rem}
.workspace-row>.indicator-dot.is-working:not(#_){margin-inline:calc(-1.05rem - .06rem) calc(-.1rem - .06rem)}
.workspace-row>.row-title{order:-1;flex:1 1 max(5rem,100% - 11.5rem);max-width:none}
.workspace-row:has(>.row-actions>[aria-label^="Start "])>.row-title{flex-basis:max(5rem,100% - 14rem)}
.workspace-row .row-below,.workspace-row .row-main{display:contents}
.workspace-row:not(:has(>.row-actions>.primary))>.row-actions{order:3;flex:1 0 100%;justify-content:flex-start;margin-bottom:.4rem}
.workspace-row>.row-state{order:1}
.workspace-row .row-place{order:1;flex:1 1 9rem}
.workspace-row>.row-state:not(.is-stopped)~.row-below .row-place{flex-basis:100%}
.workspace-row .row-path{flex-basis:5rem}
.workspace-row .row-main>:not(.row-place){order:2;flex:1 0 100%}
/* A finger's target is taller than its line; the row does not grow by that. */
@media (any-pointer:coarse),(max-width:600px){
.workspace-row>.row-state:not(.is-stopped),.workspace-row .row-main>.row-detail:last-child:has(a){margin-block:-.5rem}
}
}
/* Room for the state between the name and the actions, as in a wide row. */
@container(min-width:30rem) and (max-width:43.99rem){
.workspace-row>.row-state:not(#_){order:-1;margin-block:0}
.workspace-row:has(>.row-state)>.row-title{flex-basis:max(5rem,100% - 21rem)}
.workspace-row:has(>.is-stopped):has(>.row-actions>[aria-label^="Start "])>.row-title{flex-basis:max(5rem,100% - 21rem)}
}
@container(max-width:12rem){.dashboard-repository .add-worktree svg{display:none}}
@container(max-width:19rem){
.workspace-row:has(>.row-actions>[aria-label^="Start "])>.row-title{flex-basis:calc(100% - .5rem)}
}
`;
