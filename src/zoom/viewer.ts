// The shared fullscreen media viewer: Mermaid diagrams, raster images and
// SVG images from every surface.
// Mouse: drag-pan, cursor-anchored wheel zoom, double-click to fit.
// Touch: one-finger pan, two-finger midpoint-anchored pinch, double-tap to fit.
// Closes on Escape, the close control, or a tap/click on the empty backdrop —
// never on a drag, a pinch, or a tap on the media.
// Mounted once on document.body so it survives preview re-renders.
//
// Rendering commits at rest: while input runs the stage moves only through
// `transform`; about COMMIT_DELAY_MS after input stops the stage's layout
// size is set to the scaled size and only `translate()` is kept, so SVG and
// Mermaid are redrawn at the displayed scale. The committed state is exposed
// as `data-zoom-state` on the stage, and `data-zoom-pending` marks a commit
// still to come.
//
// Surfaces pass in what they know (the real image source, an enclosing link,
// where to return focus); this module imports nothing from them.

import { createVisualViewportSizer, type VisualViewportMetrics, type VisualViewportSizer } from "../shared/visual-viewport";
import { whileInert } from "../shared/while-inert";
import { wheelDeltaToPixels } from "./wheel";
import { viewerActionLabel, zoomStepFactor, type ZoomAction } from "./actions";
import { announceLevelChange, announceSettledLevel, createZoomStatus, zoomLevelLabel } from "./announce";
import { capturePointer, classifyPress, DOUBLE_TAP_MAX_GAP_MS, GestureTracker, pointerPoint, PressTravel } from "./gestures";
import { devicePixelScale, naturalSize, rasterEnlarged, sameAspectRatio, zoomCarriesTo, type ImageKind, type MediaKind, type ZoomShape } from "./media";
import { type CommitMode, gestureZoom, keyPan, markZoomLimits, panBy, RestCommit } from "./motion";
import {
  actualPixelsScale,
  boundKeepVisible,
  clamp,
  fitTransform,
  pinchTransform,
  toLocalPoint,
  transformsClose,
  viewerScaleLimits,
  WHEEL_ZOOM_RATE,
  zoomAt,
  zoomTo,
  type Bands,
  type Point,
  type ScaleLimits,
  type Size,
  type ZoomTransform,
} from "./transform";

export type { MediaKind } from "./media";

export type ViewerMedia =
  | { kind: "mermaid"; svg: SVGElement; carryBox?: Size | null }
  | {
      kind: ImageKind;
      // The real source to load — never a deferred-loading placeholder.
      src: string;
      alt?: string;
      // Used when the loaded image reports no intrinsic size (an SVG with
      // only a viewBox): the size the surface laid the media out at. Display
      // sizing only, never a carry decision (see carryBox).
      fallbackSize?: Size;
      carryBox?: Size | null;
    };
// `carryBox`, on either: the media's own box on the page, as the surface
// measures it (margin-free, a real source's only, as laid out now): a newer
// copy's is compared with it (zoomCarriesTo), so one that became small or
// reshaped is shown at fit. Absent or null: unknown, nothing compared.

export type ViewerDescriptor = ViewerMedia & {
  // The link enclosing the media, if any. "Open link" closes the viewer and
  // calls its own `click()`, so the surface's usual link handling applies.
  link?: HTMLAnchorElement | null;
  // A visible caption, as text (chat shows the attachment's name). Optional:
  // the preview passes none, so the viewer adds no text of its own there.
  caption?: string;
};

export type ViewerOpenOptions = {
  // Where the reader's dismissal returns focus (see MediaViewerSession.close).
  returnFocusTo?: HTMLElement | null;
  // Runs after the viewer has closed and any focus has been returned;
  // `focusReturned` says whether it was (a close to follow a link returns
  // none: focus is the navigation's).
  afterClose?: (focusReturned: boolean) => void;
  // How the reader opened it, from the activation itself (see
  // InlineZoomOptions.open): whether the close control shows its focus ring.
  // Omitted, it is judged from the focus the viewer was opened from.
  viaKeyboard?: boolean;
};

// One open of the viewer, as returned to the surface that opened it. Every
// method is a no-op once this open has ended (closed, or replaced by another
// open), so a surface can never act on media it did not open.
export type MediaViewerSession = {
  isOpen(): boolean;
  // Show a re-rendered copy of the same media. A zoom carries over, keeping
  // the media's displayed size within the new content's zoom range, when its
  // aspect ratio matches the current content's (see `sameAspectRatio`);
  // otherwise, or at fit, it fits. An image is loaded before it is swapped
  // in, so nothing blanks, and an unchanged source is kept as it is.
  replace(descriptor: ViewerDescriptor, options?: Pick<ViewerOpenOptions, "returnFocusTo">): void;
  // The media is gone from its surface: keep showing it, at fit, drop its
  // "Open link" action, whose link left the page with it, and abandon a
  // replacement still loading. Content still loading for the open itself is
  // what the viewer shows, so it finishes loading and fits.
  orphan(): void;
  // The media's copy changed before its content is known (a responsive image
  // whose source the browser has yet to pick): point "Open link" and the
  // focus return at the copy now on the page, and keep showing what is shown.
  // The copy's name (alt text) is shown at once, on what is shown and on a
  // replacement still loading; that replacement goes on loading, since the
  // source the copy picks may well be its own (`replace` supersedes it if
  // not).
  retarget(target: { link: HTMLAnchorElement | null; returnFocusTo: HTMLElement | null; alt?: string }): void;
  // The media's copy on the page cannot be shown (its source failed to
  // load): keep what is shown, at fit, as for a replacement that fails, and
  // abandon a replacement still loading. Its link and focus return stay.
  cancelReplacementAndFit(): void;
  // The surface closes the viewer because it stopped presenting the media
  // (another file selected, by the reader or by Follow): unlike the reader's
  // own dismissal, focus is not returned to the opener, which belongs to what
  // is no longer presented. `afterClose` still runs.
  close(): void;
};

const DEFAULT_SIZE: Size = { width: 300, height: 150 };

// A replacement image loading before it is swapped in. The one in
// `ViewerInternals.pending` is the latest request; any other is stale.
// `confirmed` says the media's current copy shows this source: a newer copy
// whose source is not picked yet (retarget) leaves it unconfirmed, and its
// load or failure (`settle`) waits until a copy confirms it (replace).
// `copy` is the newest copy's descriptor for this source, each confirmation
// updating it: its laid-out size is what the load settles with.
// An image's descriptor (any kind but a diagram).
type ImageCopy = Exclude<ViewerDescriptor, { kind: "mermaid" }>;
type PendingImage = { src: string; image: HTMLImageElement; confirmed: boolean; settle: (() => void) | null; copy: ImageCopy };

// What the stage shows: its kind, its unscaled size (null until known: an
// image still loading), a raster's intrinsic pixel size, and an image's
// source (null for a diagram).
// `shape` is what the one rule (zoomCarriesTo) compares, as a unit: its
// `box`, the media's own box on the page (the descriptor's `carryBox`) when
// the surface knows it, which the zoom shown was taken against; and its
// `intrinsic` size where that is known (an image's intrinsic size, a
// diagram's viewBox or drawn size), null where `base` only stands in (the
// surface's fallback, the default).
type ShownContent = { kind: MediaKind | null; base: Size | null; natural: Size | null; src: string | null; shape: ZoomShape };
const UNKNOWN_SHAPE: ZoomShape = Object.freeze({ box: null, intrinsic: null });

