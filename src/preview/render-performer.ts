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
// Watch (render-watch.ts) shows a held frame by restyling it in place,
// never by moving it, so the page is not reloaded.

import { appUrl } from "../shared/app-url";
import { parseRenderRequestNotice, type RenderRequestNotice } from "../shared/live-protocol";
import { renderPagePath, renderWrapperUrl } from "../shared/render-wrapper-url";
import { isRenderViewport, type RenderViewport } from "../shared/render-viewport";
import { liveChannel } from "../shell/live";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { connectFrameBridge, type FrameBridgeConnection, type RenderFrameResult } from "./frame-bridge/host";
import { isRenderOp, parseRenderArgs, type RenderOp } from "./frame-bridge/protocol";
import { htmlViewMode, readHtmlViewPrefs, type HtmlViewPrefs } from "./html-view-prefs";
import type { HtmlViewMode } from "../server/html-view";

// How long a newly loaded page may take to start its bridge.
const LOAD_TIMEOUT_MS = 15_000;
// Request ids remembered to ignore a redelivery.
const SEEN_MAX = 256;
const HIDDEN_BEFORE_OPEN = "The Uatu tab was hidden before the render page opened; call render_open again.";
const HIDDEN_PAGE_LOST = "The render page was lost (its Uatu tab was hidden); call render_open again.";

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
};

type Outcome =
  | { data: Record<string, unknown>; image?: string; page: string | null }
  | { error: string; page: string | null };

export type RenderPerformer = {
  // Whether this tab holds the conversation's render page.
  holds(conversationId: string): boolean;
  // The held page's frame and viewport, for Watch.
  frameOf(conversationId: string): { iframe: HTMLIFrameElement; viewport: RenderViewport; path: string } | null;
  // Called whenever a page is opened, replaced, navigated or dropped.
  onChange(listener: () => void): () => void;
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
  // The latest open per conversation: an earlier one still minting yields,
  // with the reason it was superseded.
  const opening = new Map<string, { cancelled: string | null }>();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };

  const host = options.host ?? (() => {
    const element = document.createElement("div");
    element.id = "render-frames";
    element.className = "render-frames";
    element.setAttribute("aria-hidden", "true");
    document.body.append(element);
    return element;
  })();

  // Ends the conversation's page here, and any open of it still minting.
  const drop = (conversationId: string, reason = "A newer render_open replaced this one.") => {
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
      if (page.loads <= count && pages.get(page.conversationId) === page) return;
      clearTimeout(timer);
      page.loadWaiters.delete(wake);
      if (pages.get(page.conversationId) !== page) reject(new Error("The render page was closed."));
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
    }
    return result.data;
  };

  const switchesOf = (page: RenderPage) => page.prefs ? { externalResources: page.prefs.external, scriptsDisabled: page.prefs.scriptsOff } : null;

  const open = async (conversationId: string, claimId: string, args: OpenArgs): Promise<Outcome> => {
    drop(conversationId);
    const attempt = { cancelled: null as string | null };
    opening.set(conversationId, attempt);
    const prefs = args.kind === "html" ? readHtmlViewPrefs(presentationLocalStorage(), args.id) : null;
    const mode: HtmlViewMode = prefs ? htmlViewMode(prefs) : args.kind === "svg" ? "wn" : "xn";
    const frameUrl = await mintFrameUrl(args.id, mode);
    if (opening.get(conversationId) !== attempt) return { error: attempt.cancelled ?? "A newer render_open replaced this one.", page: null };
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
      bridge: connectFrameBridge(iframe, {
        onReady: () => {
          page.loads += 1;
          for (const wake of [...page.loadWaiters]) wake();
          // A page that navigated on its own: learn where it is now.
          if (page.loads > 1) void info(page).catch(() => undefined);
        },
      }),
    };
    pages.set(conversationId, page);
    host.append(iframe);
    iframe.src = url;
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
      };
    } catch (error) {
      // Only this open's page: a newer open's page stays.
      if (pages.get(conversationId) === page) drop(conversationId);
      return { error: error instanceof Error ? error.message : String(error), page: null };
    }
  };

  const operate = async (page: RenderPage, op: Exclude<RenderOp, "info">, args: Record<string, unknown>): Promise<Outcome> => {
    const parsed = parseRenderArgs(op, args);
    if (!parsed) return { error: `Invalid arguments for ${op}.`, page: page.path };
    const loadsBefore = page.loads;
    const result: RenderFrameResult = await page.bridge.render(op, parsed as never);
    if (pages.get(page.conversationId) !== page) return { error: "The render page was closed.", page: null };
    if (!result.ok) return { error: result.error, page: page.path };
    const navigation = result.data.navigation as { kind?: unknown } | undefined;
    if (navigation?.kind === "page") {
      try {
        await nextLoad(page, loadsBefore);
        const data = await info(page);
        return { data: { ...withoutTokenUrls(result.data), title: data.title, path: page.path, page: data.page }, page: page.path };
      } catch (error) {
        return { error: `The link was followed but the new page did not load: ${error instanceof Error ? error.message : String(error)}`, page: page.path };
      }
    }
    return { data: { ...withoutTokenUrls(result.data), path: page.path }, ...(result.image ? { image: result.image } : {}), page: page.path };
  };

  const report = async (notice: RenderRequestNotice, claimId: string, outcome: Outcome) => {
    const body = "error" in outcome
      ? { claimId, page: outcome.page, error: outcome.error }
      : { claimId, page: outcome.page, data: outcome.data, ...(outcome.image ? { image: { mimeType: "image/png", data: outcome.image.slice(outcome.image.indexOf(",") + 1) } } : {}) };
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
      drop(notice.conversationId);
      const args = parseOpenArgs(notice.args);
      const claimId = await claim(notice);
      if (claimId === null) {
        // Another tab won (its claim replaced this page in the session) or
        // nobody did: either way this tab no longer holds the page.
        if (previous !== undefined) release(notice.conversationId, previous);
        return;
      }
      // Hidden while the claim was in flight: answer it, never perform.
      if (document.hidden) return report(notice, claimId, { error: HIDDEN_BEFORE_OPEN, page: null });
      const outcome = args ? await open(notice.conversationId, claimId, args) : { error: "Invalid render_open arguments.", page: null };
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
      const notice = parseRenderRequestNotice(data);
      if (notice) void handle(notice);
    },
  });

  return {
    holds: conversationId => pages.has(conversationId),
    frameOf: conversationId => {
      const page = pages.get(conversationId);
      return page ? { iframe: page.iframe, viewport: page.viewport, path: page.path } : null;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
