// Inline zoom and the fullscreen viewer for media in `#preview`: images in
// rendered documents, the standalone image file preview, and Mermaid diagrams
// as they render. The preview supplies what `src/zoom/` cannot know: the real
// source of an image (never the off-screen SVG placeholder), the link around
// it, and where focus returns.
//
// A linked image opens the viewer instead of following its link; the viewer's
// "Open link" calls the link's own `click()`, so `anchors.ts` and the browser
// apply their usual rules. Modifier clicks keep the browser's link behaviour.
//
// Zoom session: one presentation of one file, identified by (selected id, view
// mode, layout). Every mount path begins one (`beginPreviewZoom`), or ends the
// last (`releasePreviewZoom`) when it replaces the body with nothing zoomable.
// Selecting another file ends it at once (`discardPreviewZoom`), before that
// file has loaded; the old body stays on screen until then, but its media no
// longer opens the viewer. Re-rendering the
// same session (a watched-file edit) saves each media's zoom before the body is
// replaced (`savePreviewZoom`) and restores it once the new copy knows its
// size: an image on its first load of the real source, a diagram when it
// renders. An open viewer follows its media to the new copy, whether or not
// that copy is on screen: an image's real source as soon as it is known (the
// viewer loads it itself), a diagram queued for rendering without waiting to
// come near the viewport (in the same queue as the rest). When
// its media is gone it stays on what it shows, at fit, without a link. A
// different session closes the viewer and forgets all zoom. A theme change
// re-renders diagrams in place and keeps their zoom. Nothing here is persisted.

import { onMermaidDiagramRendered, type RenderedDiagram, setMermaidSkipViewportDeferral } from "../render/preview";
import { withoutRevision } from "../shared/revision-url";
import { whileInert } from "../shared/while-inert";
import type { ViewLayout, ViewMode } from "../shared/types";
import {
  activatorOf,
  attachInlineZoom,
  createInlineFrame,
  createZoomCarry,
  findLayoutContainer,
  FRAME_CLASS,
  releaseInlineFrame,
  inlineZoomOf,
  STAGE_CLASS,
  viewerFocusReturn,
  type InlineZoom,
} from "../zoom/inline";
import {
  describeImage,
  enclosingLink,
  imageKind,
  mermaidIdentityAt,
  mermaidIndexOf,
  occurrenceIdentities,
} from "../zoom/media";
import type { Size } from "../zoom/transform";
import { openMediaViewer, viewerLifecycleGeneration, type MediaViewerSession, type ViewerDescriptor } from "../zoom/viewer";
import { onFrontSurfaceChange, previewIsFrontSurface } from "../shell/front-surface";
import { admitPickOutcome, awaitPick, hasUsableSource, namedPick, observePickOutcome, outcomeBelongs, pictureCandidate, pictureOf, pickSelection, resolvedUrl, samePickSelection, sourcesBefore, type PickSelection } from "./responsive-pick";
import { observePreviewSvgImages, previewImageSource, showsPreviewPlaceholder } from "./svg-images";

const carry = createZoomCarry();
// The viewer, while it shows preview media; its identity becomes null once
// that media can no longer be matched, so it never switches media on its own.
// Focus returns to the media's current copy: its activator, then its expand
// control when that opened the viewer (`viewerFocusReturn`).
let viewer: { session: MediaViewerSession; identity: string | null } | null = null;
// The last controller each diagram node had: a theme re-render replaces a
// diagram's frame inside the same node.
const diagramZoom = new WeakMap<HTMLElement, InlineZoom>();
// What the preview knows about each image it framed, in one record:
// - `identity`, assigned when its render mounts: what it is (see imageKey),
//   and its occurrence among the images that share that;
// - `hasLoadedRealSource`, once it has, for good: it then holds the zoom
//   carried to it, also when a placeholder is swapped back in off-screen,
//   which changes nothing about that zoom. Until then (an off-screen SVG on
//   its placeholder, a source still loading) a controller at fit may be so
//   only because the carried zoom has not been applied yet, so it must not
//   overwrite what is saved for it; what the reader chose on it (a zoom, a
//   pan, Fit: `readerChoseZoom`) is theirs, loaded or not, and is what is
//   carried (see previewMedia);
// - `checkLoaded`, its check for a load it has already finished;
// - `detach`, which undoes what attachImage did (its listeners, its float)
//   for an image unframed again, the record going with it.
type FramedImageRecord = { identity?: string; hasLoadedRealSource: boolean; checkLoaded?: () => void; detach?: () => void };
const framedImageRecords = new WeakMap<HTMLImageElement, FramedImageRecord>();

