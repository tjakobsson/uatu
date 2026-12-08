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

// Say the level a control or a key left, relative to fit, only when it
// differs from the level before (`before`, also relative to fit): a step at a
// limit, or Fit at fit, changes nothing and says nothing.
export function announceZoomChange(region: HTMLElement, before: number, after: number): void {
  if (zoomLevelLabel(before) === zoomLevelLabel(after)) return;
  region.textContent = `Zoom ${zoomLevelLabel(after)}`;
}
