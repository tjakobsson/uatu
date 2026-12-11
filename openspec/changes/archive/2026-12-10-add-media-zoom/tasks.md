# Tasks

Work test-first: each task's tests go red before the implementation turns
them green. Unit tests sit next to their module (`foo.ts` / `foo.test.ts`).
E2E fixtures go through `/__e2e/reset` extras, as in
`tests/e2e/svg-visibility.e2e.ts`. Touch coverage uses
`test.use({ hasTouch: true, isMobile: true })` blocks. No test writes into
`openspec/`.

## 1. Zoom engine

- [x] 1.1 Create `src/zoom/transform.ts` with pure transform math: clamp,
  point-anchored zoom, fit and centring, the *keep-visible* (48px) pan
  bound, the *cover* pan bound with an at-fit floor, and the actual-pixels
  scale for a given `devicePixelRatio`. Port the constants from
  `src/preview/mermaid-viewer.ts`. Verify with
  `src/zoom/transform.test.ts`, covering anchor invariance, clamp limits,
  both bounds at the edges, and fit for wide, tall and tiny content.
- [x] 1.2 Create `src/zoom/gestures.ts` by lifting the pointer-map state
  machine out of `mermaid-viewer.ts` (pan, pinch, tap, double-tap, and
  re-seeding when the pointer count changes). It takes plain point records
  so Pointer and Touch events can both feed it. Verify with
  `src/zoom/gestures.test.ts`, covering 1→2→1 finger transitions without a
  jump, a third finger ignored, a wandering drag that is not a tap, a tap
  then a pan then a tap that is not a double-tap, a cancelled pointer, and
  backdrop-tap classification.
- [x] 1.3 Add `src/zoom/boundary.test.ts`, which asserts that no module in
  `src/zoom/` imports `preview/`, `chat/`, `shell/state`, `shell/storage`,
  `shell/personal-state` or `shell/presentation-storage`. Verify that it
  fails when such an import is added and passes on the clean folder.

## 2. Shared fullscreen viewer

- [x] 2.1 Create `src/zoom/viewer.ts` from `mermaid-viewer.ts` on top of
  the engine. It needs an `open(descriptor, options)` API for Mermaid clones
  (with `remapSvgIds`) and for `<img>` content from a supplied real source,
  plus the toolbar (zoom out, zoom in, fit, "1:1 actual pixels" for raster
  only, "Open link" for linked media only, close), the keys, `returnFocusTo`
  and an `afterClose` hook. Close on a tap or click on the empty backdrop,
  never on a drag. Render raster pixelated above native size. Commit the
  layout size about 120ms after input stops, and expose the committed state
  as `data-zoom-state`. Rename the CSS in `src/styles.css` from
  `mermaid-viewer*` to `media-viewer*`, keeping `100dvh`, the safe areas and
  44px coarse targets. Verify with `src/zoom/viewer.test.ts` (linkedom):
  toolbar contents per media kind, focus return, and the stage holding a
  real source rather than a placeholder.
- [x] 2.2 Move Mermaid to the shared viewer. Switch `src/preview/mermaid.ts`
  and the close calls in `mount.ts`, `image.ts`, `empty.ts`, `binary.ts`,
  `diff.ts` and `commit-message.ts` to the new API, then delete
  `src/preview/mermaid-viewer.ts`. Update the selectors in
  `tests/e2e/mermaid.e2e.ts`, `tests/e2e/mobile.e2e.ts` and
  `tests/e2e/ipad.e2e.ts`. Switch `tests/e2e/transform-helpers.ts` to
  `data-zoom-state`. Verify that every existing viewer test passes unchanged
  in intent, except the "editing the watched file … closes the viewer"
  test, which group 5 rewrites.
- [x] 2.3 Add viewer E2E tests to a new `tests/e2e/media-zoom.e2e.ts`:
  backdrop click closes; a drag that starts on the backdrop does not close
  (mouse and touch); a click on the media does not close; Escape and close
  return focus; at 3000×2000 a PNG reaches 1:1 with one natural pixel per
  device pixel and computed `image-rendering: pixelated` above native size;
  an SVG at 6× has a committed layout width equal to base × scale; an SVG
  containing `<script>` stays an `<img>` and its script never runs. Verify
  with `bun run test:e2e tests/e2e/media-zoom.e2e.ts tests/e2e/mermaid.e2e.ts`.
- [x] 2.4 Document the new folder: add `src/zoom/` to the `src/` map in
  `CLAUDE.md` and to the folder tour in `ARCHITECTURE.md`, and remove
  `mermaid-viewer` from the `preview/` descriptions. Verify that both maps
  list `zoom/` with its engine, inline controller and viewer, and that
  `grep -rn mermaid-viewer CLAUDE.md ARCHITECTURE.md src` finds nothing.

## 3. Inline zoom in the preview

- [x] 3.1 Create `src/zoom/media.ts`, the media descriptor: kind, real
  source, identity key (the resolved URL without `revision`, or
  `mermaid:<index>`), enclosing link, aspect ratio, and the small-media test
  (either side below 96 CSS px). Verify with `src/zoom/media.test.ts`,
  covering revision stripping, `#`/`?` in file names, the 95/96px boundary,
  link detection, and Mermaid indexing.
- [x] 3.2 Create `src/zoom/inline.ts`, the inline controller. It builds the
  frame, activator and toolbar (zoom in, zoom out, fit, expand) as siblings,
  never nested. The toolbar shows on hover (`(hover: hover)`) and on focus
  within. Drag pans only past fit. There is no `wheel` listener. On touch:
  `touch-action: pan-x pan-y` at fit, with a non-passive second-touch
  `preventDefault` feeding `gestures.ts`; `touch-action: none` once zoomed;
  fit and expand shown once zoomed. Click or tap at fit opens the viewer.
  Verify with `src/zoom/inline.test.ts` (linkedom): DOM structure without
  nested controls, small media getting no toolbar, and the touch-action
  changes as the state moves.
- [x] 3.3 Restructure the inline Mermaid markup in `src/render/preview.ts`
  (`normalizeRenderedDiagram`). `button.mermaid-trigger` keeps the SVG,
  its accessible name and `cursor: zoom-in`; the badge becomes the toolbar's
  expand control outside the button. Update the matching CSS
  (`.mermaid-trigger*`). Verify with `normalizeRenderedDiagram` cases in
  `src/render/preview.test.ts` (no `button button`, name kept, idempotent) and
  the existing inline-sizing tests in `tests/e2e/mermaid.e2e.ts`.
- [x] 3.4 Add `src/preview/media-zoom.ts` to wire inline zoom into
  `#preview`. It attaches to rendered-document images (after
  `preparePreviewHtml` and `observePreviewSvgImages`), to the standalone
  image preview (`image.ts`) and to Mermaid diagrams as they render. It
  supplies `previewImageSource`. "Open link" calls the anchor's `click()`
  so `anchors.ts` applies, and modifier clicks fall through to the browser.
  Verify that `bun run typecheck` passes and that `src/app.ts` gains only an
  init call.
- [x] 3.5 Extend `tests/e2e/media-zoom.e2e.ts` with desktop inline tests
  for a PNG file, an SVG file, a document PNG, a document SVG and a Mermaid
  diagram: the toolbar appears on hover and focus; +, −, fit and drag work;
  the bounding boxes of the media and of the following paragraph are
  identical at fit, zoomed, and without the integration; the wheel scrolls
  the document and leaves the zoom unchanged; Ctrl+wheel leaves the inline
  zoom unchanged; a click at fit opens the viewer, while a click or drag
  when zoomed does not; expand opens the viewer at fit; closing keeps the
  inline zoom; a 16×16 badge opens the viewer with no toolbar; a linked
  image opens the viewer, and "Open link" loads an in-app document; Tab
  and Enter on a diagram open the viewer with the name "Open diagram in
  fullscreen viewer". Verify that the file passes.
- [x] 3.6 Add touch inline tests in a `hasTouch` block of
  `tests/e2e/media-zoom.e2e.ts`, using CDP multi-touch: a pinch on a
  document image zooms the image and leaves `visualViewport.scale` at 1; a
  one-finger drag at fit scrolls the page; a one-finger drag when zoomed
  pans and does not scroll; fit and expand appear only when zoomed; a tap at
  fit opens the viewer. Cover a Mermaid diagram and the image file preview
  too. Verify that the block passes.

## 4. Chat media

- [x] 4.1 Route chat to the shared viewer. Keep the delegated
  `[data-attachment-view]` handler in `src/chat/ui.ts`; give chat one way
  into `src/zoom/viewer.ts` in `src/chat/media-viewer.ts`, which owns the
  `blob:`/same-origin guard, passes the attachment's name as the caption,
  and keeps the `.chat-timeline` blur in `afterClose`. Remove `#chat-image-viewer` from `src/index.html` and its
  CSS from `src/styles.css`. Verify that
  `grep -rn chat-image-viewer src tests` finds nothing, and that a unit
  test of the guard rejects a cross-origin URL.
- [x] 4.2 Give chat visuals inline zoom. Restructure
  `button.chat-visual-enlarge` in `src/chat/markdown.ts` so the toolbar is a
  sibling, keep its accessible name and fallback, and attach the inline
  controller in `src/chat/visual-ui.ts`. Streaming re-renders keep each
  visual's node (matched by its occurrence in the reply, its image kept
  while its snapshot and state match), so they keep
  the zoom. Attachment thumbnails stay viewer-only as small media. Verify
  with `src/chat/markdown.test.ts` and `src/chat/visual-ui.test.ts` (no nested
  controls, name kept).
