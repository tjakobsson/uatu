// Inline zoom: scale and pan media inside the box it occupies at fit, with an
// overlay toolbar (zoom out, zoom in, fit, expand) beside its activator.
//
// Markup, built by `createInlineFrame`:
//
//   span.media-zoom-frame          takes the media's at-fit layout, and is
//                                  locked to it while zoomed
//     span.media-zoom-clip         the box a zoom is clipped to: no box of its
//                                  own at fit, the frame's box while zoomed
//       <activator>
//         … .media-zoom-stage      the element that is transformed
//     span.media-zoom-toolbar      beside the clip, never inside the activator
//                                  or clipped, so on narrow media it can sit
//                                  outside the frame (`is-compact`)
//
// The activator is the one focusable, named element for the media: a diagram's
// button, an image's enclosing link, or the image itself made a button.
//
// Input follows the input type, not the UI mode. Mouse and pen: the toolbar,
// and dragging once zoomed past fit. Touch: a pinch zooms; at fit one finger
// scrolls the page (`touch-action: pan-x pan-y`, plus a non-passive listener
// that claims a second finger before the browser can turn it into a page
// pinch), and once zoomed `touch-action: none` gives one finger the pan. There
// is deliberately no `wheel` listener, so inline media can never hold up a
// scroll or react to a trackpad pinch.
//
// Rendering commits at rest, as in the viewer: while input runs the stage
// moves through `transform`; COMMIT_DELAY_MS after it stops the stage is laid
// out at its scaled size. The committed state is `data-zoom-state` on the
// frame, relative to the fit box (fit is `{"tx":0,"ty":0,"scale":1}`), and
// `data-zoom-pending` marks a commit still to come.

import { escapeHtmlAttribute } from "../shared/html";
import { hasLinkModifier } from "../shared/link-click";
import { ZOOM_ACTIONS, zoomStepFactor, type ZoomAction, type ZoomStepAction } from "./actions";
import { announceLevelChange, createZoomStatus } from "./announce";
import { capturePointer, consumeForZoom, GestureTracker, pointerPoint, touchPoint } from "./gestures";
import { COMPACT_MEDIA_PX, devicePixelScale, isMermaidIdentity, isSmallMedia, naturalSize, rasterEnlarged, zoomCarriesTo, type MediaKind } from "./media";
import { type CommitMode, gestureZoom, keyPan, markZoomLimits, panBy, RestCommit, writeZoomState } from "./motion";
import { placeCompactToolbar, ToolbarScrollWatch, verticalScroller } from "./toolbar-placement";
import { boundCover, clamp, MAX_SCALE, toLocalPoint, transformsEqual, zoomAt, type ClientBox, type Size, type ZoomTransform } from "./transform";

export const FRAME_CLASS = "media-zoom-frame";
export const CLIP_CLASS = "media-zoom-clip";
export const ACTIVATOR_CLASS = "media-zoom-activator";
export const STAGE_CLASS = "media-zoom-stage";
const TOOLBAR_CLASS = "media-zoom-toolbar";
// No inline controls: media under SMALL_MEDIA_PX on a side, and every frame
// until its controller has measured it. Built in, so hover can never show a
// toolbar before the media is known to be large enough for one.
const SMALL_CLASS = "is-small";
const SHRUNK_CLASS = "is-shrunk";
// A diagram drawn below this share of its own size has text too small to read.
const READABLE_SHARE = 0.7;
// Media narrower than COMPACT_MEDIA_PX, whose toolbar would cover it: the
// toolbar sits outside the frame, above it or, without room there, below.
const COMPACT_CLASS = "is-compact";
// Zoomed by touch: fit and expand show while zoomed, as on a touch-only
// device, also where the primary pointer hovers (a touchscreen laptop), since
// a finger leaves no hover to show them by.
const TOUCH_ZOOMED_CLASS = "is-touch-zoomed";
// What activating framed media does, for an activator whose name is its own.
const OPENS_VIEWER = "Opens in the fullscreen viewer";

// Inline zoom runs from fit (1, relative to the fit box) to the viewer's maximum.
const INLINE_LIMITS = { min: 1, max: MAX_SCALE };
const FIT_EPSILON = 1e-3;
const FIT: ZoomTransform = { tx: 0, ty: 0, scale: 1 };
const TOUCH_AT_FIT = "pan-x pan-y";

// The tracker calls a pointer's or a touch's later events make alike.
type TrackPhase = "move" | "up" | "cancel";

// The inline toolbar's actions, in order (names in actions.ts).
const TOOLBAR: readonly ZoomAction[] = ["zoom-out", "zoom-in", "fit", "expand"];

// The toolbar's one markup, for frames built in the DOM and frames rendered
// as HTML alike, its group named after the media it zooms. The glyphs are
// CSS-generated: the frame adds no text for Find to index.
// Expand is for a pointer: on the keyboard Enter on the media itself opens the
// viewer, and a second tab stop for the same action would only be passed by.
function toolbarHtml(mediaName: string): string {
  const name = mediaName.trim();
  const label = name ? `Zoom controls for ${escapeHtmlAttribute(name)}` : "Zoom controls";
  return (
    `<span class="${TOOLBAR_CLASS}" role="group" aria-label="${label}">` +
    TOOLBAR.map(action => {
      const { label } = ZOOM_ACTIONS[action];
      return `<button type="button" class="media-zoom-button media-zoom-${action}" data-zoom-action="${action}" aria-label="${label}" title="${label}"${action === "expand" ? ' tabindex="-1"' : ""}></button>`;
    }).join("") +
    "</span>"
  );
}

// A fluid frame that takes its image's percentage width, which the image
// then fills (see syncFluid).
const FLUID_PERCENT_CLASS = "is-fluid-percentage";

export type InlineZoomOptions = {
  // Read each time it matters, so a getter can follow media whose format is
  // known only once it loads (a <picture> picks its source then).
  kind: MediaKind;
  // Open the fullscreen viewer on this media, at fit. `opener` is the control
  // used: the activator, or the expand control (see `viewerFocusReturn`).
  // `viaKeyboard` is how the reader activated it, read from the activation
  // itself: a key, or a click with no pointer detail (Enter on a button or a
  // link), rather than a pointer's click or tap.
  open: (opener: HTMLElement, viaKeyboard: boolean) => void;
  // Whether the media may zoom now, read on each input; omitted, always. A
  // surface that leaves media on screen after it stopped presenting it (the
  // preview, while the next file loads) refuses zoom there.
  active?: () => boolean;
  // The media's fit box depends on the view's height as well as its
  // container's width (the image file preview caps it at a share of the
  // view's height): a zoom is laid out again, relative to fit, when the
  // view's height changes. Omitted, only the container's width counts.
  fitFollowsViewHeight?: boolean;
  // Scroll `scroller` by `by` px for the reader: a touch pan handed on at the
  // media's edge (see handOffScroll). A surface whose scroller has its own
  // position owner (chat's transcript) passes it the scroll, so that owner
  // stays the one writer and counts it as the reader's. Omitted, the
  // controller scrolls the scroller itself.
  scrollForReader?: (scroller: HTMLElement, by: number) => void;
  // Whether the media shows its real source now, not a stand-in the surface
  // put in its place (the preview's off-screen SVG placeholder), read when
  // its intrinsic size matters. A stand-in's size says nothing about the
  // media's shape: none is recorded or compared then. Omitted, always real.
  showsRealSource?: () => boolean;
  // Told each time the media's own box (InlineZoom.ownBox) becomes known or
  // changes, a resize alone included, so a surface can let an open viewer
  // decide again whether its zoom carries.
  onOwnBoxChange?: () => void;
  // Whether a load of the media is its own, read as it arrives: a surface
  // that knows a load can be stale (the preview: a request of a responsive
  // image's earlier selection finishing late) says no for one, and the
  // controller then changes nothing for it (no fluid layout, no
  // pixelation), as the surface itself changes no zoom state for it.
  // Omitted, every load is.
  loadBelongs?: () => boolean;
  // Pre-read layout container (from `findLayoutContainer`) and side margins
  // for percentage-width images, so a batch mount can read every image's
  // styles before any DOM write and avoid interleaving writes with reads.
  layoutContainer?: Element | null;
  fluidMargins?: { left: number; right: number };
};

// A zoom away from fit, with the fit box it was taken against and the media's
// last real shape. The box (the border box the media is laid out at) scales
// the pan; `content` is its content box then, as every shape and the
// small-media test are measured (ownBox). The real shape is the content box and
// intrinsic size last seen while the real source showed (see showsRealSource;
// intrinsic is null for media without one: a diagram, an SVG with only a
// viewBox): a box laid out around a stand-in (an SVG sized by one authored
// dimension takes the other from the placeholder) and a stand-in's own size
// are no shape, so a zoom carried while a stand-in shows keeps the shape it
// had. The intrinsic size shows the shape the box alone does not when the
// page fixes the box (an image with explicit width and height).
// `touch` says a touch zoomed it, which shows its fit and expand controls
// where the primary pointer hovers (see TOUCH_ZOOMED_CLASS).
export type InlineZoomState = { transform: ZoomTransform; box: Size; content: Size; realBox: Size | null; intrinsic: Size | null; touch: boolean };