function recordOf(image: HTMLImageElement): FramedImageRecord {
  let record = framedImageRecords.get(image);
  if (!record) framedImageRecords.set(image, (record = { hasLoadedRealSource: false }));
  return record;
}
// Stops watching the mounted body's fallback-less pictures (watchPicture).
let pictureWatches: (() => void)[] = [];
// The body the preview presents: what its last mount attached, while that
// mount's session is the one presented. It is the one owner of media state:
// zoom, a carried zoom, the viewer and late callbacks act only on media
// inside it (`presents`). A re-render replaces it, so the media of an earlier
// revision, and a late image load or diagram render in it, fall outside; it
// is null once its session ends while the body stays on screen until the next
// mount replaces it (another file selected, still loading), whose media then
// neither zooms nor opens the viewer. Until a re-render arrives (a same-file
// edit's fetch still pending) the body on screen is the one presented, since
// it is what the reader sees. Adopting a body kept in place presents it again.
let presentedBody: ParentNode | null = null;
// Which body mount is current: a lookup made for one mount is good for that
// mount only (see initPreviewMediaZoom).
let mountGeneration = 0;
let mountedBody: ParentNode | null = null;

// The media an open viewer shows is gone: the viewer stays on what it shows,
// at fit, tied to no media of the page.
function orphanViewer(): void {
  if (!viewer) return;
  viewer.identity = null;
  viewer.session.orphan();
}

function presents(node: Node): boolean {
  return presentedBody !== null && presentedBody.contains(node);
}

// A presentation of a file: the document, and how it is viewed. The same
// document in another view mode or layout is another presentation.
export type PreviewZoomSession = { documentId: string; viewMode: ViewMode | "image"; layout: ViewLayout };

// The key the zoom carry compares presentations by.
function sessionKey({ documentId, viewMode, layout }: PreviewZoomSession): string {
  return JSON.stringify([documentId, viewMode, layout]);
}

// Begin presenting `session`. A session other than the one on screen closes
// the viewer and forgets all inline zoom.
export function beginPreviewZoom(session: PreviewZoomSession): void {
  if (!carry.begin(sessionKey(session))) dropShownZoom();
}

// End the session on screen while its body stays mounted: another file has
// been selected and is still loading. That media returns to fit and stops
// opening the viewer; an image file kept in place when it is selected again
// starts at fit (see adoptPreviewMedia).
export function discardPreviewZoom(): void {
  carry.clear();
  dropShownZoom();
}

// End the session on screen just before its body is replaced by content with
// no zoomable media (a binary notice, a commit, a diff, an empty state, a
// media player): its controllers are released along with the media.
export function releasePreviewZoom(): void {
  cancelPendingOpen();
  carry.clear();
  closePreviewViewer();
  presentedBody = null;
  mountedBody = null;
  const root = previewRoot();
  if (root) disposeShownZoom(root);
}

// Tell the zoom carry which media the body now presented holds, for either
// way a body becomes the presented one (a mount, an adoption): the identities
// it matched to what it carries.
function registerMountedMedia(root: HTMLElement): ReadonlySet<string> {
  return carry.reconcileMountedMedia(previewMedia(root).map(([identity]) => identity));
}

// The body on screen is kept, not re-rendered, for the session just begun (an
// image file selected again before another file replaced it): its media is
// the current presentation's again.
export function adoptPreviewMedia(): void {
  presentedBody = mountedBody;
  // It is the mounted render of the session begun, so its zoom carries to a
  // later copy; and a load that landed while it was not presented wrote
  // nothing: what has loaded since is taken in now.
  const root = previewRoot();
  if (!root) return;
  registerMountedMedia(root);
  // Its frames may have been laid out, or their images loaded, while it was
  // not presented, which their controllers did not take in: they measure
  // again at fit (small media, fluid sizing) before any load is caught up.
  for (const zoom of shownControllers(root)) zoom.relayout();
  for (const image of framedImages(root)) {
    if (!presents(image)) continue;
    // What its images observed while not presented (a pick that failed
    // fires no error again) is theirs now.
    admitPickOutcome(image);
    framedImageRecords.get(image)?.checkLoaded?.();
  }
}

// Every controller on screen goes back to fit, including an image's that has
// not loaded its real source yet: `previewMedia` leaves those out only so that
// saving never overwrites what is carried for them.
function dropShownZoom(): void {
  cancelPendingOpen();
  closePreviewViewer();
  presentedBody = null;
  const root = previewRoot();
  if (!root) return;
  for (const zoom of shownControllers(root)) zoom.fit();
}

// Call just before the preview body is replaced by a re-render. Every
// controller in it is then released: what it carries has been saved, and its
// observers would otherwise keep the replaced media alive (a frame watches
// its container, which can outlive the body).
function savePreviewZoom(): void {
  const root = previewRoot();
  if (!root) return;
  // Only what is presented carries: a body whose session has ended has no
  // zoom (dropShownZoom fitted it), and its media is not the next copy's.
  if (presentedBody) carry.save(previewMedia(root));
  disposeShownZoom(root);
}

// Every controller of the body about to go, and its pictures' watches.
function disposeShownZoom(root: HTMLElement): void {
  cancelPendingOpen();
  for (const zoom of shownControllers(root)) zoom.dispose();
  for (const stop of pictureWatches) stop();
  pictureWatches = [];
}

