// View-mode (Rendered / Source / Diff) toggle wiring. Owns the chooser's
// visibility, persistence, and the click handlers that fire `applyViewMode`.
// Extracted from `app.ts` so the preview/ feature folder owns the entire
// view-mode flow alongside layout and mount.

import { writePreviewWrapPreference, type ViewMode } from "../shared/types";
import { appState, safeLocalStorage } from "../shell/state";
import { persistPersonalWorkspaceState } from "../shell/personal-state";
import { applySourceWrap } from "./code-block";
import { applyDiffForActiveDocument } from "./diff";
import { hideFileFactsStrip } from "./file-facts-strip";
import { prewarmDiffView } from "./diff-view";
import { mountLayoutToolbar } from "./layout";
import { applyDocumentPayload, documentViewCache, loadDocument } from "./mount";
import { refreshOutline } from "./outline";
import { activePreviewViewHost } from "./view-host";

const viewControlElementMaybe = document.querySelector<HTMLDivElement>("#view-control");
const viewRenderedButtonMaybe = document.querySelector<HTMLButtonElement>("#view-rendered");
const viewSourceButtonMaybe = document.querySelector<HTMLButtonElement>("#view-source");
const viewDiffButtonMaybe = document.querySelector<HTMLButtonElement>("#view-diff");
const wrapControlElementMaybe = document.querySelector<HTMLDivElement>("#wrap-control");
const wrapToggleButtonMaybe = document.querySelector<HTMLButtonElement>("#wrap-toggle");
const previewElementMaybe = document.querySelector<HTMLElement>("#preview");
const viewMenuButtonMaybe = document.querySelector<HTMLButtonElement>("#view-menu-button");

