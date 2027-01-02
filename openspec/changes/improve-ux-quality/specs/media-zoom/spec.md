## MODIFIED Requirements

### Requirement: Zoomable media is keyboard operable
Each zoomable media SHALL be reachable by keyboard as one named interactive element, and Enter or Space on it SHALL open the fullscreen viewer. Its zoom out, zoom in and fit controls SHALL be separate tab stops, never nested in another interactive element; expand SHALL be none. A rendered Mermaid diagram SHALL keep the accessible name "Open diagram in fullscreen viewer". Arrow keys on media zoomed inline SHALL pan it, further with Shift, and not scroll the page.

#### Scenario: A rendered diagram is focusable and opens with Enter or Space
- **WHEN** a user tabs through the preview to a rendered Mermaid diagram
- **THEN** the diagram receives focus as a single interactive element announced as a button named "Open diagram in fullscreen viewer"
- **AND** pressing Enter or Space opens the fullscreen viewer

#### Scenario: An image inside its link is no tab stop of its own
- **WHEN** a document image the author gave a `tabindex` is the only content of a link or a `<picture>`, or the author gave the link or the `<picture>` one
- **THEN** Tab reaches the link or the `<picture>` once, in its place in the document, and not the image inside it
- **AND** the next Tab reaches its zoom controls

#### Scenario: Inline controls are reachable by keyboard
- **WHEN** keyboard focus is on zoomable inline media and the user presses Tab
- **THEN** focus moves through zoom out, zoom in and fit, and past expand
- **AND** no control is nested inside another button or link

#### Scenario: A diagram is one button to a screen reader
- **WHEN** a rendered diagram is at fit
- **THEN** the accessibility tree holds one button that opens it, the diagram's own
- **WHEN** it is zoomed, so that activating the diagram no longer opens the viewer
- **THEN** its expand control is there too

#### Scenario: Arrow keys pan zoomed inline media
- **WHEN** keyboard focus is on inline media zoomed past fit and the user presses an arrow key
- **THEN** the media pans to show more of it in that direction
- **AND** with Shift it pans further, by the viewer's larger step
- **AND** the page does not scroll
- **AND** at fit the same key scrolls the page as usual

#### Scenario: A linked image without a name still has one
- **WHEN** a document contains a link whose only content is an image with empty alt text, and neither has any other name
- **THEN** the link is announced with a name saying that it opens the image in the fullscreen viewer
- **AND** a name the author gave the link or the image is kept unchanged

### Requirement: Touch inline zoom uses pinch and one-finger pan
On touch, a two-finger pinch on zoomable inline media SHALL zoom that media, anchored on the midpoint between the fingers, and MUST NOT zoom the page. At fit, a one-finger drag on the media SHALL scroll the page. Once the media is zoomed past fit, a one-finger drag SHALL pan the media, and the fit and expand controls SHALL be shown. A drag that reaches the media's top or bottom edge SHALL scroll the page with the rest of its movement.

#### Scenario: Pinching media zooms the media, not the page
- **WHEN** the user pinches outward with two fingers on an inline image
- **THEN** the image zooms within its box
- **AND** the page's own zoom level and layout are unchanged

#### Scenario: One finger scrolls the page at fit
- **WHEN** inline media is at fit and the user drags one finger vertically across it
- **THEN** the page scrolls
- **AND** the media's zoom and pan are unchanged

#### Scenario: One finger pans zoomed media
- **WHEN** inline media is zoomed past fit and the user drags one finger across it, within the media's edges
- **THEN** the media pans within its box
- **AND** the page does not scroll

#### Scenario: A pan past the media's edge scrolls the page
- **WHEN** inline media is zoomed past fit and the user drags one finger up further than the media extends below its box
- **THEN** the media stops with its bottom edge aligned to the box
- **AND** the page scrolls by the rest of the finger's movement

#### Scenario: A finger left after a pinch back to fit scrolls the page
- **WHEN** the user pinches inline media back to fit, also in a pinch that began on media already zoomed, and lifts one finger
- **THEN** a drag of the finger that stays scrolls the page by its movement until it lifts
- **AND** the media stays at fit

#### Scenario: Zoomed media shows fit and expand controls
- **WHEN** inline media on touch is zoomed past fit
- **THEN** fit and expand controls are shown on it
- **AND** activating fit returns the media to fit and hides them, except the expand control of a diagram

#### Scenario: A pinch on a touchscreen laptop shows fit and expand
- **WHEN** on a device whose primary pointer hovers, the user pinches inline media past fit with two fingers and nothing hovers it
- **THEN** its fit and expand controls are shown, and not zoom in or zoom out, as on a touch screen
- **AND** its toolbar is placed for the controls shown, from that first pinch
- **AND** whenever the controls shown change, as hover or focus brings the zoom steps back and takes them away again, the toolbar is placed again for the controls then shown

