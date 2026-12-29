// The rendered-HTML frame's lifetime: its token URL, its frame bridge
// connection, the scroll position kept across file-edit reloads, the
// per-file "Allow external resources" / "Disable scripts" switches, the
// blocked-resources notice, the linked-page notice and "Open in new tab".
//
// mount.ts decides *whether* to show a page (its load guards discard stale
// reloads) and calls presentHtmlFrame; this module owns the one frame on
// screen. A reload of the page on screen (a file edit, a switch flipped)
// navigates that same frame, so the bridge connection and the scroll
// position survive it; any other document, or the preview showing something
// else, ends the frame and starts again at the top.
//
// The frame is cross-origin (opaque), so a refused (expired) token cannot be
// detected from here. Instead every frame gets a token known to be fresh: a
// payload's own `frameUrl` (always mode `w`) was minted by the request that
// fetched it and is used once, when the switches choose `w`; any other mount
// mints a new one. Tokens slide on use, so a frame shown at least once an
// hour stays valid.
//
// A change to a workspace file the page loaded (a stylesheet, script, image
// or fetch, as the bridge reports them per load) also reloads the page in
// place, scroll kept, while the frame's document is still the selection and
// shown rendered. The page reloaded is the one in the frame, which a link
// followed inside it may have changed from the opened file. A change to the
// shown file itself reloads through mount.ts.
//
// While a followed link shows another page, the header says which ("Showing
// <path> · Back", or "Showing a page outside the workspace · Back" once a
// link left the workspace; Back opens the opened file again in the same
// modes), and
// "Open in new tab" opens the page shown. A page reached by a link starts at
// its top: only a load this module started restores the kept scroll.
//
// Only the latest pending mint may navigate. An asset reload also belongs
// to the document that requested it, unlike Back or a switch change.

import { forwardFindKey } from "../find/shortcut";
import { appUrl } from "../shared/app-url";
import type { DocumentMeta } from "../shared/types";
import { onDocumentsChanged } from "../shell/document-changes";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { appState } from "../shell/state";
import { findDocumentById } from "../shell/storage";
import { connectFrameBridge, type BridgeElement, type BridgeSelection, type FrameBridgeConnection } from "./frame-bridge/host";
import {
  externalBlockedHost,
  htmlViewMode,
  readHtmlViewPrefs,
  writeHtmlViewPrefs,
  type HtmlViewPrefs,
} from "./html-view-prefs";

type HtmlFramePayload = { id: string; title: string; frameUrl?: string };

type HtmlFrame = {
  documentId: string;
  iframe: HTMLIFrameElement;
  bridge: FrameBridgeConnection;
  prefs: HtmlViewPrefs;
  // The page's last reported vertical scroll, restored after each reload.
  scrollY: number;
  // Hosts the loaded page was refused, for the blocked-resources notice.
  blockedHosts: Set<string>;
  // The workspace files the loaded page fetched (root-relative path → the
  // revision seen).
  resources: Map<string, string>;
  // The index replaces rows in place. Keep the load's original rows so
  // a delayed first report cannot mistake an intervening edit for a fetch.
  loadDocs: readonly DocumentMeta[];
  ownRevision: string;
  // The workspace path (in the document's root) of the page in the frame, as
  // its bridge reported with its resources: a link followed inside the page
  // may have left the opened file. Null until the page reports one.
  pagePath: string | null;
  // A followed link took the frame outside the workspace (its bridge
  // retired): no workspace file is shown until a page with the bridge loads.
  outside: boolean;
  // Whether the load in progress is one this module started (a reload or a
  // switch), whose kept scroll is restored; a followed link's is not.
  ownLoad: boolean;
  pendingMint: { reason: "asset" | "open" } | null;
};

function requireElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`uatu UI failed to initialize (preview/html-frame: ${selector})`);
  return element;
}