type ViewerInternals = {
  dialog: HTMLDialogElement;
  viewport: HTMLDivElement;
  stage: HTMLDivElement;
  toolbar: HTMLDivElement;
  caption: HTMLParagraphElement;
  // The zoom level, relative to fit, shown in the toolbar; and the polite
  // status region that announces a level a control, a key or a new size set.
  level: HTMLSpanElement;
  status: HTMLElement;
  buttons: {
    zoomOut: HTMLButtonElement;
    zoomIn: HTMLButtonElement;
    fit: HTMLButtonElement;
    actualPixels: HTMLButtonElement;
    openLink: HTMLButtonElement;
    close: HTMLButtonElement;
  };
  tracker: GestureTracker;
  // Touch presses on an overflowing toolbar or caption still waiting to show
  // whether they scroll it or pan (see trackPointers), by pointer id: part
  // of the gesture state, so ending a gesture drops them too.
  deferredPresses: Map<number, { start: PointerEvent; captor: HTMLElement }>;
  // The pointers physically down in the dialog now, by id (primary button),
  // with their pointer type: added on pointerdown, removed on pointerup
  // wherever in the dialog. A pointercancel removes a mouse or pen, but not a
  // finger: the browser cancels a touch it takes for its own scrolling while
  // the finger stays down, so touch pointers go only once no touch is left on
  // the screen (a touchend or touchcancel with no `touches`), the one moment
  // a touch pointer's end is known for certain without mapping touches to
  // pointers. Not gesture state: ending a gesture (Fit, a key) leaves a
  // finger down, and the multi-pointer toolbar rule reads this, never the
  // tracker's baseline. Emptied when the viewer closes.
  pointersDown: Map<number, string>;
  // Pins the open dialog to the visible viewport (see fitDialogToVisible).
  visible: VisualViewportSizer;
  transform: ZoomTransform;
  // The transform is the fit, not a zoom the reader chose: a new viewport
  // size fits again rather than keeping it.
  fitted: boolean;
  // The viewport the transform was last set in, and the fit there.
  laidOut: { size: Size; fit: number } | null;
  // Commit at rest (motion.ts) for the stage.
  rest: RestCommit;
  // What the stage shows (see ShownContent): one record, replaced whole.
  content: ShownContent;
  // Two loads can be in flight, and each is owned by what it would show:
  // - The content on the stage, which an image only has a size for once it
  //   has loaded. `contentGeneration` identifies it: bumped on every open,
  //   close and swap, so a late load of content that has since been replaced
  //   is ignored. Only those end it; a replacement request never does.
  // - At most one replacement (`pending`), the latest one requested. Any new
  //   request supersedes it, including one for the source already shown, and
  //   so does the media leaving its surface (`orphan`).
  contentGeneration: number;
  pending: PendingImage | null;
  link: HTMLAnchorElement | null;
  returnFocusTo: HTMLElement | null;
  // What had focus when showModal() took it into the dialog: what the
  // browser's own close() puts it back on.
  openedFrom: Element | null;
  afterClose: ((focusReturned: boolean) => void) | null;
  // Bumped on every open: identifies the open a MediaViewerSession belongs to.
  session: number;
  // The last open whose close has been finished (see finishClose).
  lastClosedSession: number;
  // A backdrop tap waiting to settle before it closes (see settleBackdropTap).
  pendingClose: ReturnType<typeof setTimeout> | null;
  // A Safari trackpad pinch in progress (WebKit gesture events): the
  // transform and the anchor it started from.
  trackpadPinch: { start: ZoomTransform; anchor: Point } | null;
};

let viewer: ViewerInternals | null = null;
let cloneCounter = 0;
// Every open and every close of the viewer, counted: a surface that waits to
// open it (a picture whose source is not picked yet) opens it only if nothing
// has happened to it since it began waiting (see viewerLifecycleGeneration).
let lifecycleGeneration = 0;

export function viewerLifecycleGeneration(): number {
  return lifecycleGeneration;
}

export function openMediaViewer(descriptor: ViewerDescriptor, options: ViewerOpenOptions = {}): MediaViewerSession {
  const internals = (viewer ??= createViewer());
  openViewer(internals, descriptor, options);
  const session = internals.session;
  const current = () => internals.session === session && internals.dialog.open;
  return {
    isOpen: current,
    replace: (next, replaceOptions = {}) => {
      if (current()) replaceContent(internals, next, replaceOptions);
    },
    retarget: ({ link, returnFocusTo, alt }) => {
      if (!current()) return;
      // What is on show stays until the new copy's source is known, and so
      // does a replacement still loading: only a different source supersedes
      // it. The name is the copy's own, and follows it now.
      internals.link = link;
      internals.returnFocusTo = returnFocusTo;
      if (internals.pending) internals.pending.confirmed = false;
      if (alt !== undefined) renameImages(internals, alt);
      syncToolbar(internals);
    },
    cancelReplacementAndFit: () => {
      if (current()) abandonReplacement(internals);
    },
    orphan: () => {
      if (!current()) return;
      // A replacement still loading belonged to the media that went; the
      // content on the stage, loaded or not, stays.
      internals.link = null;
      syncToolbar(internals);
      abandonReplacement(internals);
    },
    close: () => {
      if (!current()) return;
      internals.returnFocusTo = null;
      closeViewer(internals);
    },
  };
}

