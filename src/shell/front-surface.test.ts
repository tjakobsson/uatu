import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { controlMutationObservers } from "../../tests/mutation-observer-fake";
import { FRONT_SURFACE_CHANGE_EVENT, onFrontSurfaceChange, previewIsFrontSurface } from "./front-surface";

function page(mode: "desktop" | "touch") {
  const { document, window } = parseHTML(
    `<html data-ui-mode="${mode}" data-active-tab="preview"><body><div class="main-stack"><div id="preview"></div><div id="terminal-panel" hidden data-display="docked"></div></div><dialog class="media-viewer"></dialog><dialog id="worktrees"></dialog><div id="terminal-confirm" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="terminal-confirm-title" hidden><div class="modal-card" role="document"><h2 id="terminal-confirm-title">Close terminal?</h2></div></div></body></html>`,
  );
  // Observers on this window deliver at once on `flush` (see the fixture).
  const observers = controlMutationObservers(window);
  const doc = document as unknown as Document;
  const html = doc.documentElement;
  const terminal = doc.getElementById("terminal-panel")!;
  let visibility = "visible";
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => visibility });
  const hide = (hidden: boolean) => {
    visibility = hidden ? "hidden" : "visible";
    doc.dispatchEvent(new (window as any).Event("visibilitychange"));
  };
  return { doc, html, terminal, hide, window, flush: observers.flush };
}