const previewElement = requireElement<HTMLElement>("#preview");
const externalToggle = requireElement<HTMLButtonElement>("#html-external-toggle");
const scriptsToggle = requireElement<HTMLButtonElement>("#html-scripts-toggle");
const openTabButton = requireElement<HTMLButtonElement>("#html-open-tab");
const modesChip = requireElement<HTMLElement>("#html-view-modes");
const blockedNotice = requireElement<HTMLElement>("#html-blocked-notice");
const blockedAllow = requireElement<HTMLButtonElement>("#html-blocked-allow");
const linkedNotice = requireElement<HTMLElement>("#html-linked-notice");
const linkedPath = requireElement<HTMLElement>("#html-linked-path");
const linkedBack = requireElement<HTMLButtonElement>("#html-linked-back");
const linkedOutside = requireElement<HTMLElement>("#html-linked-outside");

let current: HtmlFrame | null = null;
const consumedFrameUrls = new WeakSet<HtmlFramePayload>();

// The bridge of the rendered-HTML page on screen, or null when none is shown
// or the frame shows a page outside the workspace (its bridge retired).
// For features that talk to the page (selection quotes, the element picker).
export function currentHtmlFrameBridge(): FrameBridgeConnection | null {
  return current?.iframe.isConnected && !current.outside ? current.bridge : null;
}

// The rendered-HTML page on screen, for placing things over it.
export function currentHtmlFrameElement(): HTMLIFrameElement | null {
  return current?.iframe.isConnected ? current.iframe : null;
}

// The page in the frame on screen, which a link followed inside it may have
// changed from the opened file: its workspace path (in the opened file's
// root) and its document id when the index knows it. Null when no rendered
// HTML page is shown or it has not reported its path yet.
export function currentHtmlFramePage(): { path: string; documentId: string | null } | null {
  const frame = current;
  if (!frame?.iframe.isConnected || frame.pagePath === null) return null;
  return { path: frame.pagePath, documentId: linkedDocumentId(frame) };
}

// Whether a link followed inside the rendered-HTML page on screen took it
// outside the workspace: it shows no workspace file.
export function htmlFrameOutsideWorkspace(): boolean {
  return current?.iframe.isConnected === true && current.outside;
}

// Whether the frame shows a page other than the opened file.
function showsLinkedPage(frame: HtmlFrame): boolean {
  return frame.pagePath !== null && frame.pagePath !== findDocumentById(frame.documentId)?.relativePath;
}

const pageListeners = new Set<() => void>();

// Runs `listener` whenever the page in the frame may have changed (a link
// followed, Back, another document, the frame ended).
export function onHtmlFramePageChange(listener: () => void): () => void {
  pageListeners.add(listener);
  return () => pageListeners.delete(listener);
}

// What the page on screen reports, for the marking features (preview/marking).
// `onPageLoad` fires when the page in the frame was replaced: a (re)loaded
// page's bridge starts, or a page outside the workspace (with no bridge)
// took its place. It ends anything the previous page had on (a selection,
// the picker).
export type HtmlFrameListener = {
  onPageLoad?: () => void;
  onSelection?: (selection: BridgeSelection | null) => void;
  onScroll?: () => void;
  onMarks?: (elements: BridgeElement[], limited: boolean) => void;
  onPickCancel?: () => void;
};

const frameListeners = new Set<HtmlFrameListener>();

export function subscribeHtmlFrame(listener: HtmlFrameListener): () => void {
  frameListeners.add(listener);
  return () => frameListeners.delete(listener);
}

function notifyFrameListeners<K extends keyof HtmlFrameListener>(key: K, ...args: Parameters<NonNullable<HtmlFrameListener[K]>>): void {
  for (const listener of frameListeners) (listener[key] as ((...values: typeof args) => void) | undefined)?.(...args);
}

async function mintFrameUrl(documentId: string, prefs: HtmlViewPrefs): Promise<string | null> {
  try {
    const response = await fetch(appUrl("/api/html-view/tokens"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: documentId, mode: htmlViewMode(prefs) }),
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = await response.json() as { frameUrl?: unknown };
    return typeof body.frameUrl === "string" ? body.frameUrl : null;
  } catch {
    return null;
  }
}