function createViewer(): ViewerInternals {
  const dialog = document.createElement("dialog");
  dialog.className = "media-viewer";

  const stage = document.createElement("div");
  stage.className = "media-viewer-stage";

  const viewport = document.createElement("div");
  viewport.className = "media-viewer-viewport";
  viewport.appendChild(stage);

  const toolbar = document.createElement("div");
  toolbar.className = "media-viewer-toolbar";

  const caption = document.createElement("p");
  caption.className = "media-viewer-caption";
  caption.id = "media-viewer-caption";
  caption.hidden = true;

  // Glyphs are CSS-generated from each control's action, the same rule the
  // inline toolbar uses, so one action has one icon everywhere.
  const buttons = {
    zoomOut: makeToolbarButton("zoom-out"),
    zoomIn: makeToolbarButton("zoom-in"),
    fit: makeToolbarButton("fit"),
    actualPixels: makeToolbarButton("actual-pixels", "media-viewer-actual-pixels"),
    openLink: makeToolbarButton("open-link", "media-viewer-open-link"),
    close: makeToolbarButton("close", "media-viewer-close"),
  };

  const level = document.createElement("span");
  level.className = "media-viewer-zoom-level";
  const status = createZoomStatus(document, "media-viewer-status");

  dialog.append(viewport, caption, toolbar, status);

  const internals: ViewerInternals = {
    dialog,
    viewport,
    stage,
    toolbar,
    caption,
    level,
    status,
    buttons,
    deferredPresses: new Map(),
    pointersDown: new Map(),
    tracker: new GestureTracker(intent => handleIntent(intent), {
      // Before an image has a size nothing is on show, so the whole
      // viewport is empty backdrop.
      tapTarget: press => {
        // The viewer's chrome is not empty backdrop: a press on the caption
        // (which takes no input, so a tap passes through it) or on the
        // toolbar between its controls is a target of its own, which never
        // dismisses and never pairs into a double-tap (gestures.ts).
        if (onChrome(internals, press.start) || onChrome(internals, press.end)) return "chrome";
        const rect = mediaRect(internals);
        return rect ? classifyPress(press, rect) : "backdrop";
      },
    }),
    visible: createVisualViewportSizer({
      viewport: window.visualViewport ?? null,
      onMetrics: metrics => fitDialogToVisible(dialog, metrics),
    }),
    transform: { tx: 0, ty: 0, scale: 1 },
    fitted: true,
    laidOut: null,
    rest: new RestCommit({
      element: stage,
      setTransform: css => {
        stage.style.transform = css;
      },
      setLayoutScale: scale => {
        if (!internals.content.base) return;
        const { width, height } = scaledSize(internals.content.base, scale);
        stage.style.width = `${width}px`;
        stage.style.height = `${height}px`;
        stage.style.removeProperty("visibility");
      },
    }),
    content: { kind: null, base: null, natural: null, src: null, shape: UNKNOWN_SHAPE },
    contentGeneration: 0,
    pending: null,
    link: null,
    returnFocusTo: null,
    openedFrom: null,
    afterClose: null,
    session: 0,
    lastClosedSession: 0,
    pendingClose: null,
    trackpadPinch: null,
  };

  // Drag pans, pinch zooms about the fingers, a tap on the empty backdrop
  // closes, and a double-tap fits. The pan bound and zoom range are applied
  // in `apply` and `scaleLimits`.
  const handleIntent = gestureZoom({
    transform: () => internals.transform,
    toBox: point => toViewport(internals, point),
    limits: () => scaleLimits(internals),
    move: next => apply(internals, next, "settle"),
    canPan: () => true,
    panning: active => viewport.classList.toggle("is-panning", active),
    tap: intent => {
      if (intent.target === "backdrop") settleBackdropTap(internals);
    },
    doubleTap: () => {
      cancelPendingClose(internals);
      fitToViewport(internals);
    },
  });

  // Each toolbar press by its pointer, so a second pointer (a finger while
  // the mouse drags) never stands in for the one a click comes from. A press
  // held while two pointers were physically down (pointersDown) took part
  // in a multi-pointer gesture, which is never a click.
  const toolbarPresses = new Map<number, { travel: PressTravel; held: boolean; multiPointer: boolean }>();

  // Every press on the toolbar, on a control or between them, goes to the
  // tracker: a drag from anywhere on it pans, as from the backdrop. The
  // pressed element captures the pointer (a control still gets its click),
  // and the toolbar hears its moves and release. A control acts on a settled
  // click only (`settled`): a press that moved past the tap slop at any point
  // while held, even back onto the control, was a drag, and one held while
  // another pointer was down was part of a pinch, though the browser still
  // makes a click of either. A keyboard click has no press (its `detail`
  // is 0) and always acts.
  // Pointer input on a part of the viewer goes to the gesture tracker: the
  // viewport, the toolbar and an overflowing caption (which otherwise takes
  // no input, see syncOverflow). The element `captor` names captures the
  // pointer, so the press's moves and release come back to `surface`;
  // `pressObserver` sees its points too. A third or later finger is ignored rather
  // than given a meaning: it is not captured, so its moves go nowhere.
  const trackPointers = (
    surface: HTMLElement,
    captor: (event: PointerEvent) => HTMLElement,
    pressObserver?: { down(event: PointerEvent): void; move(event: PointerEvent): void; up?(event: PointerEvent): void },
  ) => {
    // On a toolbar or caption that overflows its share, a touch press waits
    // for its first movement: mostly vertical, it is the browser's scroll of
    // that element (`touch-action: pan-y`) and never reaches the tracker;
    // otherwise the tracker takes it from where it began, and it pans.
    const deciding = internals.deferredPresses;
    const begin = (event: PointerEvent, target: HTMLElement) => {
      if (internals.tracker.down(pointerPoint(event))) capturePointer(target, event.pointerId);
    };
    surface.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      pressObserver?.down(event);
      const touch = event.pointerType === "touch";
      // The chrome's scroll is a one-finger gesture: a touch waits on
      // overflowing chrome only while it is the only pointer down. A second
      // pointer of any type, anywhere, makes every touch still waiting part
      // of the gesture, from where it began, so two pointers pinch (and a
      // toolbar press among them is marked, see begin). A touch the browser
      // has already taken for the chrome's scroll is no longer the viewer's.
      const alone = deciding.size === 0 && internals.tracker.size === 0;
      if (touch && alone && surface !== viewport && surface.classList.contains("is-overflowing")) {
        deciding.set(event.pointerId, { start: event, captor: captor(event) });
        return;
      }
      for (const [, waiting] of deciding) begin(waiting.start, waiting.captor);
      deciding.clear();
      begin(event, captor(event));
    });
    // A waiting press at `event`, moved or released: still undecided (under
    // 8 px), the chrome's (mostly vertical, dropped), or the viewer's
    // (handed to the tracker from where it began). The same check on a move
    // and on the release, so a flick reported only by its release decides too.
    const decideDeferred = (event: PointerEvent): "waiting" | "chrome" | "viewer" => {
      const pending = deciding.get(event.pointerId);
      if (!pending) return "viewer";
      const dx = event.clientX - pending.start.clientX;
      const dy = event.clientY - pending.start.clientY;
      if (Math.hypot(dx, dy) < SCROLL_DECISION_PX) return "waiting";
      deciding.delete(event.pointerId);
      if (Math.abs(dy) > Math.abs(dx)) return "chrome";
      begin(pending.start, pending.captor);
      return "viewer";
    };
    surface.addEventListener("pointermove", event => {
      pressObserver?.move(event);
      if (decideDeferred(event) !== "viewer") return;
      internals.tracker.move(pointerPoint(event));
    });
    surface.addEventListener("pointerup", event => {
      pressObserver?.move(event);
      pressObserver?.up?.(event);
      // Released still undecided: a tap on the chrome, nothing to do.
      if (decideDeferred(event) === "waiting") deciding.delete(event.pointerId);
      internals.tracker.up(pointerPoint(event));
      releasePointer(event.target as HTMLElement, event.pointerId);
    });
    surface.addEventListener("pointercancel", event => {
      deciding.delete(event.pointerId);
      internals.tracker.cancel(pointerPoint(event));
      releasePointer(event.target as HTMLElement, event.pointerId);
    });
  };

  let lastReleased: number | null = null;
  // Every pointer physically down, counted before any part of the dialog
  // handles the press (capture): a second one makes a multi-pointer gesture
  // of every toolbar press held now, whichever came first and whatever the
  // gesture tracker has let go of since.
  dialog.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    internals.pointersDown.set(event.pointerId, event.pointerType);
    if (internals.pointersDown.size >= 2) for (const press of toolbarPresses.values()) if (press.held) press.multiPointer = true;
  }, true);
  dialog.addEventListener("pointerup", event => internals.pointersDown.delete(event.pointerId), true);
  dialog.addEventListener("pointercancel", event => {
    if (event.pointerType !== "touch") internals.pointersDown.delete(event.pointerId);
  }, true);
  for (const type of ["touchend", "touchcancel"]) {
    dialog.addEventListener(type, event => {
      if (((event as TouchEvent).touches?.length ?? 0) > 0) return;
      for (const [id, kind] of Array.from(internals.pointersDown)) if (kind === "touch") internals.pointersDown.delete(id);
    }, true);
  }
  trackPointers(toolbar, event => (event.target as Element | null)?.closest<HTMLElement>("button") ?? toolbar, {
    down: event => {
      toolbarPresses.delete(event.pointerId);
      toolbarPresses.set(event.pointerId, { travel: new PressTravel(event.clientX, event.clientY, event.pointerType), held: true, multiPointer: internals.pointersDown.size >= 2 });
      // A press no click follows (released off its control) is forgotten
      // once enough newer ones have come: the oldest go first.
      while (toolbarPresses.size > MAX_TOOLBAR_PRESSES) toolbarPresses.delete(toolbarPresses.keys().next().value!);
    },
    move: event => {
      toolbarPresses.get(event.pointerId)?.travel.moveTo(event.clientX, event.clientY);
    },
    up: event => {
      const press = toolbarPresses.get(event.pointerId);
      if (press) press.held = false;
      lastReleased = event.pointerId;
    },
  });
  // A touch scroll of an overflowing caption stays the browser's (its
  // `touch-action`), which cancels the press here.
  trackPointers(caption, () => caption);
  // A keyboard's click (Enter or Space on a control: a `detail` of 0, or a
  // pointer id of -1, Chromium's for a click no pointer made) always acts,
  // first, and touches no press: a mouse press held meanwhile is still the
  // one its own click is judged by. A pointer's click acts unless the press
  // it ends moved past the slop or took part in a multi-pointer gesture: the
  // press of the pointer it comes from (a PointerEvent click names it; else
  // the pointer last released).
  const settled = (act: () => void) => (event: MouseEvent) => {
    const named = (event as Partial<PointerEvent>).pointerId;
    if (event.detail === 0 || named === -1) {
      act();
      return;
    }
    const id = typeof named === "number" && named >= 0 && toolbarPresses.has(named) ? named : lastReleased;
    const press = id === null ? undefined : toolbarPresses.get(id);
    if (id !== null) toolbarPresses.delete(id);
    if (press && (press.multiPointer || press.travel.outgrewSlop())) return;
    act();
  };

  buttons.close.addEventListener("click", settled(() => closeViewer(internals)));
  // Controls and keys announce the level they set; gestures do not.
  const announced = (action: () => void) => () => announceLevelChange(internals.status, () => levelOverFit(internals), action);
  // Each action bound once, for its toolbar control and its key alike.
  const zoomIn = announced(() => zoomByStep(internals, zoomStepFactor("zoom-in")));
  const zoomOut = announced(() => zoomByStep(internals, zoomStepFactor("zoom-out")));
  const fit = announced(() => fitToViewport(internals));
  buttons.zoomIn.addEventListener("click", settled(zoomIn));
  buttons.zoomOut.addEventListener("click", settled(zoomOut));
  buttons.fit.addEventListener("click", settled(fit));
  buttons.actualPixels.addEventListener("click", settled(announced(() => showActualPixels(internals))));
  // A close to follow the link is a navigation: focus is the navigation's
  // to place, never returned to the media it leaves. Neither the viewer's
  // return nor the browser's: a modal dialog's close() puts focus back on
  // what had it before showModal(), and nothing outside the modal can take
  // focus first. What had it is made inert for the close, which the
  // browser's focusing steps then pass over, as the preview's own close does.
  buttons.openLink.addEventListener("click", settled(() => {
    const link = internals.link;
    internals.returnFocusTo = null;
    const openedFrom = internals.openedFrom;
    if (openedFrom && !dialog.contains(openedFrom)) whileInert(openedFrom, () => closeViewer(internals));
    else closeViewer(internals);
    link?.click();
  }));

  // Escape arrives as the dialog's `cancel`: it closes through the same path
  // as the close control, at once, rather than leaving the teardown to the
  // native close event, which is queued as a task. That event still comes
  // (a close by any other means) and is a no-op for an open already torn
  // down; by the time it arrives the viewer may be open again (finishClose).
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    closeViewer(internals);
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open) finishClose(internals);
  });

  // Act on a key the viewer handles: a pan, zoom or fit key. Escape is the
  // dialog's `cancel` (it closes the viewer), and an overflowing caption
  // with focus scrolls itself on its scroll keys (see syncOverflow); the
  // browser's own shortcuts (Ctrl/Cmd+0 resets its zoom) stay its own.
  // Shift stays: on many layouts it is what makes `+`.
  const handleKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") return;
    if (event.target === caption && CAPTION_SCROLL_KEYS.has(event.key)) return;
    const pan = keyPan(event);
    if (pan) {
      event.preventDefault();
      endGesture(internals);
      apply(internals, panBy(internals.transform, pan), "now");
    } else if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomIn();
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      zoomOut();
    } else if (event.key === "0" || event.key.toLowerCase() === "f") {
      event.preventDefault();
      fit();
    }
  };
  // While open, the viewer owns the keyboard before any page-level shortcut:
  // a capture listener on the window runs ahead of every one, the
  // document's capture listeners included (the terminal's Escape, Find's
  // keys, the outline's Escape). It acts on what it consumes and stops every
  // key there, so nothing behind the modal sees one; defaults are left to
  // the browser (Escape closes through `cancel`, Tab stays in the modal, the
  // browser's own shortcuts work).
  document.defaultView?.addEventListener("keydown", event => {
    if (!dialog.open) return;
    // The keyboard is in use: focus rings show from here on (see openViewer).
    dialog.removeAttribute("data-pointer-opened");
    handleKey(event);
    event.stopPropagation();
  }, true);

  // Any further press in the viewer, on the media, the backdrop or a toolbar
  // control, means the last backdrop tap was not a lone one: it does not
  // close the viewer under a reader who has gone on using it. Nor does it
  // pair with the next one: a press outside the viewport, which the tracker
  // does not see, breaks the tap sequence too.
  dialog.addEventListener("pointerdown", event => {
    cancelPendingClose(internals);
    if (!viewport.contains(event.target as Node)) internals.tracker.forgetTap();
  }, { capture: true });

  // Safari's trackpad pinch arrives as WebKit gesture events, not as
  // Ctrl+wheel: they zoom the media about the pinch, and are cancelled so the
  // page behind never zooms. `scale` is relative to the gesture's start.
  type TrackpadGesture = Event & { scale: number; clientX: number; clientY: number };
  dialog.addEventListener("gesturestart", event => {
    event.preventDefault();
    const gesture = event as TrackpadGesture;
    cancelPendingClose(internals);
    internals.trackpadPinch = { start: { ...internals.transform }, anchor: toViewport(internals, { x: gesture.clientX, y: gesture.clientY }) };
  });
  dialog.addEventListener("gesturechange", event => {
    event.preventDefault();
    const pinch = internals.trackpadPinch;
    if (!pinch) return;
    const { scale } = event as TrackpadGesture;
    apply(internals, pinchTransform(pinch.start, pinch.anchor, pinch.anchor, scale, scaleLimits(internals)), "settle");
  });
  dialog.addEventListener("gestureend", event => {
    event.preventDefault();
    internals.trackpadPinch = null;
  });

  trackPointers(viewport, () => viewport);

  // On the whole dialog, not only the viewport: over the toolbar or the
  // caption too, a wheel or a trackpad pinch (Ctrl+wheel) zooms the media and
  // never reaches the page, whose zoom it would otherwise change.
  dialog.addEventListener(
    "wheel",
    event => {
      // A caption or toolbar scrolling its own overflow (a very short view)
      // takes a plain wheel; a trackpad pinch (Ctrl+wheel) still zooms.
      if (!event.ctrlKey && (event.target as Element | null)?.closest?.(".is-overflowing")) return;
      event.preventDefault();
      const geometry = measure(internals);
      const factor = Math.exp(-wheelDeltaToPixels(event, WHEEL_LINE_PX, geometry.viewport.height) * WHEEL_ZOOM_RATE);
      const at = toLocalPoint({ x: event.clientX, y: event.clientY }, geometry);
      zoomStepAt(internals, factor, at, "settle", geometry);
    },
    { passive: false },
  );

  // A double-click and a double-tap both fit through the tracker's pairing
  // (gestures.ts), which has the same window as a backdrop tap's settling:
  // the native `dblclick` keeps the system's interval, which can be longer,
  // so the viewer could close before a slower second click. Its default,
  // selecting text, stays prevented.
  viewport.addEventListener("dblclick", event => event.preventDefault());

  // The viewport takes no clicks, and the one a touch ends in must not reach
  // the page: a backdrop tap closes the viewer, and the click the browser
  // then synthesizes would land on whatever lies beneath it.
  viewport.addEventListener(
    "touchend",
    event => {
      if (event.cancelable) event.preventDefault();
    },
    { passive: false },
  );

  // A fold, a rotation or a window resize, whether or not the visual viewport
  // reports one of its own: the dialog takes the new size.
  window.addEventListener("resize", () => internals.visible.measure());
  // That, or the visible viewport changing size, moves the viewport's edges:
  // the media is laid out for them (viewportChanged).
  const Observer = window.ResizeObserver;
  if (Observer) {
    const resized = announceSettledLevel(status, () => internals.level.textContent ?? "");
    new Observer(() => {
      if (!dialog.open) return;
      syncOverflow(internals);
      resized(() => viewportChanged(internals));
    }).observe(viewport);
    // Fit keeps clear of the toolbar and the caption (fitBandsOf), so it
    // changes when either changes size: a toolbar wrapping into another row,
    // a font arriving late. A gesture under way goes on (its own steps read
    // the new fit).
    const bands = new Observer(() => {
      syncOverflow(internals);
      if (dialog.open) resized(() => chromeChanged(internals));
    });
    bands.observe(toolbar);
    bands.observe(caption);
  }

  document.body.appendChild(dialog);
  return internals;
}