if (
  !viewControlElementMaybe
  || !viewRenderedButtonMaybe
  || !viewSourceButtonMaybe
  || !viewDiffButtonMaybe
  || !wrapControlElementMaybe
  || !wrapToggleButtonMaybe
  || !previewElementMaybe
  || !viewMenuButtonMaybe
) {
  throw new Error("uatu UI failed to initialize (preview/view-mode)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies.
const viewControlElement: HTMLDivElement = viewControlElementMaybe;
const viewRenderedButton: HTMLButtonElement = viewRenderedButtonMaybe;
const viewSourceButton: HTMLButtonElement = viewSourceButtonMaybe;
const viewDiffButton: HTMLButtonElement = viewDiffButtonMaybe;
const wrapControlElement: HTMLDivElement = wrapControlElementMaybe;
const wrapToggleButton: HTMLButtonElement = wrapToggleButtonMaybe;
const previewElement: HTMLElement = previewElementMaybe;
const viewMenuButton: HTMLButtonElement = viewMenuButtonMaybe;

// Views for which the Wrap toggle is meaningful and wired. Diff honors wrap
// via @pierre/diffs' `overflow` option; Source honors it via the per-line
// gutter's `is-wrapped` CSS (the §3 spike selected the homegrown path).
// Rendered (markdown/asciidoc body) has nothing to wrap and is excluded.
const WRAP_SUPPORTING_VIEWS: ReadonlySet<ViewMode> = new Set<ViewMode>(["source", "diff"]);

// Minimal payload shape consumed by the chooser. The chooser only reads
// `kind`; importing the full `RenderedDocument` type from mount.ts would
// create a circular type dep, so we use the structural subset here.
type ViewChooserPayload = { kind: "markdown" | "asciidoc" | "html" | "text" } | null;

// Per-document set of allowed ViewModes used by the view chooser. Markdown,
// AsciiDoc and HTML support all three (Rendered, Source, Diff); plain text /
// source files have no distinct rendered representation, so the chooser
// only offers Source and Diff. Non-document previews return an empty set
// and the chooser is hidden entirely.
function availableViewModes(payload: ViewChooserPayload): Set<ViewMode> {
  if (!payload) return new Set();
  if (payload.kind === "markdown" || payload.kind === "asciidoc" || payload.kind === "html") {
    return new Set<ViewMode>(["rendered", "source", "diff"]);
  }
  if (payload.kind === "text") {
    return new Set<ViewMode>(["source", "diff"]);
  }
  return new Set();
}

// First viewMode the chooser should fall back to when the persisted preference
// is not in the set available for the active document's kind. Mirrors the
// existing "first available segment" rule (Rendered for markdown/asciidoc/
// html, Source for text). Returns null when no segments are available.
export function firstAvailableViewMode(payload: ViewChooserPayload): ViewMode | null {
  if (!payload) return null;
  if (payload.kind === "markdown" || payload.kind === "asciidoc" || payload.kind === "html") return "rendered";
  if (payload.kind === "text") return "source";
  return null;
}

const VIEW_LABELS: Record<ViewMode, string> = { rendered: "Rendered", source: "Source", diff: "Diff" };

// 16x16 GitHub Octicons (eye, code, diff), the same family as the action bar.
const VIEW_ICON_PATHS: Record<ViewMode, string> = {
  rendered:
    "M8 2c1.981 0 3.671.992 4.933 2.078 1.27 1.091 2.187 2.345 2.637 3.023a1.62 1.62 0 0 1 0 1.798c-.45.678-1.367 1.932-2.637 3.023C11.67 13.008 9.981 14 8 14c-1.981 0-3.671-.992-4.933-2.078C1.797 10.83.88 9.576.43 8.898a1.62 1.62 0 0 1 0-1.798c.45-.677 1.367-1.931 2.637-3.022C4.33 2.992 6.019 2 8 2ZM1.679 7.932a.12.12 0 0 0 0 .136c.411.622 1.241 1.75 2.366 2.717C5.176 11.758 6.527 12.5 8 12.5c1.473 0 2.825-.742 3.955-1.715 1.124-.967 1.954-2.096 2.366-2.717a.12.12 0 0 0 0-.136c-.412-.621-1.242-1.75-2.366-2.717C10.824 4.242 9.473 3.5 8 3.5c-1.473 0-2.825.742-3.955 1.715-1.124.967-1.954 2.096-2.366 2.717ZM8 10a2 2 0 1 1-.001-3.999A2 2 0 0 1 8 10Z",
  source:
    "m11.28 3.22 4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734L13.94 8l-3.72-3.72a.749.749 0 0 1 .326-1.275.749.749 0 0 1 .734.215Zm-6.56 0a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L2.06 8l3.72 3.72a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L.47 8.53a.75.75 0 0 1 0-1.06Z",
  diff:
    "M8.75 1.75V5H12a.75.75 0 0 1 0 1.5H8.75v3.25a.75.75 0 0 1-1.5 0V6.5H4A.75.75 0 0 1 4 5h3.25V1.75a.75.75 0 0 1 1.5 0ZM4 13h8a.75.75 0 0 1 0 1.5H4A.75.75 0 0 1 4 13Z",
};

function viewIcon(mode: ViewMode): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", VIEW_ICON_PATHS[mode]);
  svg.append(path);
  return svg;
}

// The one derivation of what the chooser offers, shared by the segmented
// control and the narrow-width menu: the views the document allows, in
// segment order, and the one in effect. Null when no chooser is shown.
type ViewChooserState = { modes: ViewMode[]; active: ViewMode };
let chooser: ViewChooserState | null = null;

function chooserState(payload: ViewChooserPayload, diff = true): ViewChooserState | null {
  const available = availableViewModes(payload);
  if (!diff) available.delete("diff");
  if (available.size === 0) return null;
  // If the persisted preference isn't valid for this kind, fall back to
  // the first available segment without writing back to localStorage —
  // the user's choice should re-engage as soon as they navigate to a
  // document that supports it.
  const active = available.has(appState.viewMode)
    ? appState.viewMode
    : firstAvailableViewMode(payload) ?? appState.viewMode;
  return { modes: (["rendered", "source", "diff"] as const).filter(mode => available.has(mode)), active };
}

// Narrow layout (width-only, like the header's 640px rule in styles.css, or
// a touch split's phone-width Preview pane, `data-split-preview="narrow"`):
// the segmented control and Wrap button give way to one icon button in the
// header's corner that opens this menu. CSS decides when the button shows;
// the checks here only close an open menu when Preview widens.
const NARROW_QUERY = "(max-width: 640px)";
const narrowPreview = (): boolean =>
  matchMedia(NARROW_QUERY).matches || document.documentElement.getAttribute("data-split-preview") === "narrow";
let viewMenu: HTMLDivElement | null = null;
let viewMenuAbort: AbortController | null = null;
let wrapApplies = false;

// A press outside the open menu closes it. Listened for on the window in the
// capture phase from boot, so it comes before the element picker's own
// window listener, which keeps presses in the picking area from everything
// after it.
function closeViewMenuOnOutsidePress(event: Event): void {
  const target = event.target as Node;
  if (viewMenu && !viewMenu.contains(target) && !viewMenuButton.contains(target)) closeViewMenu();
}

function closeViewMenu(restoreFocus = false): void {
  viewMenuAbort?.abort();
  viewMenuAbort = null;
  viewMenu?.remove();
  viewMenu = null;
  viewMenuButton.setAttribute("aria-expanded", "false");
  if (restoreFocus) viewMenuButton.focus();
}

function menuItem(role: string, label: string, checked: boolean, run: () => void): HTMLButtonElement {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "view-menu__item";
  item.setAttribute("role", role);
  item.setAttribute("aria-checked", String(checked));
  item.tabIndex = -1;
  const mark = document.createElement("span");
  mark.className = "view-menu__check";
  mark.setAttribute("aria-hidden", "true");
  mark.textContent = checked ? "\u2713" : "";
  const text = document.createElement("span");
  text.textContent = label;
  item.append(mark, text);
  item.addEventListener("click", () => {
    closeViewMenu(true);
    run();
  });
  return item;
}

function fillViewMenu(menu: HTMLDivElement): void {
  if (!chooser) return;
  const { modes, active } = chooser;
  const items = modes.map(mode =>
    menuItem("menuitemradio", VIEW_LABELS[mode], mode === active, () => applyViewMode(mode)));
  if (wrapApplies) {
    items.push(menuItem("menuitemcheckbox", "Wrap long lines", appState.wrap, () => applyWrap(!appState.wrap)));
    items[items.length - 1]!.classList.add("view-menu__item--separated");
  }
  menu.replaceChildren(...items);
}

function openViewMenu(): void {
  if (!chooser || viewMenu) return;
  const menu = document.createElement("div");
  menu.className = "view-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "View");
  viewMenu = menu;
  fillViewMenu(menu);
  document.body.append(menu);
  viewMenuButton.setAttribute("aria-expanded", "true");
  const rect = viewMenuButton.getBoundingClientRect();
  menu.style.top = `${Math.round(rect.bottom + 4)}px`;
  menu.style.right = `${Math.round(Math.max(8, window.innerWidth - rect.right))}px`;

  const items = () => [...menu.querySelectorAll<HTMLButtonElement>(".view-menu__item")];
  (items().find(item => item.getAttribute("aria-checked") === "true" && item.getAttribute("role") === "menuitemradio")
    ?? items()[0])?.focus();

  const abort = new AbortController();
  viewMenuAbort = abort;
  menu.addEventListener("keydown", event => {
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeViewMenu(true);
    } else if (event.key === "Tab") {
      event.preventDefault();
      closeViewMenu(true);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const count = list.length;
      const next = event.key === "Home" ? 0
        : event.key === "End" ? count - 1
        : event.key === "ArrowUp" ? (index < 0 ? count - 1 : (index - 1 + count) % count)
        : (index < 0 ? 0 : (index + 1) % count);
      list[next]?.focus();
    }
  }, { signal: abort.signal });
  window.addEventListener("pagehide", () => closeViewMenu(), { signal: abort.signal });
  // On touch WebKit a tap in the frame can deliver only a click to this
  // document, with focus on the preview pane rather than the iframe.
  window.addEventListener("click", closeViewMenuOnOutsidePress, { capture: true, signal: abort.signal });
  // Other browsers leave the whole gesture inside the frame but blur this
  // window when focus moves there.
  window.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (viewMenu === menu && document.activeElement instanceof HTMLIFrameElement) closeViewMenu();
    });
  }, { signal: abort.signal });
}