// A fresh page URL for `payload` in the file's current modes, or null when
// none could be minted.
export async function htmlFrameUrl(payload: HtmlFramePayload): Promise<string | null> {
  const prefs = readHtmlViewPrefs(presentationLocalStorage(), payload.id);
  if (payload.frameUrl && htmlViewMode(prefs) === "w" && !consumedFrameUrls.has(payload)) {
    consumedFrameUrls.add(payload);
    return payload.frameUrl;
  }
  return mintFrameUrl(payload.id, prefs);
}

function frameDocs(frame: HtmlFrame): readonly DocumentMeta[] {
  const rootId = findDocumentById(frame.documentId)?.rootId;
  return appState.roots.find(root => root.id === rootId)?.docs ?? [];
}

function revisionOf(docs: readonly DocumentMeta[], relativePath: string): string {
  const doc = docs.find(candidate => candidate.relativePath === relativePath);
  return doc ? String(doc.revision ?? doc.mtimeMs) : "missing";
}

function ownRevisionOf(documentId: string): string {
  const doc = findDocumentById(documentId);
  return doc ? String(doc.revision ?? doc.mtimeMs) : "missing";
}

// Whether the frame's document is still selected and shown rendered.
function frameIsCurrent(frame: HtmlFrame): boolean {
  return current === frame && frame.iframe.isConnected && appState.previewMode.kind === "document"
    && appState.selectedId === frame.documentId && appState.viewMode === "rendered";
}

// Mints a page URL for `documentId` in the frame's modes, as an attempt to
// navigate the frame. Null when the attempt is no longer wanted: a later
// navigation or attempt started, the switches changed, or the frame ended;
// otherwise `frameUrl` is null when none could be minted.
async function mintForFrame(frame: HtmlFrame, documentId: string, reason: "asset" | "open"): Promise<{ frameUrl: string | null } | null> {
  if (reason === "asset" && frame.pendingMint?.reason === "open") return null;
  const attempt = { reason };
  frame.pendingMint = attempt;
  const prefs = frame.prefs;
  const frameUrl = await mintFrameUrl(documentId, prefs);
  if (attempt !== frame.pendingMint || frame.prefs !== prefs || current !== frame) return null;
  frame.pendingMint = null;
  return { frameUrl };
}

// Do not let a late asset URL bring back a document the reader left. Keep
// explicit requests (especially switching scripts off) across page changes.
function forgetPageAssets(frame: HtmlFrame): void {
  if (frame.pendingMint?.reason === "asset") frame.pendingMint = null;
  frame.resources.clear();
}

// The document a followed link reached, found by its path in the opened
// file's root, or null when the index does not know it.
function linkedDocumentId(frame: HtmlFrame): string | null {
  if (frame.pagePath === null) return null;
  const rootId = findDocumentById(frame.documentId)?.rootId;
  const root = appState.roots.find(candidate => candidate.id === rootId);
  return root?.docs.find(candidate => candidate.relativePath === frame.pagePath)?.id ?? null;
}

// The document of the page in the frame: the one a followed link reached,
// or else the opened file.
function pageDocumentId(frame: HtmlFrame): string {
  return linkedDocumentId(frame) ?? frame.documentId;
}

// Reloads the page on screen on a fresh token, scroll kept (onReady). The
// page is the one in the frame, which a followed link may have changed; the
// opened file must still be the selection.
async function reloadInPlace(frame: HtmlFrame): Promise<void> {
  const minted = await mintForFrame(frame, pageDocumentId(frame), "asset");
  // A frame load can precede ready or leave when the old page's unload was
  // lost. Its asset URL must not navigate while the bridge is between pages.
  if (!minted?.frameUrl || !frameIsCurrent(frame) || !frame.bridge.isBound()) return;
  navigate(frame, minted.frameUrl);
}

function reconcileResources(frame: HtmlFrame): void {
  if (frame.resources.size === 0 || !frameIsCurrent(frame)) return;
  // The shown file's own edit reloads through mount.ts.
  if (ownRevisionOf(frame.documentId) !== frame.ownRevision) return;
  const docs = frameDocs(frame);
  let changed = false;
  for (const [path, seen] of frame.resources) {
    const now = revisionOf(docs, path);
    if (now === seen) continue;
    frame.resources.set(path, now);
    changed = true;
  }
  if (changed) void reloadInPlace(frame);
}

