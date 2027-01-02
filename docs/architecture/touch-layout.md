# Touch layout: insets, screen edges and the split

Touch mode lays out from what the platform reports, never from a device name.
Four pieces own it.

**Insets.** `env(safe-area-inset-*)` appears in two places only, the `:root`
definitions of `--device-safe-*` in `src/styles.css` and in the Hub's page
styles (`shared/inset-discipline.test.ts`). A page can rest below scale 1 (the
iPhone Duo rests at 0.75), where the platform's insets and its 16 point
zoom-on-focus threshold are in screen points and CSS pixels are not.
`shared/zoom-free-text.ts` measures the resting scale and writes
`--rest-scale` and `--zoom-free-text` on the root. The insets are divided by
the first, and every text control's size floor reads the second. Rules read
`--usable-top/right/bottom/left`, which are the device insets plus what
`screen-edges` adds.

**Screen edges.** `shell/screen-edges.ts` is one pure function from viewport,
insets, resting scale and whether the page is an installed app to three
answers, and `shell/screen-edges-stamp.ts` is its one writer:

- Where the tab bar goes (`data-tab-bar` on `<html>`): `bottom`, or a rail
  inside a side inset 72 points or wider. `index.html` stamps the same answer
  before first paint, from a script at the top of `<body>`, because the bundler
  links the stylesheet after the head's script. As a rail the bar takes no
  bottom strip: `tabBarBottomInset()` reports only the bottom inset.
- The corner allowance (`--corner-top`, part of `--usable-top`): 18 points
  where a rounded top corner has no inset over it, and 22 on an iPhone Duo's
  cover display, in landscape only. iOS reports no radius, so the rule in
  `shared/corner-allowance.ts` is constants with conditions. It is
  self-contained because the Hub's pages embed its source.
- The status corner (`data-status-corner`, `--surface-top`,
  `--status-corner-width/height`): where a tall top inset holds only a status
  cluster in its right corner, the four surfaces start at `--surface-top`
  and their headers keep the cluster's box free. Overlays keep
  `--usable-top`.
- The screen's values again (`--screen-usable-*`), for a dialog whose element
  is a child of a pane and which opens over the screen: a pane in a split
  sets `--usable-*` to 0 on the sides another pane clears, and Chat's side
  answer and action confirmation take the screen's back.

The same writer marks an installed app with `data-installed` on `<html>`. In
touch mode that makes the root clip, so the body scrolls Preview and the
terminal's transcript and the window never moves: after a fold or an unfold
iOS can stop moving what is fixed with the window's scroll, and the tab bar
then leaves with the document. Code that needs the element that scrolls the
page asks `pageScroller()` in `shared/page-scroller.ts`, never `window`.
- Points again (`--media-viewer-safe-*`), for the media viewer's toolbar and
  caption: they are scaled back by the page's scale, so their rules are in
  points, and `--usable-*` times `--rest-scale` is the inset in points.

**The visible viewport.** `shared/visual-viewport.ts` turns
`window.visualViewport` into screen terms for every consumer (Chat, the
terminal panel, the desktop shell, the media dock, the sheets):
`screenViewport()` gives the visible rectangle, the keyboard's height and
whether the page is magnified, judged from widths so a page resting at 0.75 is
at rest. A keyboard is one height however the platform reports it: the layout
height less the visible height where the keyboard overlays the page, and the
drop from the last unfocused height where the platform shrinks both, with
the root's client height as a floor while a field has focus.
`restLayoutHeight` is the layout height with no keyboard up, and it is what
says which display this is: the split and the screen edges judge by it, so
typing never changes the arrangement, the rail or the corner allowance. While
the keyboard is up in Chat and the transcript would be under 240 px, the
conversation header yields to it (`chatHeaderYields`,
`data-chat-typing-room`), and it returns when the keyboard goes.
Two WebKit faults are absorbed there. A reading that is not a positive
finite size is ignored (`isUsableReading`), and after the layout width changes
a keyboard is believed only while a text field has focus (`mayBeTyping`), and
where the keyboard is known to shorten the window, only while the window is
shortened. The height a viewport has with no keyboard is compared only on a
device with a touch screen (`mayRaiseKeyboard`): a computer's window made
shorter with a field in focus is a shorter window.
`visibleBand()` is for scrolling a control into view: the screen at rest, and
on a zoomed page the part the reader zoomed to, which is where Chat's reveal
puts a question's field.
`shell/scroll-clamp.ts` puts back a window the platform left scrolled past its
document, and the installed app's root is `100lvh` tall so the layout reaches
the screen's bottom edge.

