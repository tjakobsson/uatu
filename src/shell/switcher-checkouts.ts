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
  checkoutRow,
  layoutCheckouts,
  checkoutDetail,
  type HubWorkspaceSummary,
  type WorkspaceActivityMap,
} from "./checkout-model";
import { closeSwitcher, focusSwitcherControl, switcherPanel } from "./switcher";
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

// What a focusable row or control entry stands for, independent of its node:
// a workspace row by its stable id, a fork control by the stable id of the
// main checkout it forks, or a link by its label/href. Never a spoken name for
// fork controls: display names may repeat across repositories, and a fork
// control and its main checkout's row share an id, so they key apart by kind.
function checkoutFocusKey(element: Element | null): string | null {
  if (!element) return null;
  const workspaceId = element.getAttribute("data-workspace-id");
  if (workspaceId !== null) return `workspace:${workspaceId}`;
  const forkFor = element.getAttribute("data-fork-for");
  if (forkFor !== null) return `fork:${forkFor}`;
  const label = element.getAttribute("aria-label");
  if (label !== null) return `label:${label}`;
  const href = element.getAttribute("href");
  return href === null ? null : `href:${href}`;
}

// What a Checkouts entry stands for, independent of its node and its place in
// the list: a repository header by its main checkout's id, a row's item (or
// its More actions button, in the row actions layer) by its workspace's id,
// and otherwise what `checkoutFocusKey` says. Dividers have none.
function checkoutEntryKey(element: Element): string | null {
  const repository = element.getAttribute("data-repository");
  if (repository !== null) return `repository:${repository}`;
  const row = element.getAttribute("data-row-for");
  if (row !== null) return `row:${row}`;
  return checkoutFocusKey(element);
}