onDocumentsChanged(() => {
  if (current) reconcileResources(current);
});

function navigate(frame: HtmlFrame, frameUrl: string): void {
  frame.pendingMint = null;
  frame.resources.clear();
  frame.loadDocs = frameDocs(frame).slice();
  frame.pagePath = null;
  frame.outside = false;
  frame.ownLoad = true;
  frame.blockedHosts.clear();
  // A channel that retired when a link left the workspace checks this load
  // again: one without the bridge leaves once more, rather than leaving the
  // frame counted inside the workspace on a dead channel.
  frame.bridge.expectLoad();
  // With srcdoc present the frame ignores src; set src first so removing
  // srcdoc loads the new page once.
  frame.iframe.src = frameUrl;
  frame.iframe.removeAttribute("srcdoc");
  syncControls();
}

// Ends the page in the frame and says why, when its reload in the modes the
// switches now show could not be opened: a page left running in the old
// modes would contradict them (scripts still running under "scripts off").
const STOPPED_PAGE = `<!doctype html><meta charset="utf-8"><body style="font:14px/1.4 system-ui,sans-serif;margin:24px;color:#555">`
  + `<p>The page could not be reloaded with the new settings. Select the file again to retry.</p>`;

function stopPage(frame: HtmlFrame): void {
  frame.pendingMint = null;
  frame.resources.clear();
  frame.pagePath = null;
  frame.outside = false;
  frame.blockedHosts.clear();
  frame.iframe.srcdoc = STOPPED_PAGE;
  syncControls();
}

function endFrame(): void {
  current?.bridge.dispose();
  current = null;
  syncControls();
}

// Tells the page listeners when the page in the frame changed since they
// were last told.
let notifiedPage = "";
function notifyPageChange(): void {
  const page = current ? `${current.documentId}\0${current.outside ? "\0outside" : current.pagePath ?? ""}` : "";
  if (page === notifiedPage) return;
  notifiedPage = page;
  for (const listener of pageListeners) listener();
}

