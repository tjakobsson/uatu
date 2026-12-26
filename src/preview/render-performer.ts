// The browser's render performer (add-html-view-and-agent-render D7): how
// the user's open Uatu tab carries out an agent's render work.
//
// Every page subscribes to the workspace's `render` live topic, whichever
// conversation it shows. The Hub delivers a request only to the tabs of the
// user who prompted the conversation, and only visible pages hold the live
// stream, so a hidden tab never sees one. A tab that becomes hidden (or is
// left) drops the render pages it holds and releases them, so the session
// forgets them and the viewing indicator clears; it never claims while
// hidden, and a claim that resolves after it was hidden is answered with an
// error rather than performed. A request that opens a page (no claim id) is
// claimed by any tab, first claim wins; a request for an existing page
// carries the claim id of the tab holding it, and only that tab claims it.
//
// The winner keeps the conversation's render page in a hidden frame outside
// the layout: fixed, transparent, inert, aria-hidden, never focused, at the
// requested viewport. It stays in the viewport's box (transparent rather
// than off-screen) so the browser keeps running its rendering, which the
// screenshot capture waits on. The user's preview, scroll, selection and
// focus are never touched. HTML loads at its token URL in the mode the
// user's per-file switches choose on this device (no tool argument can
// loosen them); Markdown and AsciiDoc load through the render wrapper with
// external images allowed and page scripts off, as the preview shows them;
// SVG through the wrapper's inert <img>.
//
// The frame bridge binds its commands to one document load (host.ts): when
// the page's own script takes the frame outside the workspace, the page is
// marked as left, and that call and every later one on it fail and ask for a
// new render_open; nothing more is sent into the frame.
//
// An open notice supersedes any earlier open of the same conversation still
// claiming or minting in this tab: the earlier one reports that it was
// replaced (to its claim, when it won one) and never touches the newer page.
//
// A held page that navigates itself to another workspace file between calls
// reports its new path (`…/pages/<conversationId>/moved`), so the viewing
// indicator and the preview badge follow it without waiting for a call. Each
// report is numbered within the claim, so the session applies them in order,
// and every result carries the number reached when it was made, so a result
// that arrives after a later move never puts the older path back;
// a page that left reports `null`, and the session publishes no path for it
// again, whatever its later results say, until the next render_open.
//
// Watch (render-watch.ts) shows a held frame by restyling it in place,
// never by moving it, so the page is not reloaded.

import { appUrl } from "../shared/app-url";
import { parseRenderPageNotice, parseRenderRequestNotice, type RenderRequestNotice } from "../shared/live-protocol";
import { renderPagePath, renderWrapperUrl } from "../shared/render-wrapper-url";
import { isRenderViewport, type RenderViewport } from "../shared/render-viewport";
import { liveChannel } from "../shell/live";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { connectFrameBridge, RENDER_PAGE_LEFT, type FrameBridgeConnection, type RenderFrameResult } from "./frame-bridge/host";
import { isRenderOp, parseRenderArgs, type RenderOp } from "./frame-bridge/protocol";
import { htmlViewMode, readHtmlViewPrefs, type HtmlViewPrefs } from "./html-view-prefs";
import type { HtmlViewMode } from "../server/html-view";

// How long a newly loaded page may take to start its bridge.
const LOAD_TIMEOUT_MS = 15_000;
// Request ids remembered to ignore a redelivery.
const SEEN_MAX = 256;
const HIDDEN_BEFORE_OPEN = "The Uatu tab was hidden before the render page opened; call render_open again.";
const HIDDEN_PAGE_LOST = "The render page was lost (its Uatu tab was hidden); call render_open again.";
const REPLACED = "A newer render_open replaced this one.";

type RenderKind = "html" | "markdown" | "asciidoc" | "svg";

type OpenArgs = { path: string; id: string; kind: RenderKind; viewport: RenderViewport };