### Requirement: Inline controls never hide narrow media
Zoomable media narrower than 200 CSS pixels SHALL show its inline toolbar outside its box, at fit and zoomed: above it, else below it, else beside it at the top of its visible part, whichever is in view. That toolbar SHALL stay within the visible area and MUST NOT cover the media, unless no such place is in view; it then SHALL sit over the top of the visible part. A wider diagram in the Preview SHALL show it on its top edge, clear of the drawing; other wider media, over its top-right corner.

#### Scenario: A narrow diagram shows its toolbar above it
- **WHEN** the pointer hovers a rendered Mermaid diagram 134 CSS pixels wide, at fit or zoomed
- **THEN** its zoom in, zoom out, fit and expand controls are shown just above the diagram
- **AND** no control covers any part of the diagram

#### Scenario: A wide diagram's nodes stay visible
- **WHEN** a Preview diagram at least 200 CSS pixels wide is hovered or takes the keyboard focus at fit
- **THEN** its controls stand at the right end of its top edge and cover none of its nodes

#### Scenario: The text around a diagram stays readable
- **WHEN** a Preview diagram shows its controls, above or below it, in one view or in Both
- **THEN** they stand in the room around the diagram and cover none of the paragraphs before and after it

#### Scenario: Narrow media at the right edge keeps its toolbar in view
- **WHEN** narrow media sits at the right edge of the visible area and its toolbar, such as with 44px controls, is wider than the media
- **THEN** the toolbar moves left so that every control is inside the visible area
- **AND** no control covers any part of the media

#### Scenario: Narrow media in a pane narrower than its toolbar wraps the toolbar
- **WHEN** narrow media sits in a visible area narrower than its toolbar in one row, such as a 150 CSS pixel pane holding a 120 CSS pixel image with 44px controls
- **THEN** the toolbar is shown in rows no wider than that area
- **AND** every control is inside the visible area

#### Scenario: A view that gets shorter moves a shown toolbar below
- **WHEN** zoomed narrow media shows its toolbar above it and the window gets shorter, so the space above leaves the view
- **THEN** the toolbar moves just below the media, inside the visible area

#### Scenario: A sticky header over one pixel of a place rules it out
- **WHEN** a sticky header covers only the top pixel of the place above narrow media
- **THEN** the toolbar goes below it: a place counts only where the toolbar's whole box, to its edges, is clear

#### Scenario: Narrow media near the top of a box that clips shows its toolbar below
- **WHEN** narrow media sits just below the top edge of an element that clips its overflow, such as an AsciiDoc admonition, and the pointer hovers it
- **THEN** its toolbar is shown just below the media, where the element does not cut it off

#### Scenario: A scroll that hides the space above moves the toolbar below
- **WHEN** narrow media's toolbar is shown above it and the page scrolls, such as by a touch pan handing off to the page, or a pinch-zoomed page is panned, until that space is under the sticky header or out of the visible area while the media is still in view
- **THEN** the toolbar moves just below the media, inside the visible area

#### Scenario: Media that becomes narrow while focused keeps its toolbar in view
- **WHEN** media is focused at fit and its box narrows below 200 CSS pixels, so its toolbar moves outside it, and the page then scrolls
- **THEN** the toolbar is placed again as the page scrolls, as for media that was narrow when it was focused

#### Scenario: Narrow media taller than the view shows its toolbar beside it
- **WHEN** narrow media runs past both the top and the bottom of the visible area and the pointer hovers its middle
- **THEN** its toolbar is shown beside the media at the top of the visible area, inside it
- **AND** no control covers the media
- **AND** under a sticky header that top is the header's own edge, found exactly, so a stretch only just tall enough for the toolbar is found; where no stretch is tall enough, the toolbar starts there and shows what it can, never under the header
- **AND** a 4px gap below that top is kept only where the toolbar still fits whole with it: where only the exact edge fits (more chrome exactly one toolbar height below), the toolbar sits on the edge
- **AND** where no place shows the whole toolbar, it goes where most of it shows, ranked as in "Where no place fits the toolbar whole, it goes where most of it shows"