- [x] 4.3 Update `tests/e2e/chat-attachments.e2e.ts` and
  `tests/e2e/chat-visuals.e2e.ts`. Dismissal becomes Escape, close or empty
  backdrop; a click on the image keeps the viewer open; the viewBox-only
  SVG keeps nonzero enlarged dimensions inside the visible viewport. Add
  visual inline zoom on desktop and touch, zoom kept across a streamed text
  delta, and the focus-ring regression still passing. Verify that both
  files pass on desktop and touch.
- [x] 4.4 Update `docs/CHAT.md` where it describes enlarging visuals and
  viewing attachments, covering inline zoom, the viewer and the dismissal
  rules. Verify that the text matches the behaviour tested in 4.3.

## 5. Zoom across edits and navigation

- [x] 5.1 Implement the zoom session in `src/preview/media-zoom.ts`, keyed
  by (selected id, view mode, layout). For the same session, snapshot before
  the body is replaced and restore on image `load` or diagram render, with a
  1% aspect-ratio tolerance; drop all Mermaid states when the diagram count
  changes. A different session closes the viewer and clears the carry.
  The open viewer swaps in matched content (images preloaded, Mermaid
  re-cloned) or keeps its content and resets to fit. Verify with
  `src/zoom/inline.test.ts` cases for the carry rules: match, aspect change,
  count change, missing media and a session change.
- [x] 5.2 Rewrite the file-edit test in `tests/e2e/mermaid.e2e.ts`: the
  viewer stays open with the same transform and shows the re-rendered
  diagram. Add tests to `tests/e2e/media-zoom.e2e.ts`: a zoomed PNG
  rewritten with the same aspect keeps its zoom, inline and in the viewer;
  a different aspect resets to fit; adding a diagram resets all diagrams
  and an open viewer goes to fit; a removed image leaves the viewer open at
  fit; Follow to another file closes the viewer, and returning shows fit; a
  reload shows fit, and neither `localStorage` nor the URL holds a zoom
  value. Verify that both files pass.

## 6. Documentation and integration checks

- [x] 6.1 Update the `README.md` feature list (from "Mermaid … fullscreen
  pan/zoom viewer" to zoom and pan for images, SVGs, diagrams and chat
  media). Add a short "Media zoom" section to `ARCHITECTURE.md` covering
  the engine and adapter seam, the zoom session and identity rules, and the
  commit-at-rest rendering. Verify that every path it cites exists.
- [x] 6.2 If a frame or commit budget test is added for the large-diagram
  fixture, tag it `@perf`, make deterministic commit counts its pass
  criterion, and verify with `bun run test:e2e:perf`.
- [x] 6.3 Run `bun run typecheck` and the unit suite. Verified: typecheck
  passes, and CI's required `unit` job (`bun run test:ci`) passed on the PR.
  Locally `bun run test:ci` passed except `site/site.test.ts`, which fails on
  this machine with EXDEV (a cross-device rename) and is unrelated.
- [x] 6.4 Run the zoom-related E2E files (`media-zoom`, `mermaid`, `mobile`,
  `ipad`, `svg-visibility`, `find`, `chat-visuals`, `chat-attachments`) and
  the whole `e2e` project. Verified: the zoom-related files pass locally, and
  CI's `e2e` legs 1 and 2 and the `perf` job passed on the PR. A local
  `bun run test:e2e:no-perf` run had pre-existing failures outside this
  change, so CI is the record for the whole suite.
- [x] 6.5 Check pinch at fit, one-finger scrolling, and the viewer close
  control by hand on a real iPhone and iPad in Safari, in a tab and as an
  installed PWA. Record the device, OS and result in the PR, because
  emulation does not reproduce Safari's gesture handling. Check the viewer's
  trackpad pinch (WebKit `gesture*` events) in Safari on a Mac here too:
  Playwright's WebKit build constructs a `GestureEvent`, but not one
  `dispatchEvent` accepts, so no e2e can drive that path.

## 7. UX review fixes

- [x] 7.1 Touch click-through: a backdrop tap that closes the viewer no
  longer lets its follow-up click reach the page (the viewport cancels every
  `touchend`), and closing finishes at once rather than on the queued
  `close` event, which emptied a viewer opened again in between. Verify with
  `viewer.test.ts` and the touch dismissal tests in `media-zoom.e2e.ts`.
- [x] 7.2 Fluid sizing waits for the next frame after a size notification,
  so a viewBox-only SVG reports no ResizeObserver loop. Verify with
  `inline.test.ts` and the "reports no ResizeObserver loop" e2e tests.
- [x] 7.3 Arrow keys pan in the viewer (Shift: larger step) and on focused
  zoomed inline media. Verify with `viewer.test.ts` and `inline.test.ts`.
- [x] 7.4 The viewer shows the zoom level relative to fit; zoom in and out
  are `aria-disabled` at their limits, inline and in the viewer; levels set
  by controls and keys are announced politely. Verify with unit tests and
  `media-zoom.e2e.ts`.
- [x] 7.5 A one-finger pan past zoomed inline media's top or bottom edge
  scrolls the page. Verify with `motion.test.ts` and `media-zoom.e2e.ts`.
- [x] 7.6 One CSS icon per action in both toolbars; fit and expand differ.
- [x] 7.7 Viewer media has an edge and a shadow; the keep-visible strip is
  96px.
- [x] 7.8 A backdrop tap closes only once settled, so a double-click or
  double-tap on the media or the backdrop fits.
- [x] 7.9 Media narrower than 200 CSS px shows its toolbar outside its box,
  above it or below it when the space above is out of view; the zoom is
  clipped by an inner clip, not the frame.
- [x] 7.10 Fit keeps viewer media clear of the toolbar and the caption.
- [x] 7.11 Opened by a click or a tap, the viewer's close control shows no
  focus ring until a key is pressed.
- [x] 7.12 Image activators are described as opening the viewer, and each
  inline toolbar group is named after its media.

## 8. Review fixes

- [x] 8.1 An arrow key a zoomed chat visual consumed no longer pauses the
  transcript's following (`coordinated-scroll.ts`). Verified with
  `coordinated-scroll.test.ts` and `chat-visuals.e2e.ts`.
- [x] 8.2 The viewer's zoom level holds its place before the first fit, and
  fitted media fits again when the toolbar or caption changes size. Verified
  with the two-row toolbar test in `media-zoom.e2e.ts`.
- [x] 8.3 A one-finger pan past the media's edge counts only the scroll the
  page really made. Verified with `inline.test.ts`.
- [x] 8.4 A compact toolbar moves left to stay inside the visible area, and
  its whole width is hit-tested. Verified with `inline.test.ts` and the
  right-edge touch test in `media-zoom.e2e.ts`.
- [x] 8.5 The viewer's focus ring is judged from the focus it was opened
  from, read before `showModal()`. Verified with `viewer.test.ts`.
- [x] 8.6 Media a touch zoomed shows fit and expand where the primary pointer
  hovers. Verified with `inline.test.ts` and `media-zoom.e2e.ts`.
- [x] 8.7 The preview closing the viewer for another file returns no focus
  to that file's media. Verified with `viewer.test.ts` and the Follow tests
  in `media-zoom.e2e.ts`.
- [x] 8.8 Inline zoom survives a change in the container's width, relative
  to fit with the same media point centred. Verified with `inline.test.ts`
  and `media-zoom.e2e.ts`.
- [x] 8.9 Tests wait on a controlled clock instead of fixed delays, the
  real-CLI suites share `tests/e2e/real-cli.ts`, and `describeImage`
  returns only what its caller uses.

## 9. Second review fixes

- [x] 9.1 The width watched for inline zoom is the nearest ancestor with a
  box of its own, so an image inside an inline element follows its column.
  Verified with `inline.test.ts`.
- [x] 9.2 A compact toolbar that shows is placed again on each scroll, once
  a frame. Verified with `inline.test.ts` and `media-zoom.e2e.ts`.
- [x] 9.3 A viewer zoom step that cannot change the scale leaves fitted
  media fitted; zoom keys with Ctrl, Cmd or Alt stay the browser's.
  Verified with `viewer.test.ts`.
- [x] 9.4 Selecting another file returns every shown controller to fit,
  including an image still loading, and late loads and diagram renders in
  the old body take nothing. Verified with `src/preview/media-zoom.test.ts`.
- [x] 9.5 An authored `aria-description` is kept with ours after it, and
  the spec states the naming rule for unnamed media and buttons. Verified
  with `inline.test.ts`.
- [x] 9.6 A touch zoom's marker survives a width change and a re-render.
  Verified with `inline.test.ts`.
- [x] 9.7 The spec states the responsive-image identity rule, and
  `docs/CHAT.md` the fit-bands exception. The viewer reads its geometry
  once per step (a control, a key, a wheel notch, a fit; a gesture frame
  reads it for its limits and again as it moves), its next-frame fit has one
  helper, and `panOverflow` reports only the vertical overflow.

## 10. Third review fixes

- [x] 10.1 One owner for preview media state: the body the last mount
  attached, while its session is presented (`presents` in
  `src/preview/media-zoom.ts`), checked by zoom, the viewer, image loads and
  diagram renders. Verified with `src/preview/media-zoom.test.ts`, including
  a same-file edit whose old revision renders late.
