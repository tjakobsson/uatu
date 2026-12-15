// The Checkouts list view for the workspace switcher (shell/hub-nav.ts):
// renders checkout rows, repository headings, each row's More actions menu,
// and the `+ New` worktree menu, keeping row wrappers and links as stable
// DOM nodes across live refreshes and regrouping, and deferring live DOM
// shifts while a pointer press is in flight so an active press or open menu
// is never dropped.
//
// The listbox holds only its options and repository groups. Each row's More
// actions button is no option, so it lives outside the listbox, in the row
// actions layer beside it (`.switcher-row-actions`, the listbox's next
// sibling), in row order, and is placed over its row's right end: after
// every render, and whenever the listbox's size changes.

import { hubWorkspaceUrl } from "../shared/app-url";
import {
  checkoutName,
  checkoutRepositoryKey,
  checkoutRow,
  layoutCheckouts,
  checkoutDetail,
  repositoryPullRequests,
  type HubWorkspaceSummary,
  type RepositoryPullRequests,
  type WorkspaceActivityMap,
} from "./checkout-model";
import { closeSwitcher, focusSwitcherControl, refreshSwitcher, switcherPanel } from "./switcher";
import { START_WORDS, matchesSearch, type StartState } from "./switcher-model";
import {
  openWorktreeDialog,
  openWorktreeFork,
  openWorktreeMenu,
  retryWorktreeRefresh,
  workspaceIsCheckout,
  worktreeRowActions,
  type WorktreeDialogSource,
  type WorktreeMenuItem,
} from "./worktree-dialog";

// What a Checkouts entry stands for, independent of its node and its place in
// the list: a repository group by its key (`data-repository`), and a row's
// item, or its More actions button in the row actions layer, by its
// workspace's id (`data-row-for`). Those are the only entries reconciled.
function checkoutEntryKey(element: Element): string | null {
  const repository = element.getAttribute("data-repository");
  if (repository !== null) return `repository:${repository}`;
  const row = element.getAttribute("data-row-for");
  return row === null ? null : `row:${row}`;
}

// Brings `container`'s children to `next`, keeping every existing child that
// stands for the same entry as one in `next`. Entries are matched by identity
// (`checkoutEntryKey`), never by position: a background refresh that
// inserts, removes or regroups a workspace above the row being pressed must
// not replace that row between mousedown and mouseup, or the click is lost.
// Kept entries already in order stay where they are and only the rest are
// moved, so an insert or a removal touches no kept node at all.
//
// `elsewhere` offers entries kept outside `container` (rows still inside the
// group they were in, or loose rows a group now takes): a matching one is
// moved in rather than rebuilt, so a row keeps its node when the list flips
// between flat and grouped.
export function reconcileCheckoutEntries(
  container: Element,
  next: Element[],
  elsewhere: readonly Element[] = [],
): void {
  const pool = new Map<string, Element>();
  const oldIndex = new Map<Element, number>();
  [...container.children].forEach((child, index) => {
    oldIndex.set(child, index);
    const key = checkoutEntryKey(child);
    if (key !== null && !pool.has(key)) pool.set(key, child);
  });
  for (const node of elsewhere) {
    if (node.parentElement === container) continue;
    const key = checkoutEntryKey(node);
    if (key !== null && !pool.has(key)) pool.set(key, node);
  }
  const resolved = next.map(node => {
    const key = checkoutEntryKey(node);
    const existing = key === null ? undefined : pool.get(key);
    if (existing === undefined) return node;
    pool.delete(key!);
    return existing;
  });
  const keep = new Set(resolved);
  for (const child of [...container.children]) {
    if (!keep.has(child)) child.remove();
  }
  // The kept children that may stay put: the longest run of them already in
  // the new relative order (a longest increasing subsequence of their old
  // indices). Everything else is inserted around them.
  const kept = resolved.filter(node => oldIndex.has(node));
  const tails: number[] = [];
  const previous: number[] = [];
  kept.forEach((node, index) => {
    const value = oldIndex.get(node)!;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (oldIndex.get(kept[tails[middle]!]!)! < value) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = index;
  });
  const stable = new Set<Element>();
  for (let index = tails.length > 0 ? tails[tails.length - 1]! : -1; index >= 0; index = previous[index]!) {
    stable.add(kept[index]!);
  }
  let anchor: Element | null = null;
  for (let index = resolved.length - 1; index >= 0; index -= 1) {
    const node = resolved[index]!;
    if (!stable.has(node)) container.insertBefore(node, anchor);
    anchor = node;
  }
}

