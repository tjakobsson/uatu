# Spec Delta

## Purpose

Lets readers inspect fine detail in images, SVGs and diagrams on desktop and
touch, by zooming and panning media inline within its own box or in one
shared fullscreen viewer, consistently across file previews, rendered
documents and chat.

## ADDED Requirements

### Requirement: Supported media is zoomable on every surface
Uatu SHALL offer zoom and pan for raster and SVG file previews, images in rendered Markdown and AsciiDoc, rendered Mermaid diagrams, chat assistant visuals and chat attachment images: the shared viewer and, subject to the small-media rule, inline zoom; attachment thumbnails offer only the viewer. An image sharing its link with other content or inside a `<summary>`, a Mermaid syntax-error drawing, and video, audio, PDF and terminal content MUST NOT gain zoom controls.

#### Scenario: Each surface offers zoom
- **WHEN** a raster image file, an SVG file, a document with an embedded image, a document with a Mermaid diagram, or an assistant reply with a visual is shown, the media rendered at least 96 CSS pixels on both sides and, if it is linked, the only content of its link
- **THEN** that media offers inline zoom and can be opened in the fullscreen viewer

#### Scenario: An attached image opens the viewer
- **WHEN** a message with an attached image is shown
- **THEN** its thumbnail can be opened in the fullscreen viewer
- **AND** it offers no inline zoom

#### Scenario: Out-of-scope media is unchanged
- **WHEN** a video, audio file or PDF is previewed, or the terminal is shown
- **THEN** no zoom control or zoom gesture is added to it
- **AND** the terminal's wheel scrolling behaves exactly as before

#### Scenario: A Mermaid syntax error offers no zoom
- **WHEN** a Mermaid block fails to parse and Mermaid draws its error message in its place
- **THEN** that drawing gets no inline zoom controls, no zoom cursor and no control that opens the viewer

#### Scenario: A valid diagram with author classes named like Mermaid's error marks zooms
- **WHEN** a valid flowchart gives a node the class `error-text` or `error-icon` through `classDef`
- **THEN** it is a diagram like any other, with inline zoom and the viewer

### Requirement: Small media opens the viewer without inline zoom
Media rendered smaller than 96 CSS pixels in width or height, such as badges, icons and thumbnails, SHALL NOT offer inline zoom. Activating it SHALL open the fullscreen viewer.

#### Scenario: A badge opens the viewer
- **WHEN** a document image renders at 80×20 CSS pixels and the user hovers or focuses it
- **THEN** no inline zoom toolbar appears
- **AND** clicking or tapping it opens the fullscreen viewer at fit

#### Scenario: A chat attachment thumbnail opens the viewer
- **WHEN** an attachment thumbnail renders below 96 CSS pixels and the user activates it
- **THEN** the fullscreen viewer opens showing the attachment at fit

### Requirement: Chat attachment thumbnails open the viewer without inline zoom
A chat attachment thumbnail, in a sent message, the queue or the composer, is a preview of a larger image, so it SHALL NOT offer inline zoom at any rendered size, including 96 CSS pixels or more on both sides. Wheel, trackpad pinch and touch pinch input on it MUST NOT zoom it inline. Activating it by click, tap, Enter or Space SHALL open the fullscreen viewer showing the full image at fit.

#### Scenario: A large thumbnail opens the viewer
- **WHEN** an attachment thumbnail renders at 96 CSS pixels or more on both sides and the user hovers it, scrolls the wheel or pinches on it
- **THEN** no inline zoom toolbar appears and the thumbnail is not zoomed inline
- **AND** clicking, tapping or pressing Enter on it opens the fullscreen viewer showing the full image at fit

### Requirement: Inline zoom stays within the media's box
Inline zoom SHALL scale and pan the media inside the box it occupies at fit, clipping anything outside that box. Zooming or panning inline MUST NOT change the size or position of the box or of any surrounding content. Inline zoom SHALL range from fit up to the viewer's maximum scale, and panning SHALL keep the zoomed media covering its box.

#### Scenario: Zooming inline causes no layout shift
- **WHEN** the user zooms a document image inline from fit to 3×
- **THEN** the image's box keeps its size and position
- **AND** the text above and below the image does not move
- **AND** the zoomed image is clipped to its box

#### Scenario: A capped image file preview draws as large as without inline zoom
- **WHEN** an image file preview capped by the view's height or the column's width, with its 1px border, is shown at fit
- **THEN** its content is as large as before inline zoom existed: the caps bound its content, its border outside them

#### Scenario: Inline zoom cannot shrink below fit
- **WHEN** inline media is at fit and the user activates zoom out
- **THEN** the media stays at fit

#### Scenario: Inline panning stops at the media's edges
- **WHEN** the user drags zoomed inline media past one of its edges
- **THEN** the media stops with that edge aligned to the box
- **AND** no empty area appears inside the box

#### Scenario: A percentage-width image with margins zooms in its own box
- **WHEN** a document image with `width="50%"` and space around it (`hspace`) is zoomed inline
- **THEN** it keeps its aspect ratio
- **AND** the text around it does not move

#### Scenario: Percentage-width images keep the room their margins take
- **WHEN** a document has two adjacent images, each `width="50%"` with `hspace` and `vspace`, too wide together for one line
- **THEN** framed they wrap onto two lines as they do unframed, each in its unframed box, at fit and while one is zoomed
- **AND** a percentage written with a space after it (`width="30% "`) is read as HTML reads it, and the image fills its frame as any other percentage image does

#### Scenario: An image's margins stay outside its box
- **WHEN** a document image with space around it (`hspace`) is zoomed inline and panned to one of its edges
- **THEN** the zoomed image covers the box the image itself had at fit, with no blank strip where its margin was
- **AND** the image's margins and the text around it do not move

### Requirement: Inline zoom survives a change in width
When the surface around zoomed inline media changes width for the same file and layout, such as a sidebar drag, a rotation or a window resize, or the view's height changes for an image file preview, whose fit it caps, the media SHALL be laid out at fit for the new width and keep its zoom level relative to fit, with the same media point centred. Media whose shape changed, or that is now small media, SHALL return to fit.

#### Scenario: A hidden preview keeps the zoom
- **WHEN** zoomed inline media's surface is hidden, such as the touch preview behind the Files tab, possibly re-rendered by an edit meanwhile, and shown again at the same width
- **THEN** the media is shown with the zoom it had

#### Scenario: A shorter window keeps an image file's zoom relative to fit
- **WHEN** an image file preview, fitted within its height cap, is zoomed inline and the window gets shorter without getting narrower
- **THEN** the image is laid out at fit for the new cap and keeps its zoom level relative to fit

#### Scenario: A narrower preview keeps the zoom
- **WHEN** a document image zoomed inline to 2× is shown and the user drags the sidebar wider, so the image's box at fit narrows
- **THEN** the image keeps its new box at fit and is still shown at 2× of it
- **AND** the media point at the centre of its box is the one that was there before

### Requirement: Desktop inline zoom uses an overlay toolbar and drag
On desktop, zoomable inline media SHALL show an overlay toolbar with zoom in, zoom out, fit and expand controls while the pointer hovers the media or keyboard focus is within it. Once the media is zoomed past fit, dragging it SHALL pan it. The expand control SHALL open the fullscreen viewer.

#### Scenario: The toolbar appears on hover and focus
- **WHEN** the pointer hovers a zoomable inline image, or keyboard focus moves onto it or its toolbar
- **THEN** the zoom in, zoom out, fit and expand controls are visible
- **AND** each control has an accessible name

#### Scenario: Toolbar zoom and drag pan the media
- **WHEN** the user activates zoom in twice on an inline diagram and then drags the diagram
- **THEN** the diagram is shown larger within its box and moves with the pointer
- **AND** activating fit returns it to fit

#### Scenario: Expand opens the viewer
- **WHEN** the user activates expand on inline media
- **THEN** the fullscreen viewer opens with that media at fit