- [x] 10.2 An image's `aria-describedby`, which sanitizing keeps, moves to
  the link or `<picture>` that takes focus and replaces the viewer
  description; sanitizing strips `aria-description`, so none is appended.
  Verified through the Markdown renderer in `src/preview/media-zoom.test.ts`.
- [x] 10.3 A `<picture>` showing its SVG fallback's placeholder hands the
  viewer the fallback's real source, on open and when the picked source
  changes to it. Verified with `src/preview/media-zoom.test.ts`.
- [x] 10.4 Mouse double-clicks pair in the same window as double-taps; the
  native `dblclick` no longer fits. Verified with `gestures.test.ts` and
  `viewer.test.ts`.
- [x] 10.5 The inline status region is mounted empty with the first
  controller; a finger left after a pinch back to fit is released to scroll.
  Verified with `inline.test.ts`.
- [x] 10.6 The preview is inert while it closes the viewer for another
  file, so the opener never receives focus. Verified with the Follow test in
  `media-zoom.e2e.ts`, which counts focus events.
- [x] 10.7 The spec requires `cursor: zoom-in` at fit again (verified in
  `media-zoom.e2e.ts`); the proposal names the viewer-only thumbnails and
  the mixed-content link; both surfaces pan through `panBy`; the unit
  tests share `tests/dialog-fake.ts`.

## 11. Fourth review fixes

- [x] 11.1 A finger left after a pinch back to fit, also one begun on zoomed
  media, scrolls the page through the controller until it lifts. Verified
  with `inline.test.ts` (a fake scroller) and a CDP touch test in
  `media-zoom.e2e.ts` that measures the page scroll.
- [x] 11.2 No zoom markup, state or cache write for a body the preview does
  not present: diagram framing moved from `src/render/preview.ts` into the
  adapter's render hook, image loads write nothing until presented, and an
  adopted body runs the checks it missed. Verified with
  `src/preview/media-zoom.test.ts`, driven by frame milestones.
- [x] 11.3 A hidden container keeps inline zoom, and a carried zoom waits
  for its copy's box. Verified with `inline.test.ts`.
- [x] 11.4 "Open link" and the focus return follow a linked responsive
  image's new copy at once (`retarget`). Verified with `viewer.test.ts` and
  `src/preview/media-zoom.test.ts`.
- [x] 11.5 Safari trackpad pinches zoom the viewer; any press in the dialog
  cancels a settling backdrop tap. Verified with `viewer.test.ts`.
- [x] 11.6 Fit uses the media's own box, with the frame's margins keeping
  the layout; a responsive raster's bitmap is probed only once zoomed, never
  an SVG candidate; only a known raster format is raster. Verified with
  `inline.test.ts` and `media.test.ts`.
- [x] 11.7 ARCHITECTURE states the fit-bands exception; shared
  `writeZoomState`, `capturePointer` and `Point`; one optional actual-pixels
  scale in `viewerScaleLimits`; unit tests no longer leak globals.

## 12. Fifth review fixes

- [x] 12.1 One gate inside the inline controller for every callback and
  observer, and self-release of a frame taken out of the document. Verified
  with `inline.test.ts` (an inactive frame stays byte-for-byte unchanged
  across load, resize, scroll and input) and `visual-ui.test.ts` (a
  conversation switch releases a visual's observers; streaming keeps them).
- [x] 12.2 Narrow media taller than the view gets its toolbar beside it at
  the top of the view. Verified with `inline.test.ts`.
- [x] 12.3 `retarget` abandons a superseded replacement; the wheel zooms
  anywhere in the dialog. Verified with `viewer.test.ts`.
- [x] 12.4 A placeholder load no longer unsettles an image; an image inside
  its link or `<picture>` keeps no tab stop. Verified with
  `src/preview/media-zoom.test.ts`.
- [x] 12.5 Chat media kinds come from the recorded MIME type
  (`chatMediaKind`). Verified with `media-viewer.test.ts`,
  `markdown.test.ts` and `timeline-renderer.test.ts`.
- [x] 12.6 One preview mount helper (`mountPreviewMedia`); smaller cleanups.

## 13. Sixth review fixes

- [x] 13.1 Every inline-controller entry point runs through one gate
  (`owned`); the inactive-frame test covers load, resize, scroll, a settle
  commit, a bitmap probe, Enter, Space, clicks and gestures, with no DOM
  write and no open or announcement. Verified with `inline.test.ts`.
- [x] 13.2 Double-taps pair by the second press. Verified with
  `gestures.test.ts` and `viewer.test.ts`.
- [x] 13.3 The touch fixture waits for the first preview before opening
  Files (`tests/e2e/fixtures.ts`).
- [x] 13.4 Tab order normalized on the activator; images inside interactive
  elements and Mermaid error drawings stay plain. Verified through the
  Markdown renderer in `src/preview/media-zoom.test.ts`.
- [x] 13.5 The viewer's focus ring follows the activation's modality
  (`viaKeyboard`). Verified with `inline.test.ts` and `viewer.test.ts`.
- [x] 13.6 Shared `markZoomLimits`; `disposeIfDetached`; no `<img srcset>`
  branch.

## 14. Seventh review fixes

- [x] 14.1 Mermaid error drawings get no viewer trigger; an edit that
  breaks the diagram an open viewer shows orphans it at fit. Verified with
  `src/render/preview.test.ts` and `src/preview/media-zoom.test.ts`.
- [x] 14.2 Compact toolbars fit inside every clipping ancestor. Verified
  with `inline.test.ts`.
- [x] 14.3 The interactive-ancestor rule is `<summary>`, what sanitizing
  keeps. Verified through the Markdown renderer.
- [x] 14.4 A press on the viewer's caption does not dismiss it. Verified
  with `viewer.test.ts`.
- [x] 14.5 A link's and its image's linked descriptions are merged.
  Verified through the Markdown renderer.
- [x] 14.6 The gate releases detached frames, so a queued commit writes
  nothing. Verified with `inline.test.ts`.
- [x] 14.7 The toolbar-flash e2e times its sampling from the real hover;
  shared frame scheduling; one stage-content record in the viewer.

## 15. Eighth review fixes

- [x] 15.1 Adopting a kept body remeasures its frames (`relayout`). Verified
  with `src/preview/media-zoom.test.ts`.
- [x] 15.2 A diagram's viewer button is made only on the owned path.
  Verified with `src/render/preview.test.ts` and
  `src/preview/media-zoom.test.ts`.
- [x] 15.3 Compact toolbars go beside the media's own box and wrap in a
  narrow pane. Verified with `inline.test.ts`.
- [x] 15.4 Close closes only on a settled click; teardown clears a trackpad
  pinch. Verified with `viewer.test.ts`.
- [x] 15.5 Disposal is terminal and removes element listeners. Verified with
  `inline.test.ts`.
- [x] 15.6 `withoutRevision` in `src/shared/revision-url.ts`; shared
  `src/zoom/actions.ts`; one viewer content record; no no-DOM session.

## 16. Ninth review fixes

- [x] 16.1 Close and Open link act only on a settled click: a press that
  moved past the slop at any point does nothing. Verified with
  `viewer.test.ts`.
- [x] 16.2 A Mermaid syntax-error drawing keeps the responsive width cap.
  Verified with `media-zoom.e2e.ts` at a 520px window.
- [x] 16.3 A shown compact toolbar is placed again on any view or
  container size change. Verified with `inline.test.ts`.
- [x] 16.4 The caption neither dismisses nor fits; content swapped during
  a gesture ends it. Verified with `viewer.test.ts`.
- [x] 16.5 The render-priority lookup resolves the viewer's diagram once per
  mount.
- [x] 16.6 Spec, mermaid-rendering delta, `docs/CHAT.md` and ARCHITECTURE
  name the exceptions; `withoutRevision` used directly (tests moved to
  `src/shared/revision-url.test.ts`); shared image sizing in the viewer.

## 17. Tenth review fixes

- [x] 17.1 The caption is its own tap target in the gesture tracker: it
  never dismisses, never fits, and pairs with no other tap, either way round
  (unit and real-input e2e).
- [x] 17.2 The render module reports every diagram outcome; an error drawing
  or no drawing drops the carried inline zoom and orphans a viewer on it.
- [x] 17.3 Every viewer content or transform reset ends the active gesture
  through `endGesture` (open, close, swap, orphan, viewport resize).
- [x] 17.4 A compact toolbar is placed again on a visual-viewport scroll;
  inline pixelation is re-decided on a visual-viewport resize.
- [x] 17.5 Real-pointer e2e for drag-away-and-back on close and "Open link";
  stay-open e2e checks advance the clock past the dismissal window.
- [x] 17.6 One movement rule (`movedPastSlop`), one raster MIME list
  (`isRasterMimeType`), `stageImage` takes only the alt; CLAUDE.md map
  describes the frame, clip, activator and toolbar nesting.

## 18. Eleventh review fixes

- [x] 18.1 A transform set from outside a gesture ends it inside `apply`
  ("now" mode): toolbar or key fit, a failed replacement, the first load,
  and a resize before the media has a size included.
- [x] 18.2 A diagram that fails drops its saved controller too, so a failed
  theme redraw and a good one bring it back at fit.
- [x] 18.3 The SVG placeholder carries a marker; a real SVG `data:` URL is
  never taken for it.
- [x] 18.4 Media that becomes compact while its toolbar shows starts the
  scroll watch; the image file preview refits a zoom on a height change.
- [x] 18.5 One raster format table with JPEG XL and TIFF; a toolbar press
  breaks tap pairing; the caption shows the name as given.
- [x] 18.6 Real-browser e2e for a diagram broken under an open viewer and
  for one zoomed inline, broken and fixed; viewer actions bound once, one
  carry-registration entry point, `toMediaBox`.

## 19. Twelfth review fixes

- [x] 19.1 Every viewer function that sets the transform ends a gesture
  first, before any early return; a unit test runs every viewer action
  mid-pinch with a media size and before one.
- [x] 19.2 The inline controller's `fit` (the preview's discard), `restore`
  and "now" `apply` end its gesture.