// The viewport has a new size: fitted media fits again; a zoom the reader
// chose keeps its scale, with the same point of the media in the centre. One
// that enlarged the media and would now show it smaller than fit has nothing
// left to show, and fits. A command (see apply).
function viewportChanged(internals: ViewerInternals): void {
  const { fitted, laidOut, transform } = internals;
  if (fitted || !laidOut || !internals.content.base) {
    fitToViewport(internals);
    return;
  }
  endGesture(internals);
  const geometry = measure(internals);
  if (transform.scale >= laidOut.fit * (1 - 1e-6) && transform.scale < fitScale(internals, geometry)) {
    fitToViewport(internals);
    return;
  }
  const { width, height } = geometry.viewport;
  const dx = (width - laidOut.size.width) / 2;
  const dy = (height - laidOut.size.height) / 2;
  apply(internals, { ...transform, tx: transform.tx + dx, ty: transform.ty + dy }, "now", geometry);
}

// The chrome fit keeps clear of has a new size: fitted media fits again; a
// zoom the reader chose stays within the pan bound and shows its level against
// the new fit. A gesture under way goes on.
function chromeChanged(internals: ViewerInternals): void {
  if (internals.fitted) fitToViewport(internals);
  else if (internals.content.base) apply(internals, internals.transform, "settle");
}