#### Scenario: In a short pane, the toolbar goes where it fits whole
- **WHEN** narrow media runs past both edges of a short visible area, and one side has room for its toolbar's rows in width but not in height while the other fits them in both
- **THEN** the toolbar sits beside the media on the side where it fits whole, its controls at their full size
- **AND** a side that takes the toolbar only by squeezing its controls narrower, however slightly, does not count as fitting it; nor does a place that clips any of the toolbar, by even a fraction of a pixel
- **AND** every comparison the placement makes (a clip, a squeeze, the wrap decision, a ranking of square pixels, of shares or of control widths) is exact up to one floating-point tolerance, 1e-6 CSS px or of a share: a difference within it is rounding, never a clip, a squeeze or a win, and a tie is a difference within it
- **AND** a whole fit is judged on the box itself, never on a share: its bounds within 1e-6 CSS px, and no more than 1e-6 square CSS px of it covered (a 0.001 square px speck on the toolbar rules the place out)

#### Scenario: Where no place fits the toolbar whole, it goes where most of it shows
- **WHEN** narrow media's toolbar fits whole in none of its places (above, below, beside on either side, over the top of the part in view), such as under a sticky header in a view shorter than the toolbar
- **THEN** it goes to the place showing the most of it in square pixels: its box within the visible area, less the union of the page chrome boxes over it (see "Page chrome is the sticky and fixed elements' boxes"), the samples also counting a cover the chrome list does not hold
- **AND** any difference in square pixels beyond the tolerance ranks, however small; only a tie goes to the place showing the larger share of the toolbar, then to the one whose rows squeeze its controls less
- **AND** the first uncovered row the toolbar starts from beside the media, or over the top of its part in view, lies below every chrome box that meets that place's own columns (each side, and the place over the top, its own) and below what the hit test finds covered there

