// The text size at which focusing a text control does not zoom the page.
//
// iOS zooms a focused text control until its text is 16 points on the glass,
// and never zooms back. On a page that rests at scale 1 that is 16 CSS
// pixels. A page does not have to rest at 1: an iPhone Duo shows every page
// at 0.75, in Safari and installed, so a 16px field is 12 points there and
// iOS zooms to 1.0 to make it 16. The size that stays put is 16 divided by
// the resting scale: 21.34px on that phone.
//
// The stylesheets' floor reads `--zoom-free-text` with 16px as its default
// (styles.css, media/browsing.css, hub/pages.ts). This sets it on the root
// when the page rests below scale 1.
//
// The same resting scale corrects the safe-area insets. The device reports
// them in screen points (34 at the bottom, 84 for a Duo's status column) and
// the page lays out in CSS pixels, three quarters of a point each on that
// phone. `--rest-scale` goes on the root beside the text size, and the
// `:root` definition of `--device-safe-*` in styles.css divides by it.

type ZoomFreeViewport = Pick<VisualViewport, "scale" | "width"> & Pick<EventTarget, "addEventListener">;
type ZoomFreeWindow = Pick<EventTarget, "addEventListener"> & { innerWidth?: number; visualViewport?: ZoomFreeViewport | null; matchMedia?: Window["matchMedia"] };
type ZoomFreeDocument = { documentElement: { clientWidth: number; style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> } };

/**
 * Keeps `--zoom-free-text` on the root at the size that does not zoom, and
 * `--rest-scale` beside it while the page rests below scale 1.
 *
 * Self-contained on purpose: the Hub's pages embed this function's source
 * (`toString()`), so it closes over nothing and imports nothing.
 */
export function keepTextControlsZoomFree(doc: ZoomFreeDocument, win: ZoomFreeWindow): void {
  const root = doc.documentElement;
  let rest: number | null = null;
  let written = "";
  const apply = () => {
    const viewport = win.visualViewport;
    const visible = viewport?.width ?? 0;
    // The width the page shows at rest (see pageMagnification in
    // visual-viewport.ts): the root's box on WebKit, the window on Chromium.
    const clientWidth = root.clientWidth || 0;
    const gutter = clientWidth > 0 && (win.innerWidth || 0) > clientWidth && win.matchMedia?.(`(min-width: ${clientWidth + 1}px)`).matches;
    const layout = gutter ? clientWidth : Math.max(clientWidth, win.innerWidth || 0);
    if (viewport && visible > 0 && layout > 0 && viewport.scale > 0) {
      // The page is at rest when that whole width is visible, and the
      // scale it reports then is its resting scale. Mid-zoom the reported
      // scale lags the rectangle, so a zoomed reading is used only until the
      // first reading at rest: a floor that moved during a pinch would
      // resize every field under the user's fingers.
      const magnification = layout / visible;
      if (Math.abs(magnification - 1) <= 0.01) rest = viewport.scale;
      else if (rest === null) rest = viewport.scale / magnification;
    }
    // The size comes from the scale as it was reported, and only the size is
    // rounded: up, to hundredths, because a size a hair under the threshold
    // still zooms. A scale rounded first can land on the wrong side of it,
    // 21.34px at 0.7496 being 15.996 points. The millionth is for a scale
    // worked out from widths that comes to 1 less a float's error.
    const resting = rest !== null && rest < 1 ? rest : 1;
    const size = Math.ceil(1600 / resting - 1e-6) / 100;
    const value = size > 16 ? `${size}px` : "";
    // The insets are divided by thousandths, on a page plainly below 1.
    const scale = resting < 0.995 ? Math.round(resting * 1000) / 1000 : 1;
    const key = `${value} ${scale}`;
    if (key === written) return;
    written = key;
    if (value) root.style.setProperty("--zoom-free-text", value);
    else root.style.removeProperty("--zoom-free-text");
    if (scale < 1) root.style.setProperty("--rest-scale", String(scale));
    else root.style.removeProperty("--rest-scale");
  };
  apply();
  // The first reading can come too early: an iPhone Duo reports scale 1
  // while the page's first script runs and 0.75 a moment later.
  win.visualViewport?.addEventListener("resize", apply);
  win.addEventListener("resize", apply);
  win.addEventListener("load", apply);
  win.addEventListener("pageshow", apply);
}
