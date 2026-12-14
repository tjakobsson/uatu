# Design

## Context

See `proposal.md` for why. Before this change:

- `src/shell/hub-nav.ts` owns the Hub's workspace list, the brokered activity facts, the stop reconcile, Start, and a dropdown (`#hub-menu`) inside the sidebar header (`#hub-control`). Its rows are kept as the same DOM nodes across background refreshes (`reconcileMenuEntries`) so a click or focus is never lost; many unit tests rely on that.
- Touch mode hides the sidebar on every tab but Files; the tab bar is the only chrome on the other tabs.
- Touch mode's pane stack uses the desktop stack's collapsed flags and heights, so a phone's Files tab splits its height between every visible pane.
- The workspace page mounts the notification enrollment button in the sidebar and in the collapsed rail.

## Goals / Non-Goals

**Goals:**
- The touch button, the desktop chip, and one dialog (status card, search, Checkouts, footer) with two-line rows, repository groups, **+ New**, keyboard and touch layouts.
- Each row's worktree actions, as the earlier in-workspace picker offered them: Delete worktree, Remove from Uatu, and Retry refresh for a missing or replaced checkout.
- Keep every Hub behaviour the old menu had: live activity, badges, stop reconcile, Start (now in the status card for the current session), unlock routing, stable row nodes, the viewed acknowledgement.
- The Hub pages' Back control.
- The phone and layout changes listed in the proposal, independent of any GitHub data.

**Non-Goals:**
- Pull requests in the switcher, a Viewing state and its Back, checking a pull request out as a worktree. They belong to GitHub pull request review (#659), which builds on this dialog.
- A keyboard shortcut for the switcher.
- `n changes` on checkout rows: the activity topic carries only four booleans per workspace, so there is nothing to count.

## Decisions

**D1. One panel element, not a `<dialog>`.** `#hub-menu` becomes a body-level `role="dialog" aria-modal="true"` panel with its own backdrop, focus containment and Escape handling, styled as a full-height sheet on touch and a panel under the chip on desktop. A modal `<dialog>` would put the panel in the top layer and make the worktree fork menu (a fixed `role="menu"` appended to `<body>`) inert, and the linkedom unit tests have no `showModal`. While the switcher is open, **+ New** mounts that menu inside `#hub-menu` (`openWorktreeFork`'s `container`), so it stays within the `aria-modal` boundary; the dashboard keeps it on `<body>`. Alternative considered: keep the dropdown inside `#hub-control` on desktop and a separate sheet on touch; rejected because on touch the sidebar is hidden on three of the four tabs.

**D2. hub-nav keeps the Hub data; switcher-checkouts renders Checkouts; switcher.ts owns the dialog.** `initHubNav` still reads the Hub list and activity and registers the Hub's part. The Checkouts rows are rendered by `src/shell/switcher-checkouts.ts` (`createCheckoutsView`), which keeps them as the same DOM nodes with `reconcileCheckoutEntries` (the old menu's `reconcileMenuEntries`, renamed), so the stable-node guarantees and their tests carry over; what each row says, its order and its group are pure rules in `src/shell/checkout-model.ts`. `src/shell/switcher.ts` owns the button, the chip, the dialog's frame, status card, search and footer, and asks hub-nav for its part through a small registered adapter (`registerSwitcherHub`). Outside a Hub nothing registers and both faces stay hidden. The dialog's own pure rules live in `src/shell/switcher-model.ts`; each module's tests are colocated.

**D3. Search is a combobox over a listbox.** The field carries `role="combobox"`, `aria-controls` naming the Checkouts listbox and `aria-activedescendant`; each repository group is a labelled `role="group"`, and each row is an option (checkout rows stay `<a href>` with `role="option"` and `tabindex="-1"`, so modified clicks still open elsewhere). The listbox owns nothing else: each row's More actions button lives in a layer after it (`.switcher-row-actions`), in row order, laid over its row's right end. ArrowUp/Down move and wrap; Enter activates.

**D4. + New belongs to the current repository.** The Checkouts heading's **+ New** opens the existing worktree menu for the current repository's main checkout. Other repositories' fork controls remain on the Hub dashboard. Its accessible name is `New worktree in <repository>`.

**D5. Back from the Hub's pages reads what the session page wrote.** Both are served from the Hub's one origin, so they share `localStorage`. The Hub's proxy adds `<meta name="uatu-hub-user">` (the user's base64url name, the same scope the Hub's other per-user keys use) and `<meta name="uatu-hub-path">` (the registered folder that served the page) to proxied session HTML; the session page writes `{workspace, path, label, href}` under `uatu.hub.return-v1:<scope>` while it is shown, and so does the Hub's stopped-session page for a registered workspace, by the same rules (`createHubReturnRules`, `writeWhileShown`). The Hub's pages render the bar hidden and show it only when `/api/hub/state` lists the workspace present. The record holds paths and labels only.

**D6. The touch accordion keeps its own state.** Touch mode expands one pane at a time, remembered under its own per-device key (`uatu:touch-expanded-pane`), so switching an iPad between modes leaves the desktop stack's collapsed flags and heights as they were. The expanded pane takes the rest of the stack; desktop allocation is skipped in touch mode. While the stored pane is hidden, the first pane still shown is expanded in its place; the stored choice is left as it is.

**D7. Pane minimums in the desktop stack.** `allocatePaneHeights` (pure, in `pane-stack.ts`) gives every expanded pane its chrome plus 120px first; requests that fit are kept and the grow pane takes the rest; requests that do not fit share the space above the minimums in proportion; minimums that do not fit split the stack in proportion to them. Both resize gestures stop at the same minimum.

**D8. Notifications: enrollment on the Hub's Settings only.** The Hub dashboard, Add workspace and the workspace page call `reconcileNotifications`, which keeps an existing enrollment's push worker registered without prompting (and removes it when permission was denied), and renders no trigger. Enrollment from Settings preselects no workspace.

**D9. Row actions in a per-row menu, decided by the dashboard's rule.** Each Checkouts row sits in a `role="none"` item with a **More actions for <name>** icon button beside the row link (a Tab stop; 44×44 on touch). Its menu is the worktree dialog module's `openWorktreeMenu`, the fork menu's own keyboard pattern, mounted inside `#hub-menu` like + New's. Which items it offers is `worktreeRowActions`, which the dashboard's rows now use too: Delete worktree for a present Uatu-created worktree, Remove from Uatu for a stopped Git checkout or a missing or replaced registration, Retry refresh for a missing or replaced path, run by `retryWorktreeRefresh` on both surfaces: a linked worktree or a replaced registration first asks its repository's worktree inventory, which re-checks the checkout's identity past the Hub's short presentation cache so a restored checkout clears on that retry, and then the Hub list is read again (a failed inventory request does not stop that read). Delete and Remove open the same worktree dialogs as the dashboard, over the switcher, which stays open so focus can return to the row's button; when the row went meanwhile, focus goes where the switcher starts it. The item and its link keep their nodes for as long as the workspace is listed, and the button for as long as the checkout offers an action; a refresh updates the link's href, label and text in place, so a press in progress, an open menu and focus survive live updates, regrouping, renames and a same-name repository's added path detail. The current checkout is the status card, never a row, so it cannot be deleted from inside itself. Alternatives considered: actions inside the row (an `<a role="option">` cannot hold a button) and a second dialog per row (heavier than the dashboard's own flow).

