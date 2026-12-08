import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { controlMutationObservers } from "../../tests/mutation-observer-fake";
import { FRONT_SURFACE_CHANGE_EVENT, onFrontSurfaceChange, previewIsFrontSurface } from "./front-surface";

function page(mode: "desktop" | "touch") {
  const { document, window } = parseHTML(
    `<html data-ui-mode="${mode}" data-active-tab="preview"><body><div class="main-stack"><div id="terminal-panel" hidden data-display="docked"></div></div></body></html>`,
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

  test("on touch it is in front only while its tab is", () => {
    const { doc, html, terminal } = page("touch");
    expect(previewIsFrontSurface(doc)).toBe(true);
    for (const tab of ["files", "chat", "terminal"]) {
      html.setAttribute("data-active-tab", tab);
      expect(previewIsFrontSurface(doc)).toBe(false);
    }
    html.setAttribute("data-active-tab", "preview");
    // Touch shows one surface at a time: the terminal's desktop display mode says nothing.
    terminal.removeAttribute("hidden");
    terminal.setAttribute("data-display", "fullscreen");
    expect(previewIsFrontSurface(doc)).toBe(true);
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
});
