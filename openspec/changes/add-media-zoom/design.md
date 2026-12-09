# Design

## Context

See [proposal.md](proposal.md) for motivation and scope, and
[specs/media-zoom/spec.md](specs/media-zoom/spec.md) for the behaviour
contract.

What exists today:

- **Mermaid viewer.** `src/preview/mermaid-viewer.ts` is the only zoom code.
  It mounts one `<dialog class="mermaid-viewer">` on `document.body`, clones
  the inline SVG and re-namespaces its ids (`remapSvgIds`), and applies
  `translate() scale()` to a stage. Scale is clamped to 0.2–8, and every pan
  keeps 48px of the stage visible (`clampTranslation`). A map of live
  pointers selects the gesture (one pans, two pinch, three or more are
  ignored), with tap timing for double-tap and native `dblclick` for the
  mouse (the shared viewer pairs mouse clicks by the same tap timing; see
  decision 4). The toolbar has zoom out, zoom in, fit and close, and the keys are
  `+`/`=`, `-`/`_`, `0`/`f` and Escape. Focus returns to the trigger. Styles
  are in `src/styles.css` (about lines 3757–3890), including
  `touch-action: none`, `100dvh` sizing, safe-area insets and 44px
  coarse-pointer targets. `closeMermaidViewer()` runs on every preview
  mount (`mount.ts`, `image.ts`, `empty.ts`, `binary.ts`, `diff.ts`,
  `commit-message.ts`), which is why a file edit currently closes the viewer.
- **Inline Mermaid.** `normalizeRenderedDiagram` in `src/render/preview.ts`
  wraps the SVG and an expand badge in `button.mermaid-trigger`
  ("Open diagram in fullscreen viewer"). `src/preview/mermaid.ts` opens the
  viewer on click. Diagrams render lazily through a FIFO queue, and a theme
  change re-renders them.
- **Image file preview.** `src/preview/image.ts` mounts
  `div.image-preview > img`. On a new revision it moves the existing
  element's source in place instead of rebuilding it.
- **Document images.** These are plain `<img>` elements mounted through
  `preparePreviewHtml` (`src/preview/svg-images.ts`). An SVG off-screen
  holds a placeholder `src`; `previewImageSource(img)` returns the real one.
  `refreshImageRevisions` adds a `revision` query parameter to watched
  files. A file edit replaces the whole preview body
  (`renderSinglePayload` → `replaceChildren`).
- **Chat.** Visuals render as `button.chat-visual-enlarge > img`
  (`src/chat/markdown.ts`). Attachment thumbnails render as
  `button.chat-attachment-view > img` (`timeline-renderer.ts` and the
  composer strip in `ui.ts`). One delegated `[data-attachment-view]` click
  handler in `src/chat/ui.ts` validates the URL (`blob:` or same origin) and
  opens `#chat-image-viewer` (`src/index.html`), which any click closes. Its
  close handler blurs a restored `.chat-timeline` focus to work around a
  Safari focus ring.
- **Touch.** In touch mode the page scrolls (`preview-scroll-root.ts`). No
  preview element sets `touch-action`, so a pinch zooms the page, which
  `text-size.ts` exists to avoid for text. Find skips SVG subtrees
  (`src/find/text-index.ts`).

Constraints: no new dependency. Client URLs go through `appUrl()`.
`appState` must not hold zoom. `src/` stays product code, with unit tests
colocated. Shared helpers must not reach into `app.ts`, because
circular-import TDZ bugs have happened there.

## Goals / Non-Goals

**Goals:**

- One engine for transform math and gestures, used by both inline zoom and
  the viewer, so behaviour matches everywhere.
- Surfaces opt in through a small adapter rather than the zoom code knowing
  about the preview or chat.
- Move the existing Mermaid viewer behaviour across intact, keeping it
  covered by its existing E2E tests, which are updated only for selectors and
  for the deliberate behaviour changes.

**Non-Goals:**

- Zoom for video, audio, PDF or the terminal.
- Inline wheel or trackpad zoom.
- Persisted or shareable zoom.
- Changing Mermaid's rendering pipeline, the SVG visibility loader, or the
  touch text-size stepper.
- Inlining SVG or using `<object>` for it.

## Decisions

### 1. A new `src/zoom/` feature folder with no surface imports

Modules:

