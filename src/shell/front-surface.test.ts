import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { FRONT_SURFACE_CHANGE_EVENT, onFrontSurfaceChange, previewIsFrontSurface } from "./front-surface";

function page(mode: "desktop" | "touch") {
  const { document, window } = parseHTML(
    `<html data-ui-mode="${mode}" data-active-tab="preview"><body><div class="main-stack"><div id="terminal-panel" hidden data-display="docked"></div></div></body></html>`,
  );
  (globalThis as any).MutationObserver ??= (window as any).MutationObserver;
  const doc = document as unknown as Document;
  const html = doc.documentElement;
  const terminal = doc.getElementById("terminal-panel")!;
  let visibility = "visible";
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => visibility });
  const hide = (hidden: boolean) => {
    visibility = hidden ? "hidden" : "visible";
    doc.dispatchEvent(new (window as any).Event("visibilitychange"));
  };
  return { doc, html, terminal, hide, window };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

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
    const { doc, html, terminal, hide } = page("desktop");
    const seen: boolean[] = [];
    const stop = onFrontSurfaceChange(() => seen.push(previewIsFrontSurface(doc)), doc);
    let events = 0;
    doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, () => { events += 1; });
    terminal.removeAttribute("hidden");
    terminal.setAttribute("data-display", "fullscreen");
    await settle();
    terminal.setAttribute("data-display", "docked");
    await settle();
    html.setAttribute("data-notification-chat", "");
    await settle();
    html.removeAttribute("data-notification-chat");
    await settle();
    // Not a change of what is in front.
    html.setAttribute("data-chat-panel", "open");
    await settle();
    hide(true);
    hide(false);
    html.setAttribute("data-ui-mode", "touch");
    html.setAttribute("data-active-tab", "files");
    await settle();
    expect(seen).toEqual([false, true, false, true, false, true, false]);
    expect(events).toBe(7);
    stop();
    html.setAttribute("data-active-tab", "preview");
    await settle();
    expect(seen).toHaveLength(7);
  });
});
