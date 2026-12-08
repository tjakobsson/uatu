// How zoomed media moves, shared by the fullscreen viewer and inline zoom:
// gesture intents turned into transforms, and the commit-at-rest rendering
// protocol. Each surface keeps what is its own: its pan bound and zoom range,
// what a tap does, and where its layout is written.
//
// Neither part touches the DOM beyond the element a surface hands over for its
// committed state, so both are unit-testable without layout.

import type { GestureIntent } from "./gestures";
import { COMMIT_DELAY_MS, KEY_PAN_STEP, KEY_PAN_STEP_LARGE, pinchTransform, type Point, type ScaleLimits, type ZoomTransform } from "./transform";

export type GestureSurface = {
  transform(): ZoomTransform;
  // A client point in the coordinates of the box that clips the media.
  toBox(point: Point): Point;
  limits(): ScaleLimits;
  // Move the media while input runs; the surface bounds it and commits at rest.
  move(next: ZoomTransform): void;
  // Whether a one-pointer drag moves the media now (inline: only once zoomed).
  canPan(): boolean;
  // A drag that moves the media began (true) or ended (false).
  panning(active: boolean): void;
  // After each pan move: how far the pan asked to go past the surface's pan
  // bound vertically, in total since the pan (re)started; zero while within
  // it. Inline touch hands that on to the page as a scroll.
  panOverflow?(dy: number): void;
  tap?(intent: Extract<GestureIntent, { type: "tap" }>): void;
  doubleTap?(intent: Extract<GestureIntent, { type: "double-tap" }>): void;
};

// The intent handler for one surface. A pan moves from the transform at its
// start by the pointer's whole offset; a pinch scales from the transform at
// its start, and the media point under the fingers' starting midpoint follows
// the midpoint as it moves. Both baselines are taken at the intent that
// (re)starts the gesture, which gestures.ts emits on every change in finger
// count, so no transition jumps.
export function gestureZoom(surface: GestureSurface): (intent: GestureIntent) => void {
  let panOrigin: { tx: number; ty: number } | null = null;
  let pinchStart: { transform: ZoomTransform; anchor: Point } | null = null;
  return intent => {
    switch (intent.type) {
      case "pan-start": {
        const { tx, ty } = surface.transform();
        panOrigin = { tx, ty };
        pinchStart = null;
        if (surface.canPan()) surface.panning(true);
        return;
      }
      case "pan":
        if (panOrigin && surface.canPan()) {
          const asked = panBy({ ...panOrigin, scale: surface.transform().scale }, intent);
          surface.move(asked);
          surface.panOverflow?.(asked.ty - surface.transform().ty);
        }
        return;
      case "pinch-start":
        panOrigin = null;
        pinchStart = { transform: { ...surface.transform() }, anchor: surface.toBox(intent) };
        surface.panning(false);
        return;
      case "pinch":
        if (pinchStart) {
          surface.move(pinchTransform(pinchStart.transform, pinchStart.anchor, surface.toBox(intent), intent.ratio, surface.limits()));
        }
        return;
      case "idle":
        panOrigin = null;
        pinchStart = null;
        surface.panning(false);
        return;
      case "tap":
        surface.tap?.(intent);
        return;
      case "double-tap":
        surface.doubleTap?.(intent);
        return;
    }
  };
}

// The pan an arrow key asks for: like scrolling, the view moves the way the
// key points, so the media moves the other way. Shift takes a larger step.
export function keyPan(event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">): { dx: number; dy: number } | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  const step = event.shiftKey ? KEY_PAN_STEP_LARGE : KEY_PAN_STEP;
  switch (event.key) {
    case "ArrowLeft":
      return { dx: step, dy: 0 };
    case "ArrowRight":
      return { dx: -step, dy: 0 };
    case "ArrowUp":
      return { dx: 0, dy: step };
    case "ArrowDown":
      return { dx: 0, dy: -step };
    default:
      return null;
  }
}