// The dialog's CSS fills the layout viewport (100dvw × 100dvh). After a page
// pinch-zoom the visible part of the page is smaller and offset within it, and
// a dialog that size would put its toolbar, close included, off-screen. While
// open it is therefore placed on the visual viewport, with the page's zoom in
// `--media-viewer-page-zoom` so the toolbar can keep its usual on-screen size
// (styles.css); on close it falls back to the CSS geometry.
// `visible` is what the visual viewport sizer reports (null once detached).
function fitDialogToVisible(dialog: HTMLDialogElement, visible: VisualViewportMetrics | null): void {
  if (!visible || visible.width === undefined) {
    for (const property of ["left", "top", "width", "height", "--media-viewer-page-zoom"]) dialog.style.removeProperty(property);
    return;
  }
  const scale = visible.scale ?? 1;
  dialog.style.left = `${visible.offsetLeft ?? 0}px`;
  dialog.style.top = `${visible.offsetTop}px`;
  dialog.style.width = `${visible.width}px`;
  dialog.style.height = `${visible.height}px`;
  dialog.style.setProperty("--media-viewer-page-zoom", String(scale > 0 ? scale : 1));
}

// Release `pointerId` from the element that captured it (the viewport, the
// toolbar or the caption a press began on).
function releasePointer(captureOwner: HTMLElement, pointerId: number): void {
  try {
    if (captureOwner.hasPointerCapture(pointerId)) {
      captureOwner.releasePointerCapture(pointerId);
    }
  } catch {
    // Already gone; nothing to release.
  }
}

function makeToolbarButton(action: ZoomAction, extraClass?: string): HTMLButtonElement {
  const label = viewerActionLabel(action);
  const button = document.createElement("button");
  button.type = "button";
  button.className = extraClass ? `media-viewer-button ${extraClass}` : "media-viewer-button";
  button.dataset.zoomAction = action;
  button.setAttribute("aria-label", label);
  button.title = label;
  return button;
}


function openViewer(internals: ViewerInternals, descriptor: ViewerDescriptor, options: ViewerOpenOptions): void {
  // A close whose event has not arrived yet (Escape) is finished first, so
  // the previous open's focus return and hooks run, and run for it alone.
  if (!internals.dialog.open) finishClose(internals);
  lifecycleGeneration += 1;
  cancelPendingClose(internals);
  internals.session += 1;
  internals.contentGeneration += 1;
  const generation = internals.contentGeneration;
  endGesture(internals);
  internals.rest.reset();

  setKind(internals, descriptor.kind);
  internals.link = descriptor.link ?? null;
  internals.returnFocusTo = options.returnFocusTo ?? null;
  internals.afterClose = options.afterClose ?? null;
  internals.content.base = null;
  internals.content.natural = null;
  internals.content.shape = UNKNOWN_SHAPE;
  internals.pending = null;
  internals.transform = { tx: 0, ty: 0, scale: 1 };
  internals.fitted = true;
  internals.level.textContent = "";
  internals.buttons.zoomIn.setAttribute("aria-disabled", "false");
  internals.buttons.zoomOut.setAttribute("aria-disabled", "false");

  syncToolbar(internals);
  syncCaption(internals, descriptor.caption);

  const { stage } = internals;
  stage.removeAttribute("data-zoom-state");
  stage.setAttribute("data-zoom-pending", "");
  stage.classList.remove("is-pixelated");
  stage.style.removeProperty("width");
  stage.style.removeProperty("height");
  stage.style.removeProperty("transform");
  // Hidden until the first fit, so the media never flashes at its natural
  // size in the corner.
  stage.style.visibility = "hidden";

  if (descriptor.kind === "mermaid") {
    const diagram = stageDiagram(descriptor.svg, descriptor.carryBox);
    stage.replaceChildren(diagram.element);
    internals.content = diagram.content;
  } else {
    internals.content.src = descriptor.src;
    internals.content.shape = { box: descriptor.carryBox ?? null, intrinsic: null };
    const image = stageImage(descriptor.alt);
    const settle = () => {
      if (generation !== internals.contentGeneration) return;
      Object.assign(internals.content, settledImage(image, descriptor, internals.content.shape.box));
      fitOnNextFrame(internals, generation);
    };
    image.addEventListener("load", settle, { once: true });
    image.addEventListener("error", settle, { once: true });
    image.src = descriptor.src;
    stage.replaceChildren(image);
  }

  // Read before showModal() moves focus into the dialog, which some browsers
  // (WebKit, after a tap) count as keyboard focus whatever activated it.
  const keyboard = options.viaKeyboard ?? openedByKeyboard(document);
  if (!internals.dialog.open) {
    internals.openedFrom = document.activeElement ?? null;
    internals.dialog.showModal();
  }
  internals.visible.attach();

  if (internals.content.base) fitOnNextFrame(internals, generation);
  // The close button is a sensible initial keyboard target. Its focus ring is
  // for the keyboard: opened by a click or a tap, it shows none until a key
  // is pressed in the viewer (some browsers count programmatic focus after a
  // tap as keyboard focus).
  internals.dialog.toggleAttribute("data-pointer-opened", !keyboard);
  internals.buttons.close.focus({ focusVisible: keyboard } as FocusOptions);
}

// Fit on the next frame, once the dialog has its full-size layout box, unless
// the content of `generation` has been replaced by then.
function fitOnNextFrame(internals: ViewerInternals, generation: number): void {
  requestAnimationFrame(() => {
    if (generation === internals.contentGeneration) fitToViewport(internals);
  });
}

// Whether the viewer is opened from the keyboard: the element that had focus
// as it was activated (the opener, or what kept focus while it was clicked)
// shows a keyboard focus ring.
function openedByKeyboard(document: Document): boolean {
  try {
    return document.activeElement?.matches(":focus-visible") ?? false;
  } catch {
    return false;
  }
}

// Close the dialog and finish at once, rather than on its close event: that
// is queued as a task, and an open in between (a tap's follow-up click
// landing on media) would otherwise have its content cleared and its hooks
// run as the old open's.
function closeViewer(internals: ViewerInternals): void {
  if (internals.dialog.open) internals.dialog.close();
  finishClose(internals);
}

// Tear down the open that just closed, once. The viewer is reused for every
// open, so gesture state is dropped here or it carries into the next one: a
// pointer whose `pointerup` never arrived would leave a phantom finger, and a
// trailing single tap would pair with the first tap of the next open into a
// double-tap.
// End any gesture under way: its pointers, and a trackpad pinch. Each
// command that sets the transform from outside the gesture calls it first
// (see apply), as do an open and a close, since the gesture measured from a
// baseline that no longer holds and its next move would reapply that
// baseline.
function endGesture(internals: ViewerInternals): void {
  internals.tracker.reset();
  internals.deferredPresses.clear();
  internals.trackpadPinch = null;
}

function finishClose(internals: ViewerInternals): void {
  if (internals.lastClosedSession === internals.session) return;
  internals.lastClosedSession = internals.session;
  lifecycleGeneration += 1;
  cancelPendingClose(internals);
  endGesture(internals);
  internals.pointersDown.clear();
  internals.visible.detach();
  internals.rest.reset();
  internals.contentGeneration += 1;
  internals.pending = null;
  const { stage } = internals;
  stage.replaceChildren();
  stage.removeAttribute("data-zoom-state");
  stage.removeAttribute("data-zoom-pending");
  const target = internals.returnFocusTo;
  const afterClose = internals.afterClose;
  internals.returnFocusTo = null;
  internals.afterClose = null;
  internals.link = null;
  // What had focus at showModal() matters only while open (see Open link).
  internals.openedFrom = null;
  const returned = target !== null && document.body.contains(target);
  if (returned) target.focus();
  afterClose?.(returned);
}

// A tap on the empty backdrop closes the viewer only once it has settled: a
// second press within the double-tap interval makes it part of a double-tap
// or double-click, which fits, or of a drag, which pans.
function settleBackdropTap(internals: ViewerInternals): void {
  cancelPendingClose(internals);
  internals.pendingClose = setTimeout(() => {
    internals.pendingClose = null;
    closeViewer(internals);
  }, DOUBLE_TAP_MAX_GAP_MS);
}