// Mirror the chooser state onto the menu button (icon and name show the
// current view) and onto an open menu. Called from the same sync points as
// the segmented control, so both always agree.
function syncViewMenu(wrapShown: boolean): void {
  wrapApplies = wrapShown;
  // PR files move the controls out of the header into their own compact row.
  viewMenuButton.hidden = !chooser || !!viewControlElement.closest(".pr-file-bar");
  if (!chooser || viewMenuButton.hidden) {
    closeViewMenu();
    return;
  }
  viewMenuButton.setAttribute("aria-label", `View: ${VIEW_LABELS[chooser.active]}`);
  viewMenuButton.replaceChildren(viewIcon(chooser.active));
  if (viewMenu) refillViewMenu(viewMenu);
}

// Refills an open menu (a reload of the shown file syncs it) and puts the
// focus back on the item it was on: the refill replaces the items, and the
// menu's keys only work while one of them has the focus.
function refillViewMenu(menu: HTMLDivElement): void {
  const focused = document.activeElement instanceof HTMLElement && menu.contains(document.activeElement)
    ? document.activeElement.textContent
    : null;
  fillViewMenu(menu);
  if (focused === null) return;
  const items = [...menu.querySelectorAll<HTMLButtonElement>(".view-menu__item")];
  (items.find(item => item.textContent === focused) ?? items[0])?.focus();
}