### Requirement: Inline controls never hide narrow media
Zoomable media narrower than 200 CSS pixels SHALL show its inline toolbar outside its box, above it or, where the space above is out of view, below it, or, where neither is in view, beside it at the top of its visible part, at fit and zoomed. That toolbar SHALL stay within the visible area and MUST NOT cover the media, unless no place beside it is in view either; it then SHALL sit over the top of the visible part. Wider media SHALL show the toolbar over its top-right corner.

#### Scenario: A narrow diagram shows its toolbar above it
- **WHEN** the pointer hovers a rendered Mermaid diagram 134 CSS pixels wide, at fit or zoomed
- **THEN** its zoom in, zoom out, fit and expand controls are shown just above the diagram
- **AND** no control covers any part of the diagram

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
- **AND** where no place shows the whole toolbar, it goes where most of it shows, ranked as in "Where no place fits the toolbar whole, it goes where most of it shows"

#### Scenario: In a short pane, the toolbar goes where it fits whole
- **WHEN** narrow media runs past both edges of a short visible area, and one side has room for its toolbar's rows in width but not in height while the other fits them in both
- **THEN** the toolbar sits beside the media on the side where it fits whole, its controls at their full size
- **AND** a side that takes the toolbar only by squeezing its controls narrower, however slightly, does not count as fitting it; nor does a place that clips any of the toolbar, by even a fraction of a pixel
- **AND** every comparison the placement makes (a clip, a squeeze, the wrap decision, a ranking of square pixels, of shares or of control widths) is exact up to one floating-point tolerance, 1e-6 CSS px or of a share: a difference within it is rounding, never a clip, a squeeze or a win, and a tie is a difference within it
- **AND** a whole fit is judged on the box itself, never on a share: its bounds within 1e-6 CSS px, and no more than 1e-6 square CSS px of it covered (a 0.001 square px speck on the toolbar rules the place out)