type RenderPage = {
  conversationId: string;
  claimId: string;
  iframe: HTMLIFrameElement;
  bridge: FrameBridgeConnection;
  path: string;
  kind: RenderKind;
  viewport: RenderViewport;
  prefs: HtmlViewPrefs | null;
  // Pages loaded so far (bridge ready messages), and who waits for the next.
  loads: number;
  loadWaiters: Set<() => void>;
  // The page's script took the frame outside the workspace.
  left: boolean;
  // Moves reported for this claim: each report carries the next number, so
  // the session applies them in this order however they arrive.
  moves: number;
};

// One render_open in this tab, from its notice to its page. A newer open of
// the same conversation cancels it, with the reason.
type OpenAttempt = { cancelled: string | null };

type Outcome =
  | { data: Record<string, unknown>; image?: string; page: string | null; seq?: number }
  | { error: string; page: string | null; seq?: number };

export type RenderPerformer = {
  // Whether this tab holds the conversation's render page, still in the
  // workspace.
  holds(conversationId: string): boolean;
  // The held page's frame and viewport, for Watch.
  frameOf(conversationId: string): { iframe: HTMLIFrameElement; viewport: RenderViewport; path: string } | null;
  // Called whenever a page is opened, replaced, navigated, left or dropped.
  onChange(listener: () => void): () => void;
  // Called for every render request that reaches this tab, claimed or not.
  onRequest(listener: () => void): () => void;
  // Called when the user's render pages changed (another tab's page opened,
  // moved or ended), and when the render subscription (re)attaches, which
  // may have missed such a change.
  onPagesChange(listener: () => void): () => void;
};

function parseOpenArgs(args: Record<string, unknown>): OpenArgs | null {
  const { path, id, kind, viewport } = args;
  if (typeof path !== "string" || !path || path.length > 4096) return null;
  if (typeof id !== "string" || !id || id.length > 4096) return null;
  if (kind !== "html" && kind !== "markdown" && kind !== "asciidoc" && kind !== "svg") return null;
  if (!isRenderViewport(viewport)) return null;
  return { path, id, kind, viewport: { width: viewport.width, height: viewport.height } };
}

async function postJson(url: string, body: unknown, init: { keepalive?: boolean } = {}): Promise<Response | null> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      ...init,
    });
  } catch {
    return null;
  }
}

async function mintFrameUrl(documentId: string, mode: HtmlViewMode): Promise<string | null> {
  const response = await postJson(appUrl("/api/html-view/tokens"), { id: documentId, mode });
  if (!response?.ok) return null;
  const body = await response.json().catch(() => null) as { frameUrl?: unknown } | null;
  return typeof body?.frameUrl === "string" ? body.frameUrl : null;
}

// The frame's answer as it leaves this tab: without the page's URL or a
// navigation's target, which carry the view's capability token. The page is
// named by its workspace path instead.
function withoutTokenUrls(data: Record<string, unknown>): Record<string, unknown> {
  const { url: _url, navigation: _navigation, ...rest } = data;
  return rest;
}