// Reflect the current view-mode preference and the active document's actual
// rendering on the Source / Rendered toggle. The toggle is hidden whenever
// the active document does not have a separate rendered representation
// (text / source / code files), whenever the preview is not in document mode,
// and whenever the layout is split (both representations are already visible).
// `diff: false` leaves Diff out for a file that has no diff (a pull
// request's unchanged file).
export function syncViewToggle(payload: ViewChooserPayload, options: { diff?: boolean } = {}): void {
  const state = chooserState(payload, options.diff);
  chooser = state;
  // The view chooser stays visible whenever the document has at least one
  // view to choose. In split layout Source and Rendered are both already
  // visible — clicking them in that state only updates the persisted
  // preference for when the user returns to single — but the Diff segment
  // is the third option and MUST be reachable from split. Hiding the
  // whole cluster to suppress a redundant Source / Rendered click would
  // also bury Diff, which is worse than the redundancy.
  viewControlElement.hidden = !state;
  if (!state) {
    syncWrapToggle(null);
    return;
  }

  // Show/hide each segment based on the active document's kind.
  const segments: Array<{ button: HTMLButtonElement; value: ViewMode }> = [
    { button: viewRenderedButton, value: "rendered" },
    { button: viewSourceButton, value: "source" },
    { button: viewDiffButton, value: "diff" },
  ];
  for (const { button, value } of segments) {
    const active = state.active === value;
    button.hidden = !state.modes.includes(value);
    button.setAttribute("aria-checked", String(active));
    button.classList.toggle("is-active", active);
  }

  syncWrapToggle(state.active);
}

// Reflect the global wrap preference on the Wrap toggle, and show it only
// when the effective view actually honors wrapping. `effectiveMode` is null
// when there is no view chooser on screen (non-document preview or a
// document with no available views), in which case the toggle is hidden.
export function syncWrapToggle(effectiveMode: ViewMode | null): void {
  const show = effectiveMode !== null && WRAP_SUPPORTING_VIEWS.has(effectiveMode);
  wrapControlElement.hidden = !show;
  if (show) {
    wrapToggleButton.setAttribute("aria-pressed", String(appState.wrap));
  }
  syncViewMenu(show);
}

// Hide the Source/Rendered toggle for non-document previews (commit,
// empty). Also clear any split-layout classes so the
// preview body resets to a normal flow container for the upcoming
// non-document content, and tear down the inline layout toolbar.
export function hideViewToggle(): void {
  chooser = null;
  viewControlElement.hidden = true;
  syncWrapToggle(null);
  // Non-document previews have no file behind them — no facts, no signal.
  hideFileFactsStrip();
  previewElement.classList.remove("is-split", "is-split-h", "is-split-v");
  previewElement.removeAttribute("data-auto-stack");
  mountLayoutToolbar(false);
  // Non-document previews (commit, empty, binary, image) have no
  // outline and no source to copy — hide the action bar and tear down scroll-spy.
  refreshOutline(null);
}

export function applyViewMode(next: ViewMode): void {
  if (appState.viewMode === next) {
    return;
  }
  appState.viewMode = next;
  persistPersonalWorkspaceState({ previewMode: next });
  // The pull request file view uses the same chooser and preference.
  const host = activePreviewViewHost();
  if (host) {
    host.rerender();
    return;
  }
  // Re-render the active document in the new view. Prefer the cached
  // payload when both representations are already in memory — this is what
  // makes Source ↔ Rendered toggling feel instantaneous and avoids a flash
  // of empty preview during the round-trip. Fall back to a network fetch
  // when the new view hasn't been loaded yet.
  if (appState.previewMode.kind !== "document" || !appState.selectedId) {
    return;
  }
  if (next === "diff") {
    void applyDiffForActiveDocument(appState.selectedId);
    return;
  }
  const cached = documentViewCache.get(appState.selectedId)?.[next];
  if (cached) {
    void applyDocumentPayload(cached);
    return;
  }
  void loadDocument(appState.selectedId);
}

