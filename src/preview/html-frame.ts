// The rendered-HTML frame's lifetime: its token URL, its frame bridge
// connection, the scroll position kept across file-edit reloads, the
// per-file "Allow external resources" / "Disable scripts" switches, the
// blocked-resources notice and "Open in new tab".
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
// shown rendered. A change to the shown file itself reloads through mount.ts.

import { appUrl } from "../shared/app-url";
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
  // revision seen), and the shown file's own revision at its load.
  resources: Map<string, string>;
  ownRevision: string;
  // Bumped by each in-place reload, so an older one's mint yields.
  reloads: number;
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

let current: HtmlFrame | null = null;
const consumedFrameUrls = new WeakSet<HtmlFramePayload>();

// The bridge of the rendered-HTML page on screen, or null when none is shown.
// For features that talk to the page (selection quotes, the element picker).
export function currentHtmlFrameBridge(): FrameBridgeConnection | null {
  return current?.iframe.isConnected ? current.bridge : null;
}

// The rendered-HTML page on screen, for placing things over it.
export function currentHtmlFrameElement(): HTMLIFrameElement | null {
  return current?.iframe.isConnected ? current.iframe : null;
}

// What the page on screen reports, for the marking features (preview/marking).
// `onPageLoad` fires when a (re)loaded page's bridge starts, which also ends
// anything the previous page had on (a selection, the picker).
export type HtmlFrameListener = {
  onPageLoad?: () => void;
  onSelection?: (selection: BridgeSelection | null) => void;
  onScroll?: () => void;
  onPick?: (element: BridgeElement, confirm: boolean) => void;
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

// A document's revision as the index knows it, or "missing".
function revisionOf(rootId: string | undefined, relativePath: string): string {
  if (rootId === undefined) return "missing";
  const root = appState.roots.find(candidate => candidate.id === rootId);
  const doc = root?.docs.find(candidate => candidate.relativePath === relativePath);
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

// Reloads the page on screen on a fresh token, scroll kept (onReady).
async function reloadInPlace(frame: HtmlFrame): Promise<void> {
  const reload = ++frame.reloads;
  const frameUrl = await mintFrameUrl(frame.documentId, frame.prefs);
  if (!frameUrl || reload !== frame.reloads || !frameIsCurrent(frame)) return;
  navigate(frame, frameUrl);
}

onDocumentsChanged(() => {
  const frame = current;
  if (!frame || frame.resources.size === 0 || !frameIsCurrent(frame)) return;
  // The shown file's own edit reloads through mount.ts.
  if (ownRevisionOf(frame.documentId) !== frame.ownRevision) return;
  const rootId = findDocumentById(frame.documentId)?.rootId;
  let changed = false;
  for (const [path, seen] of frame.resources) {
    const now = revisionOf(rootId, path);
    if (now === seen) continue;
    frame.resources.set(path, now);
    changed = true;
  }
  if (changed) void reloadInPlace(frame);
});

function navigate(frame: HtmlFrame, frameUrl: string): void {
  frame.blockedHosts.clear();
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
  frame.blockedHosts.clear();
  frame.iframe.srcdoc = STOPPED_PAGE;
  syncControls();
}

function endFrame(): void {
  current?.bridge.dispose();
  current = null;
  syncControls();
}

// Shows `frameUrl` for `payload`. When the same document's page is already
// on screen it is navigated in place and `reused` is true; otherwise a new
// frame is returned for the caller to mount as the preview's only child.
export function presentHtmlFrame(payload: HtmlFramePayload, frameUrl: string): { iframe: HTMLIFrameElement; reused: boolean } {
  if (current && current.documentId === payload.id && current.iframe.parentElement === previewElement) {
    current.iframe.title = payload.title;
    current.prefs = readHtmlViewPrefs(presentationLocalStorage(), payload.id);
    navigate(current, frameUrl);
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
    ownRevision: ownRevisionOf(payload.id),
    reloads: 0,
    bridge: connectFrameBridge(iframe, {
      onReady: () => {
        if (current !== frame) return;
        frame.ownRevision = ownRevisionOf(frame.documentId);
        if (frame.scrollY > 0) frame.bridge.restoreScroll(frame.scrollY);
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
      onPick: (element, confirm) => {
        if (current === frame) notifyFrameListeners("onPick", element, confirm);
      },
      onPickCancel: () => {
        if (current === frame) notifyFrameListeners("onPickCancel");
      },
      // Each report lists everything the current load fetched so far, so it
      // replaces the list (a page reached by a link has its own).
      onResources: paths => {
        if (current !== frame) return;
        const rootId = findDocumentById(frame.documentId)?.rootId;
        frame.resources = new Map(paths.map(path => [path, frame.resources.get(path) ?? revisionOf(rootId, path)]));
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

function syncControls(): void {
  const frame = current;
  for (const button of [externalToggle, scriptsToggle, openTabButton]) button.hidden = !frame;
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
  const frameUrl = await mintFrameUrl(frame.documentId, prefs);
  // Discard if the frame ended or another flip overtook this one.
  if (current !== frame || frame.prefs !== prefs) return;
  if (frameUrl) navigate(frame, frameUrl);
  else stopPage(frame);
}

externalToggle.addEventListener("click", () => {
  if (current) void changePrefs({ external: !current.prefs.external });
});
scriptsToggle.addEventListener("click", () => {
  if (current) void changePrefs({ scriptsOff: !current.prefs.scriptsOff });
});
blockedAllow.addEventListener("click", () => void changePrefs({ external: true }));

// Opens the same sandboxed page in a new tab, on a fresh token in the file's
// current modes, without an opener (the CSP sandbox keeps it opaque there).
openTabButton.addEventListener("click", async () => {
  const frame = current;
  if (!frame) return;
  const frameUrl = await mintFrameUrl(frame.documentId, frame.prefs);
  if (!frameUrl) return;
  window.open(new URL(frameUrl, window.location.href).href, "_blank", "noopener,noreferrer");
});

syncControls();
