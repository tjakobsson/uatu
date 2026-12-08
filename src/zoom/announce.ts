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
// fit (`level`, read before and after), only when that differs from the
// level before: a step at a limit, or Fit at fit, changes nothing and says
// nothing. Both surfaces announce through this.
export function announceLevelChange(region: HTMLElement, level: () => number, action: () => void): void {
  const before = level();
  action();
  const after = level();
  if (zoomLevelLabel(before) === zoomLevelLabel(after)) return;
  region.textContent = `Zoom ${zoomLevelLabel(after)}`;
}