// A <picture> whose fallback has no source of its own is media only while a
// <source> offers a usable candidate (hasUsableSource), and that changes
// after the mount: a resize makes a `media` condition match or stop
// matching, and the browser then loads (or fails) another source. Such a
// picture is watched for as long as its body is mounted, and framed or
// unframed as it gains or loses a usable source (reconcilePicture).
function watchPicture(image: HTMLImageElement): void {
  const picture = pictureOf(image);
  if (!picture || resolvedUrl(previewImageSource(image), image.baseURI) !== null) return;
  const listening = new AbortController();
  const reconcile = () => reconcilePicture(image);
  image.addEventListener("load", reconcile, { signal: listening.signal });
  image.addEventListener("error", reconcile, { signal: listening.signal });
  const queries: MediaQueryList[] = [];
  if (typeof window.matchMedia === "function") {
    for (const source of sourcesBefore(image).filter(source => source.hasAttribute("media"))) {
      const query = window.matchMedia(source.getAttribute("media") ?? "");
      query.addEventListener?.("change", reconcile);
      queries.push(query);
    }
  }
  pictureWatches.push(() => {
    listening.abort();
    for (const query of queries) query.removeEventListener?.("change", reconcile);
  });
}

function reconcilePicture(image: HTMLImageElement): void {
  if (!image.isConnected || !presents(image)) return;
  const frame = image.closest<HTMLElement>(`.${FRAME_CLASS}`);
  const usable = hasUsableSource(image);
  if (usable && !frame) {
    const candidate = imageCandidate(image);
    if (!candidate) return;
    const checkAlreadyLoaded = attachImage(candidate);
    const root = previewRoot();
    if (root) assignImageIdentities(root);
    checkAlreadyLoaded();
  } else if (!usable && frame) {
    // It is no media now: a viewer on it keeps what it shows, at fit, the
    // zoom carried to it is forgotten, as for media an edit removed (framed
    // again, it starts at fit), and the link (or the picture) is plain again.
    const identity = identityOf(image);
    if (viewer?.identity && viewer.identity === identity) orphanViewer();
    carry.forget(identity);
    cancelPendingOpen(frame);
    framedImageRecords.get(image)?.detach?.();
    framedImageRecords.delete(image);
    releaseInlineFrame(frame);
  }
}

// The body's Mermaid blocks, in document order: a diagram's position among
// them is its identity (mermaidIdentityAt).
function previewDiagrams(root: ParentNode): HTMLElement[] {
  // Diagram containers only: a node inside a drawn diagram that an author
  // classed `mermaid` (a classDef, an embedded SVG) is part of that diagram.
  return Array.from(root.querySelectorAll<HTMLElement>(".mermaid")).filter(node => !node.parentElement?.closest(".mermaid"));
}

function diagramIdentity(node: HTMLElement, root: ParentNode): string {
  return mermaidIdentityAt(previewDiagrams(root).indexOf(node));
}

// Every controller of the body on screen: each frame's, and the last one a
// diagram had while it waits, frameless, to render again (a theme change).
function shownControllers(root: HTMLElement): Set<InlineZoom> {
  const controllers = new Set<InlineZoom>();
  for (const frame of Array.from(root.querySelectorAll<HTMLElement>(`.${FRAME_CLASS}`))) {
    const zoom = inlineZoomOf(frame);
    if (zoom) controllers.add(zoom);
  }
  for (const node of previewDiagrams(root)) {
    const zoom = diagramZoom.get(node);
    if (zoom) controllers.add(zoom);
  }
  return controllers;
}

// Replace the preview's body with a render of the session begun: its zoom is
// saved first (savePreviewZoom), `replace` puts the new body in (and refreshes
// its image revisions) and returns the container whose media zooms, and then
// the visibility loader and inline zoom take that media in. Every mount path
// goes through here, so none can skip a step or take them out of order.
export function mountPreviewMedia(replace: () => ParentNode): void {
  savePreviewZoom();
  const container = replace();
  const root = previewRoot();
  if (root) observePreviewSvgImages(root);
  attachPreviewMediaZoom(container);
}

// Attach inline zoom to every image in a freshly mounted container. Call it
// after `preparePreviewHtml` and `observePreviewSvgImages`. Every style read
// runs across all candidates before any frame is inserted (one style pass),
// then all frames are wrapped (writes only), then controllers attach without
// forcing a layout per image.
function imageCandidate(image: HTMLImageElement, displayCache?: Map<Element, string>): ImageCandidate | null {
  const activator = activatorFor(image);
  if (!activator) return null;
  const style = getComputedStyle(image);
  const declaredWidth = image.getAttribute("width")?.trim() ?? "";
  const fluidMargins = declaredWidth.endsWith("%")
    ? { left: Number.parseFloat(style.marginLeft) || 0, right: Number.parseFloat(style.marginRight) || 0 }
    : undefined;
  return {
    image,
    activator,
    verticalAlign: style.verticalAlign,
    float: style.float,
    layoutContainer: findLayoutContainer(activator, displayCache),
    fluidMargins,
  };
}