export type InlineZoom = {
  readonly frame: HTMLElement;
  transform(): ZoomTransform;
  fit(): void;
  // The zoom to carry to a re-rendered copy of this media; null at fit.
  snapshot(): InlineZoomState | null;
  // The media's own box, the one measure a surface gives the viewer to
  // decide whether its zoom carries to a newer copy: its content box, the
  // drawable box (no margins, no border or padding), which is also what
  // decides whether it is small media inline; as laid out now at fit
  // (zoomed, the box held since zooming began, which the media is laid out
  // at), and only from a real source that has rendered (null
  // while a stand-in shows, or before an image has loaded, whose box is no
  // shape; or before the media has a box). A surface asks again once its
  // media loads.
  ownBox(): Size | null;
  // Whether the reader has set this media's zoom: zoomed, panned or pinched
  // it, or fitted it from a zoom, with a control, a key or a gesture, each
  // only where it changed the zoom. Not whether it is zoomed: a carried zoom,
  // a restore or a refit is no reader choice, and Fit away from fit is one. A surface lets it supersede a zoom it carried.
  readerChoseZoom(): boolean;
  // Apply a carried zoom against this media's fit box, scaling the pan to
  // it. False, leaving the media at fit, when its shape changed (the box's
  // or the intrinsic aspect ratio is not the saved one's, see
  // `sameAspectRatio`) or it is now small media, which never zooms inline.
  restore(state: InlineZoomState): boolean;
  // The media's source was swapped in place and has loaded: lay it out at
  // fit again and keep the zoom if its shape held.
  refit(): void;
  // The surface presents this media again after a while it did not (an image
  // file selected again before another one mounted): what was laid out
  // meanwhile, which the controller ignored, is taken in: the media is
  // measured again at fit (small media, fluid sizing), or a zoom refitted.
  relayout(): void;
  // This frame has been replaced (a re-render of the body, a diagram
  // re-rendered in place): stop observing it and its container, which would
  // otherwise keep it alive. `snapshot` still answers, for the copy that
  // replaces it.
  dispose(): void;
};

const controllers = new WeakMap<HTMLElement, InlineZoom>();

// Wrap `activator` in a frame with a toolbar beside it. `stage` is the
// element to transform: the activator itself, or media inside it.
// `mediaName` names the toolbar's group; by default an image's alt text.
// Idempotent: an activator already framed returns its frame.
export function createInlineFrame(activator: HTMLElement, stage: Element, mediaName?: string): HTMLElement {
  const existing = activator.parentElement;
  if (existing?.classList.contains(CLIP_CLASS) && existing.parentElement?.classList.contains(FRAME_CLASS)) {
    return existing.parentElement;
  }
  const document = activator.ownerDocument;
  // What framing changes, so releaseInlineFrame can put it back.
  const attributes: [Element, string, string | null][] = [];
  const remember = (element: Element, ...names: string[]) => {
    for (const name of names) attributes.push([element, name, element.getAttribute(name)]);
  };
  remember(activator, "tabindex", "role", "aria-describedby", "aria-label", "aria-description");
  activator.classList.add(ACTIVATOR_CLASS);
  stage.classList.add(STAGE_CLASS);
  // The media's one tab stop is its activator, in the natural tab order:
  // nothing inside it (an image or a <picture> in a link, an image in a
  // <picture>) keeps a tab stop of its own, and an author's `tabindex` on it
  // (sanitizing keeps them) neither takes it out of the order nor moves it
  // ahead, which would carry Tab away from its toolbar. A link or a button
  // takes its natural place; anything else is made a tab stop there. Each
  // inner `tabindex` is remembered as it is removed.
  for (const inner of Array.from(activator.querySelectorAll("[tabindex]"))) {
    remember(inner, "tabindex");
    inner.removeAttribute("tabindex");
  }
  if (activator.tagName !== "BUTTON" && activator.tagName !== "A") {
    activator.setAttribute("tabindex", "0");
    activator.setAttribute("role", "button");
  } else {
    activator.removeAttribute("tabindex");
  }
  // The activator is the media's one named control. A name the author gave
  // it (its own label, a title, an image's alt, a linked image's alt) stays,
  // and a description says that activating it opens the viewer, which an
  // image or a link would not otherwise tell. A description the author linked
  // to the image (`aria-describedby`, which document sanitizing keeps) is the
  // image's own: it moves to the activator when that is the image's link or
  // <picture>, since only the focused control's is read, and it takes
  // precedence over ours, so ours is not added. Media with no name is named
  // after the action, which then needs no description; so does a button,
  // which names its own.
  // Every description on the way in is kept, the link's, a <picture>'s
  // between them and the image's: outermost first, as each encloses the
  // next, each id once.
  if (stage !== activator) {
    const chain: Element[] = [];
    for (let node: Element | null = stage; node; node = node === activator ? null : node.parentElement) chain.unshift(node);
    const ids = chain.flatMap(element => element.getAttribute("aria-describedby")?.trim().split(/\s+/) ?? []).filter(Boolean);
    if (ids.length > 0) activator.setAttribute("aria-describedby", Array.from(new Set(ids)).join(" "));
  }
  if (!hasAuthoredName(activator)) activator.setAttribute("aria-label", "Open image in fullscreen viewer");
  else if (activator.tagName !== "BUTTON" && !activator.hasAttribute("aria-describedby")) activator.setAttribute("aria-description", OPENS_VIEWER);

  // The one frame skeleton (inlineFrameHtml), with the activator moved into
  // its clip.
  const template = document.createElement("template");
  template.innerHTML = inlineFrameHtml("", mediaName ?? (stage.tagName === "IMG" ? stage.getAttribute("alt") ?? "" : ""));
  const frame = template.content.firstElementChild as HTMLElement;
  activator.replaceWith(frame);
  childWithClass(frame, CLIP_CLASS)!.append(activator);
  framings.set(frame, { activator, stage, attributes });
  return frame;
}

// What createInlineFrame changed for a frame: the elements it marked, and
// the attributes it set, each with the value it had.
const framings = new WeakMap<HTMLElement, { activator: HTMLElement; stage: Element; attributes: [Element, string, string | null][] }>();

// Undo createInlineFrame, for media that is no longer zoomable where it is (a
// <picture> whose only source stopped matching): its controller lets go, the
// frame gives its place back to the activator, and the activator and the
// media are as they were. Returns the activator; null for a frame that
// createInlineFrame did not make here.
export function releaseInlineFrame(frame: HTMLElement): HTMLElement | null {
  const framing = framings.get(frame);
  if (!framing) return null;
  framings.delete(frame);
  const zoom = controllers.get(frame);
  if (zoom) {
    zoom.fit();
    zoom.dispose();
    controllers.delete(frame);
  }
  frame.replaceWith(framing.activator);
  for (const [element, name, value] of framing.attributes) {
    if (value === null) element.removeAttribute(name);
    else element.setAttribute(name, value);
  }
  framing.activator.classList.remove(ACTIVATOR_CLASS);
  framing.stage.classList.remove(STAGE_CLASS);
  return framing.activator;
}

// The same frame as HTML, for surfaces that render markup as strings (chat).
// `activatorHtml` is the activator, already carrying ACTIVATOR_CLASS, with
// STAGE_CLASS on itself or on the media inside it; it must be a button or a
// link, since only `createInlineFrame` makes other elements focusable.
// `mediaName` names the toolbar's group.
export function inlineFrameHtml(activatorHtml: string, mediaName = ""): string {
  return `<span class="${FRAME_CLASS} ${SMALL_CLASS}"><span class="${CLIP_CLASS}">${activatorHtml}</span>${toolbarHtml(mediaName)}</span>`;
}

// A frame's activator: the one focusable, named element for its media.
export function activatorOf(frame: Element): HTMLElement | null {
  const clip = childWithClass(frame, CLIP_CLASS);
  return clip && childWithClass(clip, ACTIVATOR_CLASS);
}

export function attachInlineZoom(frame: HTMLElement, options: InlineZoomOptions): InlineZoom {
  const existing = controllers.get(frame);
  if (existing) {
    return existing;
  }
  const controller = new InlineController(frame, options);
  controllers.set(frame, controller);
  return controller;
}

// The controller attached to a frame, if any.
export function inlineZoomOf(frame: HTMLElement): InlineZoom | null {
  return controllers.get(frame) ?? null;
}