// Shows `frameUrl` for `payload`. When the same document's page is already
// on screen it is navigated in place and `reused` is true; otherwise a new
// frame is returned for the caller to mount as the preview's only child.
export function presentHtmlFrame(payload: HtmlFramePayload, frameUrl: string): { iframe: HTMLIFrameElement; reused: boolean } {
  if (current && current.documentId === payload.id && current.iframe.parentElement === previewElement) {
    current.iframe.title = payload.title;
    current.prefs = readHtmlViewPrefs(presentationLocalStorage(), payload.id);
    // A URL minted before a switch flipped is in the old modes: open the
    // page in the modes the switches show instead.
    if (frameUrlMode(frameUrl) === htmlViewMode(current.prefs)) navigate(current, frameUrl);
    else void reloadOpenedFile(current);
    return { iframe: current.iframe, reused: true };
  }
  endFrame();
  const iframe = document.createElement("iframe");
  iframe.className = "uatu-html-frame";
  // Never add allow-same-origin: together with allow-scripts it would let the
  // page remove its own sandbox.
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.title = payload.title;
  const frame: HtmlFrame = {
    documentId: payload.id,
    iframe,
    prefs: readHtmlViewPrefs(presentationLocalStorage(), payload.id),
    scrollY: 0,
    blockedHosts: new Set(),
    resources: new Map(),
    loadDocs: [],
    ownRevision: ownRevisionOf(payload.id),
    pagePath: null,
    outside: false,
    ownLoad: false,
    pendingMint: null,
    bridge: connectFrameBridge(iframe, {
      onUnload: () => {
        forgetPageAssets(frame);
        // A followed link starts its own load. A host navigation already
        // took its baseline before assigning src.
        if (!frame.ownLoad) frame.loadDocs = frameDocs(frame).slice();
      },
      onReady: () => {
        if (current !== frame) return;
        // A restore or a lost unload can bring a new document directly here.
        forgetPageAssets(frame);
        frame.outside = false;
        frame.ownRevision = ownRevisionOf(frame.documentId);
        // A page a followed link opened starts at its top, with nothing of
        // its own blocked yet (its bridge reports violations after ready).
        if (!frame.ownLoad) {
          frame.scrollY = 0;
          frame.blockedHosts.clear();
        } else if (frame.scrollY > 0) frame.bridge.restoreScroll(frame.scrollY);
        frame.ownLoad = false;
        // The notices follow at once: no longer outside, nothing blocked.
        syncControls();
        notifyFrameListeners("onPageLoad");
      },
      onScroll: y => {
        if (current !== frame) return;
        frame.scrollY = y;
        notifyFrameListeners("onScroll");
      },
      onSelection: selection => {
        if (current === frame) notifyFrameListeners("onSelection", selection);
      },
      onMarks: (elements, limited) => {
        if (current === frame) notifyFrameListeners("onMarks", elements, limited);
      },
      onPickCancel: () => {
        if (current === frame) notifyFrameListeners("onPickCancel");
      },
      // The page's own scripts can forge this message, so it counts only
      // while the frame really has the keyboard: a page cannot pull focus
      // from the composer or terminal into the find bar.
      onFind: keys => {
        if (current === frame && document.hasFocus() && document.activeElement === frame.iframe) forwardFindKey(keys);
      },
      // Each report lists everything the current load fetched so far, so it
      // replaces the list (a page reached by a link has its own).
      onResources: (paths, page) => {
        if (current !== frame || frame.ownLoad) return;
        const pageChanged = frame.pagePath !== page;
        frame.pagePath = page;
        const opened = findDocumentById(frame.documentId);
        // A page reached by a link inside the frame is watched like its
        // assets; the opened file's own edits reload through mount.ts.
        const watched = page !== null && page !== opened?.relativePath ? [...paths, page] : paths;
        frame.resources = new Map(watched.map(path => [path, frame.resources.get(path) ?? revisionOf(frame.loadDocs, path)]));
        if (pageChanged) syncControls();
        reconcileResources(frame);
      },
      // A link followed inside the page left the workspace: the page it
      // linked from is no longer shown, and Back opens the opened file. (The
      // stopped page, this module's own srcdoc, has no bridge either.)
      onLeave: () => {
        if (current !== frame || frame.iframe.hasAttribute("srcdoc")) return;
        frame.outside = true;
        frame.pagePath = null;
        forgetPageAssets(frame);
        frame.blockedHosts.clear();
        syncControls();
        notifyFrameListeners("onPageLoad");
      },
      onCspViolation: violation => {
        if (current !== frame) return;
        const host = externalBlockedHost(violation, window.location.origin, frame.prefs);
        if (!host || frame.blockedHosts.has(host)) return;
        frame.blockedHosts.add(host);
        syncControls();
      },
    }),
  };
  current = frame;
  navigate(frame, frameUrl);
  return { iframe, reused: false };
}

// Anything else replacing the frame (another view, document or preview)
// ends it: its bridge stops listening and the controls hide.
// (A DOM without observers, such as a unit test's, has nothing to watch.)
const ObserverClass = document.defaultView?.MutationObserver;
if (ObserverClass) {
  new ObserverClass(() => {
    if (current && !current.iframe.isConnected) endFrame();
  }).observe(previewElement, { childList: true });
}

let htmlDocument = false;

/** Whether an HTML file is shown, in any view: its buttons keep their places. */
export function setHtmlDocument(shown: boolean): void {
  if (htmlDocument === shown) return;
  htmlDocument = shown;
  syncControls();
}