function attachPreviewMediaZoom(container: ParentNode): void {
  mountGeneration += 1;
  presentedBody = container;
  mountedBody = container;
  // Pass 1 (reads only): read styles and layout containers before any DOM mutation.
  const displayCache = new Map<Element, string>();
  const candidates: ImageCandidate[] = [];
  for (const image of Array.from(container.querySelectorAll<HTMLImageElement>("img"))) {
    watchPicture(image);
    const candidate = imageCandidate(image, displayCache);
    if (candidate) candidates.push(candidate);
  }
  // Pass 2 (writes only): wrap every candidate, then wire controllers with
  // pre-read layout info so mounting N cached images never forces N layouts.
  const wrapped = candidates.map(wrapImage);
  const loadChecks = wrapped.map(wireImage);
  const root = previewRoot();
  if (!root) return;
  assignImageIdentities(root);
  const matched = registerMountedMedia(root);
  if (viewer?.identity && !matched.has(viewer.identity)) orphanViewer();
  syncPreviewViewer();
  // Images already loaded (from the cache) get no load event to wait for.
  for (const checkAlreadyLoaded of loadChecks) checkAlreadyLoaded();
}

// Point an open viewer on a preview image at that image's current copy: its
// real source and its link. Call whenever image sources may have changed (a
// mount, a revision refreshed in place). Off-screen images hold a placeholder
// and never load, so the viewer cannot wait for the inline copy to. A
// responsive image is the exception: until the browser has picked its source
// the only one known is the fallback it may never show, so the viewer follows
// its link at once and its content once the copy names its pick (awaitPick).
// The wait of an open viewer's replacement for its new copy's pick: at most
// one, for the image and the selection it was begun for.
let replacementWait: { waiting: AbortController; image: HTMLImageElement; selection: PickSelection } | null = null;

function endReplacementWait(): void {
  replacementWait?.waiting.abort();
  replacementWait = null;
}

export function syncPreviewViewer(): void {
  const root = previewRoot();
  const identity = viewer?.identity;
  const image = root && identity && viewer?.session.isOpen()
    ? framedImages(root).find(candidate => presents(candidate) && identityOf(candidate) === identity)
    : undefined;
  const frame = image?.closest<HTMLElement>(`.${FRAME_CLASS}`);
  const activator = frame && activatorOf(frame);
  if (!viewer || !image || !frame || !activator) {
    endReplacementWait();
    return;
  }
  // The copy is the one on the page now: its link and its activator are what
  // "Open link" and the focus return must reach, even while its content waits
  // for the browser to pick a responsive image's source.
  if (pictureOf(image) && !namedPick(image)) {
    viewer.session.retarget({ link: enclosingLink(pictureOf(image)!), returnFocusTo: activator, alt: image.alt });
    // A sync for the same image and the same selection (a document patch
    // that changed neither) keeps the wait it has, settle bound and all:
    // patches faster than the bound would otherwise keep it from passing.
    const selection = pickSelection(image);
    if (replacementWait && replacementWait.image === image && samePickSelection(replacementWait.selection, selection)) return;
    endReplacementWait();
    // Its content follows once the copy names its pick (awaitPick); a pick
    // that fails with none named leaves it to the copy's error (attachImage).
    const wait = { waiting: new AbortController(), image, selection };
    replacementWait = wait;
    // Bounded by the viewer: once it closes (or another wait replaces this
    // one), the pick is no longer looked for.
    waitForPick(image, wait.waiting.signal, {
      current: () => replacementWait === wait,
      stillWanted: () => viewer?.session.isOpen() === true,
      release: endReplacementWait,
    }, () => {
      if (namedPick(image)) syncPreviewViewer();
    });
    return;
  }
  endReplacementWait();
  viewer.session.replace(imageDescriptor(image, frame), { returnFocusTo: activator });
}

export function initPreviewMediaZoom(): void {
  onMermaidDiagramRendered(attachDiagram);
  // The diagram an open viewer shows renders without waiting to come near the
  // viewport, so the viewer gets its re-render even when an edit moved it away.
  // The install asks for every diagram: the viewer's is looked up once per
  // mount and identity, and each is compared with it.
  let priority: { mount: number; identity: string; node: Element | null } | null = null;
  setMermaidSkipViewportDeferral(node => {
    const identity = viewer?.identity;
    const index = identity ? mermaidIndexOf(identity) : null;
    if (!identity || index === null || !viewer?.session.isOpen()) return false;
    if (!priority || priority.mount !== mountGeneration || priority.identity !== identity) {
      const root = previewRoot();
      priority = { mount: mountGeneration, identity, node: (root && previewDiagrams(root)[index]) ?? null };
    }
    return priority.node === node;
  });
}

function previewRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>("#preview");
}

function framedImages(root: HTMLElement): HTMLImageElement[] {
  return Array.from(root.querySelectorAll<HTMLImageElement>(`.${FRAME_CLASS} img.${STAGE_CLASS}`));
}