// Where focus goes when the viewer an inline frame's control opened closes.
// An inline toolbar is shown only while focus or the pointer is on its media,
// so expand can take focus only once its activator has it: focus returns to
// the activator (`returnFocusTo`), and `afterReturn` moves it on to expand
// when expand opened the viewer. Where expand stays hidden (touch, or a
// diagram, at fit)
// focus stays on the activator. An opener outside a frame is returned to.
export function viewerFocusReturn(opener: HTMLElement): { returnFocusTo: HTMLElement; afterReturn: () => void } {
  const frame = opener.closest<HTMLElement>(`.${FRAME_CLASS}`);
  const viaExpand = opener.matches(EXPAND_SELECTOR);
  return {
    returnFocusTo: (frame && activatorOf(frame)) ?? opener,
    afterReturn: () => {
      // The activator focus returned to: the one given, or a re-rendered
      // copy's that replaced it (see MediaViewerSession.replace).
      const returned = opener.ownerDocument.activeElement;
      const returnedFrame = returned?.classList.contains(ACTIVATOR_CLASS) ? returned.closest(`.${FRAME_CLASS}`) : null;
      if (!viaExpand || !returnedFrame) return;
      childWithClass(returnedFrame, TOOLBAR_CLASS)?.querySelector<HTMLElement>(`${EXPAND_SELECTOR}:not([aria-hidden])`)?.focus();
    },
  };
}

const EXPAND_SELECTOR = '[data-zoom-action="expand"]';

// Take a frame, and its media, out of the page for good: its controller is
// released first, or its observers would keep watching the frame's container.
export function removeInlineFrame(frame: HTMLElement): void {
  inlineZoomOf(frame)?.dispose();
  frame.remove();
}

function hasAuthoredName(element: HTMLElement): boolean {
  const named = (candidate: Element) =>
    Boolean(
      candidate.getAttribute("aria-label")?.trim() ||
        candidate.getAttribute("aria-labelledby")?.trim() ||
        candidate.getAttribute("title")?.trim() ||
        (candidate.tagName === "IMG" && candidate.getAttribute("alt")?.trim()),
    );
  if (named(element)) return true;
  if (element.tagName === "IMG") return false;
  return Boolean(element.textContent?.trim()) || Array.from(element.querySelectorAll("img, svg")).some(named);
}

// An element's laid-out content box: its border box less borders and padding
// (withoutEdges, the one clamp at zero).
function contentBox(element: Element): Size {
  const { width, height } = element.getBoundingClientRect();
  return withoutEdges({ width, height }, boxEdges(element));
}

// What an element's border and padding take across and down, in px: the
// part of its border box that is not its content.
function boxEdges(element: Element): Size {
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
  const edges = (...sides: string[]) => sides.reduce((sum, side) => sum + (Number.parseFloat(style?.getPropertyValue(side) ?? "") || 0), 0);
  return {
    width: edges("border-left-width", "border-right-width", "padding-left", "padding-right"),
    height: edges("border-top-width", "border-bottom-width", "padding-top", "padding-bottom"),
  };
}

// A border box less its border and padding: its content box.
function withoutEdges(box: Size, edges: Size): Size {
  return { width: Math.max(0, box.width - edges.width), height: Math.max(0, box.height - edges.height) };
}

const SIDES = ["top", "right", "bottom", "left"] as const;

// An element's computed margins, in px.
function margins(element: Element): Record<(typeof SIDES)[number], number> {
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
  const side = (name: string) => Number.parseFloat(style?.getPropertyValue(`margin-${name}`) ?? "") || 0;
  return { top: side("top"), right: side("right"), bottom: side("bottom"), left: side("left") };
}

// The polite status region inline zoom announces levels through: one per
// page, outside every surface, so Find never indexes what it says.
function inlineStatus(document: Document): HTMLElement {
  const existing = document.body.querySelector<HTMLElement>(":scope > .media-zoom-status");
  if (existing) return existing;
  const region = createZoomStatus(document, "media-zoom-status");
  document.body.append(region);
  return region;
}




// The box whose width lays out `element`: its nearest ancestor that has a
// box of its own. An inline parent (an image inside `*emphasis*`) or a
// `display: contents` one has none to observe: its size never changes, while
// the block around it still narrows the media. An optional `displayCache`
// lets a batch mount read each shared ancestor's computed display once.
export function findLayoutContainer(element: Element, displayCache?: Map<Element, string>): Element | null {
  const view = element.ownerDocument.defaultView;
  for (let node = element.parentElement; node; node = node.parentElement) {
    let display = displayCache?.get(node);
    if (display === undefined) {
      display = view?.getComputedStyle?.(node).getPropertyValue("display") ?? "";
      displayCache?.set(node, display);
    }
    if (display !== "inline" && display !== "contents") return node;
  }
  return null;
}

function layoutContainer(frame: Element): Element | null {
  return findLayoutContainer(frame);
}

// One ResizeObserver per document (per observer constructor, so test doubles
// installed on a document get their own), shared across every inline frame
// watching its fit size. All entries delivered in one batch run a read pass
// (`contentBox`) before any controller writes classes or styles, so mounting
// or resizing many images costs one layout instead of one per image.
type SharedSizeObserver = {
  ctor: typeof ResizeObserver;
  observer: ResizeObserver;
  targets: Map<Element, Set<InlineController>>;
};
const sharedSizeObservers = new WeakMap<Document, SharedSizeObserver>();

function sharedSizeObserver(doc: Document, Observer: typeof ResizeObserver): SharedSizeObserver {
  const existing = sharedSizeObservers.get(doc);
  if (existing && existing.ctor === Observer) return existing;
  const targets = new Map<Element, Set<InlineController>>();
  const observer = new Observer(entries => {
    const affected = new Set<InlineController>();
    if (!entries || entries.length === 0) {
      for (const listeners of targets.values()) for (const controller of listeners) affected.add(controller);
    } else {
      for (const entry of entries) {
        const listeners = targets.get(entry.target);
        if (listeners) for (const controller of listeners) affected.add(controller);
      }
    }
    const ready: InlineController[] = [];
    for (const controller of affected) {
      if (controller.prepareSizeNotification()) ready.push(controller);
    }
    // Pass 1 (reads only): measure every non-zoomed stage before any write.
    const measured = new Map<InlineController, Size>();
    for (const controller of ready) {
      const box = controller.readFitContentBox();
      if (box) measured.set(controller, box);
    }
    // Pass 2 (writes): apply classifications, toolbar placement, and follow-ups.
    for (const controller of ready) {
      controller.finishSizeNotification(measured.get(controller) ?? null);
    }
  });
  const shared: SharedSizeObserver = { ctor: Observer, observer, targets };
  sharedSizeObservers.set(doc, shared);
  return shared;
}

function observeSharedSize(doc: Document, Observer: typeof ResizeObserver, target: Element, controller: InlineController): void {
  const shared = sharedSizeObserver(doc, Observer);
  let listeners = shared.targets.get(target);
  const first = !listeners;
  if (!listeners) {
    listeners = new Set();
    shared.targets.set(target, listeners);
  }
  listeners.add(controller);
  if (first) shared.observer.observe(target);
}

function unobserveSharedSize(doc: Document, target: Element, controller: InlineController): void {
  const shared = sharedSizeObservers.get(doc);
  if (!shared) return;
  const listeners = shared.targets.get(target);
  if (!listeners) return;
  listeners.delete(controller);
  if (listeners.size === 0) {
    shared.targets.delete(target);
    shared.observer.unobserve?.(target);
  }
  if (shared.targets.size === 0) {
    shared.observer.disconnect();
    sharedSizeObservers.delete(doc);
  }
}


function childWithClass(parent: Element, className: string): HTMLElement | null {
  return (Array.from(parent.children).find(child => child.classList.contains(className)) as HTMLElement) ?? null;
}