export function startRenderPerformer(options: { host?: HTMLElement } = {}): RenderPerformer {
  const pages = new Map<string, RenderPage>();
  // The latest open per conversation: an earlier one still claiming or
  // minting yields, with the reason it was superseded.
  const opening = new Map<string, OpenAttempt>();
  const listeners = new Set<() => void>();
  const requestListeners = new Set<() => void>();
  const pagesListeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };

  const host = options.host ?? (() => {
    const element = document.createElement("div");
    element.id = "render-frames";
    element.className = "render-frames";
    element.setAttribute("aria-hidden", "true");
    document.body.append(element);
    return element;
  })();

  // Ends the conversation's page here, and any open of it still claiming or
  // minting.
  const drop = (conversationId: string, reason = REPLACED) => {
    const attempt = opening.get(conversationId);
    if (attempt) {
      attempt.cancelled = reason;
      opening.delete(conversationId);
    }
    const page = pages.get(conversationId);
    if (!page) return;
    pages.delete(conversationId);
    page.bridge.dispose();
    page.iframe.remove();
    for (const wake of page.loadWaiters) wake();
    changed();
  };

  // Resolves once the page has loaded past `count` loads, or rejects.
  const nextLoad = (page: RenderPage, count: number): Promise<void> => new Promise((resolve, reject) => {
    if (page.loads > count) return resolve();
    const timer = setTimeout(() => { page.loadWaiters.delete(wake); reject(new Error("The page did not finish loading in time.")); }, LOAD_TIMEOUT_MS);
    const wake = () => {
      if (page.loads <= count && !page.left && pages.get(page.conversationId) === page) return;
      clearTimeout(timer);
      page.loadWaiters.delete(wake);
      if (pages.get(page.conversationId) !== page) reject(new Error("The render page was closed."));
      else if (page.left) reject(new Error(RENDER_PAGE_LEFT));
      else resolve();
    };
    page.loadWaiters.add(wake);
  });

  const info = async (page: RenderPage): Promise<Record<string, unknown>> => {
    const result = await page.bridge.render("info", {});
    if (!result.ok) throw new Error(result.error);
    const path = typeof result.data.url === "string" ? renderPagePath(result.data.url) : null;
    if (path && path !== page.path) {
      page.path = path;
      page.iframe.title = `Agent render page: ${path}`;
      changed();
      // The session learns the new path at once, not at the next call's
      // result, so the indicator and the preview badge follow a page that
      // navigated itself. The claim id keeps a replaced page's report out.
      if (pages.get(page.conversationId) === page) {
        void postJson(appUrl(`/api/render/pages/${encodeURIComponent(page.conversationId)}/moved`), { claimId: page.claimId, page: path, seq: ++page.moves });
      }
    }
    return result.data;
  };

  const switchesOf = (page: RenderPage) => page.prefs ? { externalResources: page.prefs.external, scriptsDisabled: page.prefs.scriptsOff } : null;

  // Starts an open of the conversation's page, superseding any earlier one.
  const beginOpen = (conversationId: string): OpenAttempt => {
    drop(conversationId);
    const attempt: OpenAttempt = { cancelled: null };
    opening.set(conversationId, attempt);
    return attempt;
  };

  const superseded = (conversationId: string, attempt: OpenAttempt): Outcome | null =>
    opening.get(conversationId) === attempt ? null : { error: attempt.cancelled ?? REPLACED, page: null };

  const open = async (conversationId: string, claimId: string, args: OpenArgs, attempt: OpenAttempt): Promise<Outcome> => {
    const prefs = args.kind === "html" ? readHtmlViewPrefs(presentationLocalStorage(), args.id) : null;
    const mode: HtmlViewMode = prefs ? htmlViewMode(prefs) : args.kind === "svg" ? "wn" : "xn";
    const frameUrl = await mintFrameUrl(args.id, mode);
    const replaced = superseded(conversationId, attempt);
    if (replaced) return replaced;
    opening.delete(conversationId);
    const url = frameUrl && (args.kind === "html" ? frameUrl : renderWrapperUrl(frameUrl));
    if (!url) return { error: `${args.path} could not be opened for rendering (it is missing, ignored or outside the workspace).`, page: null };
    const iframe = document.createElement("iframe");
    iframe.className = "uatu-render-frame";
    // Never allow-same-origin: with allow-scripts it would lift the sandbox.
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("tabindex", "-1");
    iframe.inert = true;
    iframe.title = `Agent render page: ${args.path}`;
    iframe.dataset.conversationId = conversationId;
    iframe.style.width = `${args.viewport.width}px`;
    iframe.style.height = `${args.viewport.height}px`;
    const page: RenderPage = {
      conversationId,
      claimId,
      iframe,
      path: args.path,
      kind: args.kind,
      viewport: args.viewport,
      prefs,
      loads: 0,
      loadWaiters: new Set(),
      left: false,
      moves: 0,
      bridge: connectFrameBridge(iframe, {
        onLeave: () => {
          page.left = true;
          // Outside the workspace no file is shown: the indicator and the
          // preview badge end now, not at the next call.
          if (pages.get(page.conversationId) === page) {
            void postJson(appUrl(`/api/render/pages/${encodeURIComponent(page.conversationId)}/moved`), { claimId: page.claimId, page: null, seq: ++page.moves });
          }
          for (const wake of [...page.loadWaiters]) wake();
          // Watch closes: the page no longer shows the file it names.
          changed();
        },
        onReady: () => {
          // A left page is sent nothing more, whatever claims to be ready.
          if (page.left) return;
          page.loads += 1;
          for (const wake of [...page.loadWaiters]) wake();
          // A page that navigated on its own: learn where it is now.
          if (page.loads > 1) void info(page).catch(() => undefined);
        },
      }),
    };
    pages.set(conversationId, page);
    // The src first: inserted without one, the frame would load an initial
    // about:blank, a load the bridge connection has no use for.
    iframe.src = url;
    host.append(iframe);
    changed();
    try {
      await nextLoad(page, 0);
      const data = await info(page);
      return {
        data: {
          title: data.title,
          path: page.path,
          kind: page.kind,
          viewport: data.viewport,
          page: data.page,
          switches: switchesOf(page),
        },
        page: page.path,
        seq: page.moves,
      };
    } catch (error) {
      // Only this open's page: a newer open's page stays.
      if (pages.get(conversationId) === page) drop(conversationId);
      return { error: error instanceof Error ? error.message : String(error), page: null };
    }
  };

  const operate = async (page: RenderPage, op: Exclude<RenderOp, "info">, args: Record<string, unknown>): Promise<Outcome> => {
    const parsed = parseRenderArgs(op, args);
    if (!parsed) return { error: `Invalid arguments for ${op}.`, page: page.path, seq: page.moves };
    if (page.left) return { error: RENDER_PAGE_LEFT, page: page.path, seq: page.moves };
    const loadsBefore = page.loads;
    const result: RenderFrameResult = await page.bridge.render(op, parsed as never);
    if (pages.get(page.conversationId) !== page) return { error: "The render page was closed.", page: null };
    if (!result.ok) return { error: result.error, page: page.path, seq: page.moves };
    const navigation = result.data.navigation as { kind?: unknown } | undefined;
    if (navigation?.kind === "page") {
      try {
        await nextLoad(page, loadsBefore);
        const data = await info(page);
        return { data: { ...withoutTokenUrls(result.data), title: data.title, path: page.path, page: data.page }, page: page.path, seq: page.moves };
      } catch (error) {
        return { error: `The link was followed but the new page did not load: ${error instanceof Error ? error.message : String(error)}`, page: page.path, seq: page.moves };
      }
    }
    return { data: { ...withoutTokenUrls(result.data), path: page.path }, ...(result.image ? { image: result.image } : {}), page: page.path, seq: page.moves };
  };

  const report = async (notice: RenderRequestNotice, claimId: string, outcome: Outcome) => {
    // `seq`: the moves reported when the outcome was made, so the session
    // never lets this result's path replace a move it reported later.
    const seq = outcome.seq ?? 0;
    const body = "error" in outcome
      ? { claimId, page: outcome.page, seq, error: outcome.error }
      : { claimId, page: outcome.page, seq, data: outcome.data, ...(outcome.image ? { image: { mimeType: "image/png", data: outcome.image.slice(outcome.image.indexOf(",") + 1) } } : {}) };
    // The claim id rides outside the body too: a body the session refuses
    // unread (over its size bound) still names the claim it answers.
    await postJson(appUrl(`/api/render/${encodeURIComponent(notice.requestId)}/result?claimId=${encodeURIComponent(claimId)}`), body);
  };

  // Tells the session this tab no longer holds the conversation's page, so
  // it forgets the page and the viewing indicator clears. Best effort: a
  // lost release leaves the page to the next call's claim timeout.
  const release = (conversationId: string, claimId: string) => {
    void postJson(appUrl(`/api/render/pages/${encodeURIComponent(conversationId)}/release`), { claimId }, { keepalive: true });
  };

  const claim = async (notice: RenderRequestNotice): Promise<string | null> => {
    const response = await postJson(appUrl(`/api/render/${encodeURIComponent(notice.requestId)}/claim`), notice.claimId ? { claimId: notice.claimId } : {});
    if (!response?.ok) return null;
    const body = await response.json().catch(() => null) as { claimId?: unknown } | null;
    return typeof body?.claimId === "string" ? body.claimId : null;
  };

  // A request still unclaimed when the stream reconnects is delivered again;
  // each is handled once.
  const seen = new Set<string>();
  const handle = async (notice: RenderRequestNotice) => {
    if (seen.has(notice.requestId)) return;
    seen.add(notice.requestId);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value!);
    // A hidden tab performs nothing; a tab that shows again may still take
    // a redelivery of a request it skipped.
    if (document.hidden) { seen.delete(notice.requestId); return; }
    if (notice.claimId === undefined) {
      // Opening a page replaces the conversation's page wherever it is.
      if (notice.op !== "open") return;
      const previous = pages.get(notice.conversationId)?.claimId;
      // Marked before the claim: a newer open notice arriving while this
      // claim is in flight supersedes it.
      const attempt = beginOpen(notice.conversationId);
      const args = parseOpenArgs(notice.args);
      const claimId = await claim(notice);
      if (claimId === null) {
        if (opening.get(notice.conversationId) === attempt) opening.delete(notice.conversationId);
        // Another tab won (its claim replaced this page in the session) or
        // nobody did: either way this tab no longer holds the page.
        if (previous !== undefined) release(notice.conversationId, previous);
        return;
      }
      // Superseded, or hidden, while the claim was in flight: answer it,
      // never perform (and never touch the newer open's page).
      const replaced = superseded(notice.conversationId, attempt);
      if (replaced) return report(notice, claimId, replaced);
      if (document.hidden) {
        opening.delete(notice.conversationId);
        return report(notice, claimId, { error: HIDDEN_BEFORE_OPEN, page: null });
      }
      const outcome = args ? await open(notice.conversationId, claimId, args, attempt) : { error: "Invalid render_open arguments.", page: null };
      if (!args && opening.get(notice.conversationId) === attempt) opening.delete(notice.conversationId);
      await report(notice, claimId, outcome);
      return;
    }
    const page = pages.get(notice.conversationId);
    if (!page || page.claimId !== notice.claimId) return;
    if (!isRenderOp(notice.op) || notice.op === "info") return;
    const claimId = await claim(notice);
    if (claimId === null) return;
    if (document.hidden || pages.get(notice.conversationId) !== page) return report(notice, claimId, { error: HIDDEN_PAGE_LOST, page: null });
    await report(notice, claimId, await operate(page, notice.op, notice.args));
  };

  // A hidden or departing tab gives up its render pages and pending opens,
  // and releases each page it held, so the session forgets it and the
  // viewing indicator clears at once; a later call says there is no page
  // rather than reaching one the user cannot see. A pending open reports
  // its own failure (with a null page) when its mint returns.
  const retireAll = () => {
    for (const conversationId of new Set([...pages.keys(), ...opening.keys()])) {
      const held = pages.get(conversationId)?.claimId;
      drop(conversationId, HIDDEN_BEFORE_OPEN);
      if (held !== undefined) release(conversationId, held);
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") retireAll();
  });
  window.addEventListener("pagehide", retireAll);

  liveChannel().subscribe({ topic: "render" }, {
    data: data => {
      if (parseRenderPageNotice(data)) {
        for (const listener of pagesListeners) listener();
        return;
      }
      const notice = parseRenderRequestNotice(data);
      if (!notice) return;
      for (const listener of requestListeners) listener();
      void handle(notice);
    },
    // Attached again: a page change may have gone by meanwhile.
    ready: () => { for (const listener of pagesListeners) listener(); },
  });

  return {
    // A left page is not offered or watched: it shows no workspace file.
    holds: conversationId => pages.get(conversationId)?.left === false,
    frameOf: conversationId => {
      const page = pages.get(conversationId);
      return page && !page.left ? { iframe: page.iframe, viewport: page.viewport, path: page.path } : null;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onRequest(listener) {
      requestListeners.add(listener);
      return () => { requestListeners.delete(listener); };
    },
    onPagesChange(listener) {
      pagesListeners.add(listener);
      return () => { pagesListeners.delete(listener); };
    },
  };
}