- [x] 19.3 Every JPEG extension is raster; beside tall media the toolbar
  wraps to a side's room before covering the media.
- [x] 19.4 The caption keeps its spaces and wraps a long name in full; the
  keep-visible pan bound's cap is documented; docs/CHAT.md says a click on a
  zoomed image does nothing.
- [x] 19.5 One viewer-orphan helper, one diagram stage builder, the mount
  helpers private (tests mount through `mountPreviewMedia`),
  `mountGeneration`, no alias helpers in `mobile.e2e.ts`.

## 20. Thirteenth review fixes

- [x] 20.1 A compact toolbar's places (above, below, right, left, over the
  top) are each judged by the whole measured box, width and height; the first
  that fits wins, else the one showing most of it.
- [x] 20.2 A responsive image's new copy that fails to load leaves an open
  viewer on what it showed, at fit, its gesture ended (`cancelReplacementAndFit`).
- [x] 20.3 Fit in a box smaller than its margin stays positive.
- [x] 20.4 A drag from the backdrop pans the media (scenario and e2e);
  design, spec and the Mermaid delta say a click on zoomed media does
  nothing and the adapter makes the diagram's trigger.
- [x] 20.5 One e2e transform tolerance, `CommitMode` exported from
  `motion.ts`, a typed `PreviewZoomSession`.

## 21. Fourteenth review fixes

- [x] 21.1 An image with no usable source (malformed, or removed by
  sanitizing) stays plain, its link too.
- [x] 21.2 In a very short view the toolbar and caption each keep to a share
  of the height and scroll inside it (320×100 e2e).
- [x] 21.3 The viewer's pan bound keeps the margin clear of the toolbar and
  caption bands.
- [x] 21.4 A drag from the toolbar between its controls pans (`chrome` tap
  target); Escape closes through the immediate path (`cancel`).
- [x] 21.5 The inline fallback placement ranks by hit-tested visible share.
- [x] 21.6 The render outcome passes through the Mermaid callback
  (`DiagramOutcome`); the zoom-side SVG test is gone; proposal and design
  wording fixed.

## 22. Fifteenth review fixes

- [x] 22.1 The viewer's pan bound keeps clear of the chrome's real bands,
  separate from fit's exception (unit and 320×100 e2e).
- [x] 22.2 A `<picture>` with no fallback source but a usable `<source>`
  candidate is media.
- [x] 22.3 Mermaid error drawings are told by the error renderer's own
  marks, not author classes.
- [x] 22.4 Every toolbar control acts on a settled click; a drag from one
  pans.
- [x] 22.5 The caption's share is exactly a third and the 320×100 tests
  assert the shares; stale comments, typed session fields, outcome computed
  once, no `scale` alias helpers in the e2e files.

## 23. Sixteenth review fixes

- [x] 23.1 A fit is bounded by the bands it fitted between, so a short
  view's centred fit is never pushed by the pan bound.
- [x] 23.2 `srcset` candidates are validated by the grammar (one `w` or `x`
  descriptor at most).
- [x] 23.3 An overflowing caption is a tab stop whose scroll keys scroll it,
  and a mouse drag from it pans; one pointer wiring serves the viewport,
  toolbar and caption.
- [x] 23.4 A side placement with 1-3 px spare keeps the place and gives up
  the gap.
- [x] 23.5 Descriptions merge along the whole wrapper chain.
- [x] 23.6 The pan bound's room cap is documented and asserted exactly at
  320×100; caption input wording; `readStageScale` in chat e2e; the revision
  parameter name lives in `src/shared/revision-url.ts`.

## 24. Seventeenth review fixes

- [x] 24.1 `srcset` is read by the HTML parsing algorithm
  (`src/preview/srcset.ts`, table-driven tests): commas in URLs, positive
  `w` and `x` only.
- [x] 24.2 A zoom step that cannot change the scale changes nothing
  (`zoomStepAt`, toolbar, keys and wheel).
- [x] 24.3 A vertical touch drag on an overflowing toolbar or caption is its
  scroll and never pans; the spec states the exception (e2e).
- [x] 24.4 The description scenario says what rendered documents can carry.
- [x] 24.5 One `stopChild` for the e2e servers, a `shiftArrow` test helper,
  `pressObserver`.

## 25. Eighteenth review fixes

- [x] 25.1 The caption never shows less than one full line; where the
  minimum chrome does not fit, the toolbar's bottom margin gives way and the
  toolbar stays in view over the caption (320×100 and 320×60 e2e).
- [x] 25.2 With under 16 CSS px clear of the chrome the pan bound is the
  whole view.
- [x] 25.3 A picture's candidate respects `<source media>`; srcset values
  must be finite.
- [x] 25.4 An alt-only edit renames the viewer's image in place; ending a
  gesture drops a deferred touch press.
- [x] 25.5 Scenario WHEN clauses carry their exceptions; `overlay`
  placement, `expectViewerOpen` in the ipad, mobile and mermaid e2e, one
  content record into `swapContent`.

## 26. Nineteenth review fixes

- [x] 26.1 A fallback-less `<picture>` is framed or unframed as its
  `<source media>` starts or stops matching (`watchPicture`,
  `releaseInlineFrame`).
- [x] 26.2 The pan bound keeps media in the largest stretch the caption
  and toolbar leave uncovered (`panArea`); the 16 px whole-view fallback is
  gone; the requirement states it.
- [x] 26.3 The toolbar's bottom margin gives way in a short view, never the
  safe-area inset (e2e with a simulated inset).
- [x] 26.4 An alt-only edit renames a replacement still loading.
- [x] 26.5 Shared chat follow-test setup, `backdropPoint` filters every
  candidate against the chrome and the viewport, no unused srcset
  parameter.

## 27. Twentieth review fixes

- [x] 27.1 An image's source and name update independently: `retarget`
  renames what is shown and what is loading, and keeps the loading copy,
  which only a different source supersedes.
- [x] 27.2 In a very short view the toolbar's padding, gaps and border give
  way before a control is clipped (`cqh`, e2e at 320×60 above a 14 px inset).
- [x] 27.3 Only a `<source>` before a picture's `<img>` offers a candidate.
- [x] 27.4 The fallback placement has its own scenario; the Mermaid delta's
  off-screen scenarios except the viewer's diagram; chat retention and the
  pan bound described as they work.
- [x] 27.5 A pinned-chrome e2e fixture with known numbers, `fitBands` and
  `panBands` geometry fields, a shared `PanDelta`.

## 28. Twenty-first review fixes

- [x] 28.1 Wheel distances are read in pixels whatever unit they scroll in.
- [x] 28.2 A `<picture>` activated before its source is picked opens the
  viewer once it is, on what is picked.
- [x] 28.3 Coarse-pointer viewer controls are never under 44px, the row
  height counting on the same size.
- [x] 28.4 A compact toolbar's place fits it only with its controls at full
  size.
- [x] 28.5 A touch zoom shows fit and expand, not the zoom steps, on any
  device while nothing hovers the media.
- [x] 28.6 ARCHITECTURE qualifies the wheel; the chrome's boxes are read
  once per measure; a local timer fixture; a shared `ClientBox`.

## 29. Twenty-second review fixes

- [x] 29.1 At most one open waits for a picture's source, voided by any
  newer activation, open or close of the viewer, or ownership change.
- [x] 29.2 A replacement kept across a retarget is shown only once a copy
  confirms its source.
- [x] 29.3 Chat lets go of the zoom of every visual it discards
  (`releaseChatVisuals`).
- [x] 29.4 One control size rule (`clamp(floor, room, ideal)`) for root
  font, insets and view height.
- [x] 29.5 Raster pixelation compares both axes.
- [x] 29.6 Browser e2e for a fallback-less picture gaining and losing its
  controls and for activation while the picked source arrives; render-queue
  wording; one touch-event builder in the mobile e2e;
  `cancelReplacementAndFit`.

## 30. Twenty-third review fixes

- [x] 30.1 A waiting picture activation belongs to its frame: releasing
  the frame cancels it, and only that frame can act on it.
- [x] 30.2 The chrome-scroll wait applies only to a lone touch; a second
  touch makes waiting touches part of a pinch.
- [x] 30.3 The slow-source e2e holds the request until after activation and
  sees the viewer wait; mermaid e2e waits for the viewer's readiness.
- [x] 30.4 ARCHITECTURE on chat's synchronous release and the touch boot of
  `standardBeforeEach`; the unwrapped-diagram comment.