class InlineController implements InlineZoom {
  private readonly activator: HTMLElement;
  private readonly stage: Element;
  // Drag pans once zoomed, pinch zooms about the fingers; taps do nothing
  // here (a click opens the viewer, see onClick). The cover bound and the
  // fit-to-maximum range are applied in `apply`.
  private readonly tracker = new GestureTracker(
    gestureZoom({
      transform: () => this.current,
      toBox: point => this.toMediaBox(point),
      limits: () => INLINE_LIMITS,
      // A pan or pinch that moves or zooms the media is the reader's
      // choice; one finger scrolling the page at fit is not.
      move: next => this.byReader(() => this.apply(next, "settle")),
      // Zoomed, one finger pans the media. A touch sequence the controller
      // owns pans too at fit, where the media cannot move, so the whole of
      // its movement goes to the page (see handOffScroll).
      canPan: () => this.zoomed || this.touchOwned,
      panning: active => {
        this.scrolledOverflow = 0;
        // Also reached through endGesture, while not owned.
        if (this.active) this.frame.classList.toggle("is-panning", active && this.zoomed);
      },
      panOverflow: dy => this.handOffScroll(dy),
    }),
  );
  private readonly rest: RestCommit;
  private current: ZoomTransform = FIT;
  // See readerChoseZoom.
  private chosenByReader = false;
  // The at-fit box, taken when zooming starts and held while zoomed, and the
  // media's last real shape (see InlineZoomState), which a stand-in never
  // overwrites.
  private box: Size | null = null;
  private realBox: Size | null = null;
  private intrinsic: Size | null = null;
  // The stage's border and padding, taken with the box: zoomed, the stage is
  // laid out at the scaled box with them unscaled (see updatePixelation).
  private edges: Size = { width: 0, height: 0 };
  // Small until measured (see SMALL_CLASS).
  private small = true;
  // A touch sequence this controller has claimed from the browser.
  private touchOwned = false;
  // How far the page has scrolled for the current touch pan (see handOffScroll).
  private scrolledOverflow = 0;
  private watchedSizeTargets: Element[] | null = null;
  // Whether compact placement classes/properties have been written to `frame`
  // and need clearing if the media stops being compact.
  private hasCompactPlacement = false;
  // The bitmap a responsive image's picked candidate has (see bitmapSize).
  private bitmap: { source: string; width: number; height: number } | null = null;
  private containerWatch: { observer: ResizeObserver; width: number | null } | null = null;
  // A carried zoom whose copy had no box to apply it to yet (laid out while
  // hidden): applied once the copy is laid out, and carried on meanwhile.
  private pending: InlineZoomState | null = null;
  // Disposal (see dispose) is terminal; its signal removes every listener the
  // controller registered on the frame, its activator, stage and toolbar.
  private disposed = false;
  private readonly listening = new AbortController();
  // Places a shown compact toolbar again as what is in view moves.
  private readonly scrollWatch = new ToolbarScrollWatch({
    shows: () => this.toolbarShows(),
    place: () => this.placeToolbar(),
    nextFrame: (run, cancelled) => this.nextFrame(run, cancelled),
    document: () => this.frame.ownerDocument,
  });

