// The Checkouts list view for the workspace switcher (shell/hub-nav.ts):
// renders checkout rows, repository headings, each row's More actions menu,
// and the `+ New` worktree menu, keeping row wrappers and links as stable
// DOM nodes across live refreshes and regrouping so an active press or open
// menu is never dropped.

import {
  checkoutName,
  checkoutRow,
  layoutCheckouts,
  reconcileMenuEntries,
  workspaceMenuDetail,
  type HubWorkspaceSummary,
  type WorkspaceActivityMap,
} from "./hub-nav";
import { closeSwitcher, focusSwitcherControl, switcherPanel } from "./switcher";
import { START_WORDS, matchesSearch, type StartState } from "./switcher-model";
import {
  openWorktreeDialog,
  openWorktreeFork,
  openWorktreeMenu,
  workspaceIsCheckout,
  worktreeRowActions,
  type WorktreeDialogSource,
} from "./worktree-dialog";

type RowActionId = "refresh" | "delete" | "forget";

type RowNodes = {
  item: HTMLElement;
  link: HTMLAnchorElement;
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
  setItems: (items: { id: RowActionId; label: string; danger?: boolean; choose: () => void }[]) => void;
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
};

export function createCheckoutsView(host: CheckoutsViewHost): CheckoutsView {
  // The menu `+ New` or a row's More actions opened, while it is on screen: a
  // popup of the switcher's, mounted inside its panel.
  let popup: HTMLElement | null = null;
  const menuEntrySignatures = new WeakMap<Element, string>();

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
  // its More actions button. Both the wrapper and the link stay the same DOM
  // nodes for as long as the workspace is listed, and the button stays the
  // same node for as long as the checkout offers any action, so an active
  // pointer press, an open menu, and keyboard focus survive every live
  // refresh, regrouping, disambiguation change, rename, or branch switch.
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
  // use (worktreeRowActions): Retry refresh re-reads the Hub's list; Delete
  // worktree and Remove from Uatu open the worktree dialog's own guarded
  // confirmations, which need the Hub's published worktree family.
  // `choose` is handed the row's button, where focus goes back.
  const rowMenuItems = (workspace: HubWorkspaceSummary) => {
    const latest = host.workspaces();
    const allowed = worktreeRowActions(workspace, latest, checkoutName(workspace));
    const api = host.worktreeApi();
    const items: { id: RowActionId; label: string; danger?: boolean; choose: (button: HTMLButtonElement) => void }[] = [];
    if (allowed.refresh) {
      // Focus stays on the row's button. A checkout the read restores may
      // offer nothing more (running, and no worktree Uatu created), and its
      // button goes: focus then moves to the row itself, which opens it now.
      items.push({
        id: "refresh",
        label: "Retry refresh",
        choose: button => {
          button.focus();
          void host.refreshHubState().then(() => {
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
    menuEntrySignatures.set(item, `row:${workspaceId}`);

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
    link.addEventListener("click", event => {
      const current = host.workspaces().find(entry => entry.id === workspaceId);
      if (!current || current.availability || current.running) return;
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      host.startAndGo(current);
    });

    item.append(link);
    const nodes: RowNodes = { item, link, mark, first, title, second, secondSignature: "" };
    rowNodes.set(workspaceId, nodes);
    return nodes;
  };

  const syncRowMoreButton = (item: HTMLElement, workspace: HubWorkspaceSummary, name: string) => {
    rowNames.set(workspace.id, name);
    const label = `More actions for ${name}`;
    let button = item.querySelector<HTMLButtonElement>(".switcher-row-more");
    const offered = rowMenuItems(workspace).length > 0;
    if (!offered) {
      button?.remove();
      return;
    }
    if (!button) {
      const created = document.createElement("button");
      created.type = "button";
      created.className = "switcher-row-more";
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
          onOpen: (menu, setItems) => {
            popup = menu;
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
      item.append(created);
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

  // The Checkouts rows. Updated in place and reconciled into the list, so
  // every row and its link stay the same DOM node across background refreshes,
  // regrouping, and disambiguation updates: a click or press on it survives.
  const renderCheckouts = (container: HTMLElement, query: string) => {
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
        const href = `/s/${encodeURIComponent(workspace.id)}/`;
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

      const detail = workspaceMenuDetail(latest, workspace);
      syncRowMoreButton(item, workspace, detail === null ? row.name : `${row.name}, ${detail}`);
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
      reconcileMenuEntries(container, next, menuEntrySignatures, shownRows);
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
        menuEntrySignatures.set(element, `repository:${key}`);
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
      reconcileMenuEntries(element.querySelector(".switcher-repo-rows")!, rows, menuEntrySignatures, shownRows);
      nextGroups.push(element);
    }
    reconcileMenuEntries(container, nextGroups, menuEntrySignatures);
    syncRowMenu();
  };

  // `+ New` in the Checkouts heading: the worktree menu of the current
  // repository's main checkout. Other repositories' forks stay on the Hub
  // dashboard.
  let newControlElement: HTMLButtonElement | null = null;
  const newControl = (returnFocus: () => HTMLElement): HTMLButtonElement | null => {
    const main = mainCheckout();
    const api = host.worktreeApi();
    if (!api || !main?.createWorktree) return null;
    const name = checkoutName(main);
    const label = `New worktree in ${name}`;
    if (newControlElement && newControlElement.dataset.forkFor === main.id && newControlElement.getAttribute("aria-label") === label) {
      return newControlElement;
    }
    const fork = document.createElement("button");
    fork.type = "button";
    fork.className = "hub-menu-fork switcher-new";
    fork.dataset.forkFor = main.id;
    fork.innerHTML = `<span aria-hidden="true">+</span> New`;
    fork.setAttribute("aria-label", label);
    fork.title = label;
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
          onOpen: menu => { popup = menu; },
        },
        fork,
        opener,
      );
    });
    newControlElement = fork;
    return fork;
  };

  return {
    renderCheckouts,
    newControl,
    ownsPopup: node => popup !== null && popup.isConnected && popup.contains(node),
  };
}