describe("the Preview as the surface in front", () => {
  test("on desktop it is in front unless the fullscreen terminal or the notification chat covers it, or the page is hidden", () => {
    const { doc, html, terminal, hide } = page("desktop");
    expect(previewIsFrontSurface(doc)).toBe(true);
    // The terminal keeps its fullscreen preference while hidden: no cover.
    terminal.setAttribute("data-display", "fullscreen");
    expect(previewIsFrontSurface(doc)).toBe(true);
    terminal.removeAttribute("hidden");
    expect(previewIsFrontSurface(doc)).toBe(false);
    terminal.setAttribute("data-display", "docked");
    expect(previewIsFrontSurface(doc)).toBe(true);
    // The chat panel beside it leaves it in front; the notification overlay does not.
    html.setAttribute("data-chat-panel", "open");
    expect(previewIsFrontSurface(doc)).toBe(true);
    html.setAttribute("data-notification-chat", "");
    expect(previewIsFrontSurface(doc)).toBe(false);
    html.removeAttribute("data-notification-chat");
    hide(true);
    expect(previewIsFrontSurface(doc)).toBe(false);
  });

  test("another modal dialog open over it, or the Preview made inert, puts it behind; the media viewer's own does not count", () => {
    const { doc } = page("desktop");
    const worktrees = doc.getElementById("worktrees")!;
    // A dialog shown modally: the `:modal` it matches, as the browser says.
    const modal = (dialog: Element, on: boolean) => {
      if (on) dialog.setAttribute("open", "");
      else dialog.removeAttribute("open");
      Object.defineProperty(dialog, "matches", { configurable: true, value: (selector: string) => on && selector === ":modal" });
    };
    modal(worktrees, true);
    expect(previewIsFrontSurface(doc)).toBe(false);
    modal(worktrees, false);
    expect(previewIsFrontSurface(doc)).toBe(true);
    // A dialog open but not modal (show()) leaves the page usable.
    worktrees.setAttribute("open", "");
    expect(previewIsFrontSurface(doc)).toBe(true);
    worktrees.removeAttribute("open");
    // The media viewer is what a deferred open would show: not a cover.
    modal(doc.querySelector("dialog.media-viewer")!, true);
    expect(previewIsFrontSurface(doc)).toBe(true);
    // Inert, the Preview takes no input: it is not in front.
    doc.getElementById("preview")!.setAttribute("inert", "");
    expect(previewIsFrontSurface(doc)).toBe(false);
  });

  test("a rendered aria-modal dialog that is no <dialog> (the terminal's close confirmation) puts it behind, and showing or hiding it is announced", async () => {
    const { doc } = page("desktop");
    const confirm = doc.getElementById("terminal-confirm")!;
    expect(previewIsFrontSurface(doc)).toBe(true);
    const seen: boolean[] = [];
    const stop = onFrontSurfaceChange(() => seen.push(previewIsFrontSurface(doc)), doc);
    const announced = () => new Promise<void>(resolve => doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, () => resolve(), { once: true }));
    let change = announced();
    confirm.removeAttribute("hidden");
    await change;
    expect(previewIsFrontSurface(doc)).toBe(false);
    change = announced();
    confirm.setAttribute("hidden", "");
    await change;
    // Hidden by its style instead (a class or an inline display): not rendered.
    confirm.removeAttribute("hidden");
    await announced();
    // The browser's own reading of whether it is rendered.
    Object.defineProperty(confirm, "checkVisibility", { configurable: true, value: () => confirm.style.display !== "none" });
    change = announced();
    confirm.style.display = "none";
    await change;
    expect(seen).toEqual([false, true, false, true]);
    stop();
  });

  test("on touch it is in front only while its tab is", () => {
    const { doc, html, terminal } = page("touch");
    expect(previewIsFrontSurface(doc)).toBe(true);
    for (const tab of ["files", "chat", "terminal"]) {
      html.setAttribute("data-active-tab", tab);
      expect(previewIsFrontSurface(doc)).toBe(false);
    }
    // In a split Preview is in a pane beside the active tab, whichever it is.
    for (const split of ["side", "stacked"]) {
      html.setAttribute("data-split", split);
      expect(previewIsFrontSurface(doc)).toBe(true);
    }
    // A split that shows one surface for now, as while typing, has Preview hidden.
    html.setAttribute("data-split", "off");
    expect(previewIsFrontSurface(doc)).toBe(false);
    html.removeAttribute("data-split");
    html.setAttribute("data-active-tab", "preview");
    // Touch shows one surface at a time: the terminal's desktop display mode says nothing.
    terminal.removeAttribute("hidden");
    terminal.setAttribute("data-display", "fullscreen");
    expect(previewIsFrontSurface(doc)).toBe(true);
  });

  test("a modal dialog taken out of the page while open uncovers it, and that is announced", async () => {
    const { doc } = page("desktop");
    // Open over the page from the start.
    const dialog = doc.getElementById("worktrees")!;
    dialog.setAttribute("open", "");
    const seen: boolean[] = [];
    const stop = onFrontSurfaceChange(() => seen.push(previewIsFrontSurface(doc)), doc);
    expect(previewIsFrontSurface(doc)).toBe(false);
    // Removed with no `close` and no attribute change: only the page changed.
    const change = new Promise<void>(resolve => doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, () => resolve(), { once: true }));
    dialog.remove();
    await change;
    expect(seen).toEqual([true]);
    stop();
  });

  test("every transition that covers or uncovers it is announced once, and nothing else is", async () => {
    const { doc, html, terminal, hide, flush } = page("desktop");
    const seen: boolean[] = [];
    const stop = onFrontSurfaceChange(() => seen.push(previewIsFrontSurface(doc)), doc);
    // The next announcement, for a transition expected to make one.
    const announced = () => new Promise<void>(resolve => doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, () => resolve(), { once: true }));
    let change = announced();
    terminal.removeAttribute("hidden");
    terminal.setAttribute("data-display", "fullscreen");
    await change;
    expect(seen).toEqual([false]);
    change = announced();
    terminal.setAttribute("data-display", "docked");
    await change;
    change = announced();
    html.setAttribute("data-notification-chat", "");
    await change;
    change = announced();
    html.removeAttribute("data-notification-chat");
    await change;
    expect(seen).toEqual([false, true, false, true]);
    // Not a change of what is in front: settled at once, nothing announced.
    html.setAttribute("data-chat-panel", "open");
    flush();
    expect(seen).toHaveLength(4);
    // Visibility is announced as it changes.
    hide(true);
    hide(false);
    expect(seen).toEqual([false, true, false, true, false, true]);
    change = announced();
    html.setAttribute("data-ui-mode", "touch");
    html.setAttribute("data-active-tab", "files");
    await change;
    expect(seen).toEqual([false, true, false, true, false, true, false]);
    stop();
    html.setAttribute("data-active-tab", "preview");
    flush();
    expect(seen).toHaveLength(7);
  });

  test("disconnects its observers and visibility listener when the last subscriber leaves, and reattaches on the next", async () => {
    const { doc, html, window } = page("desktop");
    const liveObservers = new Set<MutationObserver>();
    const proto = (doc.defaultView ?? window).MutationObserver.prototype;
    const origObserve = proto.observe;
    const origDisconnect = proto.disconnect;
    proto.observe = function (this: MutationObserver, ...args: Parameters<MutationObserver["observe"]>) {
      liveObservers.add(this);
      return origObserve.apply(this, args);
    };
    proto.disconnect = function (this: MutationObserver) {
      liveObservers.delete(this);
      return origDisconnect.call(this);
    };
    let visibilityListeners = 0;
    const addListener = doc.addEventListener.bind(doc);
    const removeListener = doc.removeEventListener.bind(doc);
    (doc as any).addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === "visibilitychange") visibilityListeners += 1;
      return addListener(type, listener, options);
    };
    (doc as any).removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === "visibilitychange") visibilityListeners -= 1;
      return removeListener(type, listener, options);
    };
    try {
      const firstSeen: boolean[] = [];
      const secondSeen: boolean[] = [];
      const stopFirst = onFrontSurfaceChange(() => firstSeen.push(previewIsFrontSurface(doc)), doc);
      expect(liveObservers.size).toBe(3);
      expect(visibilityListeners).toBe(1);
      const stopSecond = onFrontSurfaceChange(() => secondSeen.push(previewIsFrontSurface(doc)), doc);
      expect(visibilityListeners).toBe(1);
      // Idempotent unsubscribe on the first subscriber keeps the watch alive for the second.
      stopFirst();
      stopFirst();
      expect(liveObservers.size).toBe(3);
      expect(visibilityListeners).toBe(1);
      // Last subscriber leaving tears down every observer and the visibility listener.
      stopSecond();
      expect(liveObservers.size).toBe(0);
      expect(visibilityListeners).toBe(0);

      // A later subscriber reattaches cleanly and receives changes from the current state.
      const thirdSeen: boolean[] = [];
      const stopThird = onFrontSurfaceChange(() => thirdSeen.push(previewIsFrontSurface(doc)), doc);
      expect(liveObservers.size).toBe(3);
      expect(visibilityListeners).toBe(1);
      const announced = new Promise<void>(resolve => doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, () => resolve(), { once: true }));
      html.setAttribute("data-notification-chat", "");
      await announced;
      expect(thirdSeen).toEqual([false]);
      stopThird();
      expect(liveObservers.size).toBe(0);
      expect(visibilityListeners).toBe(0);
    } finally {
      Object.assign(proto, { observe: origObserve, disconnect: origDisconnect });
    }
  });
});
