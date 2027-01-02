// What the screen's edges ask of touch mode, on the page: measures the
// viewport and the device's insets, asks shell/screen-edges.ts, and writes
// the answer to <html>, where styles.css reads it.
//
//   data-tab-bar="bottom" | "rail-right" | "rail-left"   where the tab bar goes
//   --corner-top                 what a bare rounded corner adds to --usable-top
//   data-bare-corner             a corner with that allowance: sheets keep off the bottom edge
//   data-status-corner="right"   the surfaces use the band beside the status cluster
//   --surface-top                where the surfaces start then
//   --status-corner-width        the room their headers keep free on the right
//   --status-corner-height       how far below the surfaces' top that room reaches
//
// The pre-paint script in index.html stamps data-tab-bar first, restating
// tabBarPlacement (shell/boot-stamp.test.ts keeps the two in step).

import { screenViewport } from "../shared/visual-viewport";
import { screenEdges, type ScreenEdges } from "./screen-edges";
import type { SplitInsets } from "./split-layout";

let probe: HTMLElement | null = null;
let current: ScreenEdges = { tabBar: "bottom", cornerTop: 0, statusCorner: null };
let written = "";

/** The edges as last written. The bottom bar and no allowance before `initScreenEdges`. */
export function currentScreenEdges(): ScreenEdges {
  return current;
}

/** Whether the page is an installed app, whose edges are the screen's. */
export function installedApp(win: Window = window): boolean {
  if ((win.navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  return typeof win.matchMedia === "function" && win.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches;
}

function deviceInsets(): SplitInsets {
  if (!probe) return { top: 0, right: 0, bottom: 0, left: 0 };
  const style = getComputedStyle(probe);
  const px = (value: string) => Number.parseFloat(value) || 0;
  return { top: px(style.paddingTop), right: px(style.paddingRight), bottom: px(style.paddingBottom), left: px(style.paddingLeft) };
}

/**
 * Measure and write. Cheap when nothing changed: one style read and a string
 * compare. Callers that lay out from the answer (shell/split.ts, the tab
 * bar's bottom inset) call this first, so they never read a stale stamp
 * whatever order the window's `resize` listeners run in.
 */
export function syncScreenEdges(): ScreenEdges {
  if (!probe) return current;
  const root = document.documentElement;
  // The display's shape with no keyboard up: a window the platform shortened
  // for its keyboard is still the same display with the same corners.
  const screen = screenViewport();
  const edges = screenEdges({
    viewport: { width: screen.layoutWidth, height: screen.restLayoutHeight },
    insets: deviceInsets(),
    restScale: Number.parseFloat(root.style.getPropertyValue("--rest-scale")) || 1,
    installed: installedApp(),
  });
  const key = JSON.stringify(edges);
  current = edges;
  if (key === written) return edges;
  written = key;
  const property = (name: string, value: number | null) => {
    if (value === null) root.style.removeProperty(name);
    else root.style.setProperty(name, `${value}px`);
  };
  root.setAttribute("data-tab-bar", edges.tabBar);
  property("--corner-top", edges.cornerTop > 0 ? edges.cornerTop : null);
  root.toggleAttribute("data-bare-corner", edges.cornerTop > 0);
  const corner = edges.statusCorner;
  if (corner) root.setAttribute("data-status-corner", "right");
  else root.removeAttribute("data-status-corner");
  property("--surface-top", corner ? corner.surfaceTop : null);
  property("--status-corner-width", corner ? corner.width : null);
  property("--status-corner-height", corner ? Math.max(0, Math.round((corner.height - corner.surfaceTop) * 100) / 100) : null);
  return edges;
}

/** Wires the stamp. Call before `initSplit`. Returns a teardown for tests. */
export function initScreenEdges(): () => void {
  // The same element the desktop shell resolves the device's insets with.
  probe = document.createElement("div");
  probe.className = "desktop-safe-area-probe";
  probe.setAttribute("aria-hidden", "true");
  document.body.append(probe);
  const cleanups: (() => void)[] = [];
  const listen = (target: EventTarget | null | undefined, type: string) => {
    if (!target) return;
    const listener = () => { syncScreenEdges(); };
    target.addEventListener(type, listener);
    cleanups.push(() => target.removeEventListener(type, listener));
  };
  listen(window, "resize");
  listen(window, "orientationchange");
  listen(window, "load");
  listen(window, "pageshow");
  listen(window.visualViewport, "resize");
  // An installed app stays one for the page's life. Touch mode's styles read
  // this to scroll the body and not the window.
  document.documentElement.toggleAttribute("data-installed", installedApp());
  syncScreenEdges();
  return () => {
    for (const cleanup of cleanups) cleanup();
    document.documentElement.removeAttribute("data-installed");
    probe?.remove();
    probe = null;
    current = { tabBar: "bottom", cornerTop: 0, statusCorner: null };
    written = "";
  };
}
