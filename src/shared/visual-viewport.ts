// Shared visible-viewport observation. iOS overlays
// the software keyboard on the layout viewport, so a 100dvh panel keeps its
// bottom half — including the prompt line — hidden behind the keyboard.
// `window.visualViewport` is the only cross-WebKit signal for the actually
// visible region. The touch terminal sizes its panel from these events;
// the desktop shell also reads width and scale in its coalesced measurement.
//
// Both height AND offsetTop matter: when iOS pans the visual viewport while
// the keyboard is open (e.g. scrolling a bottom-anchored input into view),
// offsetTop goes nonzero and a fixed panel pinned to top: 0 would extend
// below the visible region by exactly that offset — resized but still
// keyboard-obscured. The consumer must position the panel at offsetTop as
// well as sizing it to height.
//
// Kept as a factory over a `VisualViewportLike` so the attach/detach
// lifecycle and metric propagation are unit-testable without a browser.

// What the sizer reports, in CSS pixels: the visible height and its offset
// from the top, which every consumer needs; a real `VisualViewport` also has
// the width, left offset and scale, which a consumer placing itself on the
// whole visible rectangle (the media viewer) reads.
export type VisualViewportMetrics = {
  height: number;
  offsetTop: number;
  width?: number;
  offsetLeft?: number;
  scale?: number;
};

const METRIC_KEYS = ["height", "offsetTop", "width", "offsetLeft", "scale"] as const satisfies readonly (keyof VisualViewportMetrics)[];

export type VisualViewportLike = Readonly<VisualViewportMetrics> & {
  addEventListener(type: "resize" | "scroll", listener: () => void): void;
  removeEventListener(type: "resize" | "scroll", listener: () => void): void;
};

export type VisualViewportSizer = {
  // Idempotent. Emits the current metrics immediately on first attach so the
  // panel is correct before any event fires.
  attach(): void;
  // Idempotent. Emits null so the consumer clears its overrides and falls
  // back to the CSS (dvh, top: 0) geometry.
  detach(): void;
  isAttached(): boolean;
};

// Call `listener` on every change of the visible viewport. Both events
// matter: iOS fires `resize` for keyboard show/hide (and a pinch changes its
// size) and `scroll` when the visual viewport pans while zoomed or while the
// keyboard animates, the pan being exactly what moves offsetTop. Returns the
// unsubscribe; a missing visualViewport (older browsers) is a no-op.
export function onVisualViewportChange(
  viewport: Pick<VisualViewportLike, "addEventListener" | "removeEventListener"> | null | undefined,
  listener: () => void,
): () => void {
  if (!viewport) return () => {};
  viewport.addEventListener("resize", listener);
  viewport.addEventListener("scroll", listener);
  return () => {
    viewport.removeEventListener("resize", listener);
    viewport.removeEventListener("scroll", listener);
  };
}

export function createVisualViewportSizer(options: {
  viewport: VisualViewportLike | null;
  // Metrics in CSS pixels while attached; null on detach (clear overrides).
  onMetrics(metrics: VisualViewportMetrics | null): void;
}): VisualViewportSizer {
  const { viewport, onMetrics } = options;
  let stop: (() => void) | null = null;

  const emit = () => {
    if (!viewport) return;
    // The metrics the viewport has, each once (METRIC_KEYS).
    const metrics = {} as VisualViewportMetrics;
    for (const key of METRIC_KEYS) if (viewport[key] !== undefined) metrics[key] = viewport[key];
    onMetrics(metrics);
  };

  return {
    attach() {
      if (stop || !viewport) return;
      stop = onVisualViewportChange(viewport, emit);
      emit();
    },
    detach() {
      if (!stop) return;
      stop();
      stop = null;
      onMetrics(null);
    },
    isAttached: () => stop !== null,
  };
}