// What an image is, for matching it across re-renders: its source (media.ts)
// and the link it opens. A responsive image is everything that picks what it
// shows (each <source> the browser considers, those before the <img>, by its
// `srcset`, descriptors included, and `media`, as authored; sanitizing keeps
// no other) and its fallback, because the one the browser picks is known
// only once it loads, after its zoom has to be matched: an edit to any of
// them makes it another image. A <source> after the <img> picks nothing.
function imageKey(image: HTMLImageElement): string {
  const picture = pictureOf(image);
  const candidates = picture ? sourcesBefore(image).map(source => [source.getAttribute("srcset") ?? "", source.getAttribute("media") ?? ""]) : [];
  const link = enclosingLink(picture ?? image)?.href ?? null;
  return JSON.stringify([withoutRevision(previewImageSource(image), image.baseURI), candidates, link]);
}

// Copies of one image (the same source behind the same link) are told apart
// by their order among those copies alone: removing another image, or a copy
// with another link, shifts nothing.
function assignImageIdentities(root: HTMLElement): void {
  const images = framedImages(root);
  occurrenceIdentities(images.map(imageKey)).forEach((identity, index) => (recordOf(images[index]!).identity = identity));
}

function identityOf(image: HTMLImageElement): string {
  return framedImageRecords.get(image)?.identity ?? occurrenceIdentities([imageKey(image)])[0]!;
}

// Every zoomable media in the preview, by identity, with its controller:
// diagrams in document order, then framed images (null until they have
// loaded their real source). A diagram waiting to render again in place (a
// theme change queued it, and it is far from the viewport) has no frame but
// still has the zoom its last frame held; one never rendered is null.
function previewMedia(root: HTMLElement): [string, InlineZoom | null][] {
  const media: [string, InlineZoom | null][] = [];
  previewDiagrams(root).forEach((node, index) => {
    const frame = node.querySelector<HTMLElement>(`:scope > .${FRAME_CLASS}`);
    media.push([mermaidIdentityAt(index), frame ? inlineZoomOf(frame) : diagramZoom.get(node) ?? null]);
  });
  for (const image of framedImages(root)) {
    const frame = image.closest<HTMLElement>(`.${FRAME_CLASS}`);
    // What the reader chose, loaded or not (their Fit included); otherwise
    // only once its real source has loaded (see FramedImageRecord).
    const zoom = frame ? inlineZoomOf(frame) : null;
    media.push([identityOf(image), zoom && (framedImageRecords.get(image)?.hasLoadedRealSource || zoom.readerChoseZoom()) ? zoom : null]);
  }
  return media;
}

// The reader's dismissal returns focus to the activator of the media's
// current copy (re-renders update it through `replace`), then to expand when
// that opened the viewer.
function openPreviewViewer(descriptor: ViewerDescriptor, identity: string, opener: HTMLElement, viaKeyboard: boolean): void {
  if (!presents(opener)) return;
  const focus = viewerFocusReturn(opener);
  const session = openMediaViewer(descriptor, {
    viaKeyboard,
    returnFocusTo: focus.returnFocusTo,
    afterClose: focusReturned => {
      // The preview's own close (closePreviewViewer) has let it go already.
      if (viewer?.session !== session) return;
      viewer = null;
      endReplacementWait();
      if (focusReturned) focus.afterReturn();
    },
  });
  viewer = { session, identity };
}

// The preview ending what it presents (another file selected, by the reader
// or by Follow; the body replaced), not the reader dismissing the viewer: no
// focus goes back to the media, which is no longer presented, and a file
// event never moves focus (follow-mode). The browser's own close of a modal
// dialog returns focus to what had it as the viewer opened, before anything
// here could intervene; the preview is inert while the dialog closes, so
// nothing in it can take that focus, or hear a focus event: focus is left on
// the page. Focus that was outside the preview (a terminal) goes back there.
function closePreviewViewer(): void {
  const session = viewer?.session;
  viewer = null;
  endReplacementWait();
  if (!session?.isOpen()) return;
  const root = previewRoot();
  if (root) whileInert(root, () => session.close());
  else session.close();
}

// The image's link when the image is all it holds, else the image itself;
// null when the image is not zoomable here. A responsive image is its whole
// <picture>, which needs its <img> as a direct child to pick a source: the
// <picture> is framed, and activates, in the image's place.
function activatorFor(image: HTMLImageElement): HTMLElement | null {
  if (image.closest(`.${FRAME_CLASS}`)) return null;
  // An image with no source the viewer could show (a malformed URL, or one
  // sanitizing removed, which would resolve to the document itself) is no
  // media: it and its link stay plain, and a click follows the link.
  if (!hasUsableSource(image)) return null;
  const media = pictureOf(image) ?? image;
  // A server-side image map (`ismap` in a link) is a control of its own: its
  // click sends its link the point clicked, which only the browser's own
  // navigation does (see anchors.ts). Outside a link, `ismap` means nothing.
  if (image.hasAttribute("ismap") && enclosingLink(media)) return null;
  // Inside a disclosure's <summary>, framing would nest a control in it, as
  // in a link with other content: the image stays plain.
  if (media.parentElement?.closest(INTERACTIVE_ANCESTOR)) return null;
  const link = enclosingLink(media);
  if (!link) return media;
  // A link that holds more than the image stays a plain link: framing the
  // image inside it would nest a control in a link.
  return isOnlyContent(link, media) ? link : null;
}