type RowActionId = "refresh" | "delete" | "forget";
// A row menu's item; the template rowMenuItems builds is handed the row's
// More actions button when chosen.
type RowMenuItem = WorktreeMenuItem & { id: RowActionId };
type RowMenuChoice = Omit<RowMenuItem, "choose"> & { choose: (button: HTMLButtonElement) => void };

type RowNodes = {
  item: HTMLElement;
  link: HTMLAnchorElement;
  // The row's More actions button, in the row actions layer, while the
  // checkout offers any action.
  more: HTMLButtonElement | null;
  mark: HTMLSpanElement;
  first: HTMLSpanElement;
  // `#n` before the title while line 1 names the checkout's pull request.
  number: HTMLSpanElement | null;
  title: HTMLElement;
  second: HTMLSpanElement;
  secondSignature: string;
};

type OpenRowMenu = {
  workspaceId: string;
  button: HTMLButtonElement;
  menu: HTMLElement;
  signature: string;
  setItems: (items: RowMenuItem[]) => void;
};

export type CheckoutsViewHost = {
  workspaces(): HubWorkspaceSummary[];
  activity(): WorkspaceActivityMap;
  currentId(): string;
  worktreeApi(): string | undefined;
  rowStart(): Map<string, StartState>;
  startAndGo(workspace: HubWorkspaceSummary): void;
  refreshHubState(): Promise<boolean>;
};

// The pull request a branch of a repository (by its group's key) has, for
// line 1: known once that repository's pull requests have been read.
export type PullRequestForBranch = (branch: string, repositoryKey: string) => { number: number; title: string } | null;

// A repository's pull requests block (the switcher's: an expander and, once
// expanded, the list), kept as the same node by the switcher and placed
// after the repository's rows; null when there is none to show.
export type PullRequestBlock = (repository: RepositoryPullRequests) => HTMLElement | null;

export type CheckoutsView = {
  renderCheckouts(container: HTMLElement, query: string, pullRequestFor?: PullRequestForBranch, pullRequestBlock?: PullRequestBlock): void;
  // The main checkout this session belongs to.
  mainCheckout(): HubWorkspaceSummary | undefined;
  newControl(returnFocus: () => HTMLElement): HTMLButtonElement | null;
  ownsPopup(node: Node): boolean;
  closePopup(restoreFocus?: boolean): boolean;
};

