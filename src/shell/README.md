# src/shell/

The app-wide chrome and the appState singleton.

## Modules

- `attention-notice.ts` — the in-page "needs your answer" notice for other workspaces.
- `boot.ts` — boot.
- `checkout-model.ts` — pure Hub checkout classification, naming, ordering, grouping, row rules, the badge's count and activity folding, and which checkout answers for a repository's pull requests.
- `connection.ts` — the connection chip.
- `desktop-viewport.ts` — desktop visible rectangle and device safe areas.
- `document-changes.ts` — Notifies views of changes to the document index.
- `events.ts` — document-state handling.
- `follow-rules.ts` — follow rules.
- `follow.ts` — the follow-mode capability.
- `freshness.ts` — client/server build-identity handshake.
- `front-surface.ts` — whether the Preview is the surface in front, and its change event.
- `history.ts` — history.
- `hub-nav.ts` — the Hub's part of the workspace switcher: workspace list, live activity, and session reconciliation.
- `hub-return.ts` — remembers this page's location for the Hub pages' Back.
- `live-channel.ts` — with `live.ts`, the page's one brokered live stream and its lifecycle recovery.
- `live.ts` — the lifecycle recovery for the live stream.
- `narrow-layout-offer.ts` — offers touch layout to a desktop window narrowed over a preview.
- `personal-live.ts` — One shared subscription to the personal topic per page.
- `pull-request-checkout.ts` — creates a pull request's worktree through the Hub's worktree family.
- `pull-request-path.ts` — a pull request preview's URL, a leaf outside the shell's import cycle.
- `pwa.ts` — adds the manifest and icon links and unregisters Uatu's legacy service workers.
- `screen-edges-stamp.ts` — writes the screen-edge answers to `<html>`.
- `screen-edges.ts` — the pure rule for what the screen's edges ask of touch mode: where the tab bar goes, the top allowance under a bare rounded corner, the status cluster's corner.
- `scroll-clamp.ts` — puts back a window the platform left scrolled past its document.
- `split-layout.ts` — holds the split view's pure rules.
- `split.ts` — touch mode's split view: Preview beside the active tab on a roomy viewport, with its control, divider and reading-position carry.
- `state.ts` — the appState singleton.
- `storage.ts` — storage.
- `switcher-checkouts.ts` — the Checkouts DOM view: a listbox of rows and repository groups only, each row's More actions button in a layer beside it, its menu, and `+ New`.
- `switcher-model.ts` — the workspace switcher's own pure rules.
- `switcher.ts` — the workspace switcher: the tab bar's fifth button, the desktop chip, one dialog saying where you work and what you view, its Pull requests (in a Hub, under each repository's group, another repository's read through its running checkout) and the view-or-check-out choice.
- `tab-bar.ts` — touch mode's Files/Preview/Chat/Terminal tabs: a bar along the bottom, or a rail inside a wide side inset.
- `ui-mode.ts` — per-device touch/desktop mode on `<html>`.
- `url.ts` — URL.
- `view-intent.ts` — View in another repository's one-shot record, which brings that page's touch Preview tab forward.
- `worktree-dialog.ts` — the one client worktree dialog and its menus, embedded in both the switcher's + New and row actions and the Hub dashboard.
- `worktree-live.ts` — the dialog's `worktrees` live-invalidation subscription.