#### Scenario: Page chrome is the sticky and fixed elements' boxes
- **WHEN** the placement judges whether page chrome covers a place
- **THEN** page chrome is every element whose computed position is sticky or fixed and that is rendered (not `display: none`, not hidden, opacity above 0), other than one around or inside the media, and each covers its border box, cut to the visible area; one hidden or fully transparent covers nothing
- **AND** nothing else of it is read: what it paints there (a transparent sticky wrapper covers its whole box) and paint order (chrome painted beneath the page's content still covers, which errs toward moving the toolbar)
- **AND** the browser's hit test at the sample points is a second check: a sample inside a rendered sticky or fixed element that does not hold the media, outside the window, or outside the media's own scroller (a header beside a pane that scrolls on its own) counts as covered; a sample on the media, its frame or its toolbar, or on the page's own content, is clear
- **AND** a place fits whole only inside the visible area (to 1e-6 CSS px) and meeting no chrome box (no more than 1e-6 square CSS px) and no covered sample
- **AND** these are known limits, not faults: chrome whose paint reaches beyond its box (a shadow, an outline, a pseudo-element, content overflowing it) covers only its box; a restyle with no change to the page's elements (a rule inserted into a style sheet, a sheet loading late) is seen at the next scroll, resize or change of the page; and paint order is not read

#### Scenario: Page chrome is found again while a toolbar shows
- **WHEN** a compact toolbar shows and the page scrolls, resizes or changes in any way (an element added or removed, an attribute, text), such as chrome appearing over the toolbar with nothing scrolling
- **THEN** the toolbar is placed again on the next frame, once however many changes land in it and whether a scroll lands in the same frame, and only while the surface owns the media and the stylesheet shows the toolbar
- **AND** the toolbar is watched exactly while it shows: from the moment it shows, and let go the moment it stops (the pointer or focus leaving, back to fit, the media turned small, or its surface hidden by a tab switch, a toolbar that is not rendered showing nothing), not at the next change; media that shows no toolbar (a small badge) is never watched
- **AND** the list of the page's chrome is kept only while a toolbar is watched; a toolbar placed while hidden (so that, laid out, it never widens the page) neither reads page chrome nor hit-tests the page, and nothing the page lets go is held by a placement
- **AND** the page's chrome is read with one pass over the page when stale after a change, a resize or a scroll (reused while unchanged; a restyle no change of the page reports is seen at the next scroll), and a page that keeps changing, such as a reply streaming into the chat, is read at most every 250 ms, the last list standing in between, and once more when the interval is up, so its last change is not missed
- **AND** changes to the media's own frame's `class`, `style`, `data-zoom-state`, and `data-zoom-pending` attributes, and anything inside its toolbar, are not treated as changes of the page; any other change of the frame or inside it, such as another component's `data-*` state on the frame or an image attribute a `:has` rule makes another element fixed by, is one
- **AND** while no toolbar shows, the page is not observed at all, and nothing the page lets go is held

#### Scenario: Beside tall media, a toolbar wraps to fit one side
- **WHEN** narrow media runs past both edges of the visible area and neither side has room for its toolbar in one row, but one side has room for it in rows
- **THEN** the toolbar sits beside the media on that side in rows as wide as the room there, rather than over the media
- **AND** a side too narrow for one row by any amount, even a fraction of a pixel, wraps it, by the same exact rule that decides a whole fit

#### Scenario: Narrow media at the top of the view shows its toolbar below it
- **WHEN** narrow media sits just below the top of the visible area, such as under the preview's sticky header, and the pointer hovers it
- **THEN** its toolbar is shown just below the media, inside the visible area

### Requirement: Zoom controls show their limits and the level
Zoom in and zoom out SHALL be marked unavailable, while staying focusable, at the maximum and the minimum zoom; inline, zoom out is unavailable at fit. The viewer toolbar SHALL show the zoom level as a percentage of fit, where 100% is the media fitted. A level that a control, a key or a new viewer size changes SHALL be announced in a polite status region; one left as it was, and a pinch, a wheel or a drag, MUST NOT announce.

#### Scenario: A control that leaves the level as it was says nothing
- **WHEN** the user activates Fit at fit, zoom in at the maximum, or inline zoom out at fit
- **THEN** nothing is announced; a control that does change the level announces it

#### Scenario: The viewer shows the level relative to fit
- **WHEN** the viewer opens at fit and the user activates zoom in once
- **THEN** the toolbar shows 100% and then 125%
- **AND** "Zoom 125%" is announced politely

#### Scenario: The level follows a fit the chrome changes
- **WHEN** zoomed media is shown in the viewer and the toolbar or the caption changes size without the viewport changing, such as the toolbar wrapping into another row
- **THEN** the zoom keeps its scale within the pan bound, and the level shown is relative to the new fit

#### Scenario: Controls at a limit are unavailable but focusable
- **WHEN** inline media is at fit, or zoomed media reaches the maximum scale
- **THEN** zoom out, or zoom in, is announced as unavailable and keeps keyboard focus when it has it

#### Scenario: A gesture announces nothing
- **WHEN** the user pinches or scrolls the wheel in the viewer
- **THEN** the level shown follows the zoom
- **AND** no level is announced

#### Scenario: A device folds while the reader is zoomed in
- **WHEN** the reader zooms in the viewer to 125% and folds or rotates the device, and the toolbar then shows 183%
- **THEN** "Zoom 183%" is announced once, after the size has settled
- **AND** a new size that leaves the level as it was announces nothing

## ADDED Requirements

### Requirement: The open viewer follows its viewport
When the visible viewport changes size while the viewer is open, as by a rotation, a fold or a window resize, the media SHALL be laid out again inside the new bounds without being reopened. Media at fit SHALL be at the new fit. Zoomed media SHALL keep its scale and the point at its centre, within the new pan bounds; a scale the new viewport puts below fit SHALL become fit.

#### Scenario: A phone unfolds
- **WHEN** a diagram is at fit in the viewer and the device unfolds, folds or rotates
- **THEN** it is as large as the new viewport allows, centred, and its controls are inside the viewport

#### Scenario: A reader is zoomed in
- **WHEN** the reader is zoomed in on part of an image and rotates the device
- **THEN** the image keeps its scale and that part stays in the middle

### Requirement: A covered Preview shows no media control
While Chat, a touch tab, the terminal or another surface covers the Preview, no control of its media SHALL be visible over that surface or take a click, tap or focus there, whatever showed it before: its size, hover, focus or a zoom. With the Preview back the controls SHALL be as they were.

#### Scenario: Chat over a diagram in a small window
- **WHEN** a diagram whose expand control shows is in view in a 720 × 450 desktop window and the reader opens Chat
- **THEN** nothing of the Preview shows over Chat or takes a click meant for it, such as on Send
- **WHEN** Chat is closed
- **THEN** the expand control shows again

### Requirement: A diagram too small to read shows the way into the viewer
A Preview diagram that its column shrinks below 70% of its own size SHALL show its expand control without being hovered or focused first. Hover and focus SHALL add the other controls, where the diagram is large enough to zoom in place, and leave expand where it is.

#### Scenario: A wide diagram beside Chat
- **WHEN** a wide Mermaid diagram is drawn at half its size in a 1440 px window with Chat open
- **THEN** its expand control shows at the right end of its top edge, and opens the diagram in the viewer
- **WHEN** a diagram is drawn at its own size
- **THEN** its controls show on hover and focus only

### Requirement: Touch shows the way into the viewer on a diagram
On a device without hover, a rendered Preview diagram at fit SHALL show its expand control without being touched first, as a target of at least 44 × 44 points beside or over the diagram's edge.

#### Scenario: A wide diagram on a phone
- **WHEN** a document with a wide Mermaid diagram is shown on a phone
- **THEN** the diagram's expand control is visible
- **WHEN** the reader taps it
- **THEN** the fullscreen viewer opens with that diagram