// Toggle the global wrap preference and re-apply it to the active view in
// place. Mirrors `applyDiffStyle`: persist immediately, then re-render the
// current representation from cache — no network round-trip, no full reload.
export function applyWrap(next: boolean): void {
  if (appState.wrap === next) {
    return;
  }
  appState.wrap = next;
  writePreviewWrapPreference(safeLocalStorage(), next);
  wrapToggleButton.setAttribute("aria-pressed", String(next));
  if (viewMenu) fillViewMenu(viewMenu);

  const host = activePreviewViewHost();
  if (host) {
    host.wrapChanged();
    return;
  }
  if (appState.previewMode.kind !== "document" || !appState.selectedId) {
    return;
  }
  if (appState.viewMode === "diff") {
    // Diff re-renders from the cached payload (no refetch when present) so
    // Pierre picks up the new `overflow` option.
    void applyDiffForActiveDocument(appState.selectedId);
    return;
  }
  // Otherwise (Source single/split — and harmlessly Rendered, where it's a
  // no-op since no `pre.uatu-source-pre` is in the DOM): wrap is pure CSS on
  // the per-line gutter, so just flip the class on any already-rendered
  // source block(s). No re-render; covers the Source pane of a split layout.
  applySourceWrap(previewElement, next);
}

// Tiny adapter that uses the existing source-view language map (highlight.js
// names) for the Diff view language hint. Pierre infers the language from
// the patch filename on its own; this hint is a fallback for ambiguous cases.
export function extensionToLanguage(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot).toLowerCase();
  switch (ext) {
    case ".ts": case ".mts": case ".cts": return "typescript";
    case ".tsx": return "tsx";
    case ".js": case ".mjs": case ".cjs": return "javascript";
    case ".jsx": return "jsx";
    case ".json": return "json";
    case ".yml": case ".yaml": return "yaml";
    case ".md": case ".markdown": return "markdown";
    case ".adoc": case ".asciidoc": return "asciidoc";
    case ".py": return "python";
    case ".go": return "go";
    case ".rs": return "rust";
    case ".sh": case ".bash": case ".zsh": return "shell";
    case ".css": return "css";
    case ".html": case ".htm": return "html";
    default: return null;
  }
}

// Boot-time wiring for the chooser's click handlers. Called once by app.ts.
export function initViewModeControls(): void {
  viewRenderedButton.addEventListener("click", () => applyViewMode("rendered"));
  viewSourceButton.addEventListener("click", () => applyViewMode("source"));
  viewDiffButton.addEventListener("click", () => applyViewMode("diff"));
  wrapToggleButton.addEventListener("click", () => applyWrap(!appState.wrap));
  viewMenuButton.addEventListener("click", () => (viewMenu ? closeViewMenu() : openViewMenu()));
  window.addEventListener("pointerdown", closeViewMenuOnOutsidePress, { capture: true });
  if (typeof matchMedia === "function") {
    const closeWhenWide = () => { if (viewMenu && !narrowPreview()) closeViewMenu(); };
    matchMedia(NARROW_QUERY).addEventListener("change", closeWhenWide);
    new MutationObserver(closeWhenWide).observe(document.documentElement, { attributes: true, attributeFilter: ["data-split-preview"] });
  }
  // Hover/focus on the Diff segment is a free head start on the Pierre +
  // Shiki load — by the time the click lands, most (often all) of the
  // first-open cost has already been paid off the critical path.
  viewDiffButton.addEventListener("mouseenter", () => void prewarmDiffView());
  viewDiffButton.addEventListener("focus", () => void prewarmDiffView());
}

// Idle-time prewarm, called by app.ts after the initial state load. Gated
// on a git-backed workspace: sessions where the Diff view can never render
// Pierre output (uatu on a plain directory) skip the download entirely.
// `requestIdleCallback` is absent in some engines; a generous timeout
// fallback keeps the behavior without blocking anything.
export function scheduleDiffPrewarmWhenIdle(): void {
  if (!appState.repositories.some(repository => repository.status === "available")) {
    return;
  }
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
  if (typeof idle === "function") {
    idle(() => void prewarmDiffView(), { timeout: 10_000 });
  } else {
    setTimeout(() => void prewarmDiffView(), 3_000);
  }
}