// The transform moved by a pan, at the same scale. Each surface bounds it.
export function panBy(transform: ZoomTransform, pan: { dx: number; dy: number }): ZoomTransform {
  return { tx: transform.tx + pan.dx, ty: transform.ty + pan.dy, scale: transform.scale };
}

// The committed state as both surfaces expose it, for tests to read: the
// transform as `data-zoom-state` JSON.
export function writeZoomState(element: Element, { tx, ty, scale }: ZoomTransform): void {
  element.setAttribute("data-zoom-state", JSON.stringify({ tx, ty, scale }));
}

// Zoom in and zoom out marked unavailable at the ends of a surface's range,
// as both toolbars show them: zoom in at `max` (a single rule), zoom out when
// the surface says it is at its lower end (inline: at fit; the viewer: at
// its minimum). They stay focusable (`aria-disabled`, not `disabled`), so
// pressing one to its limit never drops keyboard focus; only a change is
// written, as this runs on every gesture frame.
export function markZoomLimits(zoomIn: Element | null | undefined, zoomOut: Element | null | undefined, scale: number, max: number, atLowerEnd: boolean): void {
  setUnavailable(zoomIn, scale >= max * (1 - 1e-6));
  setUnavailable(zoomOut, atLowerEnd);
}

function setUnavailable(button: Element | null | undefined, unavailable: boolean): void {
  const value = String(unavailable);
  if (button && button.getAttribute("aria-disabled") !== value) button.setAttribute("aria-disabled", value);
}

export type RestCommitTarget = {
  // Carries `data-zoom-state` (the committed transform) and
  // `data-zoom-pending` (a commit still to come).
  readonly element: Element;
  // The stage's transform, on top of its committed layout.
  setTransform(css: string): void;
  // Lay the stage out at `scale` times its unscaled size.
  setLayoutScale(scale: number): void;
};

export type Timers = {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const browserTimers: Timers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};


// How a transform is shown: committed at once ("now", a transform set from
// outside a gesture: a control, a key, a fit) or once input stops
// ("settle", a gesture's own move).
export type CommitMode = "now" | "settle";

// Commit at rest: while input runs the stage moves only through `transform`,
// scaled relative to the layout it was last committed at, which is cheap per
// frame; COMMIT_DELAY_MS after input stops the stage is laid out at the
// scaled size with only a `translate()` left, so vector content is redrawn at
// the displayed scale.
export class RestCommit {
  private committedScale = 1;
  private latest: ZoomTransform | null = null;
  private timer: unknown = null;

  constructor(
    private readonly target: RestCommitTarget,
    private readonly timers: Timers = browserTimers,
  ) {}

  // Show `t`: committed at once ("now": toolbar, keys, fit) or once input
  // stops ("settle": drag, pinch, wheel).
  show(t: ZoomTransform, mode: CommitMode): void {
    this.latest = t;
    if (mode === "now") {
      this.commit();
      return;
    }
    this.target.setTransform(`translate(${t.tx}px, ${t.ty}px) scale(${t.scale / this.committedScale})`);
    this.target.element.setAttribute("data-zoom-pending", "");
    this.cancel();
    this.timer = this.timers.set(() => this.commit(), COMMIT_DELAY_MS);
  }

  // Drop any commit still to come and take the stage as laid out unscaled.
  // The surface writes its own state attributes for what it now shows.
  reset(): void {
    this.cancel();
    this.latest = null;
    this.committedScale = 1;
  }

  private commit(): void {
    this.cancel();
    const t = this.latest;
    if (!t) return;
    this.target.setLayoutScale(t.scale);
    this.target.setTransform(`translate(${t.tx}px, ${t.ty}px)`);
    this.committedScale = t.scale;
    writeZoomState(this.target.element, t);
    this.target.element.removeAttribute("data-zoom-pending");
  }

  private cancel(): void {
    if (this.timer !== null) {
      this.timers.clear(this.timer);
      this.timer = null;
    }
  }
}