function cancelPendingClose(internals: ViewerInternals): void {
  if (internals.pendingClose === null) return;
  clearTimeout(internals.pendingClose);
  internals.pendingClose = null;
}

function setKind(internals: ViewerInternals, kind: MediaKind): void {
  internals.content.kind = kind;
  const isDiagram = kind === "mermaid";
  internals.dialog.setAttribute("aria-label", isDiagram ? "Diagram viewer" : "Image viewer");
  internals.dialog.dataset.mediaKind = kind;
  const closeLabel = isDiagram ? "Close diagram viewer" : "Close image viewer";
  internals.buttons.close.setAttribute("aria-label", closeLabel);
  internals.buttons.close.title = closeLabel;
}

// Show the actions this media has. A control that stays is never moved, since
// taking a focused element out of the document drops its focus, which a live
// edit would otherwise do to a keyboard user mid-task. A focused control that
// goes hands focus to close, the viewer's initial keyboard target.
function syncToolbar(internals: ViewerInternals): void {
  const { buttons, toolbar } = internals;
  const wanted: HTMLElement[] = [
    buttons.zoomOut,
    internals.level,
    buttons.zoomIn,
    buttons.fit,
    ...(internals.content.kind === "raster" ? [buttons.actualPixels] : []),
    ...(internals.link ? [buttons.openLink] : []),
    buttons.close,
  ];
  let lostFocus = false;
  for (const child of Array.from(toolbar.children)) {
    if (wanted.includes(child as HTMLElement)) continue;
    lostFocus ||= child.contains(document.activeElement);
    child.remove();
  }
  // The controls kept are in order, so each missing one goes before the one
  // now at its position.
  wanted.forEach((button, index) => {
    const at = toolbar.children[index] ?? null;
    if (at !== button) toolbar.insertBefore(button, at);
  });
  if (lostFocus) buttons.close.focus();
  // Its content changed: it may overflow now, or no longer, with its own box
  // the same size, which no ResizeObserver reports. The one place actions
  // change, so the one place this is rechecked for them.
  syncOverflow(internals);
}

// Whether the caption and the toolbar each overflow the share of the height
// they get (styles.css): one that does scrolls inside itself and takes the
// input that scrolls it (`is-overflowing`).
// An overflowing caption is also a tab stop, so the keyboard can scroll it
// too (its scroll keys are its own while it has focus); one that stops
// overflowing hands its focus to close.
function syncOverflow(internals: ViewerInternals): void {
  for (const element of [internals.caption, internals.toolbar]) {
    element.classList.toggle("is-overflowing", !element.hidden && element.scrollHeight > element.clientHeight);
  }
  const { caption } = internals;
  if (caption.classList.contains("is-overflowing")) caption.setAttribute("tabindex", "0");
  else if (caption.hasAttribute("tabindex")) {
    const focused = caption.ownerDocument.activeElement === caption;
    caption.removeAttribute("tabindex");
    if (focused) internals.buttons.close.focus();
  }
}

// Toolbar presses kept at once, one per pointer (see settled).
const MAX_TOOLBAR_PRESSES = 8;

// How far a touch on an overflowing toolbar or caption moves before it is
// known to be that element's scroll (mostly vertical) or a pan.
const SCROLL_DECISION_PX = 8;

const CAPTION_SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "]);

// Text only, so a hostile file name stays inert, and as given: the name the
// surface passes is shown unchanged.
function syncCaption(internals: ViewerInternals, caption: string | undefined): void {
  const text = caption ?? "";
  internals.caption.textContent = text;
  internals.caption.hidden = text === "";
  if (text) internals.dialog.setAttribute("aria-describedby", internals.caption.id);
  else internals.dialog.removeAttribute("aria-describedby");
  // As for the toolbar's actions (syncToolbar): new text can overflow a
  // caption whose box keeps its size.
  syncOverflow(internals);
}

// Give the image on show and a replacement still loading the media's name.
function renameImages(internals: ViewerInternals, alt: string): void {
  const shown = internals.stage.querySelector<HTMLImageElement>(":scope > img");
  if (shown) shown.alt = alt;
  if (internals.pending) internals.pending.image.alt = alt;
}

// See MediaViewerSession.replace.
function replaceContent(
  internals: ViewerInternals,
  descriptor: ViewerDescriptor,
  options: Pick<ViewerOpenOptions, "returnFocusTo">,
): void {
  internals.link = descriptor.link ?? null;
  if (options.returnFocusTo !== undefined) internals.returnFocusTo = options.returnFocusTo;
  syncToolbar(internals);
  syncCaption(internals, descriptor.caption);

  // The latest request wins: whatever it asks for, an earlier replacement
  // still loading no longer is the media's current copy.
  if (descriptor.kind === "mermaid") {
    internals.pending = null;
    swapContent(internals, stageDiagram(descriptor.svg, descriptor.carryBox));
    return;
  }
  // The image's source and its name are updated independently: a source
  // already shown, or already loading, is kept, and its name follows the
  // edit either way. A copy of the same source laid out another way (its
  // authored size changed) keeps the zoom only where it carries, as inline
  // zoom does; otherwise the media is shown at fit, the viewer open.
  if (descriptor.src === internals.content.src) {
    internals.pending = null;
    renameImages(internals, descriptor.alt ?? "");
    const copyBox = descriptor.carryBox ?? null;
    const carries = zoomCarriesTo({ box: internals.content.shape.box, intrinsic: null }, { box: copyBox, intrinsic: null });
    if (copyBox) internals.content.shape = { ...internals.content.shape, box: copyBox };
    if (!internals.fitted && !carries) fitToViewport(internals);
    return;
  }
  if (internals.pending?.src === descriptor.src) {
    const pending = internals.pending;
    renameImages(internals, descriptor.alt ?? "");
    // The copy confirms it, and is the one the load settles with: one that
    // has loaded (or failed) meanwhile is settled now.
    pending.copy = descriptor;
    pending.confirmed = true;
    const settle = pending.settle;
    pending.settle = null;
    settle?.();
    return;
  }
  const image = stageImage(descriptor.alt);
  const pending: PendingImage = { src: descriptor.src, image, confirmed: true, settle: null, copy: descriptor };
  internals.pending = pending;
  // Settled at once while the copy confirms the source, else held for it.
  const whenConfirmed = (settle: () => void) => {
    if (internals.pending !== pending) return;
    if (pending.confirmed) settle();
    else pending.settle = settle;
  };
  image.addEventListener("load", () => whenConfirmed(() => {
    const { copy } = pending;
    internals.pending = null;
    swapContent(internals, { element: image, content: { kind: copy.kind, src: copy.src, ...settledImage(image, copy, copy.carryBox ?? null) } });
  }), { once: true });
  // A source that fails to load leaves the content shown, at fit.
  image.addEventListener("error", () => whenConfirmed(() => abandonReplacement(internals)), { once: true });
  image.src = descriptor.src;
}

// What a settled image is measured as, for an open and a replacement alike:
// its intrinsic size (`natural`), the unscaled size it is shown at (`base`:
// that intrinsic size, else the size the surface laid it out at, an SVG with
// only a viewBox, else a default), and its shape (`box`, the copy's own box
// the surface gave, with that intrinsic size).
function settledImage(image: HTMLImageElement, descriptor: { fallbackSize?: Size }, box: Size | null): { natural: Size | null; base: Size; shape: ZoomShape } {
  const natural = naturalSize(image);
  return { natural, base: natural ?? descriptor.fallbackSize ?? DEFAULT_SIZE, shape: { box, intrinsic: natural } };
}

// An image for the stage. The caller sets its source after adding its
// listeners: a cached image can load as soon as it has one.
function stageImage(alt: string | undefined): HTMLImageElement {
  const image = document.createElement("img");
  image.alt = alt ?? "";
  image.decoding = "async";
  image.draggable = false;
  return image;
}

// The new content can be another format (a <picture> picking an SVG where it
// showed a PNG): its actions come with it (see syncToolbar).
// What the stage is to show: its element, and the content it stands for
// (its kind, unscaled size, a raster's intrinsic pixel size and an image's
// source, null for a diagram), known now.
type StageContent = { element: Element; content: ShownContent & { kind: MediaKind; base: Size } };

