# Media zoom

Images, SVGs, Mermaid diagrams and chat media zoom and pan the same way
everywhere because one folder owns the behaviour and the surfaces only plug
into it. The contract is `openspec/specs/media-zoom/spec.md`.

**Engine and adapter seam.** `src/zoom/` holds the engine — pure transform
math in `transform.ts` (clamp, anchored zoom, fit, the viewer's keep-visible
pan bound and the inline cover bound, actual pixels), the pointer state
machine in `gestures.ts`, fed plain points from Pointer or Touch events, and
`motion.ts`, which both surfaces use to turn pan and pinch intents and arrow
keys into transforms and to commit at rest, keeping their own bounds and taps —
plus the media descriptor (`media.ts`), the polite zoom-level announcements
(`announce.ts`), the inline controller (`inline.ts`) and the one shared
fullscreen viewer (`viewer.ts`). It imports nothing from
`preview/`, `chat/` or `shell/`; `src/zoom/boundary.test.ts` enforces that.
Surfaces pass in what only they know: the real image source (the preview's
`previewImageSource`, never the off-screen SVG placeholder), the link around
the media, where focus returns, and for chat a `blob:`/same-origin source
guard and a caption (the attachment's name). Focus returns from the viewer to
the opener, or for framed media to its activator and on to expand when expand
opened it (`viewerFocusReturn`, `inline.ts`), since a hidden toolbar control
cannot take focus first. The open viewer lays its media out again whenever its
viewport changes size (a fold, a rotation, a window resize): media at fit goes
to the new fit, zoomed media keeps its scale and its centre, unless it was at
or above the old fit and would now be smaller than the new one: then it fits.
The adapters are `src/preview/media-zoom.ts` (document images, the
image file preview, Mermaid as it renders), `src/chat/visual-ui.ts` (inline
zoom on assistant visuals) and `src/chat/media-viewer.ts` (chat's way into the
viewer).

Inline zoom stays inside the media's at-fit box: a frame takes the media's
layout, so nothing around it moves, and is held at that box while zoomed. The
media sits in a clip inside the frame (`display: contents` at fit, the frame's
box once zoomed), and the toolbar beside the clip is never clipped: on media
narrower than 200 CSS px (`COMPACT_MEDIA_PX`) it sits outside the frame
(where exactly, and the scroll watch that keeps it there, is
`zoom/toolbar-placement.ts`; the inline controller says when),
above it or, where that space is out of view (a sticky header, the top of the
scroller), below it, moved left as far as it would otherwise run past the
visible area (a right-aligned image), the visible area being the viewport
cut to every ancestor that clips its overflow (an AsciiDoc admonition), and
placed again on each scroll, page or pinch-zoomed visual viewport, while it shows; media running past both edges of the view gets it beside it at the
top of the part in view, wrapped to that side's room where it needs to be,
or over that top as a last resort; each place is taken only if the
toolbar's whole measured box fits the visible area, in that order, and
where none does the one showing the most visible square pixels of it (the
box within the visible area, less the union of the page chrome boxes over
it), a tie going to the larger share of it, then to the controls less
squeezed (`betterPlacement`, `visiblePixels`). Page chrome is bounded: the
rendered sticky and fixed elements, each covering its border box cut to the
visible area, with the browser's hit test at the sample points as a second
check; no paint beyond the box and no paint order is read (known limits:
shadows, outlines and pseudo-elements beyond the box, restyles with no DOM
change until the next scroll, resize or mutation, and chrome painted beneath
the content counting as covering). The list is read with one pass over the
page when stale (and reused while unchanged, or while a rescan is throttled);
a toolbar is watched exactly while the surface owns the media and the toolbar
shows, and then
scrolls, resizes and any page mutation (other than changes to the frame's own
`class`, `style`, `data-zoom-state`, and `data-zoom-pending` attributes, or
anything inside its toolbar, `ownWrite`) mark the list stale and
re-place it through its one frame queue, and a page that keeps changing (a
streaming chat reply) is read at most every 250 ms; while none shows,
nothing is observed and hidden placements neither scan page chrome nor
hit-test the page (`pageChrome`, `observeChrome`). It
registers no `wheel` listener, so it never holds up a scroll. Touch gets a
pinch through `touch-action: pan-x pan-y` at fit plus a non-passive listener
that claims a second finger, and `touch-action: none` once zoomed; media a
touch zoomed shows fit and expand even where the primary pointer hovers (a
touchscreen laptop, `is-touch-zoomed`, kept through a width change and a
re-render). A
one-finger pan that reaches the media's top or bottom edge scrolls the page
with the rest of its movement, counting only what the page really moved
(`panOverflow`, `motion.ts`); so does a finger left on the media after a
pinch back to fit, which the browser will not take back mid-gesture. Arrow keys pan
focused zoomed media and keep their default at fit; chat's transcript takes
neither a key nor a touch move the media consumed as the reader scrolling,
so following continues (`coordinated-scroll.ts`). The scroll a pan hands on
at the edge goes through the surface's `scrollForReader` where it gives one:
chat's passes it to the transcript's coordinated scroll owner
(`readerScrollBy`), which stays its one position writer, active or not, and
counts it as the reader's movement (upward pauses following, arrival near
the bottom resumes it), never as placement the way `revealBy` does; only a
scroller with no owner scrolls itself. A preview that changes
width (a sidebar drag, a rotation, a window resize) lays zoomed media out at
fit again and keeps its zoom against the new fit box, the same level with
the same media point centred, unless its shape changed (a hidden container,
of zero width, changes nothing, and a zoom carried to a copy not yet laid out
waits for its box); the image file preview, which caps the image at 75vh,
also lays it out again when the window's height changes
(`fitFollowsViewHeight`); the width watched is
the nearest ancestor with a box of its own, since an inline parent (an image
in `*emphasis*`) never reports one. Zoomed, the
media's margins (an image's `hspace`) move from inside the frame onto it, so
the frame clips to the media's own box and its outer box stays put; a fluid
frame (a percentage-width image) holds the image's side margins at fit too,
so its outer box is the bare image's. Media under
96 CSS px on a side (the media's own box, not its frame's margins) gets no
inline controls, only the viewer; a frame counts as small until its
controller has measured it. Chat attachment thumbnails are
viewer-only at any size (they preview a larger image) and get no frame. An image that shares its link
with other content stays a plain link, unframed. `imageKind` (`media.ts`)
decides raster against vector (an image inside a disclosure's
`<summary>`, the one interactive element besides a link that sanitizing
keeps, is left plain like one in a link with other content, and so is a
server-side image map, `ismap` in a link, whose native click carries the
point clicked and which `anchors.ts` leaves to the browser; a Mermaid
syntax-error drawing gets no viewer trigger and no zoom; `src/render/`
only draws and sizes a diagram and reports every outcome to `media-zoom.ts`,
which makes the viewer button with its frame, for a body the preview
presents, and treats an error drawing or no drawing as the diagram gone: its
carried inline zoom is dropped and an open viewer stays on the last valid
drawing, at fit): only an image whose URL names a raster
extension (or a raster `data:` URL) is raster; any other, of whatever origin,
is treated as vector, so it gets no "1:1 actual pixels" or pixelation. Chat
is the documented exception: its URLs (`blob:` previews, extensionless
serving routes) name no format, so it passes the kind from the MIME type it
recorded for the attachment or the captured visual (`chatMediaKind`,
`src/chat/media-viewer.ts`, through `isRasterMimeType` in `media.ts`,
whose one table of raster formats, every JPEG extension, JPEG XL, TIFF,
HEIC/HEIF and the `.cur` icon included, also gives
the raster extensions), unknown being vector. A responsive image's own
bitmap is measured only for raster media zoomed past fit, so zooming never
loads an SVG again. The inline controller has one gate
(`guardCallback`, reading `InlineZoomOptions.active`): every entry point of its own,
each event listener (Enter and Space included), both ResizeObservers, every
deferred frame, the scroll listener's placement, the bitmap probe's load and
the commit timer, runs through it, and while the frame is out of the
document (it is released then) or the surface does not present the media,
writes nothing to the frame and calls nothing on the surface; only
the surface's own commands (`fit`, `restore`, `relayout`, `dispose`) are
not gated, and disposal is terminal (its abort signal removes every element
listener; adopting a kept body makes each retained controller measure again
with `relayout`). A frame taken out of the document releases its observers
and listeners at their next call; chat does not wait for that: it disposes
the zoom of every visual it discards there and then (`releaseChatVisuals`,
for a re-render's unused visual, a removed or rebuilt entry and a reset
timeline), so a conversation switch leaves nothing watching its visuals.

