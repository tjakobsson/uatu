// How far a rounded corner of the screen pushes the top of the usable area
// down, where no inset keeps content out of it.
//
// A device reports insets for its status area and its home indicator, and
// nothing for the curve of its glass. Where a status column covers one side
// of a display and nothing covers the other, as on an unfolded iPhone Duo in
// landscape, the bare top corner cuts into whatever starts at the top edge:
// a 55 point corner is 22 points wide 10 points down and 9 points wide 25
// points down.
//
// Both functions are self-contained on purpose: the Hub's pages embed their
// source (`toString()`), so they close over nothing and import nothing.

/** A display and its insets in screen points, the size on the glass. */
export type CornerInput = {
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
  /** The page is an installed app: its edges are the screen's. */
  installed: boolean;
};

/**
 * The top allowance in screen points: 18 where a top corner is bare, 0
 * elsewhere. 18 clears a 55 point corner at a 9 point gutter.
 *
 * A top corner is bare when the top inset is under the allowance and the side
 * inset at that corner is under 16. The rule applies only to an installed app
 * (a browser tab's top edge is under the browser's toolbar), on a device that
 * reports an inset somewhere (a desktop window reports none and is square). A
 * display under 600 points on its short side gets it in landscape only. That
 * is an iPhone Duo's cover: held upright its bare corner is on the hinge side,
 * which is nearly square, and turned one of the two ways it is a 59 point one.
 * No API says which way, so both get the allowance, 22 points for that corner.
 */
export function cornerTopAllowance(input: CornerInput): number {
  if (!input.installed) return 0;
  if (Math.max(input.top, input.right, input.bottom, input.left) < 1) return 0;
  const cover = Math.min(input.width, input.height) < 600;
  if (cover && input.width <= input.height) return 0;
  const allowance = cover ? 22 : 18;
  const bare = input.top < allowance && (input.left < 16 || input.right < 16);
  return bare ? allowance : 0;
}

type CornerDocument = Pick<Document, "createElement"> & { documentElement: HTMLElement };
type CornerWindow = Pick<Window, "addEventListener" | "getComputedStyle" | "innerWidth" | "innerHeight"> & {
  matchMedia?: Window["matchMedia"];
  navigator?: { standalone?: boolean };
  visualViewport?: Pick<EventTarget, "addEventListener"> | null;
};

/**
 * Keeps `--corner-top` on the root of a page that has no layout script of its
 * own: the Hub's pages. The workspace page writes it from
 * shell/screen-edges-stamp.ts, with the same rule.
 *
 * It reads `--device-safe-*` and `--rest-scale` as the page's stylesheet and
 * `keepTextControlsZoomFree` define them, so it runs after that function.
 */
export function keepClearOfCorners(doc: CornerDocument, win: CornerWindow, allowance: (input: CornerInput) => number): void {
  const root = doc.documentElement;
  let written = "";
  const apply = () => {
    const probe = doc.createElement("div");
    probe.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;"
      + "padding:var(--device-safe-top) var(--device-safe-right) var(--device-safe-bottom) var(--device-safe-left)";
    root.appendChild(probe);
    const style = win.getComputedStyle(probe);
    const scale = Number.parseFloat(root.style.getPropertyValue("--rest-scale")) || 1;
    // A hair of tolerance: 84 points measured as 112 px at 0.75 must not fall under a threshold by rounding.
    const points = (px: number) => Math.max(0, px || 0) * scale + 0.01;
    const inset = (value: string) => points(Number.parseFloat(value));
    const input = {
      width: points(Math.max(root.clientWidth || 0, win.innerWidth || 0)),
      // The root's client height where it is the larger: WebKit's inner
      // height follows a pinch, and a keyboard that shortens the window.
      height: points(Math.max(root.clientHeight || 0, win.innerHeight || 0)),
      top: inset(style.paddingTop),
      right: inset(style.paddingRight),
      bottom: inset(style.paddingBottom),
      left: inset(style.paddingLeft),
      installed: win.navigator?.standalone === true
        || (typeof win.matchMedia === "function" && win.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches),
    };
    root.removeChild(probe);
    const top = allowance(input);
    const value = top > 0 ? `${Math.round((top / scale) * 100) / 100}px` : "";
    if (value === written) return;
    written = value;
    if (value) root.style.setProperty("--corner-top", value);
    else root.style.removeProperty("--corner-top");
  };
  apply();
  win.visualViewport?.addEventListener("resize", apply);
  win.addEventListener("resize", apply);
  win.addEventListener("load", apply);
  win.addEventListener("pageshow", apply);
}