// Let a replacement still loading go, and show what is on the stage at fit:
// the replacement failed, or the media it was for went.
function abandonReplacement(internals: ViewerInternals): void {
  internals.pending = null;
  fitToViewport(internals);
}

function swapContent(internals: ViewerInternals, { element, content }: StageContent): void {
  endGesture(internals);
  const previous = internals.content.base;
  const { base } = content;
  // The one rule (zoomCarriesTo): the content's own shape where known (not a
  // fallback or default `base` stands in with), and the copy's laid-out box
  // where the surface gives it.
  const keep = previous !== null && !internals.fitted
    && zoomCarriesTo(internals.content.shape, content.shape);
  const { tx, ty, scale } = internals.transform;
  internals.rest.reset();
  // What was on the stage, still loading or not, is replaced. What the new
  // copy leaves unknown (its box on the page, not measured yet; its shape)
  // keeps the last known one, which the first real measurement is then
  // judged against: unknown never overwrites known.
  const last = internals.content.shape;
  internals.contentGeneration += 1;
  internals.stage.replaceChildren(element);
  internals.content = { ...content, shape: { box: content.shape.box ?? last.box, intrinsic: content.shape.intrinsic ?? last.intrinsic } };
  setKind(internals, content.kind);
  syncToolbar(internals);
  if (keep) {
    // Same displayed size: the scale is relative to the new content's size,
    // kept within the new content's zoom range.
    const carried = { tx, ty, scale: (scale * previous.width) / base.width };
    const geometry = measure(internals);
    apply(internals, zoomTo(carried, carried.scale, centreOf(geometry), scaleLimits(internals, geometry)), "now", geometry);
  } else {
    fitToViewport(internals);
  }
}

// A diagram's stage content, for an open and a replacement alike: its clone,
// at the size its viewBox gives it.
// `copyBox` is the box the surface laid this copy out at, when it says.
function stageDiagram(svg: SVGElement, copyBox?: Size | null): StageContent {
  const { clone, size } = cloneDiagram(svg);
  return { element: clone, content: { kind: "mermaid", base: size, natural: null, src: null, shape: { box: copyBox ?? null, intrinsic: size === DEFAULT_SIZE ? null : size } } };
}

