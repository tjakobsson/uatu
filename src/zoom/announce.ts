// Zoom levels for readers who cannot see them change: a polite status region
// that says the level a control or a key set. Gestures move through levels
// frame by frame, so they announce nothing.
//
// A level is relative to fit: 100% is the media fitted to its box, inline and
// in the viewer alike, since fit is where every zoom starts and returns to.

export function zoomLevelLabel(scaleOverFit: number): string {
  return `${Math.round(scaleOverFit * 100)}%`;
}

export function createZoomStatus(document: Document, className: string): HTMLElement {
  const region = document.createElement("div");
  region.className = `${className} media-zoom-visually-hidden`;
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  return region;
}

// Run a control's or a key's action, then say the level it left, relative to
// fit (`level`, read before and after), whenever the scale changed: a step
// at a limit, or Fit at fit, changes nothing and says nothing. The rounded
// label is said even where it reads as before (100.4% to Fit's 100%): the
// control changed the level. Both surfaces announce through this.
export function announceLevelChange(region: HTMLElement, level: () => number, action: () => void): void {
  const before = level();
  action();
  const after = level();
  if (Math.abs(after - before) <= LEVEL_EPSILON) return;
  sayLevel(region, zoomLevelLabel(after));
}

function sayLevel(region: HTMLElement, label: string): void {
  region.textContent = `Zoom ${label}`;
}

// A fold, a rotation or a resize can change the level with nothing pressed.
// Run such a change through the function returned: once the size has settled,
// the level on show (`shown`, "" while there is none) is said, if it is no
// longer the one from before.
export function announceSettledLevel(region: HTMLElement, shown: () => string, settleMs = 300): (change: () => void) => void {
  let before: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return change => {
    before ??= shown();
    change();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const now = shown();
      if (before && now && now !== before) sayLevel(region, now);
      before = null;
    }, settleMs);
  };
}

// A scale change within floating-point rounding is none.
const LEVEL_EPSILON = 1e-6;