  constructor(readonly frame: HTMLElement, private readonly options: InlineZoomOptions) {
    const activator = activatorOf(frame);
    const stage = activator?.classList.contains(STAGE_CLASS) ? activator : activator?.querySelector(`.${STAGE_CLASS}`);
    if (!activator || !stage) {
      throw new Error("attachInlineZoom: frame has no activator or stage");
    }
    this.activator = activator;
    this.stage = stage;
    // Its commit timer is an entry point like any other (see guardCallback).
    this.rest = new RestCommit({
      element: frame,
      setTransform: css => frame.style.setProperty("--media-zoom-transform", css),
      setLayoutScale: scale => {
        if (this.box) this.setStageSize(this.box, scale);
      },
    }, {
      set: (callback, ms) => setTimeout(this.guardCallback(callback), ms),
      clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    writeZoomState(this.frame, this.current);
    this.syncControls();
    this.syncTouchAction();
    const hasResizeObserver = Boolean(frame.ownerDocument.defaultView?.ResizeObserver);
    // Percentage widths can be applied without a layout read (using pre-read
    // margins when a batch mount supplied them). Collapsed viewBox-only SVGs
    // need a layout read, which waits for the initial ResizeObserver pass when
    // one is available so batch mounts never force a layout per image.
    this.syncFluid(options.fluidMargins, !hasResizeObserver);
    // The status region is in the page before it first speaks: some screen
    // readers miss a change made to a region as it is inserted.
    inlineStatus(frame.ownerDocument);
    // Every listener goes through `guardCallback`, the one gate (see there).
    // Each is removed again on dispose (listening's signal).
    const on = <E extends Event>(target: EventTarget, type: string, handler: (event: E) => void, whenNotOwned?: (event: E) => void, options?: AddEventListenerOptions) =>
      target.addEventListener(type, this.guardCallback(event => handler(event as E), event => whenNotOwned?.(event as E)), { ...options, signal: this.listening.signal });
    // A compact toolbar is placed for the controls it shows whenever that
    // set changes (shownControlsChanged): as hover or focus comes, as it
    // goes, and again as the page scrolls while it shows.
    for (const type of ["pointerenter", "focusin", "pointerleave", "focusout"]) on(frame, type, () => this.shownControlsChanged());
    on(stage, "load", () => {
      if (this.options.loadBelongs?.() === false) return;
      this.syncFluid();
      // Another source can have another bitmap (see bitmapSize).
      if (this.zoomed) this.updatePixelation();
    });
    this.watchSize();
    // A page pinch changes the device pixels a CSS pixel covers, with no
    // layout change: zoomed raster media decides its pixelation again.
    const view = frame.ownerDocument.defaultView;
    const visual = view?.visualViewport;
    if (visual) {
      on(visual, "resize", () => {
        if (this.zoomed) this.updatePixelation();
      });
    }
    // A fit box capped by the view's height changes with that height alone,
    // which the container's width does not show (see watchContainer).
    if (view && options.fitFollowsViewHeight) {
      let height = view.innerHeight;
      on(view, "resize", () => {
        if (view.innerHeight === height) return;
        height = view.innerHeight;
        if (this.zoomed) this.nextFrame(() => {
          if (this.zoomed) this.refit();
        });
      });
    }
    const toolbar = childWithClass(frame, TOOLBAR_CLASS);
    if (toolbar) on(toolbar, "click", event => this.onToolbarClick(event));

    // Not owned, a click still keeps a linked image from following its link
    // (the surface is not presenting it, so neither the viewer nor the link
    // is to happen); a gesture under way ends.
    on<MouseEvent>(activator, "click", event => this.onClick(event), event => {
      if (this.claimsClick(event)) event.preventDefault();
    });
    on<KeyboardEvent>(activator, "keydown", event => this.onKeyDown(event));
    on(activator, "dragstart", event => {
      if (this.zoomed) event.preventDefault();
    });
    const endGesture = () => this.endGesture();
    on<PointerEvent>(activator, "pointerdown", event => this.onPointerDown(event));
    on<PointerEvent>(activator, "pointermove", event => this.onPointer(event, "move"), endGesture);
    on<PointerEvent>(activator, "pointerup", event => this.onPointer(event, "up"), endGesture);
    on<PointerEvent>(activator, "pointercancel", event => this.onPointer(event, "cancel"), endGesture);
    // Non-passive: claiming a second finger has to be able to cancel it.
    const nonPassive = { passive: false };
    on<TouchEvent>(activator, "touchstart", event => this.onTouchStart(event), undefined, nonPassive);
    on<TouchEvent>(activator, "touchmove", event => this.onTouch(event, "move"), endGesture, nonPassive);
    on<TouchEvent>(activator, "touchend", event => this.onTouch(event, "up"), endGesture, nonPassive);
    on<TouchEvent>(activator, "touchcancel", event => this.onTouch(event, "cancel"), endGesture, nonPassive);
  }

  // The one gate. Every entry point of this controller, that is, everything
  // it runs on its own rather than as the surface's command (fit, restore,
  // refit, snapshot, dispose), runs through here: each event listener, both
  // ResizeObservers, every deferred animation frame, the document scroll
  // listener, the bitmap probe's load and the commit timer. The handler runs
  // only while the frame is in the document and the surface presents the
  // media (`InlineZoomOptions.active`; chat gives none). Otherwise
  // `whenNotOwned` does, which writes nothing to the frame and calls nothing
  // on the surface; and a frame no longer in the document is released first
  // (disposeIfDetached), whatever reached it, a queued commit included.
  private guardCallback<A extends unknown[]>(handler: (...args: A) => void, whenNotOwned?: (...args: A) => void): (...args: A) => void {
    return (...args: A) => {
      // Disposal is terminal: nothing runs for a disposed controller, even
      // if its frame is put back in the page.
      if (this.disposed) return;
      if (!this.disposeIfDetached() && this.active) handler(...args);
      else whenNotOwned?.(...args);
    };
  }

  // A gesture under way ends, its touches the browser's again. No DOM write:
  // the tracker's own state only (its idle intent writes nothing unowned).
  private endGesture(): void {
    this.touchOwned = false;
    this.tracker.reset();
  }

  // Whether a click on the activator is the reader's activation of the media,
  // which the controller handles, rather than the surface following its link
  // (a programmatic click) or a modified click on a link, which keep the
  // browser's behaviour.
  private claimsClick(event: MouseEvent): boolean {
    if (!event.isTrusted) return false;
    return !(hasLinkModifier(event) && this.activator.tagName === "A");
  }

  // A frame taken out of the document (a reply cleared from the timeline, a
  // body replaced) needs nothing more: its controller lets go of its
  // observers and listeners at their next call, which would otherwise keep
  // the frame alive. Its snapshot still answers.
  // Run `callback` on the next animation frame, through the gate (guardCallback), or
  // at once where there are no frames (a DOM without layout).
  private nextFrame(callback: () => void, whenNotOwned?: () => void): void {
    const gated = this.guardCallback(callback, whenNotOwned);
    const view = this.frame.ownerDocument.defaultView;
    if (view?.requestAnimationFrame) view.requestAnimationFrame(gated);
    else gated();
  }

  private disposeIfDetached(): boolean {
    if (this.frame.isConnected) return false;
    this.dispose();
    return true;
  }

  transform(): ZoomTransform {
    return this.current;
  }

  // Every command that sets the zoom from outside a gesture (fit, restore,
  // and through them refit, relayout and the Fit control; a step or a key pan
  // in `apply`) ends a gesture under way first: its next move would otherwise
  // reapply the baseline it measured from, bringing back the zoom just reset.
  fit(): void {
    this.endGesture();
    this.reset();
  }

  readerChoseZoom(): boolean {
    return this.chosenByReader;
  }

  ownBox(measured?: Size): Size | null {
    if (!this.showsRealSource()) return null;
    if (this.stage.tagName === "IMG" && !naturalSize(this.stage as HTMLImageElement)) return null;
    const { width, height } = this.zoomed && this.box
      ? withoutEdges(this.box, this.edges)
      : measured ?? contentBox(this.stage);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // Tell the surface when the media's own box became known or changed. Below
  // half a pixel a change is layout jitter, unless it makes the media small
  // or no longer small: that is the one rule's own threshold (zoomCarriesTo),
  // however slight the change.
  private lastOwnBox: Size | null = null;
  private noteOwnBox(measured?: Size): void {
    const now = this.ownBox(measured);
    const last = this.lastOwnBox;
    const jitter = now && last && isSmallMedia(now) === isSmallMedia(last)
      && Math.abs(now.width - last.width) < 0.5 && Math.abs(now.height - last.height) < 0.5;
    if (now === last || jitter) return;
    this.lastOwnBox = now;
    this.options.onOwnBoxChange?.();
  }

  snapshot(): InlineZoomState | null {
    if (!this.zoomed || !this.box) return this.pending && { ...this.pending };
    return {
      transform: { ...this.current },
      box: { ...this.box },
      content: withoutEdges(this.box, this.edges),
      realBox: this.realBox && { ...this.realBox },
      intrinsic: this.intrinsic && { ...this.intrinsic },
      touch: this.frame.classList.contains(TOUCH_ZOOMED_CLASS),
    };
  }

  restore(state: InlineZoomState): boolean {
    this.endGesture();
    this.reset();
    // A carried zoom restored synchronously before the first ResizeObserver
    // delivery (e.g. a cached viewBox-only SVG on re-render) needs its fluid
    // frame before reading `mediaBox()`.
    if (!this.frame.classList.contains("is-fluid")) this.syncFluid();
    const { width, height } = this.mediaBox();
    const box = { width, height };
    // Not laid out (a hidden tab): nothing to judge the shape by yet. The zoom
    // is held until the copy has a box (see watchSize).
    if (width <= 0 || height <= 0) {
      this.pending = state;
      return true;
    }
    // The one rule (zoomCarriesTo). Shapes are compared only as far as both
    // are known: the zoom's last real shape against the real one now. A box
    // laid out around a stand-in says nothing, nor does a stand-in's own
    // size. Small media is refused by `apply` as well.
    const content = withoutEdges(box, boxEdges(this.stage));
    const before = { box: state.realBox, laidOut: state.content, intrinsic: state.intrinsic };
    const after = { box: this.showsRealSource() ? content : null, laidOut: content, intrinsic: this.intrinsicSize() };
    if (!zoomCarriesTo(before, after)) return false;
    // The real shape carries until the real source shows one (see lock).
    this.realBox = state.realBox && { ...state.realBox };
    this.intrinsic = state.intrinsic && { ...state.intrinsic };
    const ratio = box.width / state.box.width;
    const { tx, ty, scale } = state.transform;
    // `apply` refuses small media, like any other way of zooming it.
    this.apply({ tx: tx * ratio, ty: ty * ratio, scale }, "now");
    if (this.zoomed && state.touch) this.setTouchZoomed(true);
    return this.zoomed;
  }

  refit(): void {
    const state = this.snapshot();
    if (state) this.restore(state);
  }

  relayout(): void {
    if (this.zoomed) {
      this.refit();
      return;
    }
    this.syncFluid();
    this.measure();
  }

  dispose(): void {
    this.disposed = true;
    this.listening.abort();
    this.rest.reset();
    if (this.watchedSizeTargets) {
      const doc = this.frame.ownerDocument;
      for (const target of this.watchedSizeTargets) unobserveSharedSize(doc, target, this);
      this.watchedSizeTargets = null;
    }
    this.unwatchContainer();
    this.scrollWatch.unwatch();
  }

  private get zoomed(): boolean {
    return this.frame.classList.contains("is-zoomed");
  }

  private get active(): boolean {
    return this.options.active?.() ?? true;
  }

  // The small-media test (see measure) runs whenever the frame's box changes
  // (an image's box is only known once it has loaded), so media
  // is classified before it can be hovered; and again on interaction.
  //
  // The container is watched too, for media that was not rendered when it
  // loaded (inside a hidden tab): `syncFluid` could not measure it then, and a
  // frame that collapsed has an empty box both hidden and shown, so only its
  // container's box changes when it is shown.
  private watchSize(): void {
    const doc = this.frame.ownerDocument;
    const Observer = doc.defaultView?.ResizeObserver;
    if (!Observer) return;
    const container = this.options.layoutContainer !== undefined ? this.options.layoutContainer : layoutContainer(this.frame);
    const targets: Element[] = [this.frame];
    if (container && container !== this.frame) targets.push(container);
    this.watchedSizeTargets = targets;
    for (const target of targets) observeSharedSize(doc, Observer, target, this);
  }

  /** @internal Called by the shared per-document ResizeObserver before its read pass. */
  prepareSizeNotification(): boolean {
    return !this.disposeIfDetached() && this.active;
  }

  /** @internal Pass 1 (read only) of a shared ResizeObserver batch. */
  readFitContentBox(): Size | null {
    return this.zoomed ? null : contentBox(this.stage);
  }

  /** @internal Pass 2 (write) of a shared ResizeObserver batch. */
  finishSizeNotification(measured: Size | null): void {
    // Any change of the frame's or its container's size, a height-only one
    // too, moves what a shown compact toolbar has room for. At fit,
    // `applyMeasured()` places the toolbar directly; while zoomed,
    // re-sync the watch (e.g. after a tab round trip at the same width) and
    // queue one placement for the next frame.
    if (this.zoomed) {
      this.syncWatch();
      this.scrollWatch.request();
    } else if (measured) {
      this.applyMeasured(measured);
    }
    if (this.pending && !this.zoomed) {
      this.nextFrame(() => {
        const state = this.pending;
        const { width, height } = this.mediaBox();
        if (state && width > 0 && height > 0) this.restore(state);
      });
    }
    // Only collapsed non-fluid frames (viewBox-only SVGs whose width is 0)
    // need the deferred fluid-layout check; normal laid-out images skip it.
    if (this.frame.classList.contains("is-fluid") || (measured && measured.width > 0)) return;
    this.nextFrame(() => {
      if (this.watchedSizeTargets && !this.frame.classList.contains("is-fluid")) this.syncFluid();
    });
  }

  // The media itself is measured, not the frame, which also holds any margins
  // the media has (an image's `hspace`).
  private measure(): void {
    if (this.zoomed) return;
    this.applyMeasured(contentBox(this.stage));
  }

  private applyMeasured(box: Size): void {
    this.small = isSmallMedia(box);
    this.frame.classList.toggle(SMALL_CLASS, this.small);
    this.frame.classList.toggle(COMPACT_CLASS, box.width < COMPACT_MEDIA_PX);
    // Only a diagram, an SVG in the page, has one: 0 for an image.
    const ownWidth = (this.stage as Partial<SVGSVGElement>).viewBox?.baseVal?.width ?? 0;
    this.frame.classList.toggle(SHRUNK_CLASS, box.width < READABLE_SHARE * ownWidth);
    // Placed now as well as when it shows: laid out while hidden, a toolbar
    // past the edge of the visible area would widen the page. One that has
    // just become compact while it shows (hovered or focused) is kept placed
    // from here on, as one compact when it showed is.
    this.syncToolbarPlacement();
    this.syncTouchAction();
    this.noteOwnBox(box);
  }

  // Sync the page watch before placing synchronously, so a shown toolbar's
  // placement reads page chrome through the watch's kept list and a hidden
  // toolbar lets the watch go before placing.
  private syncToolbarPlacement(): void {
    this.syncWatch();
    this.placeToolbar();
  }

  // Place a compact toolbar where the reader can see all of it (see
  // placeCompactToolbar); a toolbar that is not compact is cleared only when
  // compact placement styles/classes were previously written.
  private placeToolbar(): void {
    const compact = this.frame.classList.contains(COMPACT_CLASS);
    if (!compact && !this.hasCompactPlacement) return;
    this.hasCompactPlacement = compact;
    placeCompactToolbar(this.frame, compact ? childWithClass(this.frame, TOOLBAR_CLASS) : null, () => this.mediaBox(), this.toolbarShows());
  }

  // See InlineZoomOptions.showsRealSource.
  private showsRealSource(): boolean {
    return this.options.showsRealSource?.() !== false;
  }

  // The media's intrinsic size: an image's natural size once its real source
  // has loaded, else null, unknown (a stand-in shows, see showsRealSource; a
  // diagram's box is its shape). The shape check compares only known sizes.
  private intrinsicSize(): Size | null {
    if (this.stage.tagName !== "IMG" || !this.showsRealSource()) return null;
    return naturalSize(this.stage as HTMLImageElement);
  }

  // An image sized against its containing block cannot be sized against the
  // shrink-to-fit frame, which gives it none. Such a frame is marked
  // `is-fluid` and takes the containing block's width instead:
  // - An image with a percentage width (`width="50%"`, as README authors write
  //   it) would resolve against itself framed. The frame takes the percentage
  //   and the image's side margins (`hspace`), and the image fills the frame,
  //   so the frame's margin box is the one the bare image had.
  // - An image with no natural width (an SVG with only a viewBox) fills its
  //   containing block unframed, but framed collapses to nothing. The frame
  //   takes the whole width; the measured aspect ratio lets a surface that also
  //   caps the media's height narrow it to match (the file preview). Checked on
  //   every load, since a placeholder or a new revision can change the answer,
  //   and on a resize while not fluid (see watchSize).
  private syncFluid(preReadMargins?: { left: number; right: number }, checkCollapsed = true): void {
    if (this.zoomed || this.stage.tagName !== "IMG") return;
    const image = this.stage as HTMLImageElement;
    if (this.frame.classList.contains("is-fluid")) {
      this.frame.classList.remove("is-fluid", FLUID_PERCENT_CLASS);
      this.frame.style.removeProperty("--media-zoom-ratio");
      this.frame.style.removeProperty("--media-zoom-fluid-width");
      this.frame.style.removeProperty("margin-left");
      this.frame.style.removeProperty("margin-right");
    }
    const declared = image.getAttribute("width")?.trim() ?? "";
    if (declared.endsWith("%")) {
      // Read before the frame is fluid, when the image still has them.
      const { left, right } = preReadMargins ?? margins(image);
      // One reading of the attribute, as HTML trims it (`50% `): the
      // stylesheet keys on this class, never on the raw attribute.
      this.frame.classList.add("is-fluid", FLUID_PERCENT_CLASS);
      this.frame.style.setProperty("--media-zoom-fluid-width", declared);
      this.frame.style.marginLeft = `${left}px`;
      this.frame.style.marginRight = `${right}px`;
      return;
    }
    if (!checkCollapsed) return;
    // Unrendered (no client rects), or laid out with a width: nothing to fix.
    if (!image.complete || image.naturalWidth === 0 || image.getClientRects().length === 0 || image.clientWidth > 0) return;
    this.frame.classList.add("is-fluid");
    const { width, height } = contentBox(image);
    if (width > 0 && height > 0) this.frame.style.setProperty("--media-zoom-ratio", String(width / height));
  }

  private syncTouchAction(): void {
    const next = this.zoomed ? "none" : this.small ? "" : TOUCH_AT_FIT;
    if (this.frame.style.touchAction === next) return;
    if (next) this.frame.style.touchAction = next;
    else this.frame.style.removeProperty("touch-action");
  }

  private onToolbarClick(event: Event): void {
    const button = (event.target as Element | null)?.closest<HTMLElement>("[data-zoom-action]");
    switch (button?.dataset.zoomAction) {
      case "zoom-in":
      case "zoom-out": {
        const factor = zoomStepFactor(button!.dataset.zoomAction as ZoomStepAction);
        this.announceAfter(() => this.byReader(() => this.zoomBy(factor)));
        return;
      }
      case "fit":
        this.announceAfter(() => this.byReader(() => this.fit()));
        return;
      case "expand":
        this.options.open(button!, (event as MouseEvent).detail === 0);
        return;
    }
  }

  private onClick(event: MouseEvent): void {
    if (!this.claimsClick(event)) return;
    event.preventDefault();
    // `detail` 0 is a keyboard activation of a button or link, which always
    // opens the viewer. A pointer click opens it only at fit; zoomed, a click
    // belongs to panning.
    if (event.detail !== 0 && this.zoomed) return;
    this.measure();
    this.options.open(this.activator, event.detail === 0);
  }

  // Arrow keys pan zoomed media (at fit they keep their default, scrolling).
  // Buttons and links activate natively on Enter (and buttons on Space); the
  // rest is handled here.
  private onKeyDown(event: KeyboardEvent): void {
    const pan = this.zoomed ? keyPan(event) : null;
    if (pan) {
      consumeForZoom(event);
      this.byReader(() => this.apply(panBy(this.current, pan), "now"));
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    const tag = this.activator.tagName;
    if (tag === "BUTTON" || (tag === "A" && event.key === "Enter")) return;
    event.preventDefault();
    this.options.open(this.activator, true);
  }

  private onPointerDown(event: PointerEvent): void {
    // Touch input arrives as Touch Events (below), never twice.
    if (event.pointerType === "touch" || event.button !== 0 || !this.zoomed) return;
    event.preventDefault();
    if (this.tracker.down(pointerPoint(event))) capturePointer(this.activator, event.pointerId);
  }

  private onPointer(event: PointerEvent, phase: TrackPhase): void {
    if (event.pointerType === "touch") return;
    this.tracker[phase](pointerPoint(event));
  }

  // At fit a single finger is the browser's (it scrolls the page); a second
  // finger on the media claims the gesture. Once zoomed, every touch is ours.
  private onTouchStart(event: TouchEvent): void {
    const touches = Array.from(event.touches).filter(touch => this.activator.contains(touch.target as Node));
    if (!this.touchOwned) {
      this.measure();
      if (this.small || !this.active || (!this.zoomed && touches.length < 2)) return;
      this.touchOwned = true;
      for (const touch of touches) this.tracker.down(touchPoint(touch, event));
    } else {
      for (const touch of Array.from(event.changedTouches)) this.tracker.down(touchPoint(touch, event));
    }
    if (event.cancelable) event.preventDefault();
  }

  private onTouch(event: TouchEvent, phase: TrackPhase): void {
    if (!this.touchOwned) return;
    // Also suppresses the click a claimed gesture would otherwise end in.
    if (event.cancelable) consumeForZoom(event);
    for (const touch of Array.from(event.changedTouches)) this.tracker[phase](touchPoint(touch, event));
    if (this.tracker.size === 0) this.touchOwned = false;
  }

  // A one-finger pan on zoomed media that runs into the media's top or bottom
  // edge goes on as a page scroll, so zoomed media never traps the page. So
  // does every movement of a finger left on the media once a pinch has gone
  // back to fit: the sequence is still the controller's, and the browser will
  // not take it back (a pinch that began on zoomed media runs under
  // `touch-action: none`, which is not renegotiated mid-gesture), so the
  // controller scrolls the page for it until it lifts. `dy`
  // is the part of the pan's whole offset the edge held back; the page has
  // scrolled for some of it already. Only what the page really moved counts:
  // a scroller at its end moves less than asked, or not at all, and
  // reversing the finger must not scroll it back by movement that never
  // happened. Mouse and pen drags stay on the media. The surface may scroll
  // for it (`scrollForReader`).
  private handOffScroll(dy: number): void {
    if (!this.touchOwned || this.tracker.size !== 1) return;
    const step = dy - this.scrolledOverflow;
    const scroller = verticalScroller(this.frame);
    if (step === 0 || !scroller) return;
    const before = scroller.scrollTop;
    if (this.options.scrollForReader) this.options.scrollForReader(scroller as HTMLElement, -step);
    else scroller.scrollBy({ top: -step, behavior: "instant" });
    this.scrolledOverflow += before - scroller.scrollTop;
  }

  // Run what the reader did: it is their choice (readerChoseZoom) only if it
  // changed the zoom. One that changed nothing (zoom out at fit, Fit at fit,
  // a pan against an edge) is no choice at all.
  private byReader(action: () => void): void {
    const before = this.current;
    action();
    if (!transformsEqual(before, this.current)) this.chosenByReader = true;
  }

  // Run a control's action and say the level it left, if it changed.
  private announceAfter(action: () => void): void {
    announceLevelChange(inlineStatus(this.frame.ownerDocument), () => this.current.scale, action);
  }

  private toMediaBox(point: { x: number; y: number }) {
    return toLocalPoint(point, this.mediaBox());
  }

  // The box the media zooms in, in client coordinates: at fit the media's
  // own laid-out box, wherever its margins (an image's `hspace`) put it in the
  // frame, even past it (a percentage-width image fills its fluid frame before
  // its margins). Zoomed, the frame is that box (see lock).
  private mediaBox(): ClientBox {
    const rect = (this.zoomed ? this.frame : this.stage).getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  private zoomBy(factor: number): void {
    const box = this.zoomBox();
    if (box) this.apply(zoomAt(this.current, factor, { x: box.width / 2, y: box.height / 2 }, INLINE_LIMITS), "now");
  }

  // The box zooming starts from: the box held while zoomed, else the media's
  // box now, measured afresh. Null while there is none to zoom in, because
  // the media is not laid out, is small media, which never zooms inline, or
  // is not its surface's to zoom now (see InlineZoomOptions.active).
  private zoomBox(): Size | null {
    if (!this.active) return null;
    if (this.zoomed) return this.box;
    this.measure();
    const { width, height } = this.mediaBox();
    if (width <= 0 || height <= 0 || this.small) return null;
    return { width, height };
  }

  // The single choke point for moving the media: every route — toolbar,
  // drag, pinch, a carried zoom — is bounded by the cover rule here, so no
  // empty area ever shows inside the box, and none zooms small media.
  private apply(next: ZoomTransform, mode: CommitMode): void {
    // "now" is a zoom set from outside a gesture (see fit).
    if (mode === "now") this.endGesture();
    const box = this.zoomBox();
    if (!box) return;
    const bounded = boundCover(next, box, box, INLINE_LIMITS.min, INLINE_LIMITS.max);
    if (bounded.scale <= INLINE_LIMITS.min + FIT_EPSILON) {
      if (this.zoomed) this.reset();
      return;
    }
    // Which controls show is set before lock() places the toolbar for them.
    if (this.touchOwned) this.setTouchZoomed(true);
    if (!this.zoomed) this.lock(box);
    this.current = bounded;
    this.updatePixelation();
    this.syncControls();
    this.rest.show(bounded, mode);
  }

  // Zoom out is unavailable at fit and zoom in at the maximum. They stay
  // focusable (`aria-disabled`, not `disabled`), so pressing one to its limit
  // never drops keyboard focus.
  private syncControls(): void {
    const toolbar = childWithClass(this.frame, TOOLBAR_CLASS);
    markZoomLimits(toolbar?.querySelector(".media-zoom-zoom-in"), toolbar?.querySelector(".media-zoom-zoom-out"), this.current.scale, INLINE_LIMITS.max, !this.zoomed);
    // A diagram's button says what expand does. At fit either press opens the
    // viewer, so one is enough to hear of; zoomed, a press on the diagram does
    // not, and expand is the way.
    const expand = toolbar?.querySelector(EXPAND_SELECTOR);
    if (this.activator.tagName !== "BUTTON" || this.zoomed) expand?.removeAttribute("aria-hidden");
    else expand?.setAttribute("aria-hidden", "true");
  }

  // Hold the frame at the media's fit box, so the stage can leave the flow and
  // scale without anything around it moving. Margins the media holds inside
  // the frame move onto it: the frame is then the box the zoomed media
  // covers, from its origin, and its margin box is the one it had at fit.
  private lock(box: Size): void {
    this.box = box;
    this.edges = boxEdges(this.stage);
    // Only the real source has a shape: a stand-in keeps the last real one.
    if (this.showsRealSource()) {
      this.realBox = withoutEdges(box, this.edges);
      this.intrinsic = this.intrinsicSize() ?? this.intrinsic;
    }
    this.noteOwnBox();
    // The frame moves onto the media's box, and its margins take up the
    // difference, so its margin box, and the layout around it, stay the ones
    // it had at fit: the media's margins inside it become the frame's, and a
    // media box past the frame's edge gives a negative margin there.
    const frame = this.frame.getBoundingClientRect();
    const media = this.stage.getBoundingClientRect();
    const own = margins(this.frame);
    const offset = {
      top: media.top - frame.top,
      left: media.left - frame.left,
      right: frame.left + frame.width - (media.left + media.width),
      bottom: frame.top + frame.height - (media.top + media.height),
    };
    for (const side of SIDES) this.frame.style.setProperty(`margin-${side}`, `${own[side] + offset[side]}px`);
    this.frame.style.width = `${box.width}px`;
    this.frame.style.height = `${box.height}px`;
    this.frame.classList.remove(SMALL_CLASS);
    this.frame.classList.add("is-zoomed");
    this.rest.reset();
    this.setStageSize(box, 1);
    this.syncTouchAction();
    this.watchContainer();
    // Touch shows the toolbar once zoomed.
    this.syncToolbarPlacement();
  }

  private setStageSize(box: Size, scale: number): void {
    this.frame.style.setProperty("--media-zoom-width", `${box.width * scale}px`);
    this.frame.style.setProperty("--media-zoom-height", `${box.height * scale}px`);
  }

  // Mark the media as zoomed by touch, which changes the controls shown (fit
  // and expand only, while nothing hovers it): the toolbar is placed again
  // for the controls now shown, as for any change of them.
  private setTouchZoomed(on: boolean): void {
    if (this.frame.classList.contains(TOUCH_ZOOMED_CLASS) === on) return;
    this.frame.classList.toggle(TOUCH_ZOOMED_CLASS, on);
    this.shownControlsChanged();
  }

  // The one trigger for a change of which controls the toolbar shows (hover
  // or focus come or gone, a touch zoom marked): it is placed for them now,
  // and again once the styles that follow the change have applied.
  private shownControlsChanged(): void {
    this.syncToolbarPlacement();
    this.nextFrame(() => {
      this.syncToolbarPlacement();
    });
  }

  // The toolbar is watched (placed again as the page scrolls, resizes or
  // changes) exactly while it shows: from the moment it shows, and let go
  // the moment it stops (the pointer or focus leaving, back to fit, media
  // turned small), never left for the next change to find out. Synced before
  // each placement, so a shown toolbar's placement reads the page's chrome
  // through the watch's kept list.
  private syncWatch(): void {
    if (this.toolbarShows()) this.scrollWatch.watch();
    else this.scrollWatch.unwatch();
  }

  private reset(): void {
    this.rest.reset();
    this.unwatchContainer();
    this.current = FIT;
    this.box = null;
    this.realBox = null;
    this.intrinsic = null;
    this.pending = null;
    this.frame.classList.remove("is-zoomed", "is-panning", "is-pixelated", TOUCH_ZOOMED_CLASS);
    for (const property of ["width", "height", ...SIDES.map(side => `margin-${side}`), "--media-zoom-width", "--media-zoom-height", "--media-zoom-transform"]) {
      this.frame.style.removeProperty(property);
    }
    this.frame.removeAttribute("data-zoom-pending");
    writeZoomState(this.frame, this.current);
    this.syncControls();
    this.syncTouchAction();
    this.syncFluid();
    this.syncWatch();
  }

  // The size of the bitmap a raster image shows. A responsive image (in a
  // <picture>) can show a candidate the browser picked by
  // a density or width descriptor, and then reports its width over that
  // descriptor (an 800px "2x" candidate reports 400) even when its URL is the
  // fallback's own: whether it is responsive, not whether the URL differs,
  // decides. Its bitmap is measured from a copy loaded without a descriptor,
  // as the viewer shows it, and counts as unknown (0: smooth) until then.
  // Asked only for raster media zoomed past fit, so nothing is loaded at fit
  // and a vector candidate is never loaded twice.
  private bitmapSize(): Size {
    const image = this.stage as HTMLImageElement;
    // No standalone <img> is density-selected: rendering strips an <img>'s
    // own `srcset` and `sizes` (Markdown and AsciiDoc alike, render/markdown.ts
    // and render/asciidoc.ts keep none), the image file preview sets `src`
    // alone, and chat emits none. Only a <picture> picks a candidate.
    const responsive = image.parentElement?.tagName === "PICTURE";
    if (!responsive) return { width: image.naturalWidth, height: image.naturalHeight };
    const source = image.currentSrc;
    if (!source) return { width: 0, height: 0 };
    if (this.bitmap?.source !== source) {
      const bitmap = { source, width: 0, height: 0 };
      this.bitmap = bitmap;
      const probe = image.ownerDocument.createElement("img");
      probe.addEventListener("load", this.guardCallback(() => {
        if (this.bitmap !== bitmap) return;
        bitmap.width = probe.naturalWidth;
        bitmap.height = probe.naturalHeight;
        this.updatePixelation();
      }, () => {
        // Measured for nothing: a later zoom measures it again.
        if (this.bitmap === bitmap) this.bitmap = null;
      }), { once: true });
      probe.src = source;
    }
    return { width: this.bitmap.width, height: this.bitmap.height };
  }

  // Only zoomed past fit (see `rasterEnlarged`); at fit the browser smooths,
  // and `reset` drops the class.
  private updatePixelation(): void {
    const enlarging = this.zoomed && this.options.kind === "raster" && this.stage.tagName === "IMG";
    const natural = enlarging ? this.bitmapSize() : { width: 0, height: 0 };
    // The media's own pixels: the scaled border box the stage is laid out
    // at, less its border and padding (a bordered image file preview's
    // border is no part of the image).
    const box = this.zoomed ? this.box : null;
    const shown = box
      ? { width: Math.max(0, box.width * this.current.scale - this.edges.width), height: Math.max(0, box.height * this.current.scale - this.edges.height) }
      : { width: 0, height: 0 };
    const ratio = devicePixelScale(this.frame.ownerDocument.defaultView);
    this.frame.classList.toggle("is-pixelated", rasterEnlarged(natural, shown, ratio));
  }

  // The locked box is only right while the column keeps its width. When the
  // container is resized (a window resize, a rotation, a sidebar drag), the
  // media lays out at fit again and takes its zoom back against its new fit
  // box, as a re-render's copy does (`restore`): the same level relative to
  // fit, with the pan scaled to the box, so the same media point stays
  // centred. Media whose shape changed, or that became small, stays at fit.
  // The relayout waits for the next frame: resizing the frame inside the
  // notification would resize the observed container again within it, which
  // the browser reports as a ResizeObserver loop.
  private watchContainer(): void {
    const container = layoutContainer(this.frame);
    const view = this.frame.ownerDocument.defaultView;
    const Observer = view?.ResizeObserver;
    if (!container || !Observer || this.containerWatch) return;
    // The first notification, delivered on observe, records the width.
    const observer = new Observer(this.guardCallback((entries: ResizeObserverEntry[]) => {
      const width = entries[0]?.contentRect.width;
      const watch = this.containerWatch;
      // A frame taken out of the page (a re-render) keeps its zoom for the
      // copy that replaces it. Nor does a container hidden (the touch preview
      // behind another tab), which has no width to lay the media out at: the
      // zoom waits for it.
      if (width === undefined || width <= 0 || !watch) return;
      if (watch.width === null) watch.width = width;
      else if (Math.abs(width - watch.width) > 0.5 || this.mayCrossSmall(width - watch.width)) {
        watch.width = width;
        this.nextFrame(() => {
          if (this.containerWatch === watch) this.refit();
        });
      }
    }));
    this.containerWatch = { observer, width: null };
    observer.observe(container);
  }

  // Whether a container width change of `delta`, however slight, could make
  // the zoomed media small or no longer small: the one rule's own threshold
  // (zoomCarriesTo), which no jitter tolerance may hide. Media filling its
  // container changes width with it, its height in proportion; media that
  // does not is only refitted to the same box.
  private mayCrossSmall(delta: number): boolean {
    if (!this.box || delta === 0) return false;
    const own = withoutEdges(this.box, this.edges);
    if (own.width <= 0) return false;
    const width = own.width + delta;
    return isSmallMedia({ width, height: (own.height * width) / own.width }) !== isSmallMedia(own);
  }

  private unwatchContainer(): void {
    this.containerWatch?.observer.disconnect();
    this.containerWatch = null;
  }

  // Whether the compact toolbar shows, by the condition the stylesheet shows
  // it on (styles.css, the `.media-zoom-toolbar` visibility rules): media not
  // small, and hovered or holding focus where the primary pointer hovers,
  // holding keyboard focus anywhere, zoomed by touch, or zoomed at all where
  // the primary pointer does not hover. A mouse-zoomed toolbar the pointer
  // and focus have left is hidden, and asks for no placement; so is any
  // toolbar of a frame not rendered (its surface hidden by a tab switch,
  // which the page observer of a shown toolbar hears as the shell's own
  // attribute change, and so lets the watch go).
  private toolbarShows(): boolean {
    if (!this.active || !this.frame.isConnected || this.small || !this.frame.classList.contains(COMPACT_CLASS) || !isRendered(this.frame)) return false;
    const matches = (selector: string) => {
      try {
        return this.frame.matches(selector);
      } catch {
        return false;
      }
    };
    if (matches(":has(:focus-visible)")) return true;
    if (this.zoomed && this.frame.classList.contains(TOUCH_ZOOMED_CLASS)) return true;
    const view = this.frame.ownerDocument.defaultView;
    // Without matchMedia (no layout to ask), the primary pointer is taken not
    // to hover: zoomed media then shows its toolbar.
    const hovers = typeof view?.matchMedia === "function" && view.matchMedia("(hover: hover)").matches;
    if (!hovers) return this.zoomed;
    return matches(":hover") || matches(":focus-within");
  }
}

// Zoom carried across re-renders of one presentation (a session): saved from
// the media about to be replaced, and restored onto the copy that replaces it
// once that copy knows its size. Media is matched by identity (media.ts).
// Diagrams are matched by position, which only holds while their number does:
// a changed count drops every diagram's zoom. Starting a different session, or
// clearing, discards everything.
export type ZoomCarry = {
  // Begin a render of `session`; true when it continues the session on screen.
  begin(session: string): boolean;
  clear(): void;
  // Before the body is replaced: every media of the render on screen, by
  // identity, with its controller (null for a diagram not rendered yet).
  // Saves nothing unless the render on screen belongs to the session begun.
  save(media: Iterable<[string, InlineZoom | null]>): void;
  // After the new body is mounted: every media it holds, by identity. Forgets
  // what it no longer holds and returns the identities whose zoom may carry.
  reconcileMountedMedia(identities: Iterable<string>): Set<string>;
  // Apply, and forget, the zoom saved for `identity`. False when there was
  // none or its shape changed; the media then stays at fit.
  restore(identity: string, zoom: InlineZoom): boolean;
  // The media `identity` names is gone from this render (a diagram that no
  // longer draws): what was saved for it is forgotten, so a later render
  // where it is back starts at fit.
  forget(identity: string): void;
};

export function createZoomCarry(): ZoomCarry {
  let session: string | null = null;
  // The session whose render is on screen.
  let mountedSession: string | null = null;
  // The number of diagrams in the render the saved zoom came from.
  let savedDiagrams: number | null = null;
  const saved = new Map<string, InlineZoomState>();
  const diagramCount = (identities: string[]) => identities.filter(isMermaidIdentity).length;

  const clear = () => {
    session = null;
    mountedSession = null;
    savedDiagrams = null;
    saved.clear();
  };

  return {
    begin(next) {
      if (next === session) return true;
      clear();
      session = next;
      return false;
    },
    clear,
    save(media) {
      if (session === null || mountedSession !== session) return;
      const entries = Array.from(media);
      savedDiagrams = diagramCount(entries.map(([identity]) => identity));
      for (const [identity, zoom] of entries) {
        if (!zoom) continue;
        const state = zoom.snapshot();
        if (state) saved.set(identity, state);
        else saved.delete(identity);
      }
    },
    reconcileMountedMedia(identities) {
      const present = Array.from(identities);
      const matched = new Set(present);
      if (savedDiagrams !== null && savedDiagrams !== diagramCount(present)) {
        for (const identity of present) {
          if (isMermaidIdentity(identity)) matched.delete(identity);
        }
      }
      for (const identity of saved.keys()) {
        if (!matched.has(identity)) saved.delete(identity);
      }
      savedDiagrams = null;
      mountedSession = session;
      return matched;
    },
    forget(identity) {
      saved.delete(identity);
    },
    restore(identity, zoom) {
      const state = saved.get(identity);
      if (!state) return false;
      saved.delete(identity);
      return zoom.restore(state);
    },
  };
}

// Whether an element is rendered at all: the browser's `checkVisibility`
// where it has one (an ancestor hidden, a tab switched away, `display: none`
// say no), else client rects to lay out; without either (no layout to ask),
// it is taken to be.
function isRendered(element: Element): boolean {
  const check = (element as Element & { checkVisibility?: () => boolean }).checkVisibility;
  if (typeof check === "function") return check.call(element);
  return typeof element.getClientRects !== "function" || element.getClientRects().length > 0;
}