- [x] 30.5 One frame skeleton, one touch-event helper for the mobile and
  iPad e2e, `viewerLifecycleGeneration`.

## 31. Twenty-fourth review fixes

- [x] 31.1 One height budget for the viewer's chrome: the safe areas, a
  shown caption's band and the toolbar's row, in whole pixels; a sweep of
  root font 16/20 × inset 0/14 × height 60/100, with and without a caption,
  holds the reachability and no-overlap invariants.
- [x] 31.2 A drag's release carries its last stretch.
- [x] 31.3 A change of the controls shown (a touch zoom) places the toolbar
  again.
- [x] 31.4 Design on retarget and the wheel; same-origin wording in
  docs/CHAT.md and chat's media viewer.
- [x] 31.5 One per-image record in the preview adapter, the SVG found once,
  `guardCallback`; the WebKit gesture path left to task 6.5 (see there).

## 32. Twenty-fifth review fixes

- [x] 32.1 A deferred press on overflowing chrome is decided on its release
  too: a sideways flick reported only by its release pans the media.
- [x] 32.2 Every change of the inline controls shown (hover and focus coming
  and going, a touch zoom) places the toolbar again, through one trigger.
- [x] 32.3 A server-side image map (`ismap`) stays plain, keeping the native
  click that sends its coordinates.
- [x] 32.4 The fine-pointer control floor is `min(2rem, 44px)`; the short-view
  sweep covers root font 16/20/24 on coarse and fine pointers, with and
  without a caption.
- [x] 32.5 HEIC/HEIF and the `.cur` icon join the raster table.
- [x] 32.6 Chat's edge handoff scrolls the transcript through its coordinated
  scroll owner (`readerScrollBy`, via the inline `scrollForReader` option),
  as reader movement.
- [x] 32.7 The mermaid delta keeps the backgrounded page; design on chat's
  synchronous release; the short-view e2e setup in one helper;
  `reconcileMountedMedia`.

## 33. Twenty-sixth review fixes

- [x] 33.1 A fluid frame holds its percentage image's side margins, so its
  margin box is the bare image's at fit and zoomed; two spaced halves still
  wrap (e2e against the unframed layout, `vspace` included).
- [x] 33.2 `ismap` excludes only an image in a link, and the preview's link
  handling leaves an `ismap` click to the browser, which appends `?x,y`.
- [x] 33.3 A picture whose pick fails opens on the failed candidate the
  browser names, and nothing when it names none.
- [x] 33.4 One fit-change path (`fitChanged`) for the viewport and the
  chrome: a zoom's level follows a fit the toolbar or caption changed.
- [x] 33.5 A responsive image's identity reads only the `<source>` elements
  before its `<img>`; docs/CHAT.md tells an image pan from the transcript
  scroll it hands on; the control floor rounds up, and the sweep covers a
  16.25px root font.
- [x] 33.6 One fake wrapping toolbar in the inline tests; the 320×60 e2e
  reuses the short-view invariants; `hasLoadedRealSource`.

## 34. Twenty-seventh review fixes

- [x] 34.1 Every key the open viewer consumes stops at the dialog: Escape
  closes the viewer and leaves the outline and Find open (e2e).
- [x] 34.2 A picture unframed because its only source stopped matching
  forgets its carried zoom.
- [x] 34.3 A deferred picture open looks for `currentSrc` each animation
  frame while it waits, keeping the round 21–26 ownership rules.
- [x] 34.4 A zoom the reader set before the first load is carried, and wins
  over a carried zoom still waiting for the copy's load.
- [x] 34.5 Overflow is any pixel past the box; a fitting caption and toolbar
  are never overflowing at whole or fractional root fonts (e2e).
- [x] 34.6 The preview passes a diagram's position (zoom/ queries no surface
  markup, boundary test); chat scrolls through an inactive owner too; the
  proposal names the small-media reset.
- [x] 34.7 Commands own ending a gesture; the viewer is placed from the
  metrics it is handed; `writeState` inlined.

## 35. Twenty-eighth review fixes

- [x] 35.1 The reader's choice on a copy (zoom, pan, Fit) is tracked apart
  from being zoomed (`readerChoseZoom`) and supersedes a carried zoom; the
  first-load decision is one table test.