// Brings `container`'s children to `next`, keeping every existing child whose
// signature matches the entry built for the same thing. Entries are matched
// by identity (`checkoutEntryKey`), never by position: a background refresh that
// inserts, removes or regroups a workspace above the row being pressed must
// not replace that row between mousedown and mouseup, or the click is lost.
// Entries without an identity (dividers) are matched by signature, and a
// duplicated identity pairs off in document order. Kept entries already in
// order stay where they are and only the rest are moved, so an insert or a
// removal touches no kept node at all.
//
// `elsewhere` offers entries kept outside `container` (rows still inside the
// group they were in, or loose rows a group now takes): a matching one is
// moved in rather than rebuilt, so a row keeps its node when the list flips
// between flat and grouped.
export function reconcileCheckoutEntries(
  container: Element,
  next: Element[],
  signatures: WeakMap<Element, string>,
  elsewhere: readonly Element[] = [],
): void {
  const matchKey = (node: Element): string | null => {
    const key = checkoutEntryKey(node);
    if (key !== null) return `key:${key}`;
    const signature = signatures.get(node);
    return signature === undefined ? null : `signature:${signature}`;
  };
  const pool = new Map<string, Element[]>();
  const oldIndex = new Map<Element, number>();
  [...container.children].forEach((child, index) => {
    oldIndex.set(child, index);
    const key = matchKey(child);
    if (key === null) return;
    const bucket = pool.get(key);
    if (bucket) bucket.push(child);
    else pool.set(key, [child]);
  });
  for (const node of elsewhere) {
    if (node.parentElement === container) continue;
    const key = matchKey(node);
    if (key === null) continue;
    const bucket = pool.get(key);
    if (bucket) bucket.push(node);
    else pool.set(key, [node]);
  }
  const resolved = next.map(node => {
    const key = matchKey(node);
    const existing = key === null ? undefined : pool.get(key)?.shift();
    if (existing === undefined) return node;
    const signature = signatures.get(node);
    return signature !== undefined && signatures.get(existing) === signature ? existing : node;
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

export type CheckoutsView = {
  renderCheckouts(container: HTMLElement, query: string): void;
  newControl(returnFocus: () => HTMLElement): HTMLButtonElement | null;
  ownsPopup(node: Node): boolean;
  closePopup(restoreFocus?: boolean): boolean;
};

export function createCheckoutsView(host: CheckoutsViewHost): CheckoutsView {
  // The menu `+ New` or a row's More actions opened, while it is on screen: a
  // popup of the switcher's, mounted inside its panel.
  let popup: HTMLElement | null = null;
  let closeOpenPopup: ((restore?: boolean) => void) | null = null;
  const checkoutEntrySignatures = new WeakMap<Element, string>();

  // Defer live layout shifts while a primary/middle pointer button is pressed
  // on a row (between pointerdown and pointerup/pointercancel): inserting a
  // repository heading above the row mid-press would otherwise shift the row
  // down before release and swallow the click. Secondary (right-click) presses
  // are ignored and `contextmenu` releases the guard so a native browser menu
  // cannot wedge subsequent live updates.
  const boundContainers = new WeakSet<HTMLElement>();
  let pointerHeld = false;
  let lastQuery: string | null = null;
  let deferredRender: { container: HTMLElement; query: string } | null = null;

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
      if (pending && pending.container.isConnected) {
        // Flush on the next task, strictly after pointerup, mouseup, and the
        // synthesized click finish hit-testing against the unshifted row.
        setTimeout(() => {
          if (!pointerHeld && pending.container.isConnected) {
            renderCheckoutsNow(pending.container, pending.query);
          }
        }, 0);
      }
    };
    container.addEventListener("pointerdown", event => {
      if (event.button !== 0 && event.button !== 1) return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".switcher-row, .switcher-row-more")) return;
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

  // The main checkout this session belongs to (itself, or its parent).
  const mainCheckout = (): HubWorkspaceSummary | undefined => {
    const latest = host.workspaces();
    const current = latest.find(entry => entry.id === host.currentId());
    return current?.parentId ? latest.find(entry => entry.id === current.parentId) ?? current : current;
  };

  // The worktree dialog's repository for `workspace`: its main checkout (a
  // child's parent, or itself), named as the switcher names it, with the
  // credential summary its children inherit.
  const dialogSource = (workspace: HubWorkspaceSummary): WorktreeDialogSource => {
    const latest = host.workspaces();
    const main = workspace.parentId ? latest.find(entry => entry.id === workspace.parentId) ?? workspace : workspace;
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
    checkoutEntrySignatures.set(item, `row:${workspaceId}`);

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
    const nodes: RowNodes = { item, link, more: null, mark, first, title, second, secondSignature: "" };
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
    reconcileCheckoutEntries(layer, buttons, checkoutEntrySignatures);
    positionRowActions(layer);
  };

  const renderCheckoutsNow = (container: HTMLElement, query: string) => {
    lastQuery = query;
    const latest = host.workspaces();
    const activity = host.activity();
    const rowStart = host.rowStart();
    const listedIds = new Set(latest.map(workspace => workspace.id));

    // One row, or null when the search leaves it out. A search matches the
    // row's repository too, so typing a repository's name lists its rows.
    const buildRow = (workspace: HubWorkspaceSummary, repository: string | null): HTMLElement | null => {
      const row = checkoutRow(latest, workspace, activity);
      const pending = rowStart.get(workspace.id);
      if (workspace.running && !workspace.availability) rowStart.delete(workspace.id);
      const state = !workspace.running && !workspace.availability && pending
        ? { text: START_WORDS[pending], tone: "stopped" as const }
        : row.state;
      if (!matchesSearch([row.name, workspace.branch, workspace.displayName, workspace.id, ...row.spokenFacts, state?.text, repository], query)) {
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
      if (title.textContent !== row.name) title.textContent = row.name;
      if (first.title !== row.name) first.title = row.name;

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
      const ariaLabel = `${[row.name, ...row.spokenFacts, ...(spokenState ? [spokenState] : [])].join(", ")}. ${action}`;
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
    const layout = layoutCheckouts(latest, activity, host.currentId());
    container.classList.toggle("is-grouped", layout.headings);
    // Every row on screen, wherever it sits: when the list flips between
    // flat and grouped (a second repository registered or forgotten), each
    // row moves to its new place as the same node, so a press on it lands.
    const shownRows = [...container.querySelectorAll(".switcher-row-item")];
    if (!layout.headings) {
      // One repository: one flat list in status order, no heading.
      const next = layout.rows.map(({ workspace, repository }) => buildRow(workspace, repository))
        .filter((row): row is HTMLElement => row !== null);
      reconcileCheckoutEntries(container, next, checkoutEntrySignatures, shownRows);
      placeRowActions(container);
      syncRowMenu();
      return;
    }
    // Several: a group per repository, its heading sticky while its rows
    // scroll. A group is kept as the same node (keyed by its repository) and
    // its rows reconciled inside it, so a press on a row survives a refresh.
    const nextGroups: Element[] = [];
    for (const group of layout.groups) {
      const rows = group.workspaces.map(workspace => buildRow(workspace, group.key === null ? null : group.name))
        .filter((row): row is HTMLElement => row !== null);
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
        checkoutEntrySignatures.set(element, `repository:${key}`);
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
      reconcileCheckoutEntries(element.querySelector(".switcher-repo-rows")!, rows, checkoutEntrySignatures, shownRows);
      nextGroups.push(element);
    }
    reconcileCheckoutEntries(container, nextGroups, checkoutEntrySignatures);
    placeRowActions(container);
    syncRowMenu();
  };

  // The Checkouts rows. Updated in place and reconciled into the list, so
  // every row and its link stay the same DOM node across background refreshes,
  // regrouping, and disambiguation updates; while a pointer press is active on
  // a row, background refreshes with the same query wait until release so a
  // newly inserted heading cannot shift the row away under the pointer.
  const renderCheckouts = (container: HTMLElement, query: string) => {
    bindPointerGuard(container);
    if (pointerHeld && query === lastQuery) {
      deferredRender = { container, query };
      return;
    }
    deferredRender = null;
    renderCheckoutsNow(container, query);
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
    newControl,
    ownsPopup: node => popup !== null && popup.isConnected && popup.contains(node),
    closePopup,
  };
}