## Risks / Trade-offs

- [e2e suites that drove the old dropdown, its group headers, Sign out and the per-repository fork controls break] → Update them to the dialog's rows and **+ New**; keep `#hub-control`, `#hub-toggle`, `#hub-menu`, `.hub-menu-item[data-workspace-id]` and `.hub-menu-state` as hooks so most selectors survive.
- [`aria-activedescendant` support varies on iOS VoiceOver] → Rows remain directly tappable and are named in full; touch users do not need the field focused.
- [A 320px phone may not fit the 1.5-cell button] → The name is cut in the middle.
- [Losing provenance on rows hides "External worktree"] → It stays on the dashboard.
- [Sign out is one step further from a workspace] → Hub dashboard and Settings are in the switcher's footer, and both offer it.
- [A listbox may own only options and groups, yet each row offers a More actions button] → The buttons live outside the listbox, in a layer laid over the rows' right ends, in row order, so Tab meets them as before and each carries its row's name; the combobox's arrow keys move only through the options. The layer is placed by measurement after every render and whenever the listbox's size changes; hovering a button does not tint its row.
- [Retry refresh can look like nothing happened while the path is still missing] → The row keeps its state and its tooltip says what to restore; the dashboard's inline retry behaves the same.

## Migration Plan

Mostly client-side; the server side is the proxy's two `<meta>` tags, the stopped-session page's Back record and `/api/hub/state` reporting a worktree's `branch` from HEAD only (see the proposal's Impact). Ships with the PR. The accordion's key starts empty, so a phone opens with Files expanded. Rollback is reverting the change.

## Open Questions

- The button's width on a 320px phone. The implementation cuts the name in the middle; a review on a real 320px device may tune the cell width.