- [x] 35.2 Intrinsic sizes come only from a real source (`showsRealSource`,
  the preview's placeholder signal); none known compares nothing.
- [x] 35.3 Pixelation compares the content (less border and padding).
- [x] 35.4 Docs name the commands as the viewer's gesture-ending owner; the
  mobile and iPad viewer cases use `standardBeforeEach`.
- [x] 35.5 Helper cleanups: `afterAnimationFrames`, one viewport measurement
  and tolerance, `generationAtActivation` / `checkForPickedSource`, no `send`
  alias.

## 36. Twenty-ninth review fixes

- [x] 36.1 A pending picture open is cancelled when the Preview stops being
  the surface in view (tab change, hidden page); inline zoom is untouched.
- [x] 36.2 Percentage frames are classified once (`is-fluid-percentage`),
  and CSS keys on that, so `width="30% "` fills its frame (e2e).
- [x] 36.3 One `awaitPick` for the deferred open and a viewer replacement's
  confirmation: a pick counts as soon as `currentSrc` names it.
- [x] 36.4 A box laid out around the placeholder is no shape
  (`InlineZoomState.shaped`); the table covers width-only and height-only
  authored sizes.
- [x] 36.5 Shift-accelerated inline panning is specified and tested.
- [x] 36.6 The visual viewport observer's tests live beside it in
  `src/shared/`, asserting the new metrics; the metric shape is defined once.
- [x] 36.7 Shared strip assertion (`expectPanKeepsStripShown`), a rect
  factory in the inline tests, `captureOwner`.

## 37. Thirtieth review fixes

- [x] 37.1 The open viewer owns the keyboard from a window capture listener,
  ahead of every page shortcut: Escape closes it even when the hidden
  terminal keeps fullscreen (e2e).
- [x] 37.2 `shell/front-surface.ts`: `previewIsFrontSurface()` and its
  change event, fired by one observer of the shell's stamps; the deferred
  open uses it (touch tab, fullscreen terminal, notification chat, hidden
  page).
- [x] 37.3 A level is announced only when it changes (`announceZoomChange`).
- [x] 37.4 Toolbar places are hit-tested at their edges.
- [x] 37.5 One `abandonReplacement`, tabindex remembered as it is removed,
  one drawing lookup per render (`settleDrawing`), `checkAlreadyLoaded`.

## 38. Thirty-first review fixes

- [x] 38.1 `visibleTop` finds the first uncovered row exactly (a sticky
  header's edge, else the bisected hit-test boundary), whether or not the
  toolbar fits; the 51–55 stretch and the 140px pane under a 100px header
  are tested.
- [x] 38.2 Open link returns no focus to the media it leaves
  (`afterClose(focusReturned)`).
- [x] 38.3 Only a reader action that changes the zoom is their choice
  (`byReader`); the first-load table gains no-op rows.
- [x] 38.4 Front-surface tests await the change event or flush the observer
  (`flushFrontSurfaceChanges`); the terminal viewer e2e composes
  `standardBeforeEach` with `authorizeTerminal`; design wording on clicks on
  zoomed media.
- [x] 38.5 One scroll-and-measure probe in the viewer helpers; one attachment
  view contract (`chat/attachment-view.ts`); `handleKey` returns void.

## 39. Thirty-second review fixes

- [x] 39.1 Open link leaves no focus on the outgoing media: what had focus
  before `showModal()` is made inert for the close, so the browser's own
  dialog focus return passes over it; the dialog fake models that return
  (`trackFocus`), and a Chromium and WebKit e2e samples every focusin while
  a slow target keeps the old image.
- [x] 39.2 Attachment view values write a carriage return as `&#13;`, so a
  CR or CRLF name reads back exactly.
- [x] 39.3 The front-surface watch has no test-only export: tests deliver
  its observer's records through `tests/mutation-observer-fake.ts`.
- [x] 39.4 One `PressTravel` for slop bookkeeping (tracker and viewer
  controls), one ResizeObserver fake in the visual tests, and no
  `normalizeRenderedDiagram` middle man.

## 40. Thirty-third review fixes

- [x] 40.1 Another modal dialog open over the page, or the Preview inert,
  puts the Preview behind; the watch observes `open` and `inert` too (unit
  and e2e).
- [x] 40.2 `awaitPick` ends at once on an image already complete: a picture
  whose pick failed before activation opens nothing, then or later.
- [x] 40.3 One `zoomCarriesTo` rule for inline and the viewer: a same-source
  copy now small or reshaped puts an open viewer at fit.
- [x] 40.4 Fallback toolbar places rank by exact visible area, ties by the
  sampled share.
- [x] 40.5 `terminal.e2e.ts` composes `standardBeforeEach` and
  `authorizeTerminal`.
- [x] 40.6 `whileInert`, `announceLevelChange`, `boxMeasuredFromRealSource`,
  and the compact toolbar's placement and scroll watch moved to
  `zoom/toolbar-placement.ts`.

## 41. Thirty-fourth review fixes

- [x] 41.1 `zoomCarriesTo` resets only a copy that became small; one small
  all along, unchanged, keeps the viewer's zoom (regression from 40.3).
- [x] 41.2 A confirmed replacement settles with the newest copy's size.
- [x] 41.3 A diagram's laid-out box reaches the viewer, so a copy that
  became small is shown at fit there too.
- [x] 41.4 Fallback toolbar places rank by visible square pixels (the union
  of covers subtracted once), then share, then the less squeezed controls;
  spec, design and ARCHITECTURE agree.
- [x] 41.5 One probe for clear and cover; one candidate builder in the
  preview; no `unwatchScroll` middle man.

## 42. Thirty-fifth review fixes

- [x] 42.1 The viewer's carry input comes from one measure, `ownBox()`
  (margin-free, as laid out now, a rendered real source's only), for every
  descriptor, as `carryBox`, apart from the display `fallbackSize`.
- [x] 42.2 Every load of the media an open viewer shows decides the carry
  again, whatever its kind.
- [x] 42.3 A closed viewer lets go of what had focus when it opened.
- [x] 42.4 Covers come from the page's sticky and fixed elements over a
  place, not only from the sampled hits; one ranking in the spec.
- [x] 42.5 The image file preview's caps bound its content again, as on
  main; the fluid frame adds the border (e2e against main's numbers).
- [x] 42.6 `scrollJustBelowHeader`, `ImageKind`, no `inView` wrapper.

## 43. Thirty-sixth review fixes

- [x] 43.1 A picture's pick is settled only when named or seen to load or
  fail (`pickOutcome`), never by `complete` alone (Firefox); no Playwright
  Firefox project exists here, so the case is a unit test.
- [x] 43.2 A change of the media's own box, a resize alone included, makes
  an open viewer decide its carry again (`onOwnBoxChange`).
- [x] 43.3 `ownBox()` is the content box, the same box as inline's
  small-media test (tested at 95 and 96 px with a border).
- [x] 43.4 Page chrome covers a place only when drawn (`checkVisibility`,
  else computed style).
- [x] 43.5 Proposal, design and spec: the viewer's small-media reset, its
  minimum for raster 1:1, the diagram carry's conditions.
- [x] 43.6 `onVisualViewportChange` shared with the sizer;
  `transformsEqual` / `transformsClose` in `transform.ts`;
  `setMermaidSkipViewportDeferral`.

## 44. Thirty-seventh review fixes

- [x] 44.1 Inline zoom keeps the last real shape (`InlineZoomState.realBox`
  and `intrinsic`, replacing `boxMeasuredFromRealSource`): a refit while a
  stand-in shows never overwrites it, and restore compares against it.
- [x] 44.2 A sampled cover passes the same drawn check as listed chrome
  (`chromeAt`); the hidden-chrome test's hit test now returns the
  transparent panel.
- [x] 44.3 A settled pick belongs to its selection (`settledPick` keyed by
  `pickSelection`, replacing `pickOutcome`): a new selection waits again.
- [x] 44.4 `noteOwnBox` reports any change that crosses the small-media
  limit, however slight; the half-pixel tolerance covers only jitter.
- [x] 44.5 Placement ranks any real pixel difference (1e-6 tie).
- [x] 44.6 `front-surface.ts` also watches elements added and removed, so
  an open modal taken out of the page is announced (unit test; linkedom
  reports the removal).
- [x] 44.7 Design: drawn chrome intersecting the box, sampled hits as the
  fallback.
- [x] 44.8 `toLocalPoint` in `transform.ts` for both surfaces; `kept`
  renamed `controlWidthFraction`.

## 45. Thirty-eighth review fixes

- [x] 45.1 A pick selection is the matched `<source>` element with its
  `srcset`, `sizes`, `type` and `media`, plus the `<img>`'s own
  (`PickSelection`), not the first candidate URL.
- [x] 45.2 While zoomed, a container resize that could cross the
  small-media limit refits however slight (`mayCrossSmall`).
- [x] 45.3 A hit in undrawn chrome is looked through (`elementsFromPoint`),
  also in a pane that scrolls on its own.
- [x] 45.4 `withoutRevision` removes the parameter as text, keeping every
  other byte (`a%20b` and `a+b` stay distinct).
- [x] 45.5 `settledPick` stays written whether or not the body is
  presented (its own fact; errors are not replayed on adoption); a test pins
  the cached outcome across presentation.
- [x] 45.6 The viewer's carry compares known shapes only
  (`ShownContent.shape`), never a fallback or default size.
- [x] 45.7 One diagram-viewer sync path; the front-surface observers'
  reason noted; `notifyRendered` takes its outcome explicitly
  (`diagramOutcome` removed); `tapDiagramOpen` shared by the iPad and
  mobile suites.

## 46. Thirty-ninth review fixes

- [x] 46.1 The revision refresh sets the parameter as text
  (`withRevisionParam`, replacing `withImageRevision` and
  `searchParams.set`): `a%20b` and `a+b` keep distinct identities through a
  refresh (end-to-end unit test).
- [x] 46.2 `revision-url.ts` splits query and fragment by delimiter
  position: an empty `#`, and a fragment with no query, are kept.
- [x] 46.3 A `currentSrc` names a pick only when it belongs to the current
  selection (`namedPick`, `selectionCandidates`); tests that model a
  non-matching `media` now give the viewport's answer (`withViewportMedia`).
- [x] 46.4 Listed chrome counts only where it paints above the place
  (`paintsAbove`).
- [x] 46.5 `docs/CHAT.md`: the wheel keeps its browser default (a trackpad
  pinch included); a width change resets a changed shape or now-small image.
- [x] 46.6 One `stopChild` (SIGTERM, then SIGKILL after a grace) for the
  real-CLI, server and hub fixtures; one `isChrome` predicate. Typed identity
  stays skipped (round 22).

## 47. Fortieth review fixes

- [x] 47.1 One `matchingSources` enumeration, passing over a `<source>` whose
  `srcset` offers no usable candidate, for `matchedSource` (now the element
  alone) and `selectionCandidates`, each keeping its own stopping rule.
- [x] 47.2 Covers are measured where they paint (`paintedBoxes`: absolutely
  or fixed placed descendants included, cached with the page's chrome).
- [x] 47.3 Paint order is judged over the whole meeting area (middle and
  corners), not at one point.
- [x] 47.4 A whole fit is exact within 1e-6: no clipped fraction, controls at
  exactly full size (a 0.2px squeeze now loses; a 0.4px clip already lost
  on its share, pinned by a test).
- [x] 47.5 `docs/CHAT.md`: the viewer's wheel, trackpad pinch and the
  overflowing caption or toolbar exception.

## 48. Forty-first review fixes

- [x] 48.1 The viewer's swap keeps the last known copy box and shape when
  the new copy's are unknown.
- [x] 48.2 `settledPick` keeps the `currentSrc` it settled on; after a new
  selection that value names no pick, even where the new candidates include
  it.
- [x] 48.3 Chrome paints through its outermost painting parts
  (`paintsOwnBox`): a transparent wrapper (the chat date separator) covers
  only where its pill paints.
- [x] 48.4 The wrap decision uses `WHOLE_EPSILON`.
- [x] 48.5 A drawn part with `pointer-events: none` counts as painting above.
- [x] 48.6 `docs/CHAT.md`: a trackpad pinch is Ctrl+wheel in Chromium and
  Firefox, WebKit gesture events in Safari.
- [x] 48.7 One `resolvedUrl`; one `measuredImage`; `pageChrome` with no
  parameter (`placementHosts`); `watchScroll` dropped; `scorePlacement`.

## 49. Forty-second review fixes

- [x] 49.1 An unchanged `currentSrc` counts as a new selection's pick when it
  is the only URL that selection could pick at the display's density;
  `awaitPick` is bounded by its caller (`wanted`).
- [x] 49.2 Clip edges read to the fraction (`paddingBox`).
- [x] 49.3 A page chrome change places every shown compact toolbar again,
  once a frame.
- [x] 49.4 Inline restore compares content boxes
  (`InlineZoomState.content`).
- [x] 49.5 A `pointer-events: none` part is judged by its computed stacking
  (`stacksAbove`).
- [x] 49.6 The transcript reads only zoom-consumed input (`consumeForZoom`,
  `consumedByZoom`) as no scrolling; another control's prevented key or drag
  still pauses following.
- [x] 49.7 `wheelDeltaToPixels` in `shared/wheel.ts`; the docs on following
  a picture's new copy match `awaitPick`; a hit on a wrapper's unpainted
  area is looked through (`paintsAtHit`).
- [x] 49.8 Responsive-pick logic in `preview/responsive-pick.ts` (unit tests
  in `responsive-pick.test.ts`; the viewer-integration tests stay in
  `media-zoom.test.ts`); the viewer keeps its carry shape as one `ZoomShape`;
  one `touchFixture` in `inline.test.ts`.

## 50. Forty-third review fixes

- [x] 50.1 The pick selection includes the viewport's width and the device
  pixel ratio; `awaitPick` takes the image shown as the pick after
  `PICK_SETTLE_MS` (500 ms) with nothing new named or loaded.
- [x] 50.2 A `::before` or `::after` that generates a drawn box makes its
  element paint its own box (`generatesPseudoBox`).
- [x] 50.3 The chrome observer takes every attribute, skips placement hosts,
  and re-places shown toolbars once a frame; none shown, no frame.
- [x] 50.4 ARCHITECTURE and design: the shape is the content box, the pan
  scales with the border box; the caption comment in `styles.css` matches
  the viewer's press classification.
- [x] 50.5 `contentBox` uses `withoutEdges`; `zoomStepFactor` in
  `actions.ts` for both surfaces.

## 51. Forty-fourth review fixes

- [x] 51.1 The 500 ms bound settles only a shown URL the current selection
  may pick (`selectionMayPick`); otherwise the wait, a retry's too, goes on.
- [x] 51.2 The chrome observer takes character data.
- [x] 51.3 `stacksAbove` recognises every stacking context the CSS rules
  make (`createsStackingContext`), conservative where styles are unreadable.
- [x] 51.4 A `<source>` of a type the browser rejects is passed over, by a
  cached probe of the browser's own selection (`typeSupport`).
- [x] 51.5 An element's observed load or error (`observePickOutcome`) is
  apart from its admission as the selection's settled pick
  (`admitPickOutcome`, presented or on adoption).
- [x] 51.6 Rendering keeps `<source>` `sizes`/`type` and `<img>`
  `srcset`/`sizes`, with per-candidate srcset URL checks
  (`sanitizeSrcsets`); `srcset.ts` moves to `shared/`.
- [x] 51.7 README (chat attachment thumbnails are viewer-only) and
  ARCHITECTURE (`wheelDeltaToPixels`, the 500 ms fallback).
- [x] 51.8 Candidates carry their resolved URL and descriptor; `stopChild`
  in `tests/e2e/process-fixtures.ts`; the two trailing blank lines fixed.

## 52. Forty-fifth review fixes

- [x] 52.1 Scope: round 44's sanitizer widening reverted (the user's
  "srcset: revert, keep exclusion"). Rendering again keeps only a
  `<source>`'s `srcset` and `media`. Main never URL-checked `<source>`
  `srcset`, so `sanitizeSrcsets` stays for `<source>` only, normalizing as
  the browser's URL parser does. `srcset.ts` stays in `shared/` (render/
  uses it).
- [x] 52.2 The pick selection includes the viewport's height.
- [x] 52.3 The fallback `src` joins as a `1x` candidate only per the HTML
  rules (no width descriptors, no `1x` of its own).
- [x] 52.4 `createsStackingContext` takes translate, rotate and scale; a
  z-index counts only where it applies (`zIndexApplies`).
- [x] 52.5 Chrome-triggered placement goes through the controller's gate
  (`ToolbarScrollWatch` hook `gate`).
- [x] 52.6 No standalone `<img>` is density-selected after the revert:
  documented in `bitmapSize`, nothing added.
- [x] 52.7 Design made consistent with the revert; pick inputs told apart
  from the carry identity.
- [x] 52.8 `notePickOutcome` shares the observe/admit decision;
  `aboveBelowLayout`, `besideRightLayout`, `besideLeftLayout`.

## 53. Forty-sixth review fixes

- [x] 53.1 No density prediction: `onlyPickAtDensity` removed; an unchanged
  `currentSrc` after a selection change is taken only by the 500 ms settle
  bound, where `selectionMayPick` allows it (round 42's tests now expect
  the bound).
- [x] 53.2 `visibleTop` takes the lower of the painted cover edge
  (`paintedCoverEdge`) and the hit-test edge (`hitTestEdge`).
- [x] 53.3 `paintsAboveAt` looks through chrome that paints nothing where
  hit (`paintsAtHit`).
- [x] 53.4 `toolbarShows` follows the stylesheet's condition.
- [x] 53.5 A column-capped fluid SVG preview's content already equals the
  unframed layout (744px in a 746px column at 1280×900, stretched with its
  border inside); pinned by an e2e test, no CSS change.
- [x] 53.6 ARCHITECTURE: viewport height among the pick inputs; the zoom
  steps stay while focus is inside.
- [x] 53.7 Shared setup for the two waiting-picture tests; the srcset
  URL-only export dropped; `loadChecks`. The two hidden-step CSS blocks stay
  (one sits under `@media (hover: none)`, the other applies everywhere, and
  CSS cannot share one declaration block across that without style queries
  or a JavaScript marker).

## 54. Forty-seventh review fixes

- [x] 54.1 Every selection change while a pick is awaited starts the 500 ms
  settle bound again (looked for each frame).
- [x] 54.2 The viewer rechecks its overflow whenever its actions change
  (`syncToolbar`, the one place they change) and its caption text changes.
- [x] 54.3 `will-change` naming any property that makes a stacking context
  (translate, rotate, scale, backdrop-filter and the rest) makes one.
- [x] 54.4 `previewDiagrams` counts diagram containers only, never a
  `.mermaid` node inside a drawn diagram.
- [x] 54.5 The spec states the exactness as up to floating-point rounding
  (1e-6), with boundary tests just inside and outside it.
- [x] 54.6 `SrcsetCandidate` used directly, `typeSupported`.

## 55. Forty-eighth review fixes

- [x] 55.1 Each place's first uncovered row is read across its own columns.
- [x] 55.2 A sync that leaves the open viewer's image and its pick selection
  as they are keeps the replacement wait (`samePickSelection`).
- [x] 55.3 A settle bound that passes for a selection no longer current
  starts again rather than settling.
- [x] 55.4 One stacking rule for listed and sampled covers
  (`beneathToolbar`).
- [x] 55.5 One `WHOLE_EPSILON` (1e-6) for every placement comparison; the
  spec states the tolerance once.
- [x] 55.6 A level is announced when the scale changed, with its rounded
  label even where it reads as before.
- [x] 55.7 Spec: the viewer fills the visual viewport's width and height;
  the pan scenario is pointer-neutral again.
- [x] 55.8 One stacking property list (`STACKING_PROPERTIES`); one
  `hasLinkModifier` in `shared/link-click.ts`. Typed identity stays skipped
  (round 22).

## 56. Forty-ninth review fixes

- [x] 56.1 The viewer's toolbar presses are kept per pointer; a click reads
  its own pointer's travel.
- [x] 56.2 `wheelDeltaToPixels` takes the event and reads `deltaMode` before
  `deltaY` (Firefox).
- [x] 56.3 A load or error ends a pick wait only where it settles the
  current selection.
- [x] 56.4 Chrome parts are cut to their clipping ancestors within the
  chrome (`clippedWithin`).
- [x] 56.5 A whole fit allows at most 1e-6 square px covered by chrome, an
  area, and bounds within 1e-6 px; the share ranks partial places only.
- [x] 56.6 ARCHITECTURE: observation versus admission of a pick outcome.
- [x] 56.7 `firstPaintingHit` shared by `probe` and `paintsAboveAt`; a
  `Placement` context; `mayUseImgCandidates`.

## 57. Fiftieth review fixes

- [x] 57.1 A viewer toolbar press held while two pointers were down (a
  pinch, or a pointer the tracker turned away) never activates its control.
- [x] 57.2 `resolvedUrl` strips only leading and trailing C0 controls and
  ASCII spaces, as the URL parser does; a no-break space stays.
- [x] 57.3 Chrome parts are cut by every overflow-clipping ancestor along
  their containing-block chain up to the viewport, the chrome's own
  ancestors included (`clippedWithin`, `containsFixed`).
- [x] 57.4 `namedPick` records a pick with the selection it was named under,
  so one named before it loaded is no pick of a later selection.
- [x] 57.5 The terminal's wheel handling is main's again
  (`terminal/touch-scroll.ts`); the viewer's conversion moved to
  `zoom/wheel.ts`.
- [x] 57.6 `clickedAnchor` moved to `preview/anchor-url.ts` with unit cases
  for an already-handled click and an `ismap` click; docs/CHAT.md qualifies
  which zoomed images keep Fit and Open shown.
- [x] 57.7 The `MatchingSource` type; `withinVisibleBounds`. The hidden-step
  CSS stays as declined in section 53.

## 58. Fifty-first review fixes

- [x] 58.1 A load or error is recorded only where the current selection may
  pick its URL (or it names none); a stale one settles and names nothing,
  and a stale error leaves the viewer's replacement and zoom alone.
  `namedPick` checks membership first.
- [x] 58.2 A second pointer of any type promotes every deferred touch, so a
  toolbar press is marked multi-pointer in either order.
- [x] 58.3 A border or outline paints only with a non-transparent color; a
  shadow only with a non-transparent layer.
- [x] 58.4 The `data:` SVG scenario is restated: the placeholder is never
  taken for a pick, and no surface shows a `<picture>` with a document's
  own `data:` candidate.
- [x] 58.5 The viewer's teardown is tested by collection: the pane that had
  focus is held only weakly, and the test waits for its collection (a
  forced GC each macrotask, up to 50) rather than a fixed number of turns.
  No test-only export.
- [x] 58.6 `clipToOverflow` shared by both clipping walks; one pointer
  dispatcher in the viewer tests.

## 59. Fifty-second review fixes

- [x] 59.1 The viewer keeps the pointers physically down (`pointersDown`),
  apart from the gesture tracker, and the multi-pointer toolbar rule reads
  it: a finger left down after Fit (`f`) still marks a mouse press.
- [x] 59.2 A stale load changes no zoom state: the load handler does nothing
  for an outcome the current selection could not have produced.
- [x] 59.3 The named-pick rule is stated for picks the preview observed; one
  never observed before the selection changed is left to the settle bound.
- [x] 59.4 `figure.png?` and `figure.png` already stay two URLs through
  every refresh (the revision follows the bare `?` as its own pair); pinned
  by a test, and the spec says so. The proposed `?revision=` form would
  have made the two one URL, so it was not taken.
- [x] 59.5 A parameter's name is decoded as a query parser decodes a name,
  never reparsed: `?revision` is another parameter.
- [x] 59.6 `paintedCoverEdge` reads the painted boxes' bottom edges with no
  probe offset: a quarter-pixel strip counts.
- [x] 59.7 The renderer passes the drawing it settled with its notification;
  one `scaledSize` helper in the viewer; `stillWanted`.
- [x] 59.8 `responsive-pick.test.ts` restores the `matchMedia` its pages
  write through to the global object.

## 60. Fifty-third review fixes

- [x] 60.1 Spec and design: a pick the preview never observed before the
  selection changed is taken as soon as it is named; only one it observed
  under an earlier selection is turned away. Pinned by a test; no code
  change.
- [x] 60.2 The page's chrome is kept current from mutation records (added
  and changed subtrees, the chrome around a change); a style sheet change
  rescans. A work-counter test: 20 streamed updates, no page-wide scan.
- [x] 60.3 Inline zoom takes the admission test (`loadBelongs`, from
  `outcomeBelongs`) and changes nothing for a stale load.
- [x] 60.4 Chrome covers only the strips it paints (`ownPaint`,
  `paintedRegions`): border edges, outline and outer shadow rings; a hit on
  a part's own box counts only within them.
- [x] 60.5 A touch pointer stays in `pointersDown` across pointercancel,
  until a touchend or touchcancel leaves no touch.
- [x] 60.6 docs/CHAT.md: the whole-fit order of places, and separately the
  most-visible-pixels fallback, which can choose the overlay.
- [x] 60.7 `styleValue` for computed-style lookups; `RenderedDiagram`, one
  discriminated result through the listener seam.

## 61. Fifty-fourth review fixes

- [x] 61.1 The chrome cache is its own unit (`PageChrome`,
  `zoom/page-chrome.ts`): while no toolbar shows it notes nothing and only
  marks itself stale, so idle mutations hold no node.
- [x] 61.2 An attribute change, like a style sheet change, marks the cache
  stale for a full scan; text and element changes stay incremental (the
  streaming test still sees no page-wide scan).
- [x] 61.3 A strip-only part's children are looked through for parts of
  their own; a hit on a strip-only part counts only within its strips.
- [x] 61.4 Each outer shadow paints its box moved by its offset and grown by
  blur and spread, less the box.
- [x] 61.5 For an image not in a `<picture>`, a load or error belongs only to
  its current source or the loader's placeholder.
- [x] 61.6 One compact-image fixture in the inline tests. Typed identity
  stays as decided in round 22.

## 62. Fifty-fifth review fixes

- [x] 62.1 The hit test judges paint order only at points inside a part's
  own box; a strip painted outside it (a shadow, an outline) is decided by
  stacking alone.
- [x] 62.2 One stacking-filtered list per cover (`paintedAboveWithin`), for
  listed and sampled covers and for the hit test's edge alike.
- [x] 62.3 A style sheet inside an added or removed subtree marks the chrome
  cache stale; a `<link>` counts only with `rel=stylesheet`.
- [x] 62.4 A window or visual viewport resize marks the chrome cache stale
  while a toolbar shows.
- [x] 62.5 A keyboard click acts first and touches no pointer press.
- [x] 62.6 Chat keeps an authored `<picture>` only as an inert wrapper: its
  one image is the captured visual inside a button, never the picture's own
  `<img>`, so no `<source>` loads. Spec and design say so; a chat test pins
  it; no code change.
- [x] 62.7 design.md: stacking is checked first; the contradictory sentence
  is gone.
- [x] 62.8 `chromeParts` and `regionsOf` shared; `paintingParts` reads
  `positionOf` itself; no `pageChrome` wrapper; a named
  `DOCUMENT_POSITION_FOLLOWING`.

## 63. Bounded compact-toolbar placement and round-56 fixes

- [x] 63.1 Page chrome is the rendered sticky and fixed elements' border
  boxes, cut to the visible area, with the browser's hit test at the sample
  points as a second check; no paint, shadow, outline, pseudo-element or
  stacking is read. The known limits are stated in the spec and design.
- [x] 63.2 A place fits whole inside the visible area meeting no chrome box
  and no covered sample; otherwise the places rank by visible area less the
  chrome boxes, then share, then control width.
- [x] 63.3 The chrome list is read with one pass per placement; while a
  toolbar shows, scrolls, resizes and any mutation re-place it once a frame,
  and a changing page is read at most every 250 ms, with one more placement
  after the last change. While none shows, nothing is observed.
- [x] 63.4 Removed: the paint-region, stacking, look-through and
  containing-block machinery, the painted cover edge, and the incremental
  cache (`zoom/page-chrome.ts` and its test); their unit tests are replaced
  by tests of the bounded rule, the rate limit and the idle observer.
- [x] 63.5 A ready chat image inside a disclosure's `<summary>` stays plain.
- [x] 63.6 Spec: the two exceptions to focus returning to the opener (Open
  link, a file switch). ARCHITECTURE: the no-ring rule is about the close
  control focused on opening.
- [x] 63.7 `tests/collected.ts` (the collection wait); `SHORT_VIEWS` shared
  by the short-view e2e matrices; `bestKnownSource`.

## 64. Fifty-seventh review fixes

- [x] 64.1 A document or visual-viewport scroll marks the chrome list stale
  too, within the 250 ms rate limit.
- [x] 64.2 A toolbar is watched exactly while it shows (`syncWatch` on
  hover, focus, zoom, fit and size changes); leaving lets it go at once.
- [x] 64.3 A place at the top of the part in view is tried with the 4px gap
  and then on the exact edge.
- [x] 64.4 One frame queue per toolbar: a change of the page and a scroll
  in one frame place it once.
- [x] 64.5 Only the placement's and the zoom's own writes are ignored
  (`ownWrite`); an authored change inside the frame is the page's.
- [x] 64.6 The trailing-rescan test drives its timer by hand.
- [x] 64.7 `Placement` holds only the host and the chrome boxes.
- [x] 64.8 A plain chat image inside a `<summary>` shares the framed image's
  width cap (`chat-visual-plain`).

## 65. Fifty-eighth review fixes

- [x] 65.1 Any rendered `aria-modal` element, like a modal `<dialog>`, takes
  the Preview out of front (the terminal's close confirmation); its
  `hidden`, `aria-modal`, class and style are watched.
- [x] 65.2 The chrome list is kept only while a watch exists; a hidden
  toolbar's placement reads no chrome; the watch is synced before each
  placement.
- [x] 65.3 Only the attributes the placement and the zoom set on a host
  (`OWN_HOST_ATTRIBUTES`) are ignored; another component's `data-*` state
  counts.
- [x] 65.4 A toolbar shows only while its frame is rendered; a tab switch's
  own attribute change lets the watch go. (zoom/ imports nothing from
  shell/, so it hears the switch through the page observer rather than the
  front-surface event.)
- [x] 65.5 A chat visual is reused only in the same mode, plain or framed.
- [x] 65.6 `settledImage` gives both settlement paths their fields.

## 66. Fifty-ninth review fixes

- [x] 66.1 `front-surface.ts` refcounts document subscribers and disconnects
  its MutationObservers and `visibilitychange` listener when the last
  subscriber leaves.
- [x] 66.2 Hidden inline toolbar placement (`shown: false`, now an explicit
  parameter) skips both chrome scanning and `elementFromPoint` hit-tests.
- [x] 66.3 `toolbarShows()` checks `this.active`, so losing ownership drops
  the page watch immediately on `fit()`.
- [x] 66.4 `watchSize()` avoids queuing a redundant next-frame placement when
  `measure()` places synchronously at fit, and `syncToolbarPlacement()`
  enforces `syncWatch()` before `placeToolbar()`.
- [x] 66.5 Ready-image fallback markup is shared in `src/chat/markdown.ts`,
  with an E2E test in `tests/e2e/chat-visuals.e2e.ts` for a wide captured
  image inside `<details><summary>`, and `docs/CHAT.md`, `ARCHITECTURE.md`,
  `design.md`, and `spec.md` synced.

## 67. Sixtieth review fix

- [x] 67.1 `watchSize()` re-syncs the page watch (`this.syncWatch()`) when
  zoomed so a compact toolbar resumes scroll and chrome tracking after a tab
  round trip at the same width.

## 68. Maintainer review fixes

- [x] 68.1 Split `attachPreviewMediaZoom` into a read pass (`imageCandidate`
  with memoized `findLayoutContainer` and percentage-width margins) and a
  write pass (`wrapImage` → `wireImage`), deferred non-percentage `syncFluid`
  layout reads when `ResizeObserver` is available, and shared one
  per-document `ResizeObserver` with a read-then-write pass so re-rendering a
  150-image cached gallery runs ~3 layouts instead of ~153.

## Workflow follow-up

- At PR time, assemble screenshots by running the relevant suites with
  `UATU_E2E_SCREENSHOTS_DIR=openspec/changes/add-media-zoom/screenshots`.
- Reference #670 as the issue this resolves, and mention #187 only as
  related, since it was already closed by PR #229.
- At archive, update the Purpose line of
  `openspec/specs/mermaid-rendering/spec.md` so it no longer describes the
  fullscreen viewer as Mermaid-owned.
