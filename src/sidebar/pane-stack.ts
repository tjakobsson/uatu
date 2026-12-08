// Pure stack rules for sidebar panes (participation and height allocation),
// split from panes.ts so they are testable without that module's DOM-at-import dependencies.

// Whether a pane takes part in the stacked height allocation. (The former
// `promoted` exclusion went with the phone file-browser overlay — in touch
// mode the whole stack renders inside the Files tab, so no pane is ever
// position: fixed on its own.)
export function paneParticipatesInStack(options: {
  visible: boolean;
  collapsed: boolean;
}): boolean {
  return options.visible && !options.collapsed;
}

// Every expanded pane keeps its chrome (header, plus any `.pane-toolbar`)
// and this much content below it: about four tree rows on desktop, three
// in touch mode.
export const MIN_PANE_CONTENT_PX = 120;

export type PaneHeightRequest = {
  id: string;
  // Stored or measured height the pane would like.
  requested: number;
  // Chrome plus MIN_PANE_CONTENT_PX.
  minimum: number;
};

// Fits the expanded panes into `available` pixels. Every pane gets its
// minimum first; when the requests fit, each gets its request and the grow
// pane takes the spare height; when they do not, the space above the
// minimums is shared in proportion to what each pane asked for beyond its
// own. When even the minimums do not fit, the panes split the space in
// proportion to their minimums. The grow pane absorbs rounding.
export function allocatePaneHeights(
  panes: readonly PaneHeightRequest[],
  available: number,
  growId: string | null,
): Map<string, number> {
  const heights = new Map<string, number>();
  if (panes.length === 0 || available <= 0) return heights;
  const minimumTotal = panes.reduce((sum, pane) => sum + pane.minimum, 0);
  if (minimumTotal >= available) {
    for (const pane of panes) heights.set(pane.id, Math.floor(available * pane.minimum / minimumTotal));
  } else {
    const wanted = panes.map(pane => ({ ...pane, requested: Math.max(pane.minimum, pane.requested) }));
    const requestedTotal = wanted.reduce((sum, pane) => sum + pane.requested, 0);
    if (requestedTotal <= available) {
      for (const pane of wanted) heights.set(pane.id, pane.requested);
    } else {
      const spare = available - minimumTotal;
      const asked = requestedTotal - minimumTotal;
      for (const pane of wanted) {
        heights.set(pane.id, pane.minimum + Math.floor((pane.requested - pane.minimum) * spare / asked));
      }
    }
  }
  const total = Array.from(heights.values()).reduce((sum, height) => sum + height, 0);
  const absorber = growId && heights.has(growId) ? growId : panes.at(-1)!.id;
  heights.set(absorber, heights.get(absorber)! + available - total);
  return heights;
}