// Clone a rendered diagram for the stage. Ids are re-namespaced so internal
// `url(#x)` and `href="#x"` references resolve inside the clone rather than
// to (possibly identical) ids on the live inline SVG. Without this, browsers
// either resolve the references to the wrong SVG or fail to find them at
// all, and Mermaid diagrams render as flat black silhouettes.
function cloneDiagram(svg: SVGElement): { clone: SVGElement; size: Size } {
  const clone = svg.cloneNode(true) as SVGElement;
  remapSvgIds(clone);
  // Restore explicit dimensions from viewBox. The inline SVG has had its
  // sizing stripped for the preview, so the clone would otherwise render at
  // the SVG default (300×150).
  let size: Size | null = null;
  const parts = (clone.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (parts.length === 4 && parts.every(n => Number.isFinite(n)) && parts[2]! > 0 && parts[3]! > 0) {
    size = { width: parts[2]!, height: parts[3]! };
    clone.setAttribute("width", String(size.width));
    clone.setAttribute("height", String(size.height));
  } else {
    const width = Number.parseFloat(clone.getAttribute("width") ?? "");
    const height = Number.parseFloat(clone.getAttribute("height") ?? "");
    if (width > 0 && height > 0) size = { width, height };
  }
  if (!size) {
    const rect = svg.getBoundingClientRect();
    size = rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : DEFAULT_SIZE;
  }
  for (const property of ["max-width", "max-height", "aspect-ratio", "width", "height"]) {
    clone.style.removeProperty(property);
  }
  return { clone, size };
}

// The viewport (its client position and size) and the bands fit keeps clear
// of, as laid out now: read once per step (a toolbar control, a key, a wheel
// notch, a fit), and shared by everything the step derives from them.
// `fitBands` are what fit keeps clear of (see fitBandsOf); `panBands` the area the
// pan bound keeps the media in, as bands: the largest part of the viewport
// the caption and the toolbar leave uncovered (see panArea).
type Geometry = { left: number; top: number; viewport: Size; fitBands: Bands; panBands: Bands };

function measure(internals: ViewerInternals): Geometry {
  const rect = internals.viewport.getBoundingClientRect();
  // The chrome's boxes, read once for both bands.
  const chrome = chromeBoxes(internals);
  return {
    left: rect.left,
    top: rect.top,
    viewport: { width: rect.width, height: rect.height },
    fitBands: fitBandsOf(chromeBands(chrome, rect), rect),
    panBands: panArea(chrome, rect),
  };
}

// The caption's box (null while it is hidden) and the toolbar's.
type ChromeBoxes = { caption: DOMRect | null; toolbar: DOMRect };

function chromeBoxes(internals: ViewerInternals): ChromeBoxes {
  return {
    caption: internals.caption.hidden ? null : internals.caption.getBoundingClientRect(),
    toolbar: internals.toolbar.getBoundingClientRect(),
  };
}

function fitScale(internals: ViewerInternals, geometry: Geometry): number {
  return internals.content.base ? fitTransform(internals.content.base, geometry.viewport, geometry.fitBands).scale : 1;
}

function toViewport(internals: ViewerInternals, point: Point): Point {
  return toLocalPoint(point, internals.viewport.getBoundingClientRect());
}

// Whether a client point is on the caption shown across the top.
// Whether `point` is on the viewer's chrome: the caption's text, or the
// toolbar.
function onChrome(internals: ViewerInternals, point: Point): boolean {
  const within = (element: HTMLElement) => {
    if (element.hidden) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
  };
  return within(internals.caption) || within(internals.toolbar);
}

// The media's displayed rectangle in client coordinates.
function mediaRect(internals: ViewerInternals) {
  if (!internals.content.base) return null;
  const rect = internals.viewport.getBoundingClientRect();
  const { tx, ty, scale } = internals.transform;
  return { left: rect.left + tx, top: rect.top + ty, ...scaledSize(internals.content.base, scale) };
}

// The media's laid-out size at `scale`: its base size scaled. The one
// reading for the stage's layout size, the media's rectangle and the
// pixelation test.
function scaledSize(base: Size, scale: number): Size {
  return { width: base.width * scale, height: base.height * scale };
}

// The single choke point for moving the media: every route — drag, pinch,
// wheel, toolbar, keyboard — is bounded here by construction, keeping at
// least PAN_KEEP_VISIBLE of it on screen, in both input modes. A transform
// set at once ("now") is set by a command from outside a gesture (a fit, a
// step, a key, actual pixels, a swap, a resize). Each command ends any
// gesture under way itself, first thing, before anything that can return
// early (no media size yet, a step at a limit): the command is the one
// owner of that, so no gesture goes on measuring from a baseline that no
// longer holds.
// `clearOf` is what the pan bound keeps the media clear of: the chrome as it
// is, for every pan and zoom; a fit passes the bands it fitted between, so
// the bound never moves a fit off the place it chose (in a view too short
// for fit to keep clear of the chrome, it centres the media in the whole).
function apply(internals: ViewerInternals, next: ZoomTransform, mode: CommitMode, measured?: Geometry, clearOf?: Bands): void {
  if (!internals.content.base) {
    return;
  }
  const geometry = measured ?? measure(internals);
  const bounded = boundKeepVisible(next, internals.content.base, geometry.viewport, clearOf ?? geometry.panBands);
  // Only a move away from it ends the fit: a step that cannot change the
  // scale (zoom out at the minimum) leaves fitted media to fit a new size.
  if (!transformsClose(bounded, internals.transform)) internals.fitted = false;
  internals.transform = bounded;
  internals.laidOut = { size: geometry.viewport, fit: fitScale(internals, geometry) };
  updatePixelation(internals, geometry);
  syncLevel(internals, geometry);
  internals.rest.show(bounded, mode);
}

// The zoom relative to fit (see announce.ts).
function levelOverFit(internals: ViewerInternals, geometry = measure(internals)): number {
  if (!internals.content.base) return 1;
  return internals.transform.scale / fitScale(internals, geometry);
}

// The level shown, and zoom in and out marked unavailable at the limits. They
// stay focusable (`aria-disabled`, not `disabled`): a control that loses focus
// as it is pressed would drop the keyboard out of the dialog.
function syncLevel(internals: ViewerInternals, geometry: Geometry): void {
  // Runs on every gesture frame: only what changed is written.
  const text = zoomLevelLabel(levelOverFit(internals, geometry));
  if (internals.level.textContent !== text) internals.level.textContent = text;
  const { min, max } = scaleLimits(internals, geometry);
  const { scale } = internals.transform;
  markZoomLimits(internals.buttons.zoomIn, internals.buttons.zoomOut, scale, max, scale <= min * (1 + 1e-6));
}

// The bands fitted media keeps clear of: the caption across the top and the
// toolbar across the bottom, as laid out now. Ignored when they would leave
// less than half the viewport (a short landscape phone), where the media is
// better fitted larger, under them.
// What the caption (across the top) and the toolbar (across the bottom)
// cover of the viewport, each within it.
function chromeBands({ caption, toolbar }: ChromeBoxes, viewport: DOMRect): Bands {
  return {
    top: caption && caption.height > 0 ? clamp(caption.bottom - viewport.top, 0, viewport.height) : 0,
    bottom: toolbar.height > 0 ? clamp(viewport.bottom - toolbar.top, 0, viewport.height) : 0,
  };
}

// The largest stretch of the viewport's height that neither the caption nor
// the toolbar covers, as bands above and below it: between them, or, in a
// view they nearly fill, above the caption or below the toolbar (where its
// margin is). The pan bound keeps media there, so some always shows outside
// the chrome; with no stretch uncovered at all, the whole viewport.
function panArea({ caption, toolbar }: ChromeBoxes, viewport: DOMRect): Bands {
  const covered = [toolbar, caption]
    .filter((rect): rect is DOMRect => rect !== null && rect.height > 0)
    .map(rect => ({ top: clamp(rect.top - viewport.top, 0, viewport.height), bottom: clamp(rect.bottom - viewport.top, 0, viewport.height) }))
    .sort((a, b) => a.top - b.top);
  let best = { top: 0, bottom: 0 };
  let from = 0;
  for (const span of [...covered, { top: viewport.height, bottom: viewport.height }]) {
    if (span.top - from > best.bottom - best.top) best = { top: from, bottom: span.top };
    from = Math.max(from, span.bottom);
  }
  return best.bottom > best.top ? { top: best.top, bottom: viewport.height - best.bottom } : { top: 0, bottom: 0 };
}

// What fit keeps the media clear of: the chrome, unless together it would
// take more than half the height (a short landscape phone), where the media
// is fitted larger beneath it. Fit only: the pan bound always keeps clear of
// the chrome itself.
function fitBandsOf(chrome: Bands, viewport: DOMRect): Bands {
  return chrome.top + chrome.bottom > viewport.height / 2 ? { top: 0, bottom: 0 } : chrome;
}

// See `rasterEnlarged`. Only once zoomed in past fit: at fit (including a
// small image the fit enlarges) and below it the browser smooths.
function updatePixelation(internals: ViewerInternals, geometry: Geometry): void {
  const { natural, base } = internals.content;
  const scale = internals.transform.scale;
  const enlarged =
    internals.content.kind === "raster" &&
    natural !== null &&
    base !== null &&
    scale > fitScale(internals, geometry) * (1 + 1e-6) &&
    rasterEnlarged(natural, scaledSize(base, scale), devicePixelScale(window));
  internals.stage.classList.toggle("is-pixelated", enlarged);
}

// The zoom range for the media on show (see `viewerScaleLimits`).
function scaleLimits(internals: ViewerInternals, geometry = measure(internals)): ScaleLimits {
  // Unknown content gets the plain range: an empty size fits at 1.
  const actual = actualPixels(internals);
  return viewerScaleLimits(internals.content.base ?? { width: 0, height: 0 }, geometry.viewport, actual, geometry.fitBands);
}

// The scale "1:1 actual pixels" shows raster media at; null for other media.
function actualPixels(internals: ViewerInternals): number | null {
  if (internals.content.kind !== "raster" || !internals.content.base || !internals.content.natural) return null;
  return actualPixelsScale(devicePixelScale(window), internals.content.natural.width, internals.content.base.width);
}

function centreOf({ viewport }: Geometry) {
  return { x: viewport.width / 2, y: viewport.height / 2 };
}

// A line-scrolling wheel's line, for zoom: 16px (see wheelDeltaToPixels; a
// page is the viewport's height).
const WHEEL_LINE_PX = 16;

// A step from the toolbar or a key, about the centre. Like every command, it
// ends a gesture under way first.
function zoomByStep(internals: ViewerInternals, factor: number): void {
  endGesture(internals);
  const geometry = measure(internals);
  zoomStepAt(internals, factor, centreOf(geometry), "now", geometry);
}

// A zoom step by `factor` about `at`, from a control, a key or the wheel. A
// step that cannot change the scale (at a limit) changes nothing at all: it
// does not move the media (the pan bound is not applied again) and leaves
// fitted media fitted.
function zoomStepAt(internals: ViewerInternals, factor: number, at: Point, mode: CommitMode, geometry: Geometry): void {
  const next = zoomAt(internals.transform, factor, at, scaleLimits(internals, geometry));
  if (Math.abs(next.scale - internals.transform.scale) < 1e-9) return;
  apply(internals, next, mode, geometry);
}

// Like every function that sets the transform, it ends a gesture under way
// first, before anything that can return early (no media size yet).
function fitToViewport(internals: ViewerInternals): void {
  endGesture(internals);
  if (!internals.content.base) {
    return;
  }
  const geometry = measure(internals);
  apply(internals, fitTransform(internals.content.base, geometry.viewport, geometry.fitBands), "now", geometry, geometry.fitBands);
  internals.fitted = true;
}

function showActualPixels(internals: ViewerInternals): void {
  endGesture(internals);
  const scale = actualPixels(internals);
  if (scale === null) return;
  const geometry = measure(internals);
  apply(internals, zoomTo(internals.transform, scale, centreOf(geometry), scaleLimits(internals, geometry)), "now", geometry);
}

function remapSvgIds(svg: SVGElement): void {
  cloneCounter += 1;
  const ns = `mv${cloneCounter}-`;
  const idMap = new Map<string, string>();

  for (const el of Array.from(svg.querySelectorAll("[id]"))) {
    const oldId = el.getAttribute("id");
    if (!oldId) continue;
    const newId = ns + oldId;
    idMap.set(oldId, newId);
    el.setAttribute("id", newId);
  }
  if (svg.hasAttribute("id")) {
    const oldId = svg.getAttribute("id") ?? "";
    const newId = ns + oldId;
    idMap.set(oldId, newId);
    svg.setAttribute("id", newId);
  }

  if (idMap.size === 0) {
    return;
  }

  const elements: Element[] = [svg, ...Array.from(svg.querySelectorAll("*"))];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      let value = attr.value;
      if (value.includes("url(#")) {
        value = value.replace(/url\(#([^)]+)\)/g, (_match, id: string) => {
          return `url(#${idMap.get(id) ?? id})`;
        });
      }
      if ((attr.name === "href" || attr.localName === "href") && value.startsWith("#")) {
        const oldId = value.slice(1);
        const newId = idMap.get(oldId);
        if (newId) value = "#" + newId;
      }
      if (value !== attr.value) {
        el.setAttribute(attr.name, value);
      }
    }
  }

  // Mermaid embeds a `<style>` block whose selectors are scoped by the SVG
  // root id (e.g. `#mermaid-12345 .node rect { fill: ... }`). When we remap
  // the root id, the embedded selectors no longer match and the diagram
  // renders without fills (boxes look solid black). Rewrite #oldId
  // references inside every <style> element to use the new id.
  const styleElements = Array.from(svg.querySelectorAll("style"));
  for (const styleEl of styleElements) {
    const original = styleEl.textContent ?? "";
    if (!original) continue;
    let updated = original;
    for (const [oldId, newId] of idMap) {
      const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Replace `#oldId` not followed by another identifier character so we
      // don't match a prefix of a longer id.
      updated = updated.replace(new RegExp(`#${escaped}(?![\\w-])`, "g"), `#${newId}`);
    }
    if (updated !== original) {
      styleEl.textContent = updated;
    }
  }
}