// The interactive element, besides a link, that document sanitizing keeps
// around an image: a disclosure's <summary>. (It strips <button>, <label>,
// `role` and `contenteditable`, leaving their images plain images.) A link is
// judged on its own, since it can be the image's activator.
const INTERACTIVE_ANCESTOR = "summary";

// The best known source of what an image shows: in a <picture>, the
// <source> the browser picked once it differs from the image's own `src`;
// otherwise, and until then, the image's real source. Never the off-screen SVG placeholder: a picture
// showing it shows its fallback, whose real source the viewer loads itself,
// even while the inline copy, just in view, is still loading it.
function bestKnownSource(image: HTMLImageElement): string {
  const named = namedPick(image);
  if (pictureOf(image) && named && named !== image.src && !showsPreviewPlaceholder(image)) return named;
  const own = previewImageSource(image);
  return resolvedUrl(own, image.baseURI) !== null ? own : pictureCandidate(image) ?? own;
}

// An image to frame, with every style/layout value pre-read before wrapping.
type ImageCandidate = {
  image: HTMLImageElement;
  activator: HTMLElement;
  verticalAlign: string;
  float: string;
  layoutContainer: Element | null;
  fluidMargins?: { left: number; right: number };
};

type WrappedImage = {
  image: HTMLImageElement;
  frame: HTMLElement;
  listening: AbortController;
  record: FramedImageRecord;
  layoutContainer: Element | null;
  fluidMargins?: { left: number; right: number };
};

// Pure DOM write pass: wrap one image's activator in its zoom frame.
function wrapImage({ image, activator, verticalAlign, float, layoutContainer, fluidMargins }: ImageCandidate): WrappedImage {
  const frame = createInlineFrame(activator, image);
  // What attaching changes on the image, undone if it is unframed again.
  const listening = new AbortController();
  const ownFloat = image.style.float;
  const record = recordOf(image);
  record.detach = () => {
    listening.abort();
    record.checkLoaded = undefined;
    image.style.float = ownFloat;
  };
  // The frame takes the image's place in the line, so it takes its alignment.
  frame.style.verticalAlign = verticalAlign;
  if (float !== "none") {
    frame.style.float = float;
    image.style.float = "none";
  }
  return { image, frame, listening, record, layoutContainer, fluidMargins };
}

// Wire inline zoom and load/error listeners for a wrapped image; returns its
// already-loaded check.
function wireImage({ image, frame, listening, record, layoutContainer, fluidMargins }: WrappedImage): () => void {
  const identity = () => identityOf(image);
  const zoom = attachInlineZoom(frame, {
    // Read when needed: a <picture> picks its source only as it loads.
    get kind() {
      return imageKind(bestKnownSource(image), image.baseURI);
    },
    open: (opener, viaKeyboard) => openOnceSourcePicked(image, frame, () => openPreviewViewer(imageDescriptor(image, frame), identity(), opener, viaKeyboard)),
    active: () => presents(frame),
    // The loader's off-screen placeholder is no real source: its size is not
    // the image's (svg-images.ts, one signal for both).
    showsRealSource: () => !showsPreviewPlaceholder(image),
    // A stale load (a responsive image's earlier selection finishing late)
    // is no load of this copy: inline zoom changes nothing for it either.
    loadBelongs: () => outcomeBelongs(image),
    // Its own box changed (a resize, a load): an open viewer on it decides
    // again whether its zoom carries (see mediaOwnBox).
    onOwnBoxChange: () => {
      if (viewer?.identity === identity()) syncPreviewViewer();
    },
    // The image file preview caps the image at a share of the view's height.
    fitFollowsViewHeight: frame.closest(".image-preview") !== null,
    layoutContainer,
    fluidMargins,
  });

  // Each load of the real source (not the off-screen SVG placeholder) is a new
  // copy of the media: a re-render's first load takes the saved zoom, and a
  // source swapped in place keeps the zoom it has. Only while this image is
  // still the one on screen. (An open viewer follows through
  // `syncPreviewViewer`, which waits for a load only for a responsive image.)
  const loaded = () => {
    if (!image.isConnected || image.naturalWidth === 0) return;
    // A load the current selection could not have produced (a stale
    // request's) changes no zoom state: the copy is not marked loaded, no
    // carried zoom is used or let go, nothing refits, and the viewer is not
    // synced. Its own pick's load does all of that.
    if (!notePickOutcome(image)) return;
    // The browser picked the fallback, and that holds the placeholder. A
    // <source> it picked is real even while the fallback holds one.
    // A load in a body no longer presented (an earlier revision's, another
    // file's while it loads) writes nothing: no zoom, no viewer, not even
    // that it loaded (a body presented again runs this again, see
    // adoptPreviewMedia).
    if (!presents(image)) return;
    // For good (see FramedImageRecord).
    const placeholder = showsPreviewPlaceholder(image);
    if (!placeholder) record.hasLoadedRealSource = true;
    // Whatever the reader chose on this copy before the load (a zoom, a pan,
    // Fit) wins over the zoom carried to it, which is let go.
    if (!placeholder && zoom.readerChoseZoom()) carry.forget(identity());
    if (!placeholder && !carry.restore(identity(), zoom)) zoom.refit();
    // The copy's real box is known now, or has changed (a file rewritten in
    // place loads at its new size): an open viewer on it decides again
    // whether its zoom carries (mediaOwnBox), whatever the media's kind. A
    // responsive image's source is known now too (see syncPreviewViewer),
    // also when it is a fallback still on its placeholder: the viewer loads
    // the fallback's real source itself.
    if (viewer?.identity === identity()) syncPreviewViewer();
  };
  image.addEventListener("load", loaded, { signal: listening.signal });
  // A responsive image's viewer waits for its copy's load (see
  // syncPreviewViewer); a source that fails instead ends that wait: the
  // viewer keeps what it shows, at fit, as for any replacement that fails.
  image.addEventListener("error", () => {
    // A failure the current selection could not have produced (a stale
    // request's) is no failure of its pick: it leaves the viewer alone.
    if (!notePickOutcome(image)) return;
    if (pictureOf(image) && presents(image) && viewer?.identity === identity()) viewer.session.cancelReplacementAndFit();
  }, { signal: listening.signal });
  const ifLoaded = () => {
    if (image.complete) loaded();
  };
  record.checkLoaded = ifLoaded;
  return ifLoaded;
}