**The reading place.** `shell/reading-anchor.ts` keeps what is at the top of
the Preview there whenever the Preview changes size, whatever the cause and
whichever element scrolls. It notes an anchor (a heading or block near the top,
or a line of a tall block's text) and its distance from the header, only when
the reader's scroll put them there. A `ResizeObserver` on the document and its
panes puts the anchor back after each reflow, before it is painted. The browser's
own scroll anchoring is off for the Preview (`overflow-anchor: none`): Chromium's
answers a change and not its return. Code that scrolls the Preview for the reader
says so: `goTo(element)` for a jump, `readingPlaced()` after placing a scroll
itself, `keepInView()` for a match or heading a lower Preview must keep, and
`keepReading(change)` around a change that lays the document out anew.

**The split.** `shell/split-layout.ts` is the pure layout: from the usable
area, the tab bar's placement, the stored choice and ratios, the visible
height and the active tab, it returns `off`, `side` or `stacked` and the two
pane rectangles. `shell/split.ts` writes them to `<html>` (`data-split`, the
pane properties), owns the control in the tab bar and the divider, and
announces changes through `onSplitLayoutChange`. A viewport is roomy enough for a split by its size in
points, with the tab bar counted whether or not a software keyboard has
hidden it. Preview-bound navigation leaves the active tab alone while
Preview is showing in a pane (`previewShowsBesideActiveTab()`). A navigation
and Find both need Preview on screen at once (`revealPreviewSurface()`), as
Project Search needs Files (`revealFilesSurface()`) and the terminal's new-pane
shortcut needs Terminal (`revealTerminalSurface()`): where the keyboard, open
for the other pane, has hidden the one asked for, that field gives up focus so
the pane is there for the new one, and a change to another tab in that state
shows it the same way. A drag of the divider ends, storing nothing, when the
layout takes the divider away, holds it on a fold or swaps the arrangement
under it. The arrangement is judged with the bar a screen has at rest
(`--tab-bar-height-rest`), not the slim one a keyboard that shortens the
window brings on. The media dock
stays one bar under both panes, its height an input to the layout so the panes
keep their floors above it, and a video's picture stays in Preview while a
pane shows it: the dock holds it while the pane is gone, and
`media/preview.ts` takes it back when Preview is on screen again, in a pane
or on its own tab. Where the platform
reports two segments, the panes take one each and the lower pane of a stack
starts after the hinge (`--split-primary-top`). At rest a hinge with less
than a pane's minimum on either side of it, a short or narrow segment or one
a docked player has taken, leaves one surface (`single: "fold"`): no pane
crosses a hinge. With a keyboard up the panes
are laid out in the visible area and follow it down the page
(`--split-visual-top`), and Files, which has no viewport controller, ends at
the keyboard with them (`--split-primary-bottom`). The viewport reader says
when the keyboard has gone. Focus says only which pane it is for, and that
pane is kept while a keyboard outlasts its field's focus. A surface hidden under
Preview while its find field is typed in (`data-split-primary="hidden"`) is
still the active tab: `chatSurfaceInView()` and the terminal's fit read the
stamp, so Chat is not marked seen and the PTY keeps its grid. Bars and sheets
over Preview (the picker's bar, review mode's sheet, the quote confirmation,
Add to chat's placement) take Preview's own box from `previewOverlayInsets()`:
its pane in a split, or the width beside the side insets and a rail above the
tab bar. Preview's narrow rules apply to a phone-width pane too
(`data-pane="narrow"` on `.preview-shell`, `src/shell/preview-header-width.ts`), and rendered HTML fills the pane, scrolling
inside its frame.

The e2e stand-ins for the iPhone Duo's displays are in
`tests/e2e/foldable-helpers.ts`. Emulation does not reproduce the phone's
resting scale handling, its status cluster or its rotation, so those need the
device.