**Zoom session and identity.** Preview zoom lives for one session: the
selected document, view mode and layout. A watched-file edit re-renders the
same session, so `media-zoom.ts` saves each media's zoom before the body is
replaced and restores it once the new copy knows its size (an image's load, a
diagram's render; an image still on its placeholder or loading keeps what
was saved for it). Images match by resolved URL without its `revision`
(removed as text, every other byte kept; the revision refresh sets it as
text too, so the identity sees the query as authored)
parameter and by the link they open, copies of one image by their order
among those copies (`occurrenceIdentities`); a responsive image matches by
every `<source>` before its `<img>`, the ones the browser considers. Diagrams match by position, and a changed diagram
count resets them all. A changed shape (beyond 1%: the aspect ratio of the
media's content box at fit, its border and padding left out, or an image's
intrinsic one, which a fixed `width` and `height` hide from the box)
resets to fit, while the pan carried scales with the border box the media is
laid out at (`InlineZoomState.box`; the shape is `content`), and so does a copy now under the small-media size. An
intrinsic size is known only from a real source (`showsRealSource`: the
preview's off-screen SVG placeholder is none), nor is a box laid out around
a stand-in a shape: the zoom keeps the last real one (`InlineZoomState.realBox`
and `intrinsic`), which a stand-in never overwrites, and none known compares
nothing. What the reader chose on a copy before its first load (a zoom, a
pan, Fit: `readerChoseZoom`, tracked apart from being zoomed) supersedes
the zoom carried to it and is what the next edit carries. A body
about to be replaced has its controllers disposed once their zoom is saved,
or without saving (`releasePreviewZoom`) when a binary notice, commit, diff,
empty state or media player replaces it. A diagram a theme change queued to
render again in place keeps the zoom its last frame had, for an edit that
comes first. An open viewer
follows its media to the new copy even when that copy is off-screen: it loads
an image's real source itself (`syncPreviewViewer`, after a mount or an
in-place revision refresh), and its diagram is queued for rendering without
waiting to come near the viewport, in the same first-in, first-out queue as
the rest (`setMermaidSkipViewportDeferral`). When the media is gone it stays on what it
shows, at fit, without its "Open link". Each viewer load is owned by
what it would show: the latest replacement request wins (one for the source
already shown included), and losing the media abandons only a pending
replacement, never the content the open is still loading. Any other
session closes the viewer and drops all zoom, and so does selecting another
file, at once, before that file has loaded
(`executeLoadDocument`). Such a close is the preview's, not the reader's: no
focus goes back to the media (Follow never moves focus), and the preview is
inert while the dialog closes, so the browser's own focus return cannot land
on its media (`closePreviewViewer`); only the reader's dismissal returns
focus. Preview media state has one owner, the body the last mount attached
while its session is presented (`presents`): zoom markup (a diagram's frame
is added by `media-zoom.ts` when it renders, not by `src/render/`), zoom
input, the carry, the viewer, image loads and diagram renders act only
inside it, so a late load or render of an
earlier revision, or of another file's body while the next one loads, does
nothing, and until the next file mounts the old body's media neither zooms
nor opens the viewer (`InlineZoomOptions.active`). The one thing a load or
an error leaves behind outside the presented body is element-local: the
image observes it (`observePickOutcome`, always, since an error does not
fire again), and it is admitted to that selection's settled pick only while
the body is presented, or on adoption (`admitPickOutcome`, through
`notePickOutcome`); an outcome for a URL the current selection does not
offer is stale and recorded nowhere (an error then fails nothing, a load
changes no zoom state; for an image not in a `<picture>`, any URL but its
current source or the loader's placeholder), and a wait
for a pick ends only on an outcome that settles the current selection. A responsive image is framed as its whole `<picture>`, and the viewer
shows the source the browser picked (`currentSrc`), following a new copy
once its pick is named or settled for its current selection
(`preview/responsive-pick.ts`: `namedPick`, which records each pick it
names with its selection, so one named before it loaded is no pick of the
next selection either; `awaitPick`; never on
`complete` alone) rather than requesting its fallback, and never a
placeholder: a picture showing its SVG fallback's placeholder gets the
fallback's real source (`showsPreviewPlaceholder`, which knows the
placeholder by a marker of its own, never by the shape any SVG `data:` URL
shares); a `<picture>` with no fallback source is media only while a
`<source>` matching its `media` offers a usable candidate, and is framed or
unframed (`releaseInlineFrame`) as resizes change that (`watchPicture`); a new source the
viewer swaps in brings its own format's actions (a picked SVG drops "1:1
actual pixels"). A changed file only a `<source>` names is not refreshed
live (see the `?revision=` paragraph in [State lifecycle](../../ARCHITECTURE.md#state-lifecycle)).
Every fresh mount of zoomable preview content goes through
`mountPreviewMedia` (save, replace, then the visibility loader and inline
zoom, which splits image setup into a style-read pass and a DOM-write pass
and shares one per-document `ResizeObserver` with a read-then-write pass so
large image galleries avoid per-image forced layouts); the other paths are a body replaced by content with nothing to zoom
(`releasePreviewZoom`) and a body kept for a file selected again
(`adoptPreviewMedia`). Chat visuals keep their zoom
across streamed text because the retained visual node keeps its frame: it is
matched by its occurrence in the reply (`data-visual-occurrence`), its captured image kept only while its snapshot (`data-visual-key`), its state, and its mode (`data-visual-plain`: plain in a `<summary>` or framed) are the same (`reconcileChatVisuals`). Zoom is never persisted:
no `appState`, storage or URL.

**Commit at rest.** While input runs, the stage moves only through
`transform`. About 120 ms (`COMMIT_DELAY_MS`) after input stops, the stage is
laid out at its scaled size with only a `translate()` left, so SVG and Mermaid
are redrawn sharp at the displayed scale. The committed state is
`data-zoom-state` (on the viewer's stage, and on the inline frame relative to
fit), with `data-zoom-pending` marking a commit still to come; tests read
those instead of parsing `style.transform`. Raster media renders
`image-rendering: pixelated` only once the reader has zoomed it in past fit
and its pixels are then enlarged past native size on either axis (`rasterEnlarged` in
`media.ts`, for both surfaces); at fit it is smoothed, even when fitting
enlarges it. Inline, a visual-viewport resize (a page pinch) re-decides it
while zoomed, and what counts is the media's content: the scaled box less
its unscaled border and padding (the image file preview's border).

**Viewer details.** Fit keeps the media between the caption and the toolbar
(`fitBandsOf`), unless together they would take more than half its height (a
short landscape phone), where the media is fitted larger beneath them, and panning keeps at least 96 CSS px of it in view on each axis, or all of it or of the stretch where that is less, in the largest stretch of the view's height the caption and the toolbar leave uncovered (`panArea`, also where fit ignores them), never only behind them
(`PAN_KEEP_VISIBLE`, `boundKeepVisible`); in a very short view the toolbar
takes at most three fifths of the height between its and the caption's
margins (never less than a row) and the caption at most a third (never more
than the toolbar leaves, never less than one full line), each scrolling
inside itself past that share; where that minimum does not fit, the
toolbar's bottom margin gives way, down to nothing, and past that the
toolbar stays in view over the caption
(`is-overflowing`, which also lets a plain wheel scroll it); a drag that
starts on the toolbar between its controls pans, like one from the backdrop
(the tracker's `chrome` target, also the caption's; an overflowing caption
is a tab stop whose scroll keys scroll it, and a mouse drag from it pans;
on an overflowing toolbar or caption a touch press that is the only one
down waits 8 px for its direction: mostly vertical, it is that element's
scroll and never reaches the tracker, otherwise it pans from where it began;
a second touch, anywhere, makes every waiting touch part of the gesture, so
two fingers pinch, while one the browser has already taken for the chrome's
scroll stays the chrome's; such a press is part of the gesture state, which
`endGesture` clears);
the area the margin is kept in is the largest stretch of the view's height
the caption and toolbar leave uncovered (`panArea`: between them, or above
the caption or below the toolbar where those are larger), capped to that
stretch, so some media always shows outside the chrome (the whole view only
where the chrome covers all of it); the toolbar's bottom margin gives way in
a very short view, never the safe-area inset below it, and a fit is bounded by the
bands it fitted between, so a short view's centred fit is never pushed; the media has an edge and a shadow so it never melts
into the backdrop. Zoom levels are relative to fit, inline and in the
viewer: the viewer's toolbar shows the level, zoom in and out are
`aria-disabled` (still focusable) at their limits, and a level a control or a
key sets is announced through a polite status region (`announce.ts`; inline
uses one region on `<body>`, outside every Find surface, mounted empty with
the first controller, since some screen readers miss a change to a region
inserted with it), never a gesture. A
backdrop tap closes only once it has settled (no second press within
`DOUBLE_TAP_MAX_GAP_MS`, the window mouse clicks also pair in, rather than
the native `dblclick`, measured from the first release to the second press), so a double-click or double-tap on the media or
the backdrop fits; the toolbar's controls are controls, so pressing one twice
runs it twice. The
viewport cancels every `touchend`, so the click a closing tap would end in
never reaches the page. Closing, Escape included (the dialog's `cancel`,
taken through the close control's path), tears the open down at once rather
than on the dialog's queued `close` event, which would otherwise clear a viewer
opened again in between. While open, the viewer owns the keyboard: a
capture listener on the window, ahead of every page-level shortcut (the
document capture listeners of the terminal and Find included), acts on the
keys it consumes and stops every key there, defaults left to the browser.
Closing to follow Open link returns no focus: the
navigation places it (`afterClose(focusReturned)` tells the surface), and the
element that had focus before `showModal()` is made inert for the close, so
the browser's own dialog focus return passes over it too.
Opened by a click or a tap, the close control the viewer focuses on
opening shows no ring until a key is pressed in the viewer
(`data-pointer-opened`; focus restored on close is the page's own and keeps
its usual ring), judged by the activation
itself (`viaKeyboard`: a key, or a click with no pointer detail), passed by
the surface, and otherwise by the focus the viewer was opened from, read
before `showModal()` moves it. The zoom
level holds its place in the toolbar before the first fit writes it, and
fitted media fits again whenever the toolbar or the caption changes size (a
toolbar wrapping into a second row), so outside that exception the toolbar
never covers it; zoomed media keeps its scale then and shows its level
against the new fit (`chromeChanged`). A press on the caption's text is a target of its own in
the gesture tracker (`chrome`, as is the toolbar between its controls): it never dismisses and pairs with no other
tap, so it never fits. Any further press in the viewer, a toolbar control's too,
keeps a backdrop tap from closing it and from pairing with the next one
(`forgetTap` for a press the tracker does not see), and a Safari trackpad pinch (WebKit
`gesture*` events), like the wheel anywhere in the dialog except over a
caption or toolbar scrolling its own overflow (where a plain wheel scrolls
it; Ctrl+wheel still zooms), zooms the media rather than the page. A wheel's
distance is read in pixels whatever unit it scrolls in
(`wheelDeltaToPixels` in `zoom/wheel.ts`, `deltaMode` read before `deltaY`
as Firefox needs: 16px a line, the viewport's height a page; the terminal keeps
its own conversion, unchanged). A `<picture>` activated before the
browser has picked its source opens the viewer once it has, on what it
picked (`openOnceSourcePicked`), as soon as `currentSrc` names it
(`awaitPick`, which also confirms an open viewer's replacement); a pick that
fails opens on the candidate the browser names, failed as it is, and nothing
when it names none (a pick settled for one selection says nothing once the
picture selects again, the viewport's width and height and the device pixel
ratio counting as part of the selection; no density choice is predicted:
where the browser names nothing new and nothing loads within 500 ms, the
image it shows is taken as the pick if the current selection may pick it,
`PICK_SETTLE_MS` in `preview/responsive-pick.ts`); the open is cancelled once the Preview is no longer the surface in front
(`previewIsFrontSurface` in `shell/front-surface.ts`, the shell's one answer
with its change event: another touch tab, the terminal fullscreen or
Chat over Preview on desktop, another modal open (a modal `<dialog>` or a
rendered `aria-modal` element such as the terminal's confirmation), the Preview inert,
the page hidden; an open modal removed from the page uncovers it, which is
announced too); at most one such open waits, and it acts
only if the viewer has neither opened nor closed since (`viewerLifecycleGeneration`)
and the picture is still in the frame it was activated from (releasing that
frame cancels it). A replacement the viewer keeps across a
`retarget` waits for a copy to confirm its source before it is shown.
Chat lets go of the zoom of every visual it discards (`releaseChatVisuals`:
a re-render's unused visual, a removed or rebuilt entry, a reset timeline),
since a controller otherwise lets go only at its next event. Coarse-pointer controls are never under
44px: one size rule, `clamp(floor, row room, ideal)`, the row room being the
dialog's height less the safe areas and, while a caption shows, the
caption's band (its margin, one line, the gap below), with
the toolbar's padding, gaps and border giving way to what is left, so root
font, insets and view height are one calculation; and media a touch zoomed shows fit and expand,
not the zoom steps, while nothing hovers it and keyboard focus is not inside
it, on any device (the steps stay while either is). A compact
toolbar's place counts as fitting it only with its controls at full size. A step
that cannot change the scale (zoom out at the minimum), from a control, a
key or the wheel, changes nothing (`zoomStepAt`): it does not apply the pan
bound again, so the media does not move, and it leaves fitted media
fitted, and the zoom keys with Ctrl, Cmd or Alt stay the browser's. Both toolbars draw one
CSS icon per action from `data-zoom-action`.
Device pixels are counted as `devicePixelRatio` times the page's pinch zoom
(`devicePixelScale` in `media.ts`), for pixelation and "1:1 actual pixels"
alike; the viewer's zoom range always reaches down to the actual-pixels
scale. When the viewer's viewport changes size (a rotation, a resize), fitted
media fits again and zoomed media keeps its scale within the pan bound; a
relative zoom from a scale the new range no longer holds never moves against
its direction (`zoomAt`, `pinchTransform`). A tap's slop is 12 px for a
finger and 4 px for a mouse (`movedPastSlop`, shared by the tracker and
every toolbar control: each acts on a settled click only, judged by its
own pointer's press, which a drag past the slop or a second pointer
physically down meanwhile (`pointersDown`, not the tracker's baseline; a
finger the browser took for scrolling counts until no touch is left)
unsettles, and a drag that starts on one pans), so a slow, short mouse drag never
dismisses. A release counts as the press's last move (the
tracker's `up`), so a drag ends where it is released and a flick reported
only by its release still pans. Whatever changes the inline controls shown
(a touch zoom marking `is-touch-zoomed`, through `setTouchZoomed`) places a
compact toolbar again for them. In the viewer every command that sets the
transform from outside a gesture owns ending the active gesture, first
thing, before any early return for media with no size: `fitToViewport`,
`zoomByStep`, `showActualPixels`, `swapContent`, a key pan and a viewport
change (`viewportChanged`); `apply` itself ends none. The inline controller ends
it in `fit` (the preview's discard), `restore` and its own "now" `apply`.
Content opened, closed or cleared ends it through `endGesture`, so no
caller can leave a gesture measuring from a stale baseline. The caption shows the name the surface gives,
unchanged: spaces kept (`pre-wrap`), a long name wrapped in full.
