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

// Every expanded pane keeps its chrome (header, any `.pane-toolbar`, Search's field)
// and this much content below it: about four tree rows on desktop, three
// in touch mode.
export const MIN_PANE_CONTENT_PX = 120;

// While search results are shown, the panes that are neither Search nor Files
// go down to this much, until the user sizes them.
export const YIELDING_PANE_CONTENT_PX = 72;

// What the pane the user works in, Files or Search with results, keeps before
// the panes beside it get more than their minimum, as long as the user has
// sized none of them: about seven rows.
export const COMFORTABLE_CONTENT_PX = 210;

// That pane's minimum in a stack the user has not sized: its comfortable
// height, or what the other panes' minimums leave of it.
export function comfortableMinimum(chrome: number, minimum: number, otherMinimums: number, available: number): number {
  return Math.max(minimum, Math.min(chrome + COMFORTABLE_CONTENT_PX, available - otherMinimums));
}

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
// own. No pane goes below its minimum: when even those do not fit, each gets
// exactly its own and the sidebar scrolls. The grow pane absorbs rounding.
export function allocatePaneHeights(
  panes: readonly PaneHeightRequest[],
  available: number,
  growId: string | null,
): Map<string, number> {
  const heights = new Map<string, number>();
  if (panes.length === 0 || available <= 0) return heights;
  const minimumTotal = panes.reduce((sum, pane) => sum + pane.minimum, 0);
  if (minimumTotal >= available) {
    for (const pane of panes) heights.set(pane.id, pane.minimum);
    return heights;
  }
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
  const total = Array.from(heights.values()).reduce((sum, height) => sum + height, 0);
  const absorber = growId && heights.has(growId) ? growId : panes.at(-1)!.id;
  heights.set(absorber, heights.get(absorber)! + available - total);
  return heights;
}

// Search's request while it lists results: its own, or everything the other
// panes leave once Files shows its `filesContent`. Files' rows decide it, not
// the results, so the pane holds still while the user types.
export function heightLeftOver(
  search: PaneHeightRequest,
  panes: readonly PaneHeightRequest[],
  available: number,
  filesContent: number,
): number {
  const others = panes.reduce((sum, pane) => {
    if (pane.id === search.id) return sum;
    return sum + Math.max(pane.minimum, pane.id === "files" ? filesContent : pane.requested);
  }, 0);
  return Math.max(search.requested, available - others);
}

export type PaneSide = { height: number; minimum: number };

// The one boundary drag both resize gestures share: `grown` takes `delta`
// pixels from `partner` (a negative delta gives them back), each stopping at
// its own minimum and their sum unchanged. Null when neither has more than its
// minimum to give: then the boundary does not move.
export function tradePaneHeight(grown: PaneSide, partner: PaneSide, delta: number): { grown: number; partner: number } | null {
  const total = grown.height + partner.height;
  if (total <= grown.minimum + partner.minimum) return null;
  const next = Math.max(grown.minimum, Math.min(total - partner.minimum, grown.height + delta));
  return { grown: next, partner: total - next };
}

// The heights to store for panes the user resized to `fitted`, so that
// fitting the stack again (allocatePaneHeights with the same `available`)
// gives them back while the other panes keep theirs. When the requests fit,
// a request is its height; when the panes share the space above their
// minimums, a request is scaled back up by the share's ratio, so a taller
// window later returns the proportions the user chose.
export function requestsForFittedHeights(
  panes: readonly PaneHeightRequest[],
  available: number,
  fitted: ReadonlyMap<string, number>,
): Map<string, number> {
  const minimumTotal = panes.reduce((sum, pane) => sum + pane.minimum, 0);
  const requestedTotal = panes.reduce((sum, pane) => sum + Math.max(pane.minimum, pane.requested), 0);
  const ratio = requestedTotal > available && available > minimumTotal
    ? (available - minimumTotal) / (requestedTotal - minimumTotal)
    : 1;
  const requests = new Map<string, number>();
  for (const pane of panes) {
    const height = fitted.get(pane.id);
    if (height === undefined) continue;
    requests.set(pane.id, Math.round(pane.minimum + (height - pane.minimum) / ratio));
  }
  return requests;
}