function syncControls(): void {
  const frame = current;
  // In place but unavailable in the file's other views, as the outline's button.
  for (const button of [externalToggle, scriptsToggle, openTabButton]) {
    button.hidden = !frame && !htmlDocument;
    button.disabled = !frame;
  }
  // A page outside the workspace has no page URL to open.
  if (frame?.outside) openTabButton.disabled = true;
  externalToggle.setAttribute("aria-pressed", String(frame?.prefs.external ?? false));
  scriptsToggle.setAttribute("aria-pressed", String(frame?.prefs.scriptsOff ?? false));
  externalToggle.title = frame?.prefs.external ? "External resources allowed (click to block)" : "Allow external resources";
  scriptsToggle.title = frame?.prefs.scriptsOff ? "Scripts disabled (click to enable)" : "Disable scripts";
  const modes = [
    frame?.prefs.external ? "external allowed" : null,
    frame?.prefs.scriptsOff ? "scripts off" : null,
  ].filter(Boolean);
  modesChip.textContent = modes.join(" · ");
  modesChip.hidden = modes.length === 0;
  const blocked = frame ? [...frame.blockedHosts] : [];
  blockedNotice.hidden = blocked.length === 0;
  blockedNotice.title = blocked.length ? `Blocked: ${blocked.join(", ")}` : "";
  const linked = frame && showsLinkedPage(frame) ? frame.pagePath : null;
  const outside = frame?.outside ?? false;
  linkedNotice.hidden = linked === null && !outside;
  linkedPath.textContent = linked ?? "";
  // Written only while shown, so the notice's text is the one it shows.
  linkedOutside.textContent = outside ? "a page outside the workspace" : "";
  notifyPageChange();
}

// Flips one switch for the page on screen, stores it for this file on this
// device, and reloads the page in the new mode (scroll kept).
async function changePrefs(change: Partial<HtmlViewPrefs>): Promise<void> {
  const frame = current;
  if (!frame) return;
  const prefs = { ...frame.prefs, ...change };
  writeHtmlViewPrefs(presentationLocalStorage(), frame.documentId, prefs);
  frame.prefs = prefs;
  syncControls();
  await reloadOpenedFile(frame);
}

// Opens the frame's file again in the modes the switches show, or stops the
// page when that cannot be opened. Yields to a newer explicit request.
async function reloadOpenedFile(frame: HtmlFrame): Promise<void> {
  const minted = await mintForFrame(frame, frame.documentId, "open");
  if (!minted) return;
  if (minted.frameUrl) navigate(frame, minted.frameUrl);
  else stopPage(frame);
}

// The view mode a page URL was minted in, or null when it is not one.
function frameUrlMode(frameUrl: string): string | null {
  return /\/html-view\/[^/?#]+\/(w|x|wn|xn)\//.exec(frameUrl)?.[1] ?? null;
}

externalToggle.addEventListener("click", () => {
  if (current) void changePrefs({ external: !current.prefs.external });
});
scriptsToggle.addEventListener("click", () => {
  if (current) void changePrefs({ scriptsOff: !current.prefs.scriptsOff });
});
blockedAllow.addEventListener("click", () => void changePrefs({ external: true }));
// Back from a page a followed link opened: the opened file again, at its
// top, in the modes the switches show.
linkedBack.addEventListener("click", () => {
  const frame = current;
  if (!frame) return;
  frame.scrollY = 0;
  void reloadOpenedFile(frame);
});

// Opens the page shown (the opened file, or the page a followed link
// reached) in a new tab, on a fresh token in the file's current modes,
// without an opener (the CSP sandbox keeps it opaque there).
openTabButton.addEventListener("click", async () => {
  const frame = current;
  if (!frame) return;
  const tab = reserveTab();
  const frameUrl = await mintFrameUrl(pageDocumentId(frame), frame.prefs);
  if (!frameUrl) {
    tab?.close();
    return;
  }
  const href = new URL(frameUrl, window.location.href).href;
  if (!tab) window.open(href, "_blank", "noopener,noreferrer");
  else if (!tab.closed) {
    // Followed as a link in the blank tab, so the page gets no referrer.
    const link = tab.document.createElement("a");
    link.href = href;
    link.referrerPolicy = "no-referrer";
    tab.document.body.append(link);
    link.click();
  }
});

// A blank tab opened while the click still counts as the user's: a popup
// blocker refuses one opened after a slow token request. Null where none can
// be had, and in the desktop app, which hands the URL of a new window to its
// own browser and so needs the real one.
function reserveTab(): Window | null {
  if (document.documentElement.classList.contains("uatu-desktop-host")) return null;
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  return tab;
}

syncControls();