#### Scenario: Where no place fits the toolbar whole, it goes where most of it shows
- **WHEN** narrow media's toolbar fits whole in none of its places (above, below, beside on either side, over the top of the part in view), such as under a sticky header in a view shorter than the toolbar
- **THEN** it goes to the place showing the most of it in square pixels: its box within the visible area, less the union of all page chrome over it that is drawn (a sticky or fixed element, wherever it lies, even between the points the page is sampled at; one hidden or fully transparent covers nothing, whether listed as the page's chrome or met by a sampled hit test, and is looked through: what lies beneath it decides, also for media in a pane that scrolls on its own; chrome painted behind the page's content, such as a lower z-index, covers nothing either; chrome covers where it paints, its absolutely or fixed placed parts included, such as a bar a zero-height sticky slot holds, and whether it paints above is judged over all of where it meets the place, not at one point; a wrapper that paints nothing of its own (no background, border, shadow or text), such as the chat's full-width date separator, covers only where what it holds paints, such as its date pill; drawn chrome the hit test cannot see, with `pointer-events: none`, counts by its stacking against the toolbar's, and as painting above only where that cannot be told; a hit on a wrapper's unpainted area is looked through; the visible area's clipping edges are read to the fraction of a pixel they are laid out at)
- **AND** page chrome that appears over a toolbar already shown, with nothing scrolling, moves it on the next frame, whatever change of the page shows it (an element added, any attribute such as a `data-*` state the page's CSS keys on), once a frame however many changes land in it; while no toolbar shows, the page changing asks for no frame
- **AND** chrome that paints only through a `::before` or `::after` counts as painting its own box
- **AND** the first uncovered row is read from where chrome paints, with no probe offset: a strip the pointer passes through over only the first quarter pixel still pushes a toolbar placed there below it
- **AND** a border or an outline counts as painting only with a width and a color not fully transparent, and a shadow only with a layer whose color is not fully transparent: fixed chrome whose only paint is a transparent border covers nothing
- **AND** chrome painting only strips of its box covers only those strips: each painted border edge on its own, an outline's ring around the box, and each outer shadow where its offset casts it (the box moved by its offset and grown by its blur and spread, less the box itself: `0 8px 0` paints nothing above the box and 8px below it), so a fixed wrapper painting just a bottom border covers that strip and not the rest of its box, whether or not the pointer passes through it
- **AND** what such a wrapper holds still paints: a child that paints (a background, say) covers where it paints, even where the pointer passes through it
- **AND** a piece of chrome covers only where it shows: every overflow-clipping ancestor whose box contains a part of it, inside the chrome or outside it (a wrapper around a sticky header), up to the viewport, cuts that part short, and it covers only what they let show; an ancestor that is not in the part's containing-block chain (a static clipper around fixed chrome, or around an absolutely placed part with no positioned ancestor between) does not cut it
- **AND** a change of chrome's text alone (character data) that grows it over a shown toolbar moves the toolbar too
- **AND** while a toolbar shows, finding the page's chrome again looks only where the page changed for text and elements: a page that changes all the time, such as a reply streaming into the chat, is never scanned whole again (an added element is looked through with what it holds, a removed one takes its chrome with it, and a change inside chrome finds what paints it again); an attribute change, which can make any element chrome by the page's CSS (a sibling, say), a style sheet added, removed or edited, which can restyle anything (one inside an element added or removed included), and a resize of the window or the visual viewport, after which a media query can make an element chrome with no change to the page's elements, have the whole page looked through again on the next frame
- **AND** while no toolbar shows, the page's changes are not kept at all, so nothing the page lets go is held: the next toolbar shown looks through the whole page once
- **AND** paint order follows every stacking context the CSS rules make (a transform, or an individual translate, rotate or scale, opacity below 1, a filter, isolation, containment, `will-change` and the like, not only a z-index on a positioned element), a z-index counting only where it applies (a positioned element, or a flex or grid item), and where it cannot be told, chrome counts as painting above
- **AND** the hit test judges paint order only at points inside an element's own box, where the browser hit-tests it: a strip chrome paints outside that box (an outline's ring, a shadow cast by its offset), like chrome the pointer passes through, is judged by stacking alone, so a header with only a `0 8px 0` shadow over the place covers it even where the pointer can hit the header
- **AND** a cover the samples meet is measured by the same parts as one the page's chrome list holds, those painting above the toolbar: a part of it painted beneath the page's content counts for neither
- **AND** a placement a change of the page asks for is made only while the surface owns the media, as a scroll's is, and only for a toolbar the stylesheet shows (a mouse-zoomed toolbar the pointer and focus have left asks for none)
- **AND** the first uncovered row the toolbar starts from beside the media lies below every drawn sticky or fixed cover there, a header the pointer passes through included, read across that place's own columns (each side, and the place over the top, its own), and a transparent wrapper above other chrome is looked through in the paint order as in the hit test
- **AND** chrome the toolbar stacks above (a sticky element at z-index 0 beneath the toolbar's 1) covers nothing, whether a sample meets it or it is listed: one stacking rule for every cover
- **AND** any difference in square pixels beyond that tolerance ranks, however small; only a tie goes to the place showing the larger share of the toolbar, then to the one whose rows squeeze its controls less

#### Scenario: Beside tall media, a toolbar wraps to fit one side
- **WHEN** narrow media runs past both edges of the visible area and neither side has room for its toolbar in one row, but one side has room for it in rows
- **THEN** the toolbar sits beside the media on that side in rows as wide as the room there, rather than over the media
- **AND** a side too narrow for one row by any amount, even a fraction of a pixel, wraps it, by the same exact rule that decides a whole fit

#### Scenario: Narrow media at the top of the view shows its toolbar below it
- **WHEN** narrow media sits just below the top of the visible area, such as under the preview's sticky header, and the pointer hovers it
- **THEN** its toolbar is shown just below the media, inside the visible area

### Requirement: Each zoom action has one icon everywhere
The inline toolbar and the viewer toolbar SHALL show the same icon for the same action, and fit and expand SHALL have clearly different icons. Every control SHALL keep its accessible name, and the icons MUST add no text that Find can match.

#### Scenario: Fit looks the same inline and in the viewer
- **WHEN** the user compares the inline toolbar with the viewer toolbar
- **THEN** fit has the same icon in both
- **AND** expand, inline, has an icon different from fit

### Requirement: Zoom controls show their limits and the level
Zoom in and zoom out SHALL be marked unavailable, while staying focusable, at the maximum and the minimum zoom; inline, zoom out is unavailable at fit. The viewer toolbar SHALL show the zoom level as a percentage of fit, where 100% is the media fitted. A level a toolbar control or a key changes SHALL be announced through a polite status region; one it leaves as it was, and a pinch, a wheel or a drag, MUST NOT announce.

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

### Requirement: The wheel never zooms inline media
Inline media MUST NOT respond to wheel input, including the wheel events a trackpad pinch produces. Wheel input over inline media SHALL keep its default effect, so scrolling continues to scroll the surrounding surface. Wheel and trackpad pinch zoom SHALL be available in the fullscreen viewer.

#### Scenario: Scrolling over an image scrolls the document
- **WHEN** the user scrolls the mouse wheel with the pointer over an inline image, at fit or zoomed
- **THEN** the document scrolls as it would over text
- **AND** the image's zoom is unchanged

#### Scenario: A trackpad pinch over inline media does not zoom it
- **WHEN** the user pinches on a trackpad with the pointer over inline media
- **THEN** the inline media's zoom is unchanged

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
- **AND** activating fit returns the media to fit and hides them

#### Scenario: A pinch on a touchscreen laptop shows fit and expand
- **WHEN** on a device whose primary pointer hovers, the user pinches inline media past fit with two fingers and nothing hovers it
- **THEN** its fit and expand controls are shown, and not zoom in or zoom out, as on a touch screen
- **AND** its toolbar is placed for the controls shown, from that first pinch
- **AND** whenever the controls shown change, as hover or focus brings the zoom steps back and takes them away again, the toolbar is placed again for the controls then shown

### Requirement: Activating media at fit opens the viewer
A click or tap on zoomable media at fit SHALL open the fullscreen viewer. While media is zoomed inline, a drag on it SHALL pan it, a click or tap on it SHALL do nothing, and pointer input SHALL open the viewer only through the expand control; Enter or Space on the media still opens it. Media at fit SHALL show `cursor: zoom-in`.

#### Scenario: A click at fit opens the viewer
- **WHEN** the user clicks or taps inline media at fit
- **THEN** the fullscreen viewer opens showing that media at fit

#### Scenario: Media at fit shows the zoom-in cursor
- **WHEN** the pointer hovers inline media at fit
- **THEN** the cursor is `zoom-in`

#### Scenario: A click on zoomed media does not open the viewer
- **WHEN** inline media is zoomed past fit and the user clicks, taps or drags it
- **THEN** the viewer does not open
- **AND** a drag pans the media

### Requirement: Linked images open the viewer with an Open link action
An image that is the only content of a link, apart from whitespace, SHALL open the fullscreen viewer when activated, like any other media, instead of following the link. The viewer SHALL then offer an "Open link" action that follows the link under the preview's normal link rules: a link to a watched document opens it in the app, and other links behave as they do when clicked in the preview.

#### Scenario: Clicking a linked image opens the viewer
- **WHEN** a document contains an image wrapped in a link and the user clicks the image at fit
- **THEN** the fullscreen viewer opens showing the image
- **AND** the link is not followed

#### Scenario: Open link follows an in-app document link
- **WHEN** the viewer shows a linked image whose link targets another watched document and the user activates "Open link"
- **THEN** the viewer closes and the preview shows the linked document
- **AND** focus is not returned to the media the viewer was opened from, neither by the viewer nor by the browser's own close of the modal dialog, even while a slow target keeps that media on the page: following the link places it, as any navigation does

#### Scenario: Open link follows the copy an edit put on the page
- **WHEN** the viewer shows a linked responsive image, an edit re-renders it, and before the new copy has picked its source the user activates "Open link"
- **THEN** the link on the page is followed under the preview's normal link rules

#### Scenario: Open link follows an external link
- **WHEN** the viewer shows a linked image whose link targets an external URL and the user activates "Open link"
- **THEN** the link is followed exactly as clicking it in the preview would follow it

#### Scenario: Unlinked media has no Open link action
- **WHEN** the viewer shows media that is not inside a link
- **THEN** no "Open link" action is shown

### Requirement: An image sharing its link with other content stays a plain link
An image inside a link that also holds other content, such as text other than whitespace, a caption or another element, SHALL stay part of a plain link. It SHALL offer no inline zoom and no viewer, and activating it SHALL follow the link under the preview's normal link rules. So SHALL an image inside a disclosure's `<summary>`, the one other interactive element sanitizing keeps around an image, and a server-side image map (an `ismap` image in a link), whose click sends the point clicked.

#### Scenario: A server-side image map stays plain
- **WHEN** a document has an `ismap` image inside a link
- **THEN** it offers no inline zoom and no viewer, and a click on it is the browser's own navigation, to the link with the point clicked appended (`?x,y`), even where the link names a document the preview would otherwise load in place
- **AND** an `ismap` image outside a link, which is no image map, is media like any other

#### Scenario: An image with no usable source stays plain
- **WHEN** a document has an image whose source is malformed or was removed by sanitizing, alone or as the only content of a link
- **THEN** it offers no inline zoom and no viewer, and activating its link follows the link
- **AND** a `<picture>` whose fallback has no source but whose `<source>` offers a usable candidate is media like any other; a candidate is usable only as the HTML srcset parsing has it: a URL, which may hold commas, followed by no descriptor or one finite positive width (`480w`) or density (`2x`), from a `<source>` before the `<img>` whose `media` matches

#### Scenario: A picture whose only source starts or stops matching gains or loses zoom
- **WHEN** a `<picture>` whose fallback has no source has a single `<source>` whose `media` does not match, and a resize makes it match, or the reverse
- **THEN** it gains inline zoom and the viewer once the source matches, and once it stops matching it is a plain link again, with no zoom control left to intercept a click

#### Scenario: An image inside a disclosure's summary stays plain
- **WHEN** a document puts an image inside a `<details>` element's `<summary>`
- **THEN** the image shows no inline zoom controls and the viewer does not open from it
- **AND** activating it opens or closes the disclosure

#### Scenario: A captioned linked image follows its link
- **WHEN** a document contains a link holding an image and caption text, and the user clicks the image
- **THEN** the link is followed under the preview's normal link rules
- **AND** the image shows no inline zoom controls and the viewer does not open

### Requirement: Zoomable media is keyboard operable
Each zoomable media SHALL be reachable by keyboard as one interactive element with an accessible name, and Enter or Space on it SHALL open the fullscreen viewer. Its inline zoom controls SHALL be separate focusable controls, never nested in another interactive element. A rendered Mermaid diagram SHALL keep the accessible name "Open diagram in fullscreen viewer". Arrow keys on focused media zoomed inline SHALL pan it, further with Shift, without scrolling the page; at fit they keep their default.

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
- **THEN** focus moves through the visible inline zoom controls
- **AND** no control is nested inside another button or link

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

### Requirement: Image activators say what they open
An image, responsive image or linked image that activates the viewer SHALL keep its authored name and be described as "Opens in the fullscreen viewer", unless its author linked a description (`aria-describedby`), which SHALL then describe the control that takes focus. Unnamed, it SHALL be named "Open image in fullscreen viewer". Diagram and chat visual buttons SHALL get no description. Toolbar groups SHALL be named "Zoom controls for" and the alt text, or "diagram".

#### Scenario: An image says that it opens the viewer
- **WHEN** a screen reader reaches a document image with the alt text "figure"
- **THEN** it is announced as a button named "figure", described as "Opens in the fullscreen viewer"
- **AND** its toolbar is a group named "Zoom controls for figure"

#### Scenario: A description the author linked is kept
- **WHEN** a document links an image to a paragraph "Quarterly sales" with `aria-describedby`, plainly, inside a link, or in a `<picture>`
- **THEN** the control that takes focus, the image, the link or the `<picture>`, is described as "Quarterly sales"
- **AND** when the link has a linked description of its own too, it is described by both, the link's first, each once
- **AND** a surface that gives a `<picture>` between them a description of its own (document sanitizing removes one) has it read between the two

#### Scenario: A diagram's names are kept
- **WHEN** a screen reader reaches a rendered Mermaid diagram
- **THEN** it is announced as "Open diagram in fullscreen viewer", with no further description
- **AND** its toolbar is a group named "Zoom controls for diagram"

### Requirement: One shared fullscreen viewer serves every surface
A single fullscreen viewer SHALL present media from every zoomable surface. It SHALL always open at fit, showing the media's real content rather than any placeholder used for deferred loading. It SHALL fill the visible viewport, keep its controls inside it and clear of device safe areas in every orientation, and present targets of at least 44px on coarse-pointer devices. Closing it SHALL leave inline zoom unchanged.

#### Scenario: A very short visible viewport still fits the media
- **WHEN** the viewer opens in a visible viewport shorter or narrower than its usual fit margin, such as a phone held landscape with the software keyboard up
- **THEN** the media fits at a positive size inside it, the margin shrinking to what the viewport has

#### Scenario: A very short view keeps every control and the whole caption reachable
- **WHEN** the viewer shows a linked raster image with all six controls, or an attachment with a long name, in a visible viewport 320 CSS pixels wide and 100 tall
- **THEN** the toolbar and the caption stay inside it without overlapping: the toolbar takes at most three fifths of the height left between their margins, never less than one row of controls, and the caption at most a third, never more than the toolbar leaves, but never less than one full line, the toolbar's bottom margin giving way for it
- **AND** that holds whatever the root font, the insets or the pointer wherever the height above the insets has room for the caption's band (its margin, one line, the gap below) and a row of controls at their floor, which is 44 CSS pixels on a coarse pointer and 2rem on a fine one but never above 44, a fractional floor rounded up to a whole pixel and never undercut: the controls shrink toward it before the caption and the toolbar may overlap
- **AND** each scrolls inside itself past that share, so every control and every line of the caption can be reached; a single pixel past its box is overflow, and one that fits, at any root font, is never taken for overflowing
- **AND** an overflowing caption is a tab stop whose arrow, page, Home and End keys scroll it rather than pan the media, and a mouse drag that starts on it pans the media

#### Scenario: A view shorter than its chrome keeps the toolbar and some media in view
- **WHEN** the viewer shows a linked raster image in a visible viewport 320 CSS pixels wide and 60 tall, shorter than a row of controls with its margins
- **THEN** the toolbar's bottom margin gives way and the toolbar stays wholly inside the view, one row of controls showing and the rest reached by scrolling it; a caption, where there is one, may sit under it
- **AND** on a device with a bottom safe-area inset, only the margin above the inset gives way: the controls never enter the safe area
- **AND** where a row of controls with the toolbar's padding does not fit above the safe areas, the padding, gaps and border give way, and a control enlarged by a large root font gives up its extra size, never going under 44 CSS pixels, so a row of controls is whole whenever the view has 44 CSS pixels above the safe areas, as at 320×60 above a 14 CSS pixel inset with a 20 CSS pixel root font
- **AND** panning keeps media in the largest stretch the toolbar and caption leave uncovered, here above or below the toolbar, so some of it always shows outside them; only where they cover the whole view does it keep media anywhere in the view

#### Scenario: The viewer fills the visible viewport
- **WHEN** the viewer opens
- **THEN** it occupies the full visible width and height (the visual viewport), even when the nominal viewport is larger than the visible area
- **AND** the rest of the page is visually backgrounded behind it

#### Scenario: The viewer opens at fit
- **WHEN** the user opens the viewer from media that is zoomed inline
- **THEN** the viewer shows the media scaled to fit and centered

#### Scenario: Off-screen SVG opens with its real content
- **WHEN** the user opens the viewer for a document SVG whose inline image is currently suspended because it is off-screen
- **THEN** the viewer shows the SVG's actual content

#### Scenario: A viewer opened straight after closing shows its media
- **WHEN** the viewer closes and media is activated again before the page has handled anything else, such as by the click a closing tap ends in
- **THEN** the viewer opens showing that media at fit

#### Scenario: Closing the viewer keeps inline zoom
- **WHEN** the user zooms inline media to 2×, opens the viewer through expand, zooms there, and closes the viewer
- **THEN** the inline media is still at 2× with the same pan

#### Scenario: Controls are reachable on touch devices
- **WHEN** the viewer is open on a touch device, in either orientation, in a browser tab or an installed PWA
- **THEN** every viewer control, including close, is within the visible viewport and clear of browser chrome and safe areas
- **AND** each control is at least 44px on a coarse pointer, whatever the root font size

### Requirement: The viewer supports pointer, touch, toolbar and keyboard navigation
The viewer SHALL support drag-to-pan, cursor-anchored wheel and trackpad-pinch zoom, midpoint-anchored two-finger pinch, double-click or double-tap on the media or backdrop to fit, a toolbar with zoom in, zoom out, fit and close, the `+`, `-`, `0` and `f` keys, and arrow keys to pan (further with Shift). Panning SHALL keep 96 CSS pixels of the media in the view's largest stretch clear of caption and toolbar, or all of the media or stretch if less; zoom SHALL be clamped to a bounded range.

#### Scenario: A Safari trackpad pinch zooms the viewer, not the page
- **WHEN** the viewer is open in Safari on a Mac and the user pinches on the trackpad
- **THEN** the media zooms about the point under the pinch
- **AND** the page behind the viewer is not zoomed

#### Scenario: A wheel that scrolls by lines or pages zooms as far as by pixels
- **WHEN** the user turns a wheel that scrolls by lines, or by pages, over the viewer
- **THEN** the media zooms as far as the same distance in pixels would zoom it

#### Scenario: The wheel over the toolbar zooms the media, not the page
- **WHEN** the viewer is open and the user pinches on a trackpad over its toolbar, or scrolls the wheel over a toolbar that fits its share of the view
- **THEN** the media zooms
- **AND** the page behind the viewer is not zoomed

#### Scenario: A plain wheel over overflowing chrome scrolls it
- **WHEN** the toolbar or the caption overflows its share of a very short view and the user scrolls a plain wheel over it
- **THEN** it scrolls, and the media does not zoom

#### Scenario: Wheel zoom centers on the cursor
- **WHEN** the viewer is open and the user scrolls the wheel over the media
- **THEN** the media zooms in or out
- **AND** the point under the cursor stays under the cursor

#### Scenario: Pinch zoom anchors on the midpoint between two fingers
- **WHEN** the viewer is open and the user moves two fingers apart or together on the media
- **THEN** the media zooms with the change in finger separation
- **AND** the media point beneath the midpoint of the fingers stays beneath it
- **AND** the surrounding page is not zoomed

#### Scenario: Drag pans the media
- **WHEN** the viewer is open and the user presses on the media and drags
- **THEN** the media moves with the pointer
- **AND** releasing the pointer ends the pan where it is released, so a drag's last stretch counts, and a drag reported only by its release (a fast flick) still pans

#### Scenario: Another pointer does not disturb an in-progress pan
- **WHEN** the user is panning with one pointer and another pointer arrives on the surface, or leaves it again afterwards
- **THEN** the media does not jump at either transition
- **AND** panning resumes from the position of the pointer that remains

#### Scenario: Panning cannot move the media entirely off-screen
- **WHEN** the user pans repeatedly in one direction, at any zoom level
- **THEN** part of the media remains visible in the viewer
- **AND** no recovery control is needed to bring it back

#### Scenario: Panning cannot hide the media behind the toolbar
- **WHEN** the user pans small, zoomed-out media down toward the toolbar, or up toward the caption, also in a view so short that fit ignores them, such as 320×100
- **THEN** the media's kept margin stays in view clear of them, not behind them
- **AND** where the room they leave is less than 96 CSS pixels, the kept margin is that room, or all of the media where it is less still, in the largest such stretch: between them, or above the caption or below the toolbar where those are larger

#### Scenario: A fit in a very short view stays centred
- **WHEN** the viewer opens, or the user fits the media with the toolbar or a double-tap, in a view so short that fit ignores the caption and the toolbar
- **THEN** the media is centred in the whole view, not moved by the pan bound

#### Scenario: Double-click and double-tap fit the media
- **WHEN** the user double-clicks the media, or taps it twice in quick succession with a touch pointer, the second press within the same interval for both
- **THEN** the media returns to fit, scaled and centered

#### Scenario: A double-click on the empty backdrop fits rather than closes
- **WHEN** the user has panned the media aside and double-clicks or double-taps the empty backdrop
- **THEN** the media returns to fit
- **AND** the viewer remains open

#### Scenario: A toolbar press between two backdrop taps is no double-tap
- **WHEN** the user taps the empty backdrop, presses the toolbar, and taps the backdrop again at once
- **THEN** the media does not fit, and the last tap counts as a lone tap

#### Scenario: Arrow keys pan the media
- **WHEN** the viewer is open and the user presses an arrow key, or Shift with an arrow key
- **THEN** the view moves a step in that direction, or a larger step with Shift

#### Scenario: Browser shortcuts pass through the viewer
- **WHEN** the viewer is open and the user presses `0`, `+` or `-` with Ctrl, Cmd or Alt
- **THEN** the viewer's zoom is unchanged
- **AND** the browser's own shortcut, such as resetting the page zoom, is not cancelled

#### Scenario: Toolbar and keys operate the viewer
- **WHEN** the viewer is open and the user activates zoom in, zoom out or fit, or presses `+`, `-`, `0` or `f`
- **THEN** the corresponding zoom in, zoom out or fit is applied

#### Scenario: Zoom is clamped
- **WHEN** the user keeps zooming in, or keeps zooming out
- **THEN** the scale stops at the viewer's maximum, or at its minimum
- **AND** a step past that limit, from the toolbar, a key or the wheel, changes nothing: the media does not move, and fitted media stays fitted, also in a view so short that fit ignores the toolbar

### Requirement: The viewer closes only on deliberate dismissal
The viewer SHALL close on Escape, on its close control, or on a single click or tap on the empty backdrop around the media once no further press in the viewer has followed within the double-tap interval. A drag, a pan, a pinch, a double-click or double-tap, or a click or tap on the media MUST NOT close it, and the press that closes it MUST NOT reach the page beneath. Closing SHALL return keyboard focus to the element that opened it when that element still exists.

#### Scenario: Keys the viewer consumes never reach the page
- **WHEN** the outline and Find are open behind the viewer and the user presses a zoom, fit or pan key and then Escape in the viewer
- **THEN** the viewer acts on each and closes on Escape, and no page-level handler sees any of them: the outline and Find stay open

#### Scenario: The open viewer owns Escape before any page shortcut
- **WHEN** the terminal was put fullscreen and then hidden, and the user opens the viewer and presses Escape
- **THEN** that first Escape closes the viewer; the terminal, shown again, is still fullscreen, because no page-level shortcut, even one listening ahead of the page (the terminal's), sees a key while the viewer is open

#### Scenario: Escape closes the viewer and returns focus
- **WHEN** the viewer is open and the user presses Escape
- **THEN** the viewer closes
- **AND** keyboard focus returns to the media that opened it

#### Scenario: A click on the empty backdrop closes the viewer
- **WHEN** the viewer shows media at fit and the user clicks or taps the empty area beside it without dragging, and presses nothing more within the double-tap interval
- **THEN** the viewer closes

#### Scenario: The tap that closes the viewer reaches nothing beneath it
- **WHEN** on a touch screen the user taps the empty backdrop above media or a link on the page beneath
- **THEN** the viewer closes
- **AND** nothing on the page beneath is activated, so no other viewer opens and no link is followed

#### Scenario: A press dragged from a toolbar control pans instead
- **WHEN** the user presses any of the viewer's toolbar controls, close, "Open link" and Zoom in included, and moves the pointer past the tap slop while pressed, even if it is released back on the control
- **THEN** the control does not act: the viewer remains open, no link is followed, and the zoom does not change
- **AND** the media pans with the drag
- **AND** a click that holds still runs the control
- **AND** each pointer's press is judged on its own: another pointer pressing another control meanwhile (a finger while the mouse drags) never stands in for the press the click comes from
- **AND** a press that took part in a multi-pointer gesture never runs its control, however little it moved: one held while another pointer of any type was down anywhere in the viewer, such as a finger on close while a second finger pinches on the media, a press made while a finger already rests there, or a finger still deciding whether it scrolls an overflowing toolbar when a mouse presses, in either order
- **AND** a pointer counts as down while it is physically down, whatever the gesture has let go of: a finger left down after a command such as Fit (`f`) ended the gesture still keeps a mouse press on close from counting as alone
- **AND** a finger whose touch the browser takes over for its own scrolling (a cancelled pointer) still counts as down until no touch is left on the screen
- **AND** a keyboard's click (Enter or Space on a control) always runs that control and leaves every pointer's press as it is: a mouse press held meanwhile is still judged by its own travel when it is released

#### Scenario: A tap on the caption does not close the viewer
- **WHEN** the viewer shows an attachment's name as a caption across the top and the user clicks or taps that text, once or twice
- **THEN** the viewer remains open
- **AND** a double-tap there does not fit the media, nor does a tap on the caption followed at once by a tap on the media beside it, either way round

#### Scenario: A pan gesture never dismisses the viewer
- **WHEN** the user drags across the viewer, downward with one finger or with the mouse, at any speed and starting anywhere, including the empty backdrop and the toolbar between its controls, except a mostly vertical touch drag on a toolbar or caption that overflows its share
- **THEN** the media pans with the drag and the viewer remains open

#### Scenario: A vertical touch drag on overflowing chrome scrolls it
- **WHEN** the toolbar or the caption overflows its share of a very short view and the user drags mostly vertically on it with one finger, the only touch down
- **THEN** it scrolls, and the media does not pan
- **AND** a sideways touch drag from it, or a mouse drag, pans the media, even a sideways flick reported only by its release

#### Scenario: Two fingers pinch even when one rests on overflowing chrome
- **WHEN** one finger rests on an overflowing toolbar or caption, not yet moved enough to scroll it, and a second lands on the media and moves away from it
- **THEN** the two fingers pinch the media
- **AND** a finger already scrolling the chrome stays the chrome's, so the second finger alone pans

#### Scenario: A click on the media does not close the viewer
- **WHEN** the user clicks or taps the media inside the viewer
- **THEN** the viewer remains open

#### Scenario: A press that crosses the media's edge does not close the viewer
- **WHEN** the user presses on the media and releases just beside it, or presses beside it and releases on it, without dragging
- **THEN** the viewer remains open

#### Scenario: A tap before the media has loaded closes the viewer
- **WHEN** the viewer is open on an image that has not loaded yet, so it shows only the empty backdrop, and the user clicks or taps it without dragging
- **THEN** the viewer closes

#### Scenario: A backdrop tap straight after a tap on the media closes the viewer
- **WHEN** the user taps the media and then, within the double-tap interval, taps the empty backdrop close by
- **THEN** the viewer closes rather than fitting the media as a double-tap would

### Requirement: The viewer keeps its media distinct and uncovered
Media in the viewer SHALL be drawn with an edge and a shadow, so it stays distinct from the backdrop in both themes. Fit SHALL place the media between the caption and the toolbar, so that neither covers it, unless together they would leave less than half the viewer's height.

#### Scenario: Light media on a light backdrop keeps its edge
- **WHEN** the viewer shows a mostly white image in the light theme, panned so that only a strip of it is in view
- **THEN** the image's edge and shadow set it apart from the backdrop

#### Scenario: Tall media fits clear of the toolbar
- **WHEN** the viewer opens on media taller than it is wide
- **THEN** the media at fit ends above the toolbar, and below the caption when there is one

#### Scenario: A toolbar in two rows still leaves fitted media uncovered
- **WHEN** the viewer opens on a tall raster image on a 320 CSS pixel wide touch screen, where its controls and zoom level take two rows
- **THEN** the media at fit ends above the toolbar's top row

### Requirement: The viewer's focus ring follows the keyboard
Opening the viewer SHALL move keyboard focus to its close control. That control SHALL show a focus ring when the viewer was opened from the keyboard; when it was opened by a click or a tap, no ring SHALL show until a key is pressed in the viewer.

#### Scenario: A tap opens the viewer without a focus ring
- **WHEN** the user taps media at fit on a touch screen
- **THEN** the viewer opens with focus on its close control and no focus ring
- **AND** once the user presses a key in the viewer, the focused control shows its ring

#### Scenario: A click after keyboard use shows no ring
- **WHEN** keyboard focus is on another control and the user clicks media at fit, so focus stays where it was
- **THEN** the viewer opens with focus on its close control and no focus ring

#### Scenario: A keyboard open shows the ring
- **WHEN** the user presses Enter on focused media
- **THEN** the viewer opens with a focus ring on its close control

### Requirement: Raster media offers actual pixels
For raster media, the viewer SHALL offer a "1:1 actual pixels" action that shows one image pixel per device pixel, its native size. Once the user has zoomed raster media in past fit, inline or in the viewer, its pixels SHALL render as sharp blocks while it is shown larger than its native size. At fit it SHALL be smoothed, even when fitting enlarges it. SVG and Mermaid media SHALL NOT offer this action.

#### Scenario: Actual pixels shows the image at native size
- **WHEN** the viewer shows a 3000×2000 screenshot at fit and the user activates "1:1 actual pixels"
- **THEN** each image pixel covers one device pixel

#### Scenario: Enlarged raster pixels stay sharp
- **WHEN** a raster image is zoomed beyond its native size, inline or in the viewer
- **THEN** its pixels are rendered as sharp-edged blocks without smoothing

#### Scenario: A raster stretched to another shape is sharp once either axis is enlarged
- **WHEN** a 400×100 raster image shown in a 200×200 box is zoomed inline to 1.25×, past its native height but not its native width
- **THEN** its pixels are rendered as sharp-edged blocks

#### Scenario: A bordered image is enlarged only once its own pixels are
- **WHEN** a raster image with a border, such as the image file preview's, is zoomed until its bordered box, but not its content inside the border, is larger than its native size
- **THEN** it is still smoothed; it turns sharp once its content is larger than its native size

#### Scenario: A raster is smooth at fit and sharp once zoomed past its native size
- **WHEN** a raster image is shown at fit covering more device pixels than it has, such as a 200-pixel-wide PNG laid out 200 CSS pixels wide on a 2× display, or a small image the viewer enlarges to fit
- **THEN** it is smoothed, inline and in the viewer
- **AND** once the user zooms it in past fit it renders as sharp-edged blocks
- **AND** returning it to fit smooths it again

#### Scenario: A page pinch re-decides a zoomed raster's sharpness
- **WHEN** a raster image is zoomed inline and the user pinch-zooms the page so the image covers more or fewer device pixels than it has
- **THEN** it renders sharp while it covers more, and smooth again once it covers fewer

#### Scenario: Actual pixels is reachable on a dense, pinch-zoomed screen
- **WHEN** the viewer shows a 640×480 image on a 3× display, on a page pinch-zoomed to 2×, and the user activates "1:1 actual pixels"
- **THEN** each image pixel covers one device pixel, even though that scale is below the viewer's usual minimum

#### Scenario: Vector media has no actual-pixels action
- **WHEN** the viewer shows an SVG or a Mermaid diagram
- **THEN** no "1:1 actual pixels" action is offered

#### Scenario: A responsive image that changes format changes its actions
- **WHEN** the viewer shows a responsive image and the source the browser picks for it changes between a raster image and an SVG, as the window is resized, also when the SVG is its fallback suspended off-screen
- **THEN** the viewer shows the new source and offers "1:1 actual pixels" only while that source is the raster image

#### Scenario: The preview's own SVG placeholder is never taken for a picked source
- **WHEN** a `<picture>` whose fallback the preview holds on its off-screen SVG `data:` placeholder is opened in the viewer
- **THEN** the viewer shows the fallback's real source, never the placeholder
- **AND** the placeholder is known by a marker of its own, never by the shape an SVG `data:` URL has
- **AND** no surface shows a `<picture>` with a `data:` candidate of a document's own: rendered Markdown and AsciiDoc drop every `data:` `srcset` candidate and `src` (see the rendered responsive image scenario), chat keeps an authored `<picture>` and its `<source>`s only as an inert wrapper, since the one image inside is its own captured visual (or a placeholder) inside a button, never the picture's own `<img>`, so no `<source>` candidate ever loads there, and the image file preview shows one image, never a `<picture>`

#### Scenario: A responsive image activated before its source is picked opens on what is picked
- **WHEN** the user activates a sized `<picture>` before the browser has picked its source
- **THEN** the viewer opens once the browser has picked it, showing that source, never the fallback or another candidate guessed in its place
- **AND** it opens as soon as the browser names what it picked (`currentSrc`), before that source has loaded
- **AND** where the source it picked fails to load, the viewer opens on that source, failed as it is, if the browser names it, and does not open if the browser names none, also where that failure came before the activation: nothing then waits for a pick, so none named later (a resize) opens it
- **AND** an image not in a `<picture>` has the same rule for its own source: a load or an error counts only for the URL it has now (its current revision, after its source was refreshed in place) or the preview's own off-screen placeholder, so a previous revision's request finishing late changes no zoom
- **AND** a load or an error counts only where the current selection may pick the URL it names (or it names none, the current pick failing): one for a URL the selection does not offer, a request of an earlier selection finishing late, settles nothing, names no pick and, as an error, fails nothing, so an open viewer's replacement and zoom stay as they are; as a load it changes no zoom state either: a zoom carried to the copy waits for its own pick's load, nothing refits, inline zoom lays nothing out again for it (no fluid sizing, no pixelation), and an open viewer is left as it is
- **AND** a pick seen to load or fail counts only for the selection it was made for: once the picture selects again (another `<source>` matching, or any selection input changed: that `<source>`'s `srcset`, `sizes`, `type` or `media`, or the `<img>`'s own `srcset`, `sizes` or source), an activation waits for the new pick
- **AND** a pick that fails while its body is not presented counts the same once that body is presented again
- **AND** a `<source>` whose `srcset` offers no usable candidate (empty, or every candidate malformed) is passed over, as the browser passes over it
- **AND** a URL is read as the URL parser reads it: only leading and trailing C0 controls and ASCII spaces are stripped, so a no-break space at either end is part of the URL
- **AND** the pick the preview observed under an earlier selection, settled by a load or error or read as named before either came, still reported, is no pick of a new selection even where that selection offers the same URL (a `1x` candidate in both, on a 2x display): a new pick is a different `currentSrc`, or one a load or error has settled since, and a load or error ends the wait only where it settles the current selection (a late load for a URL that selection no longer offers ends nothing); which candidate a browser takes at a density is never predicted, so an unchanged `currentSrc` (two `<source>`s picking one URL alike, which loads nothing again) is taken by the half-second bound below
- **AND** only a pick the preview observed under an earlier selection is turned away: one it never observed before the selection changed (named and never read, nothing loaded or failed) cannot be told from the new selection's pick, since the preview does not watch every picture continuously, and is taken as soon as it is named, as any pick is
- **AND** a change of the viewport's width or height or of the device pixel ratio is a new selection as well, since a `media` condition, widths and densities read them
- **AND** the fallback `<img>`'s own source counts as a `1x` candidate only as the HTML rules add it: not beside width descriptors, nor beside a `1x` of its own
- **AND** where the browser names no new pick and nothing loads within half a second of waiting, the image it shows is taken as the pick if the current selection may pick it, so an activation or an open viewer's replacement never waits forever on a selection the browser answered with the image already shown; an old image the current selection no longer offers is never taken, and the wait, a retry's included, goes on for the new pick
- **AND** a `<source>` of a type the browser does not support is passed over, as the browser passes over it, by the browser's own answer; until it has answered, the `<source>` may be the one
- **AND** a wait for a pick that never comes ends with the viewer's lifecycle (it opens or closes) or the activation's frame going, and is not looked for after that
- **AND** a pick the browser names counts only when it belongs to the current selection, one of the URLs that selection may pick from: after a resize to a slow source, the previous pick the browser still reports names nothing, and an activation waits for the new one
- **AND** a pick counts as made only when the browser names it or the page has seen it load or fail, never because the image reports itself complete (Firefox does so for an `<img>` with no source of its own while its `<picture>` is still picking)
- **AND** if anything happens to the viewer before then (another image opens it, or it is opened and closed), or the picture is no longer presented, that activation does nothing: only the latest one ever acts
- **AND** if the Preview stops being the surface in front before then (another tab on touch, the terminal shown fullscreen or the notification chat on desktop, another modal dialog open over the page, the Preview made inert, or the page hidden), the activation is cancelled, and inline zoom is left as it is
- **AND** an open modal dialog taken out of the page uncovers the Preview, as closing it does
- **AND** the activation belongs to the frame it came from: when that frame goes (the picture's only source stops matching), it goes too, and the picture framed again later opens nothing until it is activated again

#### Scenario: A responsive image's SVG fallback opens with its real content
- **WHEN** a `<picture>` whose fallback is an SVG has just scrolled into view and its SVG is still loading, and the user opens the viewer on it
- **THEN** the viewer shows the SVG, not a placeholder

### Requirement: Images of unknown format are treated as vector
An image SHALL count as raster only when its format is known: a URL whose path has a raster file extension, of any origin, or a `data:` URL with a raster image MIME type. Chat media, whose URLs name no format, SHALL instead count as raster only when chat recorded a raster MIME type for it. Any other image SHALL be treated as vector: no "1:1 actual pixels" action and smooth scaling.

#### Scenario: JPEG XL, TIFF and HEIC are raster
- **WHEN** an image's URL ends in `.jxl`, `.tif`, `.tiff`, `.heic` or `.heif`, or its `data:` URL or recorded MIME type is `image/jxl`, `image/tiff`, `image/heic` or `image/heif`
- **THEN** it counts as raster
- **AND** so does every JPEG extension: `.jpg`, `.jpeg`, `.jpe`, `.jfif`, `.pjpeg` and `.pjp`, and a Windows cursor, `.cur`, which browsers decode as an icon

#### Scenario: A badge service image is treated as vector
- **WHEN** the viewer shows a cross-origin image whose URL has no recognizable SVG or raster extension
- **THEN** no "1:1 actual pixels" action is offered
- **AND** enlarging it never renders its pixels as sharp blocks

#### Scenario: A same-origin image without an extension is treated as vector
- **WHEN** the viewer shows an image from the workspace's origin whose URL has no file extension
- **THEN** no "1:1 actual pixels" action is offered

#### Scenario: Chat media is classified by its recorded type
- **WHEN** the viewer shows a chat attachment or visual whose recorded MIME type is a raster type, or SVG, or unknown
- **THEN** "1:1 actual pixels" is offered for the raster type only

#### Scenario: A cross-origin PNG keeps actual pixels
- **WHEN** the viewer shows a cross-origin image whose URL ends in `.png`
- **THEN** the "1:1 actual pixels" action is offered

### Requirement: Vector media stays sharp at every zoom
SVG files, SVGs embedded in documents, SVG chat visuals and Mermaid diagrams SHALL be redrawn at the displayed scale once zooming settles, inline and in the viewer, so lines and text stay sharp at every zoom level.

#### Scenario: A zoomed SVG is sharp
- **WHEN** the user zooms an SVG to 6× and stops
- **THEN** its lines and text are drawn at the displayed scale without visible pixelation

### Requirement: SVG media stays inert
Zooming MUST NOT change how SVG content is loaded. SVG files, document SVGs and SVG chat visuals SHALL remain image elements, in the viewer as well as inline, so their scripts, links and external resources stay inert. The viewer SHALL accept chat media only from an in-browser object (`blob:`) URL or the workspace's own origin. Mermaid diagrams SHALL keep their existing strict rendering.

#### Scenario: An SVG with script stays inert when zoomed
- **WHEN** an SVG file containing a script element is zoomed inline and opened in the viewer
- **THEN** the script does not run in either view

#### Scenario: A chat image from another origin is not shown
- **WHEN** a chat image's source resolves to an origin other than the workspace's, and is not an in-browser object (`blob:`) URL
- **THEN** the viewer does not open for it

### Requirement: Zoom survives edits to the shown file
When the shown file changes on disk and the preview re-renders, inline zoom and an open viewer SHALL keep their scale and pan and show the new content. Images SHALL match by resolved source without its revision and by link, a responsive image also by its `<source>`s before the `<img>` (`srcset`, `media`), copies by order, diagrams by position. Media whose shape changed, now small, or unmatched SHALL reset to fit; the viewer SHALL stay open. A file only a `srcset` names is not refreshed live.

#### Scenario: A zoomed image scrolled off-screen keeps its zoom through an edit
- **WHEN** a zoomed document SVG is scrolled off-screen, so its placeholder loads, and the document is edited without changing the image
- **THEN** the re-rendered image is shown with the zoom it had

#### Scenario: A zoom set before the image loaded is the reader's
- **WHEN** the reader zooms an image laid out from its `width` and `height` before it has loaded, and the document is then edited, or zooms, pans or fits a re-rendered copy whose carried zoom is still waiting for its load
- **THEN** the edit carries what they set, and what they set on the copy, Fit away from fit included, wins over the carried zoom when the copy loads, also through a further edit before that load
- **AND** an action that changes nothing (the unavailable zoom out at fit, Fit at fit, a pan against an edge) is no choice: the carried zoom still applies
- **AND** an untouched copy takes the carried zoom when it loads if its shape matches, and is shown at fit if not

#### Scenario: A placeholder's size is no shape
- **WHEN** an SVG with an authored width and height, or only one of them, is zoomed while its off-screen placeholder shows, and its real source, of another shape than the placeholder, then loads
- **THEN** it keeps its zoom: neither the placeholder's intrinsic size nor the box it lays the image out in counts as a shape; only sizes from a real source are compared, and with none known nothing is
- **AND** the zoom keeps the last shape its real source had while the placeholder shows, through any refit then, so a real source of another shape loading later resets it to fit
- **AND** a shape is the media's content box, its border and padding left out: a bordered image rewritten at another size in the same proportions keeps its zoom

#### Scenario: A rendered responsive image keeps only its sources' srcset and media
- **WHEN** a document's `<picture>` gives a `<source>` `sizes` and `type`, and its `<img>` a `srcset` and `sizes`
- **THEN** rendering keeps each `<source>`'s `srcset` and `media` and drops the rest, as it always has, so the preview's pick inputs are what survives rendering
- **AND** each `<source>` `srcset` candidate is held to what an image `src` may name (a relative URL, or http or https), read as the browser reads a URL (surrounding controls and spaces, tabs and newlines, and the scheme's case do not disguise another scheme); any other is dropped

#### Scenario: A source's identity is its URL as written, less its revision
- **WHEN** two images differ only in how their query is written (a space as `%20` in one, as `+` in the other), each carrying a revision
- **THEN** they are two media: only the `revision` parameter is removed for identity, wherever it stands in the query, and every other byte of the URL is kept, an empty fragment included
- **AND** they stay two media through a revision refresh: the preview adds or replaces the revision as text, never rewriting the rest of the query
- **AND** an empty query is kept as written: `figure.png?` and `figure.png` stay two media through every refresh (the revision follows the empty query's `?` as its own pair, and removing it leaves the bare `?`)
- **AND** a parameter is the revision only by its name as a query parser decodes it (`+` a space, percent-escapes decoded): a name written `?revision` after a `&` is another parameter, kept as written

#### Scenario: Media no longer zoomable forgets its carried zoom
- **WHEN** a re-rendered `<picture>` with no fallback source is still waiting to take its carried zoom when its only `<source>` stops matching, and it later matches again
- **THEN** it is framed again at fit, the carried zoom forgotten

#### Scenario: A replacement still loading waits for the new copy to confirm it
- **WHEN** the viewer is loading a new copy of a responsive image's source, and an edit re-renders the image before that copy has picked its source
- **THEN** the replacement goes on loading but is not shown until the new copy picks the same source, which counts as soon as the browser names the pick, before the copy loads; if the new copy picks the source already on show, the viewer stays as it is, zoom included

#### Scenario: An edit to an image's alt text renames it in the viewer
- **WHEN** the viewer is open and zoomed on an image and an edit changes only its alt text, also while a new copy of that image is still loading, and also for a responsive image whose new copy has not picked its source yet
- **THEN** the viewer's image takes the new alt text at once, with no reload (the loading copy keeps loading, and the same source picked later loads nothing again) and the same zoom

#### Scenario: An edited image keeps its zoom
- **WHEN** a raster image file is zoomed inline to 3× and is rewritten on disk with the same aspect ratio
- **THEN** the new image is shown at 3× with the same pan

#### Scenario: An open viewer swaps in new content
- **WHEN** the viewer is open and zoomed on a document's second Mermaid diagram, and the document is edited without changing its number of diagrams, the diagram still renders (not broken), did not become small, and keeps its shape
- **THEN** the viewer stays open at the same scale and pan
- **AND** it shows the re-rendered second diagram

#### Scenario: An edit during a pinch in the viewer ends the pinch
- **WHEN** the user is pinching in the viewer and an edit swaps in the media's new content or removes it, a replacement fails to load, the media first loads, the viewer is resized, or the user zooms, fits or pans it with the toolbar or a key, also before the media has a size
- **THEN** the pinch ends without the media jumping, and a new pinch zooms from what is then shown

#### Scenario: A changed aspect ratio resets to fit
- **WHEN** a zoomed image is replaced on disk by one with a different aspect ratio
- **THEN** the image resets to fit, inline and in an open viewer

#### Scenario: A new shape in a fixed box resets to fit
- **WHEN** a zoomed image whose width and height the document fixes is replaced on disk by one with a different aspect ratio
- **THEN** the image resets to fit, although its box keeps its size

#### Scenario: Media that became small resets to fit
- **WHEN** zoomed inline media is replaced by a copy rendered under 96 CSS pixels on a side
- **THEN** that copy is shown at fit without inline zoom controls
- **AND** an open viewer zoomed on it, the source unchanged, a diagram or an image, is shown at fit too and stays open; one rule decides for both, also for a copy laid out in another shape
- **AND** media that was small all along, zoomed in the viewer (which zooms small media too), keeps its zoom when an unrelated edit brings the same copy unchanged

#### Scenario: The viewer judges a copy by the media's own box
- **WHEN** the viewer is zoomed on media and an edit brings a new copy of it, or the shown file is rewritten in place
- **THEN** whether its zoom carries is decided from the media's own box on the page, measured one way in every state: its content box (without margins such as an image's `hspace`, border or padding, the same box that decides whether it is small media inline), as laid out now, whether the inline copy is zoomed or at fit, and only once its real source has rendered (a box laid out around the off-screen placeholder, or before an image has loaded, is no shape)
- **AND** it is decided again whenever the copy's real box becomes known or changes, whatever the media's kind, a resize alone included, so a standalone image rewritten at a small size, or a window narrowed until the media is small, puts the viewer at fit
- **AND** a change of the box that makes the media small, or no longer small, counts however slight, zoomed inline or at fit (a container narrowed by a fraction of a pixel); only smaller changes that cross no such limit are ignored as layout jitter
- **AND** a copy whose box on the page is not measured yet keeps the last known box, and the first real measurement is judged against that, so a copy that turns out small media is shown at fit
- **AND** a size the viewer only stands in with (the surface's fallback box, the default size) is no shape: a copy is judged by its intrinsic size and its box where known, and with none known its zoom carries

#### Scenario: Removing one copy of an image keeps the other's zoom
- **WHEN** a document shows an image unlinked and then linked, the linked copy is zoomed inline and open in the viewer, and an edit removes the unlinked copy
- **THEN** the linked copy keeps its inline zoom, and the viewer keeps it and its "Open link" action

#### Scenario: A responsive image whose shown source is replaced resets to fit
- **WHEN** a zoomed `<picture>` image is edited so that the `<source>` the browser shows is replaced while its fallback `<img>` source stays
- **THEN** the image resets to fit

#### Scenario: Any edit to what picks a responsive image's source resets it
- **WHEN** a zoomed `<picture>` image is edited so that the `srcset` of a `<source>` before its `<img>`, including its density or width descriptors, or its `media` changes, even where the browser would still pick the same file
- **THEN** it is matched as another image and shown at fit
- **AND** an edit to a `<source>` after the `<img>`, which the browser never considers, keeps the zoom

#### Scenario: A file only a responsive image's `<source>` names is not refreshed live
- **WHEN** the file a `<picture>` image's `<source>` names changes on disk and the document does not
- **THEN** the image keeps showing the content it loaded, as the document-watch-index `srcset`/`<picture>` exclusion provides

#### Scenario: A change in diagram count resets diagrams
- **WHEN** a document with zoomed Mermaid diagrams is edited so that its number of diagrams changes
- **THEN** every Mermaid diagram in that document resets to fit
- **AND** an open viewer showing one of them stays open and resets to fit

#### Scenario: A diagram an edit breaks leaves the viewer on the last valid one
- **WHEN** the viewer is open and zoomed on a document's Mermaid diagram, and an edit leaves the number of diagrams unchanged but makes that diagram fail, whether Mermaid draws its error message or draws nothing
- **THEN** the viewer stays open, keeps showing the diagram it had, and resets to fit

#### Scenario: A diagram broken and then fixed comes back at fit
- **WHEN** a Mermaid diagram is zoomed inline, an edit or a theme redraw makes it fail, and a later edit or redraw draws it again
- **THEN** the fixed diagram is shown at fit, not at the zoom it had before it broke

#### Scenario: A responsive image whose new source fails leaves the viewer at fit
- **WHEN** the viewer is open and zoomed on a `<picture>` image, an edit re-renders it, and the source the browser picks for the new copy fails to load
- **THEN** the viewer stays open on what it showed, at fit, and a pinch under way ends

#### Scenario: Removed media resets an open viewer to fit
- **WHEN** the viewer is open on a document image and the edit removes that image from the document
- **THEN** the viewer stays open, keeps showing the content it had, and resets to fit

#### Scenario: Media removed while the viewer is still loading it
- **WHEN** the viewer has just opened on a document image that has not finished loading, and an edit removes that image
- **THEN** the viewer finishes loading the image and shows it at fit

### Requirement: Selecting another file discards zoom
Selecting a different file, by user navigation or by Follow, SHALL close the viewer and discard all inline zoom for the previous file. Closing the viewer this way MUST NOT move keyboard focus to the previous file's media.

#### Scenario: Follow moves to another file
- **WHEN** the viewer is open on an image and Follow selects a different file
- **THEN** the viewer closes
- **AND** returning to the original file shows its media at fit

#### Scenario: Follow moves no focus to the previous file
- **WHEN** the viewer is open on an image and Follow selects a different file that is still loading
- **THEN** the viewer closes
- **AND** keyboard focus is not on that image or any other content of the previous file, not even for a moment while the viewer closes

#### Scenario: A pinch under way when another file is selected ends
- **WHEN** the user is pinching inline media on touch and another file is selected, and the first file is then selected again
- **THEN** the media is at fit, and the fingers' further moves do not bring back the discarded zoom

#### Scenario: The previous file's media gains no zoom while the next loads
- **WHEN** another file has been selected and is still loading, and a diagram or image of the previous file finishes rendering or loading
- **THEN** it gains no inline zoom controls, no zoom and no control that opens the viewer

#### Scenario: An image file selected again before the next one mounts gets its controls
- **WHEN** an image file is selected again while another file is still loading, and the image was laid out or loaded meanwhile
- **THEN** it offers its inline zoom controls as if it had been shown all along

#### Scenario: The previous file's media opens nothing while the next loads
- **WHEN** another file has been selected and is still loading, and the user clicks media of the previous file still on screen or activates its inline zoom controls
- **THEN** the viewer does not open
- **AND** that media stays at fit

### Requirement: Zoom state is never persisted
Zoom scale and pan SHALL exist only in the page's memory for the media currently shown. They MUST NOT be written to application state, browser storage, personal workspace state, or the URL.

#### Scenario: A reload starts at fit
- **WHEN** the user zooms inline media and reloads the page
- **THEN** the media is shown at fit
- **AND** no zoom value was written to storage or to the URL