- `transform.ts`: pure math for `{tx, ty, scale}`. It covers clamping,
  point-anchored zoom, pinch (computed from the pinch's start, so the media
  point under the fingers' starting midpoint follows the midpoint as it
  moves), fit and centring (optionally between bands the content keeps
  clear of: the viewer's caption and toolbar), and two pan-bound policies:
  *keep-visible* (96px; the old viewer kept 48px, raised so a strip of light
  media on a light backdrop still stands out) and *cover* (inline: the
  zoomed media always covers its box, and scale never drops below fit).
- `gestures.ts`: the pointer-map state machine lifted from the Mermaid
  viewer. It turns input points into pan, pinch, tap and double-tap
  intents. It takes plain `{id, x, y, time, type}` records so it can be
  unit-tested without a DOM and fed by either Pointer or Touch events.
- `motion.ts`: what both surfaces do with those intents. `gestureZoom`
  turns pan and pinch intents into transforms from the baseline taken when
  each gesture (re)starts, and reports how far a pan asked to go past the
  surface's bound (`panOverflow`); `keyPan` turns arrow keys into a pan; and
  `RestCommit` runs the commit-at-rest protocol (decision 5). Each surface
  keeps its own pan bound, zoom range, layout writes and tap behaviour.
- `announce.ts`: the polite status region that announces a zoom level a
  control or key set. Levels are relative to fit (100% is fitted) on both
  surfaces, because fit is where every zoom starts and returns to, and media
  without a natural size (Mermaid, viewBox-only SVG) has nothing else to be
  relative to.
- `media.ts`: the media descriptor. It records the kind (`raster`,
  `svg-image` or `mermaid`), the real source, the identity key, the enclosing
  link, the aspect ratio, and the small-media test (either rendered side
  below 96 CSS px).
- `inline.ts`: the inline controller. It builds the frame and toolbar,
  switches `touch-action`, and handles snapshot and restore across
  re-renders. `createZoomCarry` is the per-surface store of zoom saved by
  identity; the preview creates one (decision 6).
- `viewer.ts`: the shared `<dialog>`, generalized from `mermaid-viewer.ts`.
  `remapSvgIds` moves with it.

`src/zoom/` imports nothing from `preview/`, `chat/` or `shell/`. Surfaces
pass in what they know: the real source for an image
(`previewImageSource` for the preview), how to follow a link, where to
return focus, and a URL guard. The preview integration lives in a thin
`src/preview/media-zoom.ts`. Chat's way into the viewer, with its URL guard,
is `src/chat/media-viewer.ts`; inline zoom on assistant visuals is attached
in `src/chat/visual-ui.ts`, and `src/chat/ui.ts` keeps only the delegated
attachment click handler.

*Alternative considered:* keep the viewer in `preview/` and import it from
chat. Rejected: chat would depend on the preview folder, the engine would
stay tied to Mermaid, and the import graph gains a cycle risk.

### 2. Frame and toolbar markup that never nests controls

Each zoomable media gets a frame, which does not clip itself: the clip
inside it does (the toolbar, outside the clip, can sit outside the media).
The frame takes on the media's at-fit layout box (`display: inline-block`,
`max-width: 100%`, `line-height: 0`, the image's own vertical alignment),
so at fit nothing moves. Inside the frame are:

- the **clip**, the box a zoom is cut to. At fit it is `display: contents`,
  so it adds no box and the activator lays out as it would in the frame;
  zoomed, it is the frame's box with `overflow: hidden`;
- the **activator**, inside the clip, the one focusable, named element for
  the media;
- the **stage**, the element that is transformed;
- the **toolbar**, the clip's sibling, never inside the activator and never
  clipped. Over media at least 200 CSS px wide it sits in the top-right
  corner. Narrower media (`COMPACT_MEDIA_PX`) would be hidden by it (a 134px
  diagram under a 120px toolbar), so there it sits outside the frame: above
  it, or below it when the space above is out of view, which a hit test
  decides as the toolbar is about to show (a sticky header over the content,
  the top of the window or scroller). It starts at the frame's left edge and
  moves left as far as it would otherwise run past the right of the visible
  area (the visual viewport, cut to the scroller), never past its left: four
  44px controls are wider than a 100px right-aligned image. The hit test
  covers the toolbar's whole width where it goes, not one point of it, and
  placement also runs when the media is measured, because a toolbar laid out
  past the edge while hidden would still widen a phone's page. While the
  toolbar shows (zoomed, hovered or focused) a capturing scroll listener on
  the document places it again once a frame, since a scroll (a touch pan
  handing off to the page) can carry the space above under a sticky header
  with the media still in view; once it no longer shows, the listener goes.

The toolbar group is named after its media ("Zoom controls for" and its alt
text, or "diagram"), with names in attributes so Find gains no text. An
image, `<picture>` or link activator keeps its alt or authored name and is
described as opening the viewer (`aria-description`), since nothing else
tells a screen-reader user that activating an image opens a viewer. The rule
follows what the document pipeline lets through. Sanitizing (Markdown and
AsciiDoc, the GitHub-modelled schema) strips `aria-description`, and it is
not added to the schema here, which would change what every document may
carry for one hint, so an author never has one to keep. It keeps
`aria-describedby` on images and links, with its id prefixed alike: a
description the author linked to the image is its own and takes precedence,
so it moves to the activator when that is the image's link or `<picture>`
(only the focused control's description is read), and ours is not added.
Carrying both would need a text element for ours, which Find would index.
Media with no name at all is named "Open image in fullscreen viewer", which
says the same and so gets no description. Buttons (Mermaid's "Open diagram
in fullscreen viewer", a chat visual's "Enlarge …") already name that action
and get no description.

| Surface | Activator | Stage |
|---|---|---|
| Inline Mermaid | `button.mermaid-trigger`, keeping its name and `cursor: zoom-in` | the SVG |
| Linked document image | the existing `<a>`; the frame wraps the link when the image is its only content | the `<img>` |
| Other document image | the `<img>`, made a `tabindex="0"` button with the image's alt as its name | the `<img>` |
| Responsive document image | its `<picture>` (or the link holding only it), made a button like a plain image, so the `<img>` stays the `<picture>`'s direct child and the browser still picks its source | the `<img>` |
| Chat visual | the existing `button.chat-visual-enlarge` | its `<img>` |
| Attachment thumbnail | the existing `button.chat-attachment-view` (viewer only: no frame or toolbar) | — |

Attachment thumbnails are viewer-only at every size. They render at up to
128×96 CSS px, so some are above the small-media floor, but a thumbnail is a
cropped preview of a larger image: zooming the preview inline would inspect
the crop, not the image. Activating one opens the viewer on the full image,
as before, and the viewer is where it zooms.

The activator is always in the tab order, since it is the media's one
control and the keyboard must reach whatever a click opens. A plain image or
`<picture>` is given `tabindex="0"`; a link its author took out of the tab
order (`tabindex="-1"`, which the sanitizer allows) has that tabindex
removed. Leaving such a link unframed was the alternative, but then a linked
image would open the viewer or not depending on an attribute readers cannot
see.

A linked image is framed only when it is the link's only content, apart from
whitespace. An image that shares its link with text, a caption or other
elements stays a plain link, with no frame, toolbar or viewer: framing it
would nest controls in the link, and moving the toolbar outside the link
would need positioning this design does not have. Such links are rare in
Markdown, and the spec excludes them.

Mermaid's expand badge becomes the toolbar's expand control. The render
module only draws and sizes a diagram, and tells the adapter of every
outcome, classified once (`RenderedDiagram`: a drawing, an error drawing, or
nothing, each with the SVG it left, so a drawing always comes with its
SVG and the adapter never looks for it again), the same classification
that keeps error drawings out of its cache. Its button that opens the
viewer is made, with its frame, by the preview adapter on the owned path, so
a diagram that renders in a body no longer presented, or a syntax-error
drawing, offers no control that opens nothing. Both failures count as the
diagram gone: its carried inline zoom and the controller a theme redraw of
the same node would take its zoom from are both dropped, so a later fix or
redraw shows it at fit, and a viewer showing it stays on the last valid drawing, at fit. The
small-media test measures the media itself (the stage's content box), not
the frame, which also holds margins such as an image's `hspace`. It runs
whenever the frame's box changes (a `ResizeObserver`), because the box is
only known after the image loads. The box a zoom starts from is the media's
own laid-out box, wherever its margins put it, even past the frame (a
percentage-width image fills its fluid frame before its `hspace`). Once
zoomed, the frame moves onto that box and its margins take up the
difference, negative where the media ran past the frame: the frame is then
the media's own box, which the zoomed
stage covers from its origin under the cover bound, and its margin box, with
the layout around it, is the one it had at fit (and that is the bare
image's: a fluid frame holds a percentage image's side margins itself, see
below). Kept inside, the stage would
sit offset by its margin while the pan bound assumed the frame's origin, and
panning to the left or top edge would show a blank strip. A frame starts out small, with no inline controls, until it has been
measured: hover applies before any pointer event reaches the page, so
measuring on hover would flash the toolbar on small media.

An image sized against its containing block cannot be sized against the
shrink-to-fit frame. Such a frame is marked fluid and takes the width
instead: an image with a percentage `width` hands the percentage and its
side margins (`hspace`) to the frame and fills it, so the frame's margin box
is the bare image's (two adjacent `width="50%" hspace="20"` images still
wrap), and an SVG with only a viewBox, which has no natural width,
gets the full width. Fluid sizing is decided when the image loads and again
when the frame or its container changes size, so an image that loaded while
hidden (a chat visual's Source tab) is fixed once it is shown: a collapsed
frame's own box is empty both hidden and shown, so only its container's
changes.

*Alternative considered:* transform the `<img>` with no wrapper and clip it
with `clip-path` or `object-view-box`. Rejected: `clip-path` moves with the
transform, and `object-view-box` is not available in Safari.

### 3. The input type decides the interaction, not the UI mode

The desktop and touch rules in the spec follow the input: Pointer Events
`pointerType`, `(hover: hover)` for showing the toolbar on hover, and
`(pointer: coarse)` for 44px targets. Keyboard focus (`:focus-visible`
within the frame) shows the whole toolbar whatever the pointer, so a
touch-first device with a keyboard gets it; a tap's focus is not
`:focus-visible`, so touch at fit still shows none. An iPad in desktop mode therefore
still gets the touch gestures, matching the 44px rule the viewer already
uses.

Touch handling inline:

- **At fit,** the frame has `touch-action: pan-x pan-y`. The browser keeps
  one-finger scrolling but will not start a page pinch on the media. A
  non-passive `touchstart`/`touchmove` listener calls `preventDefault` once a
  second touch is on the frame, and feeds both touches to `gestures.ts`.
  Pointer Events alone cannot do this, because the browser has usually
  started a scroll, and cancelled the pointers, before the second finger
  lands.
- **Once zoomed past fit,** the frame has `touch-action: none`, and pointer
  input drives one-finger pan and further pinches, as in the viewer.
  Returning to fit restores `pan-x pan-y`. A pinch that returns to fit and then lifts one
  finger keeps the finger that stays as the controller's: the pinch may
  have begun on zoomed media, under `touch-action: none`, which the browser
  does not renegotiate within a gesture, so letting its moves through would
  not scroll. The controller pans it, the media cannot move at fit, and the
  whole movement goes to the page through the same edge hand-off as a pan
  past the media's edge (`panOverflow`), until the finger lifts.

Inline media registers no `wheel` listener at all, so it cannot block
scrolling and cannot react to the wheel events a trackpad pinch produces.

Zoomed media would otherwise trap the page on a phone: under `touch-action:
none` every one-finger drag on it is a pan. So once a pan reaches the
media's top or bottom edge, what the cover bound holds back (`panOverflow`)
scrolls the nearest vertical scroller, and reversing the finger scrolls it
back before the media pans again. Only what the scroller really moved is
counted: at the end of its range it moves less than asked, and reversing
must not scroll it back by movement that never happened. Mouse and pen
drags stay on the media.
Arrow keys on a focused zoomed activator pan it (`preventDefault`, so the page
does not scroll); at fit they keep their default. Inline zoom marks the
keys and touch moves it consumes (`consumeForZoom`, in `gestures.ts`), and
chat's transcript reads only those (`consumedByZoom`) as no reader
scrolling, so a zoomed visual panned in a live reply does not pause
following, while a key or a drag any other control prevented still does.

Fit and expand show once media is zoomed by touch on any device. CSS shows
them for zoomed media under `(hover: none)`; a touchscreen laptop's primary
pointer hovers, so media a touch zoomed is also marked `is-touch-zoomed`,
which shows them without a hover a finger cannot give.

**Width changes.** The frame is locked at its fit box while zoomed, which is
only right while its container keeps its width. When the container's width
changes for the same session (a sidebar drag, a rotation, a window resize),
the frame is laid out at fit again on the next frame and its zoom is
restored against the new fit box, as a re-render's copy is: the same
fit-relative scale, with the pan scaled by the boxes' ratio, which keeps the
same media point centred. The same shape check applies, so media whose box
changed shape, or that is now small, stays at fit. Selecting another file
still discards it. The image file preview caps the image at a share of the
view's height (75vh), so its fit box changes with the view's height alone:
that surface passes `fitFollowsViewHeight`, and a change of the window's
height lays a zoom out again the same way. The width watched is that of the nearest ancestor with a
box of its own: an image inside an inline element (`*emphasis*`) has an
inline parent, whose box a ResizeObserver never reports, although the block
around it still narrows the media. A touch zoom's `is-touch-zoomed` marker
is part of the saved state (`InlineZoomState.touch`), so a width change or a
re-render keeps fit and expand showing on a touchscreen laptop after the
fingers have lifted.

A frame taken out of the document is let go of by whoever takes it out.
Chat disposes the controller of every visual it discards there and then
(`releaseChatVisuals`: a re-render's unused visual, a removed entry, a
cleared timeline or a conversation switch), so nothing waits for an observer
to fire after detachment; a visual streaming retains, moved through a
staging tree within one task, is never discarded and keeps its controller.
A controller also releases its observers and listeners at its next call
once its frame has left the document, as a backstop for a surface that
removes a frame without disposing it.

A container that becomes hidden (the touch preview behind another tab) has
no width: that observation changes nothing, and the zoom waits for the
container to be laid out again. A zoom carried to a copy that has no box yet
(re-rendered while hidden) is held by that copy's controller, carried on by
its snapshot, and applied once it is laid out, rather than judged against an
empty box and lost.

*Alternative considered:* return to fit on any width change. Rejected: a
sidebar drag or a rotation would throw away the zoom the reader was using.

### 4. One viewer, generalized

`viewer.ts` keeps the existing viewer's structure, constants, gesture code
and CSS, renamed from `mermaid-viewer*` to `media-viewer*`. Its toolbar
order stays zoom out, the zoom level, zoom in and fit, then "1:1 actual
pixels" (raster only) and "Open link" (linked media only), then close. Both
toolbars draw one CSS icon per action from `data-zoom-action` (fit `⊡`,
expand `⛶`), so the viewer's fit no longer borrows inline expand's icon.
Zoom in and out are `aria-disabled` at the ends of the range, not
`disabled`, so a control pressed to its limit keeps keyboard focus inside the
modal. Arrow keys pan by 40px, 200px with Shift, like scrolling: ArrowDown
shows more of what is below. Fit keeps the media between the caption and the
toolbar (`fitBandsOf`), measured as laid out, unless together they would take
more than half the height (a short landscape phone), where the media is
better fitted larger beneath them. The zoom level holds its place while it
is still empty (`visibility: hidden`, not `display: none`), because the
first fit is what writes it: on a 320px phone five 44px controls and the
level take two rows, and a fit measured against the one row the toolbar had
without the level would leave the second row over the media's foot. Fitted
media also fits again whenever the toolbar or the caption changes size; a
zoom the reader chose keeps its scale, is bounded again, and its level is
shown against the new fit (`fitChanged`, shared with a viewport change; a
gesture under way goes on). A command (a control, a key, a swap, a
viewport change) ends any gesture under way first thing, before anything
that can return early; `apply` no longer does, so that is owned in one
place. The dialog is placed on the visible rectangle the visual viewport
sizer reports (`fitDialogToVisible`), not one read again from the window.
While open, the viewer owns the keyboard ahead of every page-level shortcut:
a capture listener on the window, which runs before the document's own
capture listeners (the terminal's Escape, Find's keys), acts on what the
viewer consumes and stops every key there; defaults stay the browser's. A
level is announced only when a control or key changed the scale (beyond
floating-point rounding), with its rounded label even where that reads as
before (100.4% to Fit's 100%) (`announceLevelChange`, both surfaces). A toolbar place is hit-tested at its
edges (half a pixel in), so a header over one pixel rules it out. The top of
the part in view (`visibleTop`, in `toolbar-placement.ts`, which holds the
compact toolbar's placement and its scroll watch) is found exactly, whether or not a toolbar
fits below it: a covering sticky header's own bottom edge, else the hit
test's boundary, bisected to a quarter pixel. A close to follow Open link
returns no focus (`afterClose` is told so), leaving it to the navigation; the
browser's own close() of the modal would put focus back on what had it
before showModal() (Chromium does so even with focus moved to the body, and
nothing outside the modal can take it), so that element (`openedFrom`) is
made inert for the close, which the dialog focusing steps pass over, as the
preview's own close does with its whole body. The stage has an edge and a shadow in
both themes. Content comes from the descriptor:

- **Mermaid:** cloned SVG with remapped ids, as today.
- **Image kind.** `imageKind` in `media.ts` decides raster or vector. SVG is
  vector anywhere. An image is raster only when its URL names a raster
  format (a raster extension, or a raster `data:` MIME type), whatever its
  origin: a workspace file is served with the type its extension gives it,
  but a same-origin URL without one (a route) can serve an SVG. Extensions
  and MIME types come from one table of raster formats (every JPEG
  extension, JPEG XL, TIFF, HEIC/HEIF and the `.cur` icon included), which `isRasterMimeType` and the extension test share. They
  are read from the decoded path, as the server reads it (`figure%2Esvg` is
  `figure.svg`); a malformed encoding is read as written. Otherwise its
  format cannot be told before it is shown, so it is treated as vector:
  no "1:1 actual pixels" and no pixelation. This trades actual pixels on
  extensionless raster URLs (GitHub attachments) for never offering a
  raster action on an SVG (shields.io badges). The off-screen SVG loader
  still recognizes SVG by its source alone, as written: it does not decode
  the path, so loading is unchanged by zoom.
- **Image:** a fresh `<img>` whose `src` is the descriptor's real source.
  It is never the svg-images placeholder, which is why the surface supplies
  `previewImageSource`. The placeholder carries a marker of its own, never
  recognized by the shape an SVG `data:` URL has. No surface shows a
  `<picture>` with a `data:` candidate of a document's own (rendering drops
  every `data:` candidate and `src`; chat keeps an authored `<picture>`
  only as an inert wrapper, its one image the captured visual inside a
  button, never the picture's own `<img>`, so no `<source>` loads; the image
  file preview renders no `<picture>`), so the placeholder is the only
  `data:` source a picture shows. SVG stays an `<img>`.

Backdrop dismissal: a press and release on the viewport that `gestures.ts`
classifies as a tap closes the viewer when the whole press was on the empty
backdrop: it both started and ended outside the media's rectangle
(`classifyPress`). A press that starts on the media and slides off it within
the tap slop, or the reverse, was aimed at the media. Drags, pinches, and
taps on the media never close it. A tap's target is decided before it can
pair with an earlier tap, so a tap on the media followed quickly by a tap on
the backdrop is a backdrop tap, not a double-tap. "Double-click and
double-tap anywhere in it to fit" is read as on the media or the empty
backdrop: the toolbar's controls are controls, so a double-click on one
presses it twice (zoom in twice) rather than fitting, and the spec says so. A backdrop tap closes only
once it has settled: a further press within the double-tap interval
(`DOUBLE_TAP_MAX_GAP_MS`) cancels it, so two taps or a double-click on the
backdrop fit the media, and closing waits about 300ms. Any further press
anywhere in the dialog, a toolbar control's too, cancels that settling, so a
quick backdrop tap and then Zoom in never closes the viewer. The mouse pairs its
clicks by that same window (`gestures.ts`), not by the native `dblclick`,
whose interval is the system's: a slower system double-click would
otherwise close the viewer before its second click. With one window, two
clicks either pair within it and fit, or the first closes. This applies
to every surface (see Assumptions). Before an image has loaded nothing is on
show, so a tap anywhere in the viewport is on the empty backdrop and closes
it; a drag still does not.

On touch the browser follows a tap with a synthesized click at the same
point, after the dialog may have closed, so it landed on the page beneath
(opening other media or following a link). The viewport cancels every
`touchend` (it takes no clicks itself; its toolbar is outside it), which
cancels that click. And closing is finished at once (`finishClose`), not on
the dialog's `close` event: browsers queue that event as a task, so a viewer
opened again in between had its new content cleared and its hooks run as the
old open's. The event still finishes a close the browser made itself
(Escape), unless the viewer has opened again, and an open finishes any close
still pending first.

The close control takes focus on open. Opened by a click or a tap (the
element that had focus as the media was activated does not match
`:focus-visible`), the dialog carries `data-pointer-opened`, which hides the
focus ring until a key is pressed in the viewer: WebKit counts programmatic
focus after a tap as keyboard focus. That element is read before
`showModal()`, which itself moves focus into the dialog and so would answer
for the dialog's control rather than for how the reader opened it. A press pans only once it can no longer
be a tap (past the tap slop, or a touch held past 400ms), so one press never
both moves the media and closes the viewer. The slop is 12px for a finger,
which lands imprecisely, and 4px for a mouse, which holds still to click: a
slow, short mouse drag is a drag, not a click. "Open link" closes the viewer
and then calls the link's own `click()`, so `src/preview/anchors.ts` and the browser
apply their usual rules: in-app documents load in the preview, external
links go to the browser.

Focus returns only on the reader's dismissal (Escape, close, a backdrop
tap, "Open link"). The session's `close()` is the surface's: the preview
calls it when its presentation ends (another file selected by the reader or
by Follow, the body replaced), and then no focus goes back to media of a
file no longer selected, since a file event must never move focus
(follow-mode). The browser's own close of a modal dialog returns focus to
what had it as the viewer opened, synchronously inside `close()`, before
the surface can act; blurring afterwards still lets the opener receive a
focus event. So the preview is made `inert` while the dialog closes
(`closePreviewViewer`): nothing in it can take that focus, which stays on
the page, while focus that was outside the preview (a terminal) goes back
there.

`returnFocusTo` stays an option. A chat attachment thumbnail passes itself.
Framed media, in the preview and chat alike, passes its activator (the
preview's on its current copy) and moves on to expand when expand opened the
viewer: an inline toolbar is hidden until focus or the pointer is on its
media, so expand can take focus only once its activator has it
(`viewerFocusReturn` in `inline.ts`, the one rule both surfaces use). A toolbar change after
a re-render keeps the controls that stay in place, so keyboard focus survives
a live edit; a focused control that goes hands focus to close.

The dialog's CSS fills the layout viewport (`100dvw` × `100dvh`). While it
is open it is also placed on the visual viewport (through
`src/shared/visual-viewport.ts`, as the touch terminal does), so on a page the
reader has pinch-zoomed it covers what is visible, and its toolbar is scaled
back by the page zoom to keep its usual on-screen size. The toolbar is kept
inside the safe box and wraps into rows when its controls do not fit one
(six 44px controls on a 320px phone). One rule keeps the chrome inside a
very short view (320×100): the toolbar takes at most three fifths of the
height between its and the caption's margins, never less than one row, and
the caption at most a third, never more than the toolbar leaves but never
less than one full line; each scrolls inside itself past its share. Where
that minimum chrome does not fit between the margins (320×60 on a touch
screen), the toolbar's bottom margin gives way first, down to nothing (the
safe-area inset below it never does), and past that the toolbar comes
first: it stays in view, over the caption. One height budget holds every band: the safe areas, which never
give way; a shown caption's band (its margin, one line at least, the gap
below it); and the toolbar's row, which gets what is left, its control
shrinking toward its floor (44px on a coarse pointer; 2rem on a fine one,
but never above 44px, so a large root font cannot raise it past a row's
room) and its padding, border and bottom margin giving
way, all in whole pixels (a row a scroll lands on is shown whole: the
room rounds down, the floor up, and the floor applies last, so a fractional
2rem never undercuts it). The pan bound keeps media in
the largest stretch of the view's height the caption and toolbar leave
uncovered (`panArea`): between them, or above the caption or below the
toolbar where those are larger, so some media always shows outside the
chrome; only where they cover the whole height is the bound the whole
view. An overflowing caption takes input so
it can scroll (it otherwise passes presses through), and a plain wheel over
either scrolls it, a trackpad pinch still zooming the media. Simpler
alternatives fall short: a single scrolling row hides controls off its
ends at every size, and a side column leaves a long caption no room. When the viewport changes size (a
rotation, a resize), fitted media fits again and zoomed media keeps its
scale, brought back within the pan bound. The kept scale can then lie below
the new range (a viewport that grew raises the minimum fit had lowered), so
a relative zoom (a step, the wheel, a pinch) never moves against its
direction: from outside the range zoom out stays put rather than enlarging
the media, and zoom in moves up into the range.

Chat also passes an `afterClose` hook that
keeps its Safari `.chat-timeline` blur. The chat URL guard (`blob:` or same
origin) is `chatMediaSource` in `src/chat/media-viewer.ts`, in front of
`open()`. It is the guard the removed chat dialog had: any `blob:` URL is
accepted, without tracking which object URLs chat staged. Chat also passes the attachment's name (a visual's alt text) as an
optional caption, which the viewer shows as text across the top, exactly
as given (spaces kept, a long name wrapped in full rather than ellipsized;
a file name is bounded). A caption that fits its share takes no input, so a
press passes through it; one that overflows its share (a very short view)
takes input so it can scroll, by touch, wheel or keyboard (it becomes a tab
stop whose scroll keys are its own), and a mouse drag from it still pans
the media, as from the backdrop. On an overflowing toolbar or caption, a
touch press that is the only one down waits for its first 8 px of movement:
mostly vertical, it is that element's own scroll and never reaches the
gesture tracker; otherwise the tracker takes it from where it began, and it
pans. A second touch, anywhere, makes every waiting touch part of the
gesture, so two fingers pinch; a touch the browser has already taken for
the chrome's scroll stays the chrome's (the browser cancels it for the
page), and the second finger pans alone. Without that wait
the tracker would pan with the press until the browser took the scroll. That is as the
removed chat dialog did. The preview passes no caption, so the viewer adds no
text there.

A replacement brings its own kind: when it is swapped in, the viewer's
kind and toolbar follow it, under the same toolbar rule, so a `<picture>`
whose picked source turns from a PNG into an SVG (a resize, a rotation)
loses "1:1 actual pixels", and the reverse gains it.

The viewer owns two loads, each checked against what it would show. The
content on the stage is identified by a token bumped on every open, close and
swap; its own load (an image's first) is ignored only once one of those has
replaced it. At most one replacement is pending: the latest request. Any new
request supersedes it, including a request for the source already shown, so
A→B→A before B loads leaves A. Removing the media (`orphan`) abandons only
the pending replacement; content the open is still loading finishes and
fits.

`#chat-image-viewer` and its CSS are removed from `index.html` and
`styles.css`.

The wheel is handled on the whole dialog, so a wheel or a trackpad pinch
over the toolbar or the caption zooms the media too and never reaches the
page, except that a plain wheel over a caption or toolbar scrolling its own
overflow scrolls it (a trackpad pinch there still zooms). `retarget` keeps a
replacement the previous copy asked for loading, renamed, but unconfirmed:
it is shown only once a copy confirms its source, superseded by one that
picks another, and dropped by one that picks what is on show, so a
superseded candidate can never be swapped in.

Beside tall media the toolbar touches the media's own box, which can run
past the frame's. In a visible area narrower than the toolbar in one row (a
narrow clipping pane), the toolbar takes rows as wide as that area, so every
control stays inside it. A compact toolbar's place fits it only with its
controls at their full size (as in one row): rows narrower than a control
squeeze it, and such a place ranks by what is left of the controls. In a view too short for a row of controls with the
toolbar's padding above the safe areas, the padding and gaps, then the
border, give way down to nothing (measured against the dialog's height,
which is a size container: `cqh`), so a row of controls is whole whenever
the view has its height. Every press on the viewer's toolbar, on a control
or between them, goes to the gesture tracker, so a drag from anywhere on it
pans; the pressed element captures the pointer, so a control still gets its
click, and every control acts on a settled click only: a press that moved
past the tap slop at any point while held, even back onto the control, is a
drag, as on the backdrop, and a press held while two pointers were
physically down (`pointersDown`: added on pointerdown, removed on pointerup
or pointercancel anywhere in the dialog, emptied on close; not the gesture
tracker's baseline, which a command such as Fit resets with a finger still
down) was part of a multi-pointer gesture and never acts either: the mark
is set as any pointer comes down. A finger the browser takes for its own
scrolling gets a pointercancel while it stays down, so a touch pointer
leaves the set only once a touchend or touchcancel reports no touch left
(no mapping of touches to pointers needed); a mouse or pen leaves it on
pointercancel too. A
second pointer of any type, a mouse as much as a finger, hands every touch
still deciding whether it scrolls overflowing chrome to the tracker, so
that touch is marked too. Presses are kept per pointer. A keyboard's click
(a `detail` of 0, or Chromium's pointer id -1) acts first and touches no
press: a mouse press held meanwhile keeps its own travel. The pan bound keeps the media clear of the
chrome's real bands (`chromeBands`), also where fit ignores them
(`fitBandsOf`, more than half the height). An image is media only with a
usable source: its own, or for a `<picture>` whose fallback has none, a
candidate one of its `<source>` elements offers, read by the HTML srcset
parsing algorithm (`src/shared/srcset.ts`: a URL may hold commas, and a
candidate is eligible with no descriptor or one finite positive `w` or
`x`), from a `<source>` whose `media` matches, as the browser picks. An
edit that changes only an image's alt text renames the viewer's copy in
place, with no reload and no change of zoom, and so it does a copy still
loading; a newer copy whose source is not picked yet (`retarget`) renames
both at once and keeps the loading one, which only a different source
supersedes, and which is shown only once a copy confirms its source (a
load that comes first waits). A `<picture>` activated before its source is
picked opens the viewer on what is picked, as the one pending open, voided
by anything that happens to the viewer meanwhile (`viewerLifecycleGeneration`). A `<picture>`'s candidates come only from the `<source>`
elements before its `<img>`, as the browser reads them. A `<picture>` whose fallback has no source is watched while its
body is mounted (its image's load and error, and each `<source media>`
query's `change`): it is framed once a source matches and unframed when
none does, `releaseInlineFrame` putting the link and the image back as
they were. A Mermaid error drawing is
told by what Mermaid's error renderer emits (its role, or an error icon in
the SVG's own group), never by a class an author can give a node. In the viewer every
command that sets the transform from outside a gesture ends it first,
before any early return (media with no size yet): the command owns that
(`fitToViewport`, `zoomByStep`, `showActualPixels`, `swapContent`, a key
pan, a viewport change through `fitChanged`), and `apply` ends none. A
responsive image's new copy whose picked source fails to load (only `error`
fires) is handled the same way: the preview calls `cancelReplacementAndFit`, and the
viewer keeps what it shows, at fit, its gesture ended; the
inline controller follows the same rule in `fit` (the preview's discard),
`restore` (and so refit and relayout) and `apply`'s "now" mode; content replaced
or cleared with no transform set (an open, a close, a resize before the
media has a size) ends it through the same helper, `endGesture`, rather than
let its next update jump from the old size. A press outside the viewport (a
toolbar control's), which the tracker does not see, also breaks tap pairing
(`forgetTap`), so backdrop, toolbar, backdrop is no double-tap. The caption, and the toolbar between its controls, are a target of their own in the gesture tracker (`chrome`): a tap there
never dismisses, never fits, and pairs with no other tap, on any target. A
shown compact toolbar is placed again on any change of the view's or its
container's size, height alone included, as on a scroll, and on a visual
viewport scroll or resize (a pinch-zoomed page panned); media that becomes
compact while its toolbar shows (focused at fit) starts that watch then. A syntax-error
drawing keeps the preview's width cap on a bare diagram SVG (CSS), with no
control around it.

The visible area a compact toolbar must fit is the viewport cut to every
ancestor that clips its overflow, not only the scroller: an AsciiDoc
admonition clips, and a toolbar placed above an image at its top would
vanish behind its edge.

Narrow media taller than the view, with no room above or below in view,
gets its toolbar beside it, touching it, at the top of the part in view (a
hit test steps down past a sticky header), on the right or else the left,
wrapped to the room a side has where it does not fit there in one row;
with no room on either side, over that top, the only place left in view.
Every place is a candidate judged the same way, in that order (above,
below, right, left, over the top), each with the toolbar laid out for its
room and measured: a place counts only if the toolbar's whole box, width and
height, is inside the visible area and the page's own there. The first that
is wins; where none is, the one showing the most visible square pixels of
the toolbar: the box within the visible area, less the union of what covers
it, so a place under a sticky header counts for nothing. The covers are the
page's drawn sticky and fixed chrome whose rect meets the box, wherever it
lies, plus what the hit-test samples meet as a fallback: a sampled cover
passes the same drawn check (a transparent element is still hit-tested but
covers nothing, and is looked through, down the browser's stack of hits,
`elementsFromPoint`, to what lies beneath) and counts by its own rect where
that holds the point, else by the share of samples clear. Listed chrome
counts only where it paints above the place (`paintsAbove`: at the middle
of where they meet, the stack of hits meets the chrome before the media's
frame or the page's content, at the middle or near any corner of where they
meet), so chrome behind the content covers nothing, and something over one
point of a larger cover does not hide the rest of it. A cover is measured
where it paints above the toolbar (`paintedAboveWithin`: the regions of its
painting parts, its own and those of its absolutely or fixed placed
descendants, found with the page's chrome and cached with it, that
`paintsAbove` judges above), so a zero-height sticky slot's absolutely
placed bar (the Find bar) covers; a cover a sample meets is measured by
the same list. The parts are the outermost elements in the chrome that
paint something of their own (`ownPaint`: a background, border, shadow,
outline, text of their own or replaced content; what a style does not
report counts as painting), so a transparent wrapper (the chat's date
separator row) stands for nothing and only its date pill covers.
The wrap decision uses the same exact rule as the whole fit. The page's
chrome cache ignores changes inside any host it places a toolbar for
(`placementHosts`), a fixed contract with no parameter. A hit test that
meets chrome where it paints nothing (`paintsAtHit`) looks through it, as
for undrawn chrome. Stacking is checked first: a part whose computed
stacking puts it beneath the toolbar's (`stacksAbove`: the outermost
stacking context on each one's way to their common ancestor, else the
positioned layer, else the flow, then tree order) paints above nothing.
Otherwise the hit test judges it only at points inside its own border box;
a part the hit test cannot see (`pointer-events: none`), or a strip it
paints outside that box (an outline's ring, a shadow cast by its offset),
is decided by stacking alone, painting above since stacking did not put it
beneath. A sampled cover and a listed one are measured by the same
stacking-filtered parts. Chrome that changes while a toolbar
shows places every shown toolbar again, once a frame (the watches of
`ToolbarScrollWatch`). The visible area's clipping edges are read to the
fraction (`paddingBox`: the border box less borders and any scrollbar), not
from whole-pixel `clientWidth` and `clientHeight`. A chrome element whose `::before` or `::after` generates a drawn box counts
as painting its own box (`generatesPseudoBox`), conservatively. The chrome
cache's observer takes every attribute (a `data-*` state the page's CSS
shows chrome by), skips changes inside placement hosts, lets go at once of
watches whose toolbar no longer shows, and places the shown ones again once
a frame (`placeIfShown`); with none shown it asks for no frame. One
predicate (`isChromePosition`, sticky or fixed) decides what is chrome.
Every comparison in the placement (a clip, a squeeze, a pixel or share
ranking, the wrap decision) is exact up to floating-point rounding
(`WHOLE_EPSILON` and the pixel tie, 1e-6). The viewer rechecks whether its
toolbar or caption overflows whenever their content changes (`syncToolbar`,
the one place its actions change, and `syncCaption`), since a change that
only grows their scroll height reaches no ResizeObserver.
The first uncovered row of the media's visible part (`visibleTop`) takes the
lower of two edges until both agree: where the page's chrome paints
(`paintedCoverEdge`, a header the pointer passes through included, read
from the painted boxes' bottom edges with no probe offset, so a strip of a
quarter pixel counts) and the
hit test (`hitTestEdge`), each place read across its own columns (each side
beside the media, and the place over the top). A cover counts only where
the toolbar does not stack above it (`beneathToolbar`, by `stacksAbove`):
one rule for listed and sampled covers. A piece of chrome covers where it
paints (`ownPaint`, `paintedRegions`): its whole box where it has a
background, text, replaced content or a drawn pseudo-element, else only the
strips it paints (each painted border edge, an outline's ring, and each
outer shadow cast by its offset: the box moved and grown by blur and
spread, less the box), and a hit on a part's own box counts only within
those; what a strip-only part holds is looked through for parts of its own.
The page's chrome is owned by its own unit (`PageChrome`,
`zoom/page-chrome.ts`), which takes the placement's rules (what is chrome,
what paints it, which changes are the placement's own): one page-wide scan,
then, while a toolbar shows, added subtrees and the chrome around a text or
child change are looked at, so a streaming chat reply never has the page
scanned whole again; an attribute change (any element can become chrome
by the page's CSS), a style sheet change (one inside an added or removed
subtree included) or a resize of the window or visual viewport (a media
query's breakpoint) marks it stale for a full scan on the next frame. While no toolbar shows, nothing is noted, only marked
stale, so no node the page lets go is held. One tolerance, `WHOLE_EPSILON`
(1e-6), serves every comparison of the placement, the ranking's pixels,
shares and control widths included. A whole fit is judged on the box: its
bounds within that tolerance, and no more than that many square px of what
shows of it covered by chrome, an area rather than a share. A part of chrome
is measured where it shows (`clippedWithin`): cut by every overflow-clipping
ancestor along its containing-block chain up to the viewport, the chrome's
own ancestors included, so a wrapper around a sticky header cuts it, while a
static clipper around fixed chrome does not (fixed chrome passes every
ancestor that is no containing block for it: no transform, filter,
perspective or containment; absolute parts pass static ancestors). Overflow
on the root, or on the body while the root's is visible, is the viewport's,
which the visible area stands for. One placement context (`Placement`: the frame, its
toolbar, the page's chrome) is what each step reads, and one stack
traversal (`firstPaintingHit`) serves the hit test and the paint order,
each deciding what the hit it finds means. Down a point's stack of hits, chrome that paints
nothing where hit is looked through in the paint order too
(`paintsAboveAt`). A toolbar counts as shown (`toolbarShows`) by the
condition the stylesheet shows it on: hovered or holding focus where the
primary pointer hovers, holding keyboard focus anywhere, zoomed by touch,
or zoomed at all where the pointer does not hover; a mouse-zoomed toolbar
hover and focus have left asks for no placement.
The observer also takes character data, so a fixed banner whose text alone
grows re-places a shown toolbar. `stacksAbove` treats every element that
makes a stacking context by the CSS rules (`createsStackingContext`: a
z-index on a positioned or flex/grid item, fixed or sticky, opacity below 1,
transform, filter, perspective, clip-path, mask, blend mode, isolation,
layout or paint containment, `will-change` naming any property that would
make one, translate, rotate and scale included) as a layer at its
z-index (auto as 0), and counts chrome as above where a style cannot be
read. Whole means whole within floating-point noise
(`WHOLE_EPSILON`, 1e-6): no clipped fraction of a pixel, controls at
exactly full size. Overlapping covers count once. Only a real
difference in pixels ranks (1e-6 is a tie); a tie goes to the larger share
of the toolbar shown, then to the controls less squeezed
(`controlWidthFraction`).
In a short pane the side whose wrapped rows fit in height is taken over one
that only fits them in width.

The activator takes its natural place in the tab order, and nothing inside
it (an image or a `<picture>` in a link, an image in a `<picture>`) keeps a
tab stop: an author's `tabindex` survives sanitizing, and a positive one on
the link would carry Tab away from its toolbar. An image inside a disclosure's
`<summary>` is left plain, as one sharing its link with other content is:
that is the one interactive element besides a link that sanitizing keeps
around an image (it strips `<button>`, `<label>`, `role` and
`contenteditable`, leaving their images plain images). So is a server-side
image map (`<img ismap>` in a link): its click sends the link the point
clicked, which only the browser's own navigation does, so the preview's link
handling (`anchors.ts`) leaves that click to the browser even for a link to a
document it would load in place. An `ismap` image outside a link is no map
and zooms like any other. A Mermaid syntax
error, which Mermaid draws as a diagram, gets no viewer trigger and no zoom,
so it offers no control that opens nothing; for an open viewer it counts as
its diagram gone, so the viewer keeps the last valid drawing at fit. When
both an image and the link around it link a description, the link gets both
id lists, its own first, each id once. The viewer's focus
ring follows the activation itself (`viaKeyboard`), which each surface
passes from the triggering event, since the focus left behind can belong to
an earlier keyboard use. A double-tap or double-click pairs by the second
press, within the window after the first release, the same moment a
settling backdrop tap is cancelled. An image keeps `hasLoadedRealSource` once it has loaded its real source: a
placeholder swapped back in off-screen does not stop its zoom from being
saved.

Chat media is the documented exception to the raster rule: its URLs (`blob:`
previews, extensionless serving routes) name no format, so the viewer and
inline zoom take the MIME type chat recorded for an attachment or a captured
visual (`chatMediaKind`), and an unknown type is vector.

Safari's trackpad pinch reaches the page as WebKit `gesturestart`,
`gesturechange` and `gestureend` events, not as Ctrl+wheel: the dialog
cancels them, so the page behind never zooms, and zooms the media about the
pinch by the event's `scale`. Inline media leaves them alone, as it does the
wheel. When an edit re-renders a linked responsive image whose new copy has
not picked its source yet, the viewer is retargeted at once (`retarget`):
"Open link" follows the link on the page and focus returns to the new copy;
only the content swap waits for the source.

### 5. Sharp rendering: transform while moving, resize at rest

While a gesture runs, the stage moves only through `transform`, which is
cheap per frame. About 120ms after input stops, the engine *commits*. It
sets the stage's layout `width` and `height` to the scaled size and keeps
only `translate()`, so the browser redraws SVG and Mermaid at the displayed
scale. Raster media gets `image-rendering: pixelated` only once the reader
has zoomed it in past fit and its displayed device-pixel size then exceeds
its natural size. At fit it is smoothed as before, including a small image
the viewer enlarges to fit, and returning to fit smooths it again. Inline,
a zoomed raster re-decides this when the visual viewport resizes, as a page
pinch does, since that changes the device pixels it covers.
"1:1 actual pixels" sets the
scale so that one natural pixel equals one device pixel
(`1 / devicePixelRatio` CSS px, divided again by the page's pinch zoom,
`visualViewport.scale`, which `devicePixelRatio` leaves out). The viewer's
zoom range always includes that scale, even below its usual 0.2 minimum (a
640px image on a 3× screen of a page pinch-zoomed 2× needs 1/6). The
pixelation threshold counts device pixels the same way, through one rule
(`rasterEnlarged` in `media.ts`) for both surfaces. Inline, "past fit" is any
zoom (inline zoom never goes below fit); in the viewer it is a scale above
the current fit scale, so 1:1 counts only where it zooms in. "Natural" is
the bitmap's width (measured only for raster media zoomed past fit, and for
any image in a `<picture>`, whose density descriptor can apply even when its
URL is the fallback's own; no standalone `<img>` is density-selected, since
rendering keeps no `<img>` `srcset`, the image file preview sets only `src`,
and chat emits none): a `srcset` candidate reports its width over its density
descriptor, so inline measures that source from a copy loaded without one,
as the viewer shows it (smooth until known). A 200px PNG laid
out 200 CSS px wide on a 2× screen is enlarged at fit and still smooth there:
pixelating every such image would trade smoothing for jagged edges at the
fractional ratios documents are usually shown at.

The viewer keeps its `transform`-based API for tests: `readStageTransform`
reads the committed state through a `data-zoom-state` attribute instead of
parsing `style.transform`. `tests/e2e/transform-helpers.ts` changes to
match.

*Alternative considered:* toggle `will-change` and let the browser
re-rasterize. Rejected because it depends on browser heuristics and cannot
be asserted deterministically. Layout sizing gives an assertable size.

### 6. Keeping zoom across edits

A **zoom session** is identified by (selected document id, view mode,
layout). `src/preview/media-zoom.ts` hooks the mount paths that currently
call `closeMermaidViewer()`:

- **Same session** (a watched-file edit re-render): before the body is
  replaced, snapshot `{identity → state}`. After mount, restore each match.
- **Different session** (another file, by navigation or Follow; also a view
  mode or layout change): close the viewer and drop every inline state.
  Selecting another file does this at once, before that file has loaded, so
  a slow load never leaves the viewer open on the previous file, and a
  return to the first file before the second mounts carries nothing back.
  The previous file's body stays on screen until the next one mounts, but
  its media neither zooms (its controller asks `InlineZoomOptions.active`
  on each input) nor opens the viewer meanwhile, so it is still at fit if
  that file is selected again before the next one mounts: a mount makes the
  shown media current again, as does the image preview keeping its element
  in place for a file selected again.
- **Disposal is terminal.** Every element listener the controller registers
  carries an abort signal that dispose fires, and the gate refuses anything
  for a disposed controller, so a frame put back in the page takes no input
  with no observers behind it. Adopting a kept body (an image file selected
  again before the next one mounts) makes each retained controller measure
  again at fit (`relayout`), taking in what was laid out while it ignored
  it.
- **Detached is not owned.** The gate also asks whether the frame is still
  in the document; a frame that is not (a cleared chat timeline, which gives
  no `active` predicate) is released there, whatever reached it, a queued
  commit included.
- **The controller's own gate.** The inline controller keeps the rule
  itself: every entry point it runs on its own goes through one gate
  (`guardCallback`, reading `InlineZoomOptions.active`) as its first step: each
  event listener (Enter and Space included), both ResizeObservers and the
  frames they defer, the scroll listener's placement, the bitmap probe's
  load and the commit timer. Unowned, a claimed click still has its default
  prevented, so a linked image does not follow its link, and a gesture
  under way ends; nothing writes to the frame and nothing is called on the
  surface (no open, no announcement). The surface's commands (`fit`,
  `restore`, `refit`, `snapshot`, `dispose`) are not gated.
- **One owner, every write.** No zoom markup, zoom state or cache entry is
  written for a body the preview does not present. A rendered diagram is
  framed for zoom by the preview adapter, in its render hook, only when its
  body is presented (`src/render/` only draws and sizes the diagram; the
  adapter makes its viewer trigger with its frame, in `attachDiagram`), and an image's load marks nothing, not even that it
  loaded, until its body is presented; adopting a kept body runs the checks
  it missed. Every piece of preview media state is owned by one body:
  the container the last mount attached, while its session is the one
  presented (`presents` in `src/preview/media-zoom.ts`). Zoom input, opening
  the viewer, an image's load and a diagram's render all act only on media
  inside it. A re-render replaces that body, so a late load or render of an
  earlier revision falls outside it, as does another file's body while the
  next one loads. Until the re-render arrives, a same-file edit's fetch still
  pending, the body on screen is the one presented, and its late renders act
  on it, since it is what the reader sees.

Identity:

- **Image:** the resolved URL with the `revision` parameter removed, the
  same normalization as `dimensionsKey` in `svg-images.ts` (removed as
  text, the rest of the URL kept byte for byte: reserializing the query
  would make `a%20b` and `a+b` one identity; the preview's revision refresh
  adds or replaces it as text too, `withRevisionParam`, and the query and
  fragment are split where their delimiters stand, an empty `#` kept, and an
  empty query's `?` kept too, the revision following it as its own pair;
  a parameter is the revision only by its name decoded as a query parser
  decodes a name, never reparsed as a query, so `?revision` is another
  name), together with
  the resolved `href` of the link it opens. Copies sharing both (the same
  image behind the same link) are told apart by their order among those
  copies alone (`occurrenceIdentities` in `media.ts`), so an edit that
  removes another image, or a copy with another link, moves no zoom and no
  open viewer onto the wrong copy. Copies alike in source and link are
  interchangeable, so removing an earlier one hands its zoom to the next.
  A plain diff of the ordered list was considered and rejected as more
  machinery than this needs.
- **Responsive image (carry identity):** everything rendering keeps that
  picks what it shows, the `srcset` (descriptors included) and `media` as
  authored of each `<source>` before its `<img>` (the browser ignores one
  after it, so an edit there keeps the zoom), and its fallback `<img>`
  source, rather than the one shown. Rendering keeps no other selection
  attribute (`sizes`, `type`, an `<img>`'s own `srcset` or `sizes`: the
  exclusion this change keeps), and holds each `<source>` `srcset`
  candidate to a relative or http(s) URL (`sanitizeSrcsets`). This identity
  matches media across re-renders; the pick inputs below decide only what
  the browser has picked now. The browser picks a candidate only as it loads,
  after the new copy has to be matched, so an edit to any of them makes it
  another image, which starts at fit. For the same reason an open viewer
  follows a new copy of a responsive image only once that copy's pick is
  known (`awaitPick` in `responsive-pick.ts`): named (`currentSrc`
  belonging to the current selection, `namedPick`), or settled by a load or
  an error the page has seen for that selection, never its fallback, which
  it may never show, and never because the image reports itself `complete`;
  every other image is followed at once. A picked `<source>` counts even
  while an off-screen SVG fallback holds its placeholder. `srcset` carries no revision (`image-revision.ts`
  refreshes only an `<img>`'s `src`), so a change to a file only a
  `<source>` names is not refreshed live: the existing document-watch-index
  `srcset`/`<picture>` exclusion stands.
- **Mermaid:** `mermaid:<index>` among the document's `.mermaid` blocks
  (containers only: a node inside a drawn diagram classed `mermaid` by its
  author is part of that diagram);
  the preview finds its blocks and passes the position (`mermaidIdentityAt`),
  so zoom/ never queries a surface's markup. If the block count differs
  between snapshot and new mount, all Mermaid states are dropped.

Restore is deferred until the new media knows its size: image `load`, or
the diagram rendering out of the lazy queue. It applies the saved
fit-relative scale and pan only if the media's shape is within 1% of the
saved one; otherwise the media resets to fit. Shape is checked twice: the
aspect ratio of the media's content box at fit (its border and padding left
out, as `ownBox` and the small-media test measure it), and the image's
intrinsic aspect ratio, recorded when zooming began. The pan, by contrast,
scales with the border box the media is laid out at (`InlineZoomState.box`,
which the transform applies to), so the two boxes are kept apart; the
intrinsic ratio is checked because a page that fixes the box
(explicit `width` and `height`) hides a square image turning wide. Restore
goes through the same choke point as every other zoom, which refuses media
now under the small-media size: such a copy stays at fit with no inline
controls. The standalone image preview already keeps its element and swaps
the source in place, so it goes through the same check on `load`. Until an
image has loaded its real source (an off-screen SVG holds its placeholder),
a controller at fit may be so only because the restore has not happened, so
a further re-render keeps what was saved for it rather than saving that fit.
One rule decides whether a zoom carries to another copy, inline and in the
viewer (`zoomCarriesTo`: the copy did not become small, and its laid-out
box and intrinsic size keep their shape where both sides are known; a copy
unchanged in all of that always carries, so a small badge zoomed in the
viewer keeps its zoom through an unrelated edit, while inline zoom never
zooms small media at all, a rule of its own). The viewer compares the
copies' boxes it is told, and every descriptor (open, replace, a diagram's)
takes that box from one measure, the controller's `ownBox()` through the
preview's `mediaOwnBox`: the media's own box, margin-free, as laid out now
(zoomed, the box held since zooming began), and only from a real source
that has rendered (null while a placeholder shows or before an image
loads). It travels as `carryBox`, apart from `fallbackSize`, which only
sizes an SVG with no intrinsic size; a confirmed replacement settles with
the newest copy's. Every load of the media an open viewer shows decides
again, whatever its kind, so a file rewritten at a small size in place puts
the viewer at fit. The image file preview keeps its caps on the image's
content, as without inline zoom (its 1px border outside them, so an image as
wide as the column runs past it by its border); its frame holds the whole
bordered image by borrowing the border's width with negative inline
margins, centring where the image alone did, and the fluid frame adds the
border to the capped width. At fit and zoomed the frame is the image's box. A picture whose pick has already failed has
nothing to wait for: `awaitPick` ends at once on a pick named or settled
(seen to load or fail) for the selection it still has, never on `complete`
alone. A place
for the compact toolbar that shows only part of it is ranked by its visible
square pixels (the box within the visible area, less the union of the
covers' rects), a tie going to the larger share, then to the controls less
squeezed (see the placement above). What the reader chose is theirs, loaded or not: the controller tracks it
apart from being zoomed (`readerChoseZoom`: a toolbar zoom or Fit, a key
pan or a gesture, each only where it changed the zoom, `byReader`; never a
restore, a refit or a carried zoom, nor a no-op such as zoom out at fit). It is what an edit carries, and on a copy whose
carried zoom still waits for the load it wins over that one, which is let
go, Fit included. The decision a copy's first load makes is tested as one
table (carried zoom × reader choice × another edit first × shape). An
intrinsic size is taken only from a real source (`showsRealSource`, the
preview's `showsPreviewPlaceholder`): the off-screen SVG placeholder's size
is unknown shape, so a zoom set on it is not dropped when the real source
loads. Pixelation compares the media's own pixels: the scaled box the stage
is laid out at, less its unscaled border and padding. A picture unframed because its only source
stopped matching forgets its carried zoom, as removed media does. A picture
activated before its pick opens as soon as `currentSrc` names the pick,
looked for each animation frame while the open waits (no event announces
it), as well as on the load or error that ends the wait; an open viewer's
replacement waiting for a new copy is confirmed the same way (one
`awaitPick`; a load or an error ends that wait only where it settles the
current selection, so a stale request finishing late does not), and a sync
that leaves the same image and the same pick
selection (a document patch that touched neither) keeps that wait, its
settle bound included, rather than starting it again. A pending open is cancelled when the Preview stops being the
surface in front: the shell's one answer, `previewIsFrontSurface` in
`shell/front-surface.ts` (another touch tab, the terminal shown fullscreen or
the notification chat on desktop, the page hidden), with its change event,
which the observers of the shell's stamps fire on every transition, an open
modal removed from the page included (elements added or removed are
watched too: that closes it with no attribute changing; a separate
observer, as linkedom drops the root's attribute records when one observer
takes both). A settled pick belongs to the selection it settled
(`PickSelection`, the pick inputs, as opposed to the carry identity above:
the matched <source> element itself with what rendering leaves it, its
`srcset` and `media`, the <img>'s source, and what turns widths and
densities into a pick: the viewport's width and height and the device pixel
ratio; the code also reads `sizes`, `type` and an <img> `srcset` where raw
HTML has them, which rendered documents never do); once the picture selects again, the new pick is waited for, and
the `currentSrc` the old selection settled on (kept with the settled pick)
names no pick of the new one even where the new candidates include it.
A load or an error is recorded only where the current selection may pick
the URL it names, or it names none (`observePickOutcome`): one for a URL
the selection does not offer, a request of an earlier selection finishing
late, is stale, and neither settles nor names a pick; as an error it fails
nothing, so it leaves an open viewer's replacement and zoom alone.
`namedPick` checks membership before any record. A stale load changes no
zoom state either: the load handler does nothing for it (no loaded mark, no
carried zoom used or let go, no refit, no viewer sync), and inline zoom's
own load listener does nothing either: the preview hands it the admission
test (`loadBelongs`, from `outcomeBelongs`; omitted, every load belongs).
For an image not in a `<picture>`, `outcomeBelongs` admits only its current
source (its current revision after an in-place refresh) and the loader's
placeholder, so a previous revision's late load is stale too. The same holds for a pick
named before any load or error: `namedPick`
records the `currentSrc` it names with the selection current when it first
reads it, so a resize to a selection that also offers that URL waits for
the new pick. Only a pick observed under an earlier selection is turned
away: a name never read before the selection changed cannot be told from
the new selection's pick, and is taken as soon as it is named, as the
viewer opens on any named pick. A
`currentSrc` names a pick only when it belongs to the current selection
(`namedPick`: one of the URLs it may pick from, `selectionMayPick` over
`possibleSelections`, or
the loader's placeholder where it may be the fallback), since after a
resize the browser can still report the previous pick while the new one
loads. Which candidate a browser takes at a density is its own choice
(Blink weighs densities by geometric mean and prefers a cached copy), so it
is never predicted: an unchanged `currentSrc` after a selection change (two
`<source>`s picking one URL alike, which loads nothing again) is taken only
by the settle bound below. The fallback's own source joins its `srcset`
as a `1x` candidate only as the HTML rules add it (no width descriptors,
no `1x` of its own). Where the browser answers a new selection with the image already shown,
nothing loads and nothing new is named, so `awaitPick` takes the image shown
as the pick after `PICK_SETTLE_MS` (500 ms) since the selection last
changed (each change while the wait lasts starts it again, and a bound that
passes for a selection no longer current starts again rather than
settling), if the current selection may
pick it (`selectionMayPick`; an old URL it no longer offers is never
recorded, so a retry still waits): a browser that picks another
URL fetches it at once, and on a local session names it well within that,
while a selection it answers with the same image would otherwise never
open. A wait for a pick is bounded by its caller
(`awaitPick`'s `wanted`: the viewer's lifecycle, the activation's frame).
The pick logic lives in `preview/responsive-pick.ts`. A `<source>` of a type the browser rejects is passed over by the browser's
own answer (`typeSupport`: a detached `<picture>` probe per type, read
from the `currentSrc` its image names); unanswered, the `<source>` counts
as one the browser may take. A load or an error is observed by the element
always (`observePickOutcome`) and admitted as its selection's settled pick
only while the surface owns it (`admitPickOutcome`: presented, or on
adoption). Candidates carry their resolved URL with their descriptor.
Rendering keeps only a `<source>`'s `srcset` and `media` of a responsive
image, and holds each of those `srcset` candidates to a relative or
http(s) URL, read as the browser's URL parser reads it (C0 controls and
spaces trimmed, tabs and newlines removed, the scheme in any case;
`sanitizeSrcsets` in `render/markdown.ts`, for documents, AsciiDoc and
chat), which the default schema never checked; the parser is
`shared/srcset.ts`, which render/ shares with the preview. One enumeration
(`matchingSources`) gives the sources the browser
may select from, each with its usable candidates, passing over a `srcset`
that offers none or a type the browser rejects; `matchedSource` stops at
the first, `possibleSelections` at the first the browser surely takes (no
`type`, or a supported one). A load or an error is observed whether or not
the body is presented (an error does not fire again when the body is
presented again) and counts for the selection only once admitted, while
the surface owns the image (`notePickOutcome` in `media-zoom.ts`). The
viewer's carry compares the content's known shape only (`ShownContent.shape`:
an image's intrinsic size, a diagram's viewBox or drawn size), never the
fallback or default size its `base` stands in with. A swap never lets an
unknown copy box or shape overwrite the last known one, so the first real
measurement is judged against it (`measuredImage` gives an image's
natural, base and shape for an open and a replacement alike). While the
placeholder shows, the box it lays the image out in is no shape either: an
SVG sized by one authored dimension takes the other from the placeholder.
The zoom keeps the last real shape (`InlineZoomState.realBox` and
`intrinsic`, taken only while the real source shows; boxes are content
boxes, `InlineZoomState.content`, as `ownBox` measures them), so a refit while the
placeholder shows never loses it, and a later rewrite of another shape still
resets. The media's own box is reported to the surface on any change past
half a pixel, and on any change, however slight, that crosses the
small-media limit; while zoomed, a container resize that could cross it
(`mayCrossSmall`) refits however slight. A percentage
image is classified once (`is-fluid-percentage`, from the trimmed width),
and the stylesheet keys on that class rather than the raw attribute.
The controllers of a body about to be replaced are disposed once their zoom
is saved, so their observers (a frame watches itself and its container) do
not keep the old copy alive. That holds for every replacement, including a
binary notice, a commit, a diff, an empty state or a media player, which
release them without saving; only a selection change, whose body stays on
screen until the next mount, fits them instead. A diagram that a theme
change queued to render again in place has no frame until it renders, so
its zoom is read from the controller its last frame had: an edit before the
redraw still carries it.

The open viewer holds its descriptor's identity. After a re-render it
either:

- **Matches:** loads the new content, whether or not the new copy is on
  screen. The viewer loads an image's real source itself, as soon as a mount
  or an in-place revision refresh makes it known, rather than waiting for the
  inline copy (an off-screen SVG holds its placeholder and never loads). The
  diagram the viewer shows is queued for rendering at once, without waiting
  to come near the viewport, in the same first-in, first-out queue as the
  others. An image is preloaded, then the
  `src` is swapped, so nothing blanks. A Mermaid diagram is re-cloned when
  its re-render completes. Scale and pan are kept, subject to the same
  aspect check, with the scale clamped to the new content's zoom range.
  Media at fit fits again. A replacement still loading when the media is
  removed is abandoned.
- **Does not match:** keeps showing what it had and resets to fit. Its
  "Open link" action goes: the link left the page with the media.

Chat needs no carry. `reconcileChatVisuals` keeps each visual's DOM node
across streamed re-renders of a bubble, matched by its occurrence in the reply (`data-visual-occurrence`), its captured image kept only while its snapshot (`data-visual-key`) and its state are the same, so the
frame and its controller, and with them the inline zoom, simply stay. There
is no "different session" except leaving the conversation. A visual whose
image fails to decode loses its frame through `removeInlineFrame`
(`inline.ts`), which releases the controller before removing the frame, as
the preview does before replacing its body.

*Alternative considered:* key Mermaid by source hash. Rejected because the
agreed rule is position, which survives text edits inside a diagram.

### 7. Ephemeral by construction

Saved zoom lives in the carry `src/preview/media-zoom.ts` creates
(`createZoomCarry`), cleared on session change; live zoom lives on each
controller. Nothing touches `appState`, storage helpers or the URL. A
unit test asserts that `src/zoom/` imports none of `shell/state`,
`shell/storage`, `shell/personal-state` or `presentation-storage`.

## Assumptions and interpretations

- **Mermaid trigger restructure.** `button.mermaid-trigger` stays the
  activator with its accessible name. The badge leaves the button and
  becomes the toolbar's expand control, so no control is nested in a button.
  Chat's `button.chat-visual-enlarge` gets the same treatment.
- **Backdrop click everywhere.** The new closing rule (Escape, close, or
  empty backdrop) applies to Mermaid as well as chat, because there is one
  viewer.
- **Small media.** "Under about 96px" is read as either rendered side below
  96 CSS px, measured whenever the media's box changes.
- **Inline range and bounds.** Inline zoom cannot go below fit, and inline
  pan uses the *cover* bound, so no blank area shows inside the box. The
  viewer keeps 0.2–8 and a keep-visible rule (now 96px), except that its minimum reaches down
  to the fit scale for media that only fits below 0.2 (a 3000px screenshot on
  a phone), so fit always shows the whole media and zooming out stays there,
  and to raster media's "1:1 actual pixels" scale where that is below 0.2,
  so 1:1 is always reachable and zooming out from it stays there.
- **Actual pixels.** "1:1" means one image pixel per device pixel, and it is
  a viewer action only. The inline toolbar is exactly +, −, fit and expand.
- **Zoom level.** The viewer's readout is relative to fit, not to the
  media's natural size: 100% is fitted, as inline. So "1:1 actual pixels"
  reads as whatever multiple of fit it is.
- **What counts as a re-render.** View-mode and layout changes count as a
  different session; only re-renders of the same presentation keep zoom. A
  theme-driven Mermaid re-render is a same-session re-render.
- **Unmatched viewer content.** When the viewer's media can't be matched,
  the viewer keeps its last content at fit. It never switches to different
  media on its own.
- **Keyboard on zoomed media.** While media is zoomed inline a click or tap
  on it does nothing and a drag pans it, but Enter or Space on its activator
  still opens the viewer:
  keys have no pan to protect, and every zoomable media opens on Enter or
  Space.
- **Linked images and modifier clicks.** Modifier clicks (⌘, Ctrl, Shift,
  Alt) on a linked image keep the browser's default link behaviour, matching
  `anchors.ts`.
- **Find.** Find is unaffected: images and SVGs have no indexed text, and
  frames add no text nodes.
- **Text size.** The touch text-size stepper is unchanged.
- **Tests.** There are no separate touch Playwright projects (`e2e` and
  `perf` only). Touch coverage uses `test.use({ hasTouch: true, isMobile:
  true })` blocks, as `mobile.e2e.ts` and `ipad.e2e.ts` do. Any frame-budget
  test is tagged `@perf`. Tests never write into `openspec/`; PR screenshots
  come only from `UATU_E2E_SCREENSHOTS_DIR` at PR time.

## Risks / Trade-offs

- [Desktop inline zoom is buttons and drag only. Without wheel or trackpad
  pinch, reaching a high scale inline takes several clicks.] → This is the
  intended trade for never hijacking scroll. Expand is one click away, and
  the viewer has full wheel and pinch zoom.
- [Pinch at fit depends on `touch-action: pan-x pan-y` plus
  `preventDefault` on a second touch. iOS Safari may still start a page
  zoom, or cancel touches, in edge cases.] → E2E covers it with CDP
  multi-touch in the `hasTouch` blocks. A manual check on a real iPhone and
  iPad is a task, because emulation does not reproduce Safari's gesture
  arbitration.
- [The frame could change layout: baseline alignment of images in a line,
  or margins applied by `img` selectors in `.markdown-body`.] → The frame
  takes on the image's layout. E2E compares each fixture image's bounding
  box with and without the zoom integration.
- [Linked badges such as shields.io now open the viewer instead of the
  link, which is an extra step for README badge rows.] → This is agreed
  behaviour. "Open link" is in the viewer, and modifier clicks still follow
  the link directly.
- [Resizing at rest re-lays out large SVGs.] → It happens only once input
  stops, and the frame is `contain: strict` (the viewer's viewport already
  clips). No `@perf` budget test was added; one should be added if commit
  work on large diagrams shows up as slow in practice.
- [Restoring Mermaid zoom waits on the lazy queue. A diagram far off-screen
  restores only when it renders.] → This is acceptable because its state is
  invisible until then. An edit can move an open viewer's diagram off-screen,
  so that one diagram is queued for rendering without waiting to come near
  the viewport, in the same order as any other
  (`setMermaidSkipViewportDeferral` in `src/render/preview.ts`).
- [Removing `#chat-image-viewer` touches tests in the in-flight
  `add-agent-chat-visuals` change.] → That change's requirement ("enlarge an
  image within chat and dismiss the viewer") still holds. Only selectors and
  the dismiss-by-any-click assertion change, and `chat-visuals.e2e.ts` is
  updated here rather than in that change's artifacts.

## Migration Plan

This is a single PR with no data or API migration. Rollback is a revert of
the PR; nothing is persisted, so no cleanup is needed.

`mermaid-rendering`'s Purpose line still mentions "an accessible fullscreen
pan-and-zoom viewer". Update it when this change is archived (it lives in
the main spec, outside this change's deltas).

## Open Questions

None that affect specs or tasks. The exact commit delay (about 120ms) and
the aspect-ratio tolerance (1%) can be tuned during implementation.