export function createCheckoutsView(host: CheckoutsViewHost): CheckoutsView {
  // The menu `+ New` or a row's More actions opened, while it is on screen: a
  // popup of the switcher's, mounted inside its panel.
  let popup: HTMLElement | null = null;
  let closeOpenPopup: ((restore?: boolean) => void) | null = null;

  // Defer live layout shifts while a primary/middle pointer button is pressed
  // on a row (between pointerdown and pointerup/pointercancel): inserting a
  // repository heading above the row mid-press would otherwise shift the row
  // down before release and swallow the click. Secondary (right-click) presses
  // are ignored and `contextmenu` releases the guard so a native browser menu
  // cannot wedge subsequent live updates.
  const boundContainers = new WeakSet<HTMLElement>();
  let pointerHeld = false;
  let lastQuery: string | null = null;
  // A refresh that waited for the release, and the list it was for.
  let deferredRender: HTMLElement | null = null;

  const bindPointerGuard = (container: HTMLElement) => {
    if (boundContainers.has(container)) return;
    boundContainers.add(container);
    const release = () => {
      if (!pointerHeld) return;
      pointerHeld = false;
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("contextmenu", release, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
      const pending = deferredRender;
      deferredRender = null;
      if (pending?.isConnected) {
        // Flush on the next task, strictly after pointerup, mouseup, and the
        // synthesized click finish hit-testing against the unshifted row.
        // Through the switcher's whole render, not the rows alone: the
        // section's folding, the combobox's aria-expanded, `+ New` and the
        // active row all follow the rows the refresh brought.
        setTimeout(() => {
          if (!pointerHeld && pending.isConnected) refreshSwitcher();
        }, 0);
      }
    };
    container.addEventListener("pointerdown", event => {
      if (event.button !== 0 && event.button !== 1) return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".switcher-row, .switcher-row-more, .switcher-pr-expander, .switcher-pr-action")) return;
      pointerHeld = true;
      window.addEventListener("pointerup", release, true);
      window.addEventListener("pointercancel", release, true);
      window.addEventListener("contextmenu", release, true);
      window.addEventListener("blur", release);
      document.addEventListener("visibilitychange", release);
    });
  };

  // Where the switcher's popups mount: inside its aria-modal panel, so
  // assistive technology that hides everything outside a modal still
  // reaches them.
  const inSwitcherPanel = (): { container?: HTMLElement } => {
    const panel = switcherPanel();
    return panel ? { container: panel } : {};
  };

  // The main checkout `workspace` belongs to: its parent, or itself.
  const mainOf = (workspace: HubWorkspaceSummary): HubWorkspaceSummary =>
    workspace.parentId ? host.workspaces().find(entry => entry.id === workspace.parentId) ?? workspace : workspace;

  // The main checkout this session belongs to.
  const mainCheckout = (): HubWorkspaceSummary | undefined => {
    const current = host.workspaces().find(entry => entry.id === host.currentId());
    return current && mainOf(current);
  };

  // The worktree dialog's repository for `workspace`: its main checkout (a
  // child's parent, or itself), named as the switcher names it, with the
  // credential summary its children inherit.
  const dialogSource = (workspace: HubWorkspaceSummary): WorktreeDialogSource => {
    const main = mainOf(workspace);
    return {
      id: main.id,
      name: checkoutName(main),
      ...(main.authentication === undefined ? {} : { authentication: main.authentication }),
      ...(main.signing === undefined ? {} : { signing: main.signing }),
    };
  };

  // Each row's DOM nodes: the wrapper, its clickable link, and (when allowed)
  // its More actions button in the row actions layer. Both the wrapper and
  // the link stay the same DOM nodes for as long as the workspace is listed,
  // and the button stays the same node for as long as the checkout offers any
  // action, so an active pointer press, an open menu, and keyboard focus
  // survive every live refresh, regrouping, disambiguation change, rename, or
  // branch switch.
  const rowNodes = new Map<string, RowNodes>();
  // The name each row's button and menu say, as last rendered.
  const rowNames = new Map<string, string>();

  const restoreFocusForWorkspace = (workspaceId: string, anchor: HTMLElement) => {
    if (anchor.isConnected) {
      focusSwitcherControl(anchor);
      return;
    }
    const rowLink = rowNodes.get(workspaceId)?.link;
    if (rowLink && rowLink.isConnected && rowLink.getAttribute("aria-disabled") !== "true") {
      focusSwitcherControl(rowLink);
      return;
    }
    focusSwitcherControl(anchor);
  };

  // What a row's More actions menu offers, by the rule the dashboard's rows
  // use (worktreeRowActions): Retry refresh runs as the dashboard's does
  // (retryWorktreeRefresh: an authoritative identity check, then the Hub's
  // list); Delete worktree
  // and Remove from Uatu open the worktree dialog's own guarded confirmations.
  const rowMenuItems = (workspace: HubWorkspaceSummary) => {
    const latest = host.workspaces();
    const allowed = worktreeRowActions(workspace, latest, checkoutName(workspace));
    const api = host.worktreeApi();
    const items: RowMenuChoice[] = [];
    if (allowed.refresh) {
      // Focus stays on the row's button. A checkout the read restores may
      // offer nothing more (running, and no worktree Uatu created), and its
      // button goes: focus then moves to the row itself, which opens it now.
      items.push({
        id: "refresh",
        label: "Retry refresh",
        choose: button => {
          button.focus();
          void retryWorktreeRefresh(api, workspace, () => host.refreshHubState()).then(() => {
            if (button.isConnected) return;
            const panel = switcherPanel();
            const focused = document.activeElement;
            // Only focus the refresh itself dropped, never focus the reader moved.
            if (!panel || (focused !== document.body && focused !== panel && focused !== panel.querySelector("#switcher-search"))) return;
            const link = rowNodes.get(workspace.id)?.link;
            if (link && link.isConnected && link.getAttribute("aria-disabled") !== "true") focusSwitcherControl(link);
          });
        },
      });
    }
    for (const [id, label, dialog] of [
      ["delete", "Delete worktree", allowed.delete],
      ["forget", "Remove from Uatu", allowed.forget],
    ] as const) {
      if (!api || !dialog) continue;
      // The dialog opens over the switcher, which stays open, and gives
      // focus back to this row's button when it closes.
      items.push({
        id,
        label,
        danger: true,
        choose: button => openWorktreeDialog(
          { api, source: dialogSource(workspace), ...dialog },
          () => restoreFocusForWorkspace(workspace.id, button),
        ),
      });
    }
    return items;
  };

  // The open row menu's items, from the latest facts. Each item is re-checked
  // by its stable id as it is chosen: an action the Hub's state no longer
  // allows (the checkout started elsewhere since the menu opened) does nothing
  // but give focus back to the row's button (or inside the switcher if gone).
  const rowMenuEntries = (workspaceId: string, button: HTMLButtonElement) => {
    const current = host.workspaces().find(entry => entry.id === workspaceId);
    return (current ? rowMenuItems(current) : []).map(entry => ({
      id: entry.id,
      label: entry.label,
      ...(entry.danger ? { danger: true } : {}),
      choose: () => {
        const now = host.workspaces().find(candidate => candidate.id === workspaceId);
        const still = now ? rowMenuItems(now).find(item => item.id === entry.id) : undefined;
        if (still) still.choose(button);
        else restoreFocusForWorkspace(workspaceId, button);
      },
    }));
  };

  const menuSignature = (items: readonly { id: RowActionId; label: string }[]) =>
    items.map(item => `${item.id}:${item.label}`).join("\n");

  // The row menu on screen, kept in step with the facts and rendered list
  // while it is open: a live refresh that changes what the row allows updates
  // the menu, and a refresh that filters out or removes the row closes the
  // menu and restores focus inside the switcher.
  let rowMenu: OpenRowMenu | null = null;
  const syncRowMenu = () => {
    if (rowMenu === null) return;
    if (!rowMenu.menu.isConnected) {
      rowMenu = null;
      return;
    }
    if (!rowMenu.button.isConnected) {
      const closing = rowMenu;
      rowMenu = null;
      closing.setItems([]);
      return;
    }
    const items = rowMenuEntries(rowMenu.workspaceId, rowMenu.button);
    const signature = menuSignature(items);
    if (signature === rowMenu.signature) return;
    rowMenu.signature = signature;
    rowMenu.setItems(items);
    if (!rowMenu.menu.isConnected) rowMenu = null;
  };

  const getOrCreateRow = (workspaceId: string): RowNodes => {
    const existing = rowNodes.get(workspaceId);
    if (existing) return existing;

    const item = document.createElement("div");
    item.className = "switcher-row-item";
    item.setAttribute("role", "none");
    item.dataset.rowFor = workspaceId;

    const link = document.createElement("a");
    link.className = "hub-menu-item switcher-row";
    link.id = `switcher-checkout-${workspaceId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
    link.setAttribute("role", "option");
    link.setAttribute("aria-selected", "false");
    link.tabIndex = -1;
    link.dataset.workspaceId = workspaceId;

    const mark = document.createElement("span");
    mark.setAttribute("aria-hidden", "true");
    link.appendChild(mark);

    const text = document.createElement("span");
    text.className = "switcher-row-text";
    const first = document.createElement("span");
    first.className = "hub-menu-label switcher-row-line1";
    const title = document.createElement("strong");
    first.append(title);
    text.appendChild(first);
    const second = document.createElement("span");
    second.className = "switcher-row-line2";
    text.appendChild(second);
    link.appendChild(text);

    // A stopped target's session URL answers 503: Start it, then go.
    // Only a plain activation (a primary click, Enter) does: a modified
    // click keeps the link's open-elsewhere behaviour, where the
    // session page offers its own Start. Read the workspace at click time so
    // the same link element survives every live refresh.
    //
    // A refresh that lands during a press waits for the release (the pointer
    // guard), so the row may still carry its old href when the click comes.
    // A checkout the Hub no longer lists, or now reports missing or replaced,
    // is never opened, by any button.
    const openable = (event: MouseEvent): HubWorkspaceSummary | null => {
      const current = host.workspaces().find(entry => entry.id === workspaceId);
      if (current && !current.availability) return current;
      event.preventDefault();
      return null;
    };
    link.addEventListener("auxclick", event => { openable(event); });
    link.addEventListener("click", event => {
      const current = openable(event);
      if (!current || current.running) return;
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      host.startAndGo(current);
    });

    item.append(link);
    const nodes: RowNodes = { item, link, more: null, mark, first, number: null, title, second, secondSignature: "" };
    rowNodes.set(workspaceId, nodes);
    return nodes;
  };

  const syncRowMoreButton = (nodes: RowNodes, workspace: HubWorkspaceSummary, name: string) => {
    rowNames.set(workspace.id, name);
    const label = `More actions for ${name}`;
    let button = nodes.more;
    const offered = rowMenuItems(workspace).length > 0;
    // The row leaves room at its right end for the button laid over it.
    nodes.item.toggleAttribute("data-has-actions", offered);
    if (!offered) {
      button?.remove();
      nodes.more = null;
      return;
    }
    if (!button) {
      const created = document.createElement("button");
      created.type = "button";
      created.className = "switcher-row-more";
      created.dataset.rowFor = workspace.id;
      created.setAttribute("aria-haspopup", "menu");
      created.setAttribute("aria-expanded", "false");
      created.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><circle cx="3" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="13" cy="8" r="1.5"/></svg>';
      // Read when pressed: the row's facts and name may have changed since
      // it was built.
      created.addEventListener("click", () => {
        const items = rowMenuEntries(workspace.id, created);
        if (items.length === 0) return;
        openWorktreeMenu({
          label: `Actions for ${rowNames.get(workspace.id) ?? name}`,
          items,
          ...inSwitcherPanel(),
          restoreFocus: anchor => restoreFocusForWorkspace(workspace.id, anchor),
          onOpen: (menu, setItems, close) => {
            popup = menu;
            closeOpenPopup = close;
            rowMenu = {
              workspaceId: workspace.id,
              button: created,
              menu,
              signature: menuSignature(items),
              setItems: setItems as OpenRowMenu["setItems"],
            };
          },
        }, created);
      });
      nodes.more = created;
      button = created;
    }
    if (button.getAttribute("aria-label") !== label) {
      button.setAttribute("aria-label", label);
      button.title = label;
      if (rowMenu?.button === button && rowMenu.menu.isConnected) {
        rowMenu.menu.setAttribute("aria-label", `Actions for ${name}`);
      }
    }
  };

  // The row actions layer: the listbox's next sibling (index.html declares
  // it), made here when a page lacks it.
  const actionsLayer = (container: HTMLElement): HTMLElement => {
    const next = container.nextElementSibling as HTMLElement | null;
    if (next?.classList.contains("switcher-row-actions")) return next;
    const layer = document.createElement("div");
    layer.className = "switcher-row-actions";
    container.after(layer);
    return layer;
  };

  // Lays each button over its row's right end, vertically centred (the
  // stylesheet's translateY), measured against the layer, which scrolls with
  // the list, so a scroll needs no update.
  const positionRowActions = (layer: HTMLElement) => {
    if (typeof layer.getBoundingClientRect !== "function") return;
    const origin = layer.getBoundingClientRect();
    for (const button of layer.children) {
      const item = rowNodes.get((button as HTMLElement).dataset.rowFor ?? "")?.item;
      if (!item?.isConnected) continue;
      const rect = item.getBoundingClientRect();
      const top = `${Math.round(rect.top - origin.top + rect.height / 2)}px`;
      if ((button as HTMLElement).style.top !== top) (button as HTMLElement).style.top = top;
    }
  };

  // The listbox's size changes on its own as well (the dialog opening, a
  // resize, a font arriving, the touch layout): the buttons follow.
  const observedLists = new WeakSet<HTMLElement>();
  const followListSize = (container: HTMLElement, layer: HTMLElement) => {
    if (observedLists.has(container) || typeof ResizeObserver !== "function") return;
    observedLists.add(container);
    new ResizeObserver(() => positionRowActions(layer)).observe(container);
  };

  // The shown rows' buttons, in row order (so Tab meets them as it met the
  // rows' own), each kept as the same node.
  const placeRowActions = (container: HTMLElement) => {
    const layer = actionsLayer(container);
    bindPointerGuard(layer);
    followListSize(container, layer);
    const buttons = [...container.querySelectorAll<HTMLElement>(".switcher-row-item")]
      .map(item => rowNodes.get(item.dataset.rowFor ?? "")?.more)
      .filter((button): button is HTMLButtonElement => button != null);
    reconcileCheckoutEntries(layer, buttons);
    positionRowActions(layer);
  };

  const renderCheckoutsNow = (container: HTMLElement, query: string, pullRequestFor?: PullRequestForBranch, pullRequestBlock?: PullRequestBlock) => {
    lastQuery = query;
    const latest = host.workspaces();
    const activity = host.activity();
    const rowStart = host.rowStart();
    const listedIds = new Set(latest.map(workspace => workspace.id));

    // One row, or null when the search leaves it out. A search matches the
    // row's repository too, so typing a repository's name lists its rows.
    const buildRow = (workspace: HubWorkspaceSummary, repository: string | null): HTMLElement | null => {
      // A pull request names a checkout from its own repository's list.
      const repositoryKey = checkoutRepositoryKey(latest, workspace);
      const pullRequest = repositoryKey !== null && workspace.branch && !workspace.detached ? pullRequestFor?.(workspace.branch, repositoryKey) ?? null : null;
      const row = checkoutRow(latest, workspace, activity, { pullRequest });
      const line1 = row.pullRequest ? `#${row.pullRequest.number} ${row.pullRequest.title}` : row.name;
      const pending = rowStart.get(workspace.id);
      if (workspace.running && !workspace.availability) rowStart.delete(workspace.id);
      const state = !workspace.running && !workspace.availability && pending
        ? { text: START_WORDS[pending], tone: "stopped" as const }
        : row.state;
      if (!matchesSearch([line1, row.name, workspace.branch, workspace.displayName, workspace.id, ...row.spokenFacts, state?.text, repository], query)) {
        return null;
      }

      const nodes = getOrCreateRow(workspace.id);
      const { item, link, mark, first, title, second } = nodes;

      // An unavailable checkout is not a link at all, so neither a middle
      // click nor the browser's link menu can open it.
      if (workspace.availability) {
        link.removeAttribute("href");
        link.setAttribute("aria-disabled", "true");
        const unavailableTitle = workspace.availability === "missing"
          ? `${workspaceIsCheckout(workspace, latest) ? "Checkout" : "Folder"} missing. Restore it externally, then choose Retry refresh from its actions.`
          : "A different checkout occupies this path. Resolve the identity conflict, then choose Retry refresh from its actions.";
        if (link.title !== unavailableTitle) link.title = unavailableTitle;
      } else {
        const href = hubWorkspaceUrl(workspace.id);
        if (link.getAttribute("href") !== href) link.setAttribute("href", href);
        link.removeAttribute("aria-disabled");
        if (link.hasAttribute("title")) link.removeAttribute("title");
      }

      const markClass = row.mark === "busy"
        ? "indicator-dot switcher-spinner"
        : `indicator-dot${row.mark === "live" ? " is-live" : " is-hollow"}`;
      if (mark.className !== markClass) mark.className = markClass;
      if (row.pullRequest) {
        if (!nodes.number) {
          nodes.number = document.createElement("span");
          nodes.number.className = "switcher-row-number";
          first.prepend(nodes.number, " ");
        }
        const number = `#${row.pullRequest.number}`;
        if (nodes.number.textContent !== number) nodes.number.textContent = number;
      } else if (nodes.number) {
        first.replaceChildren(title);
        nodes.number = null;
      }
      const titleText = row.pullRequest?.title ?? row.name;
      if (title.textContent !== titleText) title.textContent = titleText;
      if (first.title !== line1) first.title = line1;

      const secondSignature = JSON.stringify([row.facts, state?.tone ?? null, state?.text ?? null]);
      if (nodes.secondSignature !== secondSignature) {
        nodes.secondSignature = secondSignature;
        const parts: Node[] = [];
        // Each fact (branch, path) is cut on its own; the state word never is.
        for (const fact of row.facts) {
          const span = document.createElement("span");
          span.className = "switcher-part switcher-fact";
          span.textContent = fact;
          parts.push(span);
        }
        if (state) {
          const span = document.createElement("span");
          span.className = `hub-menu-state switcher-part is-${state.tone}`;
          span.textContent = state.text;
          parts.push(span);
        }
        const children: Node[] = [];
        parts.forEach((part, index) => {
          if (index > 0) {
            const separator = document.createElement("span");
            separator.className = "switcher-sep";
            separator.setAttribute("aria-hidden", "true");
            separator.textContent = "·";
            children.push(separator);
          }
          children.push(part);
        });
        second.replaceChildren(...children);
      }

      // Both lines and the state in words, then what Enter does.
      const spokenState = state?.tone === "working" ? "Agent working" : state?.text;
      const action = workspace.availability ? "Not available" : !workspace.running ? "Start and go to checkout" : "Go to checkout";
      const spokenFirst = row.pullRequest ? `Pull request ${row.pullRequest.number}, ${row.pullRequest.title}` : row.name;
      const ariaLabel = `${[spokenFirst, ...row.spokenFacts, ...(spokenState ? [spokenState] : [])].join(", ")}. ${action}`;
      if (link.getAttribute("aria-label") !== ariaLabel) link.setAttribute("aria-label", ariaLabel);

      const detail = checkoutDetail(latest, workspace);
      syncRowMoreButton(nodes, workspace, detail === null ? row.name : `${row.name}, ${detail}`);
      return item;
    };

    for (const id of rowNodes.keys()) {
      if (!listedIds.has(id)) {
        rowNodes.delete(id);
        rowNames.delete(id);
      }
    }
    const layout = layoutCheckouts(latest, activity, host.currentId(), { keepCurrent: pullRequestBlock !== undefined });
    container.classList.toggle("is-grouped", layout.headings);
    // A repository's pull requests, after its rows (the switcher's block).
    const blockFor = (key: string | null): HTMLElement[] => {
      if (key === null || !pullRequestBlock) return [];
      const block = pullRequestBlock(repositoryPullRequests(latest, activity, key, host.currentId(), id => rowStart.get(id) ?? null));
      return block ? [block] : [];
    };
    // Every row on screen, wherever it sits: when the list flips between
    // flat and grouped (a second repository registered or forgotten), each
    // row moves to its new place as the same node, so a press on it lands.
    const shownRows = [...container.querySelectorAll(".switcher-row-item")];
    if (!layout.headings) {
      // One repository: one flat list in status order, no heading.
      const next = layout.rows.map(({ workspace, repository }) => buildRow(workspace, repository))
        .filter((row): row is HTMLElement => row !== null);
      // At most one repository here: its pull requests close the list.
      const keys = new Set(latest.map(workspace => checkoutRepositoryKey(latest, workspace)).filter(key => key !== null));
      reconcileCheckoutEntries(container, [...next, ...blockFor(keys.values().next().value ?? null)], shownRows);
      placeRowActions(container);
      syncRowMenu();
      return;
    }
    // Several: a group per repository, its heading sticky while its rows
    // scroll. A group is kept as the same node (keyed by its repository) and
    // its rows reconciled inside it, so a press on a row survives a refresh.
    const nextGroups: Element[] = [];
    for (const group of layout.groups) {
      const rows = [
        ...group.workspaces.map(workspace => buildRow(workspace, group.key === null ? null : group.name))
          .filter((row): row is HTMLElement => row !== null),
        ...blockFor(group.key),
      ];
      if (rows.length === 0) continue;
      const key = group.key ?? "";
      let element = [...container.children].find(
        child => child.getAttribute("data-repository") === key && child.classList.contains("switcher-repo-group"),
      ) as HTMLElement | undefined;
      if (!element) {
        element = document.createElement("div");
        element.className = "switcher-repo-group";
        element.setAttribute("role", "group");
        element.dataset.repository = key;
        const heading = document.createElement("div");
        heading.className = "switcher-repo-heading";
        heading.setAttribute("aria-hidden", "true");
        const rowsElement = document.createElement("div");
        rowsElement.className = "switcher-repo-rows";
        element.append(heading, rowsElement);
      }
      // Repositories sharing a name carry their path (or id) as a muted
      // second part: in the heading, the shortest tail that tells them apart
      // (the whole path in its tooltip); in the group's accessible name, all
      // of it.
      const heading = element.querySelector<HTMLElement>(".switcher-repo-heading")!;
      const headingText = group.shortDetail === null ? group.name : `${group.name} · ${group.shortDetail}`;
      if (heading.textContent !== headingText) {
        const name = document.createElement("span");
        name.textContent = group.name;
        heading.replaceChildren(name);
        if (group.shortDetail !== null) {
          const detail = document.createElement("span");
          detail.className = "switcher-repo-detail";
          detail.textContent = ` · ${group.shortDetail}`;
          heading.append(detail);
        }
      }
      if (group.detail === null) heading.removeAttribute("title");
      else if (heading.title !== group.detail) heading.title = group.detail;
      const groupLabel = group.detail === null ? group.name : `${group.name}, ${group.detail}`;
      if (element.getAttribute("aria-label") !== groupLabel) element.setAttribute("aria-label", groupLabel);
      reconcileCheckoutEntries(element.querySelector(".switcher-repo-rows")!, rows, shownRows);
      nextGroups.push(element);
    }
    reconcileCheckoutEntries(container, nextGroups);
    placeRowActions(container);
    syncRowMenu();
  };

  // The Checkouts rows. Updated in place and reconciled into the list, so
  // every row and its link stay the same DOM node across background refreshes,
  // regrouping, and disambiguation updates; while a pointer press is active on
  // a row, background refreshes with the same query wait until release so a
  // newly inserted heading cannot shift the row away under the pointer.
  const renderCheckouts = (container: HTMLElement, query: string, pullRequestFor?: PullRequestForBranch, pullRequestBlock?: PullRequestBlock) => {
    bindPointerGuard(container);
    if (pointerHeld && query === lastQuery) {
      deferredRender = container;
      return;
    }
    deferredRender = null;
    renderCheckoutsNow(container, query, pullRequestFor, pullRequestBlock);
  };

  // `+ New` in the Checkouts heading: the worktree menu of the current
  // repository's main checkout. Other repositories' forks stay on the Hub
  // dashboard. Kept by the main checkout's id, and relabelled in place when
  // the repository's name changes, so an open menu keeps a connected anchor
  // to close onto and the button keeps saying the menu is open.
  let newControlElement: HTMLButtonElement | null = null;
  const newControl = (returnFocus: () => HTMLElement): HTMLButtonElement | null => {
    const main = mainCheckout();
    const api = host.worktreeApi();
    if (!api || !main?.createWorktree) return null;
    const label = `New worktree in ${checkoutName(main)}`;
    const relabel = (button: HTMLButtonElement): HTMLButtonElement => {
      if (button.getAttribute("aria-label") !== label) {
        button.setAttribute("aria-label", label);
        button.title = label;
      }
      return button;
    };
    if (newControlElement && newControlElement.dataset.forkFor === main.id) return relabel(newControlElement);
    const fork = document.createElement("button");
    fork.type = "button";
    fork.className = "hub-menu-fork switcher-new";
    fork.dataset.forkFor = main.id;
    fork.innerHTML = `<span aria-hidden="true">+</span> New`;
    relabel(fork);
    fork.setAttribute("aria-haspopup", "menu");
    fork.setAttribute("aria-expanded", "false");
    fork.addEventListener("click", () => {
      const source = mainCheckout();
      const currentApi = host.worktreeApi();
      if (!source || !currentApi) return;
      // The menu's items open the worktree dialog; the switcher closes
      // first, so the dialog is the one dialog on screen and gives focus
      // back to the control that opened the switcher.
      const opener = returnFocus();
      openWorktreeFork(
        {
          // The published family's base path, straight from Hub state —
          // never a literal, and never relocated under the session's base
          // path, because the Hub API lives outside it. Read when clicked.
          api: currentApi,
          source: dialogSource(source),
          onChoose: () => closeSwitcher({ restoreFocus: false }),
          ...inSwitcherPanel(),
          // Before the menu takes focus: the switcher's focus guard must
          // already know the menu is its own.
          onOpen: (menu, close) => {
            popup = menu;
            closeOpenPopup = close;
          },
        },
        fork,
        opener,
      );
    });
    newControlElement = fork;
    return fork;
  };

  const closePopup = (restoreFocus = false): boolean => {
    if (popup === null || !popup.isConnected) {
      popup = null;
      closeOpenPopup = null;
      rowMenu = null;
      return false;
    }
    const dismiss = closeOpenPopup;
    popup = null;
    closeOpenPopup = null;
    rowMenu = null;
    dismiss?.(restoreFocus);
    return true;
  };

  return {
    renderCheckouts,
    mainCheckout,
    newControl,
    ownsPopup: node => popup !== null && popup.isConnected && popup.contains(node),
    closePopup,
  };
}
