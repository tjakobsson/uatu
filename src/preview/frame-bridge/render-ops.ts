// The frame bridge's render operations (add-html-view-and-agent-render D7):
// what the hidden render frame does for an agent, one `render` command at a
// time, each answered with a `render-result`. See snapshot.ts, actions.ts
// and screenshot.ts for the operations themselves.

import { clickElement, fillElement, pressKey, scrollPage, type ActionContext } from "./actions";
import type { RenderCommand, RenderFrameResult } from "./protocol";
import { captureScreenshot } from "./screenshot";
import { buildSnapshot, createRefTable, STALE_REF_MESSAGE, type RefTable } from "./snapshot";

// How long `info` waits for the page's load event and its fonts.
const LOAD_WAIT_MS = 10_000;
const FONTS_WAIT_MS = 3_000;

const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, new Promise<void>(resolve => setTimeout(resolve, ms))]);

function loaded(win: Window): Promise<void> {
  if (win.document.readyState === "complete") return Promise.resolve();
  return new Promise(resolve => win.addEventListener("load", () => resolve(), { once: true }));
}

function pageInfo(win: Window): Record<string, unknown> {
  const root = win.document.documentElement;
  return {
    title: win.document.title,
    url: win.location.href,
    viewport: { width: win.innerWidth, height: win.innerHeight },
    page: {
      width: Math.max(root.scrollWidth, win.document.body?.scrollWidth ?? 0),
      height: Math.max(root.scrollHeight, win.document.body?.scrollHeight ?? 0),
    },
    scrollY: Math.round(win.scrollY),
  };
}

export type RenderOps = { run(command: RenderCommand): Promise<RenderFrameResult> };

export function createRenderOps(win: Window, refs: RefTable = createRefTable()): RenderOps {
  const context: ActionContext = { window: win, keyTarget: null };
  const resolve = (ref: string): Element => {
    const element = refs.lookup(ref);
    if (!element) throw new Error(STALE_REF_MESSAGE(ref));
    return element;
  };
  // One operation at a time, in arrival order.
  let queue: Promise<unknown> = Promise.resolve();

  const perform = async (command: RenderCommand): Promise<RenderFrameResult> => {
    switch (command.op) {
      case "info":
        await within(loaded(win), LOAD_WAIT_MS);
        await within(win.document.fonts?.ready ?? Promise.resolve(), FONTS_WAIT_MS);
        return { ok: true, data: pageInfo(win) };
      case "snapshot": {
        const snapshot = buildSnapshot(win.document.body ?? win.document.documentElement, refs);
        return { ok: true, data: { ...pageInfo(win), outline: snapshot.outline, truncated: snapshot.truncated } };
      }
      case "screenshot": {
        const element = command.args.mode === "element" ? resolve(command.args.ref!) : undefined;
        const shot = await captureScreenshot(win, command.args.mode, element);
        return { ok: true, data: { ...shot.data, title: win.document.title }, image: shot.image };
      }
      case "click": {
        const outcome = await clickElement(context, resolve(command.args.ref));
        return { ok: true, data: { summary: outcome.summary, ...(outcome.navigation ? { navigation: outcome.navigation } : {}) } };
      }
      case "fill":
        return { ok: true, data: { summary: (await fillElement(context, resolve(command.args.ref), command.args.text)).summary } };
      case "press":
        return { ok: true, data: { summary: (await pressKey(context, command.args.key)).summary } };
      case "scroll": {
        const outcome = command.args.ref !== undefined
          ? await scrollPage(context, { element: resolve(command.args.ref) })
          : await scrollPage(context, { dy: command.args.dy ?? 0 });
        return { ok: true, data: { summary: outcome.summary, ...pageInfo(win) } };
      }
    }
  };

  return {
    run(command) {
      const result = queue.then(() => perform(command)).catch((error: unknown): RenderFrameResult => ({
        ok: false,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) || "The render operation failed.",
      }));
      queue = result;
      return result;
    },
  };
}