function attachImage(candidate: ImageCandidate): () => void {
  return wireImage(wrapImage(candidate));
}

// A load or an error of a framed image: observed by the element whether or
// not its body is presented (an error does not fire again when it is), and
// admitted as its selection's settled pick only while presented (here, or on
// adoption, see adoptPreviewMedia). The one place that ownership decision is
// made for both events. False for a stale outcome (observePickOutcome),
// which is not recorded and which neither handler acts on: a stale load
// changes no zoom state, and a stale error fails no pick.
function notePickOutcome(image: HTMLImageElement): boolean {
  if (!observePickOutcome(image)) return false;
  if (presents(image)) admitPickOutcome(image);
  return true;
}

// A responsive image activated before the browser has picked its source
// (no `currentSrc` yet) opens the viewer once it has, on what it picked: the
// viewer shows the real content, never a guess at it. The pick shows first
// as `currentSrc`, which no event announces (on a slow connection long
// before the load), so it is looked for each animation frame while the open
// waits, and on the load or the error that ends the wait in any case. A pick that fails opens on the candidate that failed, as the
// viewer shows any image that fails, where the browser names it; where it
// names none, there is nothing but a guess to open, and nothing opens. Any
// other image opens at once. At most one open waits, and
// it acts only if nothing has happened since it began: any newer
// activation replaces it, an open or a close of the viewer from anywhere
// (viewerLifecycleGeneration) voids it, and so does its frame going. It
// belongs to the frame it was activated from: releasing that frame cancels
// it, and it acts only while the image is still in that very frame, so a
// frame made for the picture later (its source matching again) cannot
// stand in for it.
function openOnceSourcePicked(image: HTMLImageElement, frame: HTMLElement, open: () => void): void {
  cancelPendingOpen();
  if (!pictureOf(image) || namedPick(image)) {
    open();
    return;
  }
  const waiting = new AbortController();
  const generationAtActivation = viewerLifecycleGeneration();
  const pending = { waiting, frame };
  pendingOpen = pending;
  // It goes when the Preview stops being the surface in front (the shell's
  // answer: another tab, the fullscreen terminal, the notification chat, the
  // page hidden); inline zoom is not touched.
  const stopWatching = onFrontSurfaceChange(() => {
    if (pendingOpen === pending && !previewIsFrontSurface()) cancelPendingOpen();
  });
  waiting.signal.addEventListener("abort", stopWatching, { once: true });
  // Bounded by the viewer's lifecycle and the frame: once either changes,
  // the open is void, and the pick is no longer looked for.
  waitForPick(image, waiting.signal, {
    current: () => pendingOpen === pending,
    stillWanted: () => viewerLifecycleGeneration() === generationAtActivation && frame.isConnected,
    release: () => cancelPendingOpen(),
  }, () => {
    const owned = frame.isConnected && image.closest(`.${FRAME_CLASS}`) === frame && presents(frame);
    if (owned && previewIsFrontSurface() && namedPick(image) && viewerLifecycleGeneration() === generationAtActivation) open();
  });
}

// One wait for a responsive image's pick (awaitPick), as both of this
// module's waits run it: an open activated before the pick, and an open
// viewer's replacement. `current` says the wait is still the one its owner
// holds; `stillWanted` is the owner's own bound (the viewer's lifecycle, the
// frame); `release` lets the owner's hold go, once that says no or the
// pick has come. `picked` runs only for the wait still current, after the
// release; what it does (an ownership check, an open) is the caller's.
function waitForPick(
  image: HTMLImageElement,
  signal: AbortSignal,
  owner: { current: () => boolean; stillWanted: () => boolean; release: () => void },
  picked: () => void,
): void {
  awaitPick(image, signal, () => {
    const still = owner.current() && owner.stillWanted();
    if (!still && owner.current()) owner.release();
    return still;
  }, () => {
    if (!owner.current()) return;
    owner.release();
    picked();
  });
}

// The one open waiting for a picture's source, with the frame it was
// activated from (see openOnceSourcePicked).
let pendingOpen: { waiting: AbortController; frame: HTMLElement } | null = null;

// Cancel the open waiting, or only the one activated from `frame`.
function cancelPendingOpen(frame?: HTMLElement): void {
  if (!pendingOpen || (frame && pendingOpen.frame !== frame)) return;
  pendingOpen.waiting.abort();
  pendingOpen = null;
}

// The media's own box, for the viewer's carry decision (`carryBox`), the one
// measure every descriptor takes it from: its controller's (InlineZoom.ownBox:
// margin-free, a real source's only, as laid out now); null where unknown.
function mediaOwnBox(frame: HTMLElement): Size | null {
  return inlineZoomOf(frame)?.ownBox() ?? null;
}

function diagramDescriptor(svg: SVGElement, frame: HTMLElement): ViewerDescriptor {
  return { kind: "mermaid", svg, carryBox: mediaOwnBox(frame) };
}

function imageDescriptor(image: HTMLImageElement, frame: HTMLElement): ViewerDescriptor {
  const rect = frame.getBoundingClientRect();
  const media = describeImage(image, bestKnownSource(image), image.baseURI);
  return {
    kind: media.kind,
    src: media.source,
    alt: image.alt,
    fallbackSize: { width: rect.width, height: rect.height },
    carryBox: mediaOwnBox(frame),
    link: media.link,
  };
}

// A diagram that has rendered: framed for inline zoom, with its controller,
// carried zoom and viewer, only when it belongs to the body presented. One
// rendered in a body no longer presented (an earlier revision's, another
// file's while it loads) stays an unwrapped diagram: no trigger, no zoom
// markup, no state.
function attachDiagram(node: HTMLElement, rendered: RenderedDiagram): void {
  const root = previewRoot();
  if (!root || !presents(node)) return;
  const identity = diagramIdentity(node, root);
  // A render with no valid diagram, a syntax error drawn as one or nothing
  // drawn at all, is the diagram gone, as if removed: no zoom, and every
  // place its zoom is kept lets it go (the carry across a re-render and the
  // controller a redraw of this node would take its zoom from), so a later
  // fix starts at fit; an open viewer on it keeps the last valid drawing, at
  // fit (orphan).
  if (rendered.outcome !== "drawing") {
    carry.forget(identity);
    diagramZoom.get(node)?.dispose();
    diagramZoom.delete(node);
    if (viewer?.identity === identity) orphanViewer();
    return;
  }
  // The drawing the render settled, as it reported it: never looked for again.
  const svg = rendered.svg;
  const framed = node.querySelector<HTMLElement>(`:scope > .${FRAME_CLASS}`);
  const trigger = framed ? activatorOf(framed) : diagramTrigger(node, svg);
  if (!trigger?.matches("button.mermaid-trigger") || svg.parentElement !== trigger) return;
  const frame = framed ?? createInlineFrame(trigger, svg, "diagram");
  // The one way an open viewer on this diagram follows it: to this drawing,
  // its focus returning to the frame's activator.
  const syncViewer = () => {
    if (viewer?.identity === diagramIdentity(node, root)) viewer.session.replace(diagramDescriptor(svg, frame), { returnFocusTo: activatorOf(frame) });
  };
  const zoom = attachInlineZoom(frame, {
    kind: "mermaid",
    open: (opener, viaKeyboard) => openPreviewViewer(diagramDescriptor(svg, frame), diagramIdentity(node, root), opener, viaKeyboard),
    active: () => presents(frame),
    // As for an image (see attachImage).
    onOwnBoxChange: syncViewer,
  });
  // The same node rendered again (a theme change) keeps the zoom its last
  // frame had, and lets that frame go; a new node takes what the re-render
  // saved.
  const replaced = diagramZoom.get(node);
  const previous = replaced === zoom ? null : replaced?.snapshot();
  if (replaced !== zoom) replaced?.dispose();
  diagramZoom.set(node, zoom);
  if (previous) zoom.restore(previous);
  else carry.restore(identity, zoom);
  syncViewer();
}

// A rendered diagram's one control: the button that opens the viewer, around
// its SVG, keeping its name and `cursor: zoom-in`. Made only here, for a
// diagram of the body presented.
function diagramTrigger(node: HTMLElement, svg: SVGElement): HTMLElement {
  const trigger = node.ownerDocument.createElement("button");
  trigger.type = "button";
  trigger.className = "mermaid-trigger";
  trigger.setAttribute("aria-label", "Open diagram in fullscreen viewer");
  trigger.append(svg);
  node.replaceChildren(trigger);
  return trigger;
}

function isOnlyContent(link: HTMLAnchorElement, media: HTMLElement): boolean {
  return Array.from(link.childNodes).every(
    node => node === media || (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()),
  );
}
