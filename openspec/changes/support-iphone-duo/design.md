## Context

See proposal.md for the motivation. This section holds the facts the design rests on.

### What the device reports

Safari, from the Xcode 27.1 simulator and the WebKit post:

| Display | Viewport, CSS px | Insets |
| --- | --- | --- |
| Outer, portrait | 382 by 580, screen 466 by 678 at 3x | all 0, measured |
| Outer, landscape | 594 by 368 | not measured |
| Inner, portrait | 669 by 867 small, 902 large | not measured |
| Inner, landscape | 951 by 585 small, 620 large | not measured |
| Inner, two windows | 385 by 571 each | not measured |

Installed app, read off four screenshots from a real device. Every number here comes from pixel positions in a screenshot, not from the page.

| Display | Viewport | Where iOS draws status | Insets implied by the layout |
| --- | --- | --- | --- |
| Outer, portrait | 466 by 678 | a column on the right edge, about 84 px wide, cluster in its top 233 px | right 84, bottom 34 |
| Inner, portrait | 669 by 951 | a row at the top right, about 180 px wide, ending 68 px down | top about 73, bottom about 33, sides 0 |
| Inner, landscape | 951 by 669 | a column on the right edge, cluster in its top 190 px | right 84, bottom 33, top 73 to 83 |

Measured on the real device with the probe page, 15 December, iOS 27.3. These come from the page, not from pictures.

| Where | Layout viewport, CSS px | Screen, points | Insets the page reads |
| --- | --- | --- | --- |
| Installed, folded, portrait | 621 by 794 | 466 by 678 | bottom 34, others 0 |
| Installed, folded, landscape | 904 by 512 | 678 by 466 | right 84, bottom 34 |
| Installed, unfolded, portrait | 892 by 1159 | 669 by 951 | bottom 34, others 0 |
| Installed, unfolded, landscape | 1268 by 892 | 951 by 669 | right 84, bottom 34 |
| Safari, folded, portrait | 509 by 786 | 466 by 678 | bottom 34 |
| Safari, unfolded, portrait | 892 by 1092 | 669 by 951 | bottom 34 |
| Safari, unfolded, landscape | 1268 by 716 | 951 by 669 | bottom 34 |

- Every page on this phone rests at scale 0.75. `visualViewport.scale` is 0.75 for a page nobody has zoomed, in Safari and installed, folded and unfolded, and the layout viewport is a third larger than the screen. The simulator reported 382 px for Safari's folded viewport. The phone reports 509, which is 382 divided by 0.75. The sizes in the two tables above are screen points. In CSS px they are a third larger on this phone.
- In portrait the installed app's viewport stops short of the screen: 794 of 904 px folded and 1159 of 1268 unfolded. The page reads no top or side inset there. In landscape it covers the screen and reads 84 px on the right.
- `navigator.devicePosture`, `window.viewport.segments` and the posture and segment media queries are all absent, installed and in Safari.
- Not known: whether 0.75 is how this device shows every page or a setting on this one phone, such as Safari's page zoom. Not known either: whether the 84 px inset is in CSS px or in screen points. The status column is about 84 points wide in the screenshots, which is 112 CSS px at this scale.

Six screenshots of the installed app on the same phone, 15 December, with the probe's numbers beside them:

- The insets are in screen points, not in CSS px. The page reads 34 at the bottom, the value every iPhone reports in points, and 84 on the right. In the unfolded landscape screenshot the tab bar pads its right side by those 84 px and that padding is 63 points on the glass. The status cluster reaches about 70 points in from the edge. On a page that rests at 0.75 an inset of 84 points is 112 CSS px.
- The empty band is the status bar iOS gives an installed app whose status bar style is the default. In that style the web view starts below the status bar. The app's pages name no style. In portrait the web view is 109 px shorter than the screen, which is 82 points, and reads no top inset. In landscape it covers the screen.
- The band goes stale. The probe was launched in portrait with the band, kept it folded in landscape (904 by 512 on a 621 px tall screen) and folded in portrait (621 by 794 of 904), and lost it only unfolded in landscape. After a later rotation it had the band in landscape for two seconds, and a later folded portrait reading had no band and an 84 right inset. The screenshots show the band staying in landscape after a rotation from portrait. So the same display and orientation give two different viewports depending on how the app got there.
- Preview pads for no inset at all in touch mode. In landscape with no band its header buttons are under the status cluster.
- The switcher sheet pads for a side inset only on a screen 500 px tall or less. Folded in portrait it runs under the status column.

Two things in the screenshot table need a direct measurement.

- The top inset in landscape. The chat header starts about 83 px down although the status cluster is in the side column and nothing is drawn in that band. Either iOS reports a top inset there, or the app is carrying a stale one.
- Whether iOS draws or reacts to anything in that empty top band, such as a window handle.

### The keyboard

Read off the same screenshots, with the keyboard open in Chat.

| Display | Keyboard top | Composer bottom | Bar above the keyboard |
| --- | --- | --- | --- |
| Inner, portrait | 584 | 516 | floats between them, 528 to 574 |
| Inner, landscape, split keyboard | 391 | 389 | floats over the composer, 333 to 381 |

- iOS shows a floating bar with previous, next and done above the keyboard. In portrait the visible area ends above it. In landscape the visible area ends at the keyboard and the bar covers the bottom 58 px of the composer, including an attached image's chip.
- In portrait the composer has a 40 px blank strip under its buttons. That is `0.45rem` plus the bottom inset, which one CSS rule adds only when a text control has focus and no keyboard was detected. The app detects a keyboard from the difference between layout height and visual height. An emulation that shrinks only the visual viewport does not show the strip. So on this display iOS most likely shrinks the layout viewport too, and the app never learns the keyboard is open. This is an inference from one screenshot.
- In landscape the transcript is left with about 66 px. The empty top band takes 73, the header 50, the finished-work row 28 and the composer 150 of the 389 visible.

The hinge direction is an inference from the screen sizes. The closed device is about half the inner screen cut across its long side, which puts the fold across the middle of the inner display in portrait and down the middle in landscape.

The Device Posture and Viewport Segments APIs were absent in the simulator's Safari with default flags. The WebKit post calls them a developer preview and does not mention Home Screen web apps.

### Zoom

Reported from a real Duo, folded and unfolded: typing zooms the page into the text field, and afterwards parts of the app have the wrong size, sometimes badly. Checked against main at `b8315c6a`.

What the code does while `visualViewport.scale` is not 1:

- `ChatViewportController.apply()`, `desktopViewportGeometry()` and the media dock return early. They keep the last size they measured at normal zoom and ignore every viewport event, including the keyboard opening and closing.
- The terminal panel, the chat configuration sheet and the workspace switcher have no such guard. They size themselves from the zoomed viewport, which is smaller by the zoom factor.

So a zoomed page has two groups of surfaces working from different sizes. Reproduced in an emulated 466 by 678 viewport that reports a scale of 1.14. The pictures of the fault were `mockups/zoom-1` to `zoom-3`, which left with the mockups (decision 14) and are in this branch's history. The same three states after the fix are `screenshots/zoom-duo-at-rest`, `zoom-keyboard-opens-while-zoomed` and `zoom-keyboard-closes-while-zoomed`.

On the Duo the scale is never 1, because the page rests at 0.75. There the first group never measures at all, from the first frame, and the second group follows every change. That is the mismatch the report describes, and it needs no zoom to happen.

| Sequence | Result |
| --- | --- |
| Keyboard opens while zoomed | Chat stays at 678 px with no keyboard state. The composer is at 558 to 678, under the keyboard. |
| Keyboard open, then zoomed, then keyboard closes | Chat stays 348 px tall, the lower half of the screen is blank, and the tab bar stays hidden because `data-chat-keyboard` is never cleared. No surface can be switched until the zoom ends. |
| Zoomed, terminal active, no keyboard | The terminal is 595 px tall and the tab bar still starts at 622, so a 27 px gap opens. It grows with the zoom. |

iOS does not zoom back out when a field loses focus, so one zoom lasts until the user pinches out. On the folded display that pinch is hard to do.

Why the page zooms in the first place:

- iOS zooms on focus when a text control's text is under 16 px. In touch mode the chat composer, the model search and its dropdowns, the files filter, the switcher search and the free-form answer field are at 16 px. The composer has been since #415.
- Seven controls are under 16 px: the find bar at 13.6, project search at 13.12, the conversation rename field at 14.4, the outline filter at 12.48, the terminal login field at 13.6, the media type dropdown at 12.48 and the commit history dropdown at 11.52. In desktop mode on a tablet almost every control is under 16 px.
- The Hub's pages set 14 px on the body and 0.78 to 0.85 rem on their fields, so login, Add workspace and Settings zoom too.
- The terminal types into a hidden field that xterm.js places off screen. It inherits the terminal's text size. Whether iOS zooms for it is not known.
- The viewport meta allows zoom: `width=device-width, initial-scale=1, viewport-fit=cover`. No touch-mode surface is wider than the viewport at 466 or 382 px, so iOS has no reason to shrink the page to fit.

The report says the chat field itself zooms, at 16 px. The probe explains it. iOS zooms a focused field until its text is 16 points on the glass, and this phone's pages rest at 0.75, so a 16 px field is 12 points. Measured after focus, from a resting scale of 0.75:

| Field | Scale after focus | Text on the glass |
| --- | --- | --- |
| 13 px | 1.23 | 16 points |
| 16 px | 1.00 | 16 points |
| 17 px | 0.94 | 16 points |
| 13 px dropdown | 0.75 | no zoom, it opens a picker |

The size that stays put is 16 divided by the resting scale: 21.34 px on this phone, and 16 px on a device that rests at 1.

In Safari the zoom is not consistent. Folded, the first fields zoomed as in the table. After the phone had been unfolded, no field zoomed in that Safari tab, folded or unfolded, with or without `maximum-scale=1`. The installed app zoomed every time, folded and unfolded. So the Safari runs cannot tell `maximum-scale=1` apart from Safari's own behaviour, and the installed app never ran with `maximum-scale=1`: the Home Screen icon opens the manifest's start URL and drops the `?max=1` query. The probe now has a switch on the page that remembers the setting.

#695 measured a 41 px blank band under the composer whenever a field has focus and no keyboard is detected, and could not reproduce #554 from it. The first row of the table above is one way to reach that state. The portrait screenshot from the Duo shows the same band.

### How touch mode is built today

- `data-ui-mode` and `data-active-tab` on `<html>` drive the layout. Each surface is a fixed box pinned to the whole viewport, shown when its tab is active.
- The tab bar is a `<nav>` holding the four tabs and, outside the tablist, the workspace switcher button. On a screen 500 px tall or less it is a 40 px row of icons. Both came with #696.
- Files is an accordion in touch mode, with one pane expanded and the others folded to slim headers. Also #696.
- Each surface pads itself with raw `env(safe-area-inset-*)`. About 40 rules in `styles.css` do this, each on its own. The configuration sheet takes the chat surface's border box, padding included, so it spans the full width and runs under the status column.
- `:root` already defines `--device-safe-top/right/bottom/left` from `env()`, and a hidden probe element resolves them to pixels. Only desktop mode uses them. `tests/e2e/ipad-desktop-viewport.e2e.ts` overrides them to emulate an iPad.
- Preview scrolls the page in touch mode. Files, Chat and Terminal are fixed overlays with their own scrolling.
- `ChatViewportController` sizes Chat from the visual viewport and `tabBarBottomInset()`. `chatViewportMetrics` reports a keyboard when layout height minus visual height exceeds 80 px, or the tab bar's height if that is more. Since #695 the same controller also publishes the composer input's height cap and its one-line fallback, measured against the visible band.

## Goals / Non-Goals

**Goals:**

- One place decides where touch content may go, so a new sheet cannot repeat this bug.
- The same code path on every device. An iPhone with no side inset and a narrow viewport renders as it does today, except where the keyboard rules below apply to it too.
- Duo layouts that tests can reproduce without the device. The mockups made for this change reproduced the three reported states from a viewport size, four insets and a visual height, and the e2e stand-ins in `tests/e2e/foldable-helpers.ts` do the same.

**Non-Goals:**

- Desktop mode. It already pads all four edges from `--device-safe-*`.
- Pairs without Preview, such as Chat beside Terminal.
- A side rail for ordinary iPhones in landscape. Their 59 px insets hold the Dynamic Island on one side.
- A redesign of the Hub's pages. They get the text size floor from decision 12, the insets from decision 15, and a visual check.
- Turning page zoom off. A pinch stays available for people who need larger text. Decision 13 makes it harmless.
- Anything that needs the posture or segment APIs to work.
- Removing the bar above the keyboard. A web page cannot hide it.

## Decisions

### 1. Usable-area properties, and a test that forbids raw insets

Touch rules stop reading `env(safe-area-inset-*)`. They read four properties, `--usable-top`, `--usable-right`, `--usable-bottom`, `--usable-left`, derived from the existing `--device-safe-*`. A discipline test in the style of `shared/app-url-discipline.test.ts` fails the build when `env(safe-area-inset-` appears anywhere but the `:root` definition.

The alternative is to patch the rules we know are wrong. That fixes the screenshots and leaves the cause in place. Forty hand-written copies of the same padding is how the sheet ended up under the clock on two displays.

A second gain is testability. Playwright cannot set `env()` values, and it can set custom properties.

The properties also carry one correction. The device reports insets in screen points and the page lays out in CSS px. Where the page rests at scale 1 the two are equal. Where it rests lower, the properties divide each inset by the resting scale, which `shared/zoom-free-text.ts` already measures and now also writes to the root as `--rest-scale`. The division is made once, in the `:root` definition of `--device-safe-*`, so desktop mode gets it too. On the Duo the 84 point column becomes 112 px and the 34 point strip 45 px.

A pane in a split sets a usable-area property to 0 on the side another pane clears: the top of the lower pane in a stack, the status column's side of the left pane. Everything in the pane inherits that, and that included two dialogs. The side answer and the action confirmation are children of the Chat surface in the document and open in the top layer, over the screen. In a stack the side answer opened 12 px from the top, under the status band, and side by side both were centred on the screen with the status column inside their box. The root now carries its own values a second time, as `--screen-usable-*`, and those two dialogs take them back. The configuration sheet does not: it is laid out in its pane.

### 2. Stamp the tab bar placement from measured insets

A small module resolves the insets through the existing probe and stamps `data-tab-bar="bottom"`, `"rail-right"` or `"rail-left"` on `<html>`. CSS keys the bar's direction and each surface's bottom padding on it. The pre-paint boot script in `index.html` stamps the same value so the first frame is right, and `boot-stamp.test.ts` keeps the two in step. The module re-measures on `resize`, `orientationchange`, and visual viewport resize.

CSS alone cannot do this. A selector cannot compare an `env()` value with 72 px and flip a flex direction.

Sniffing the user agent would be shorter. The spec rules it out, and WebKit's post asks for feature detection.

The threshold is 72 points on the screen. It sits between the 59 a landscape iPhone reports on both sides and the 84 the Duo reports on one. The rule catches both Duo cases with a status column, folded and unfolded in landscape. Unfolded in portrait has no side inset and keeps the bottom bar.

The inset is judged as the device reports it, in points, not in CSS px. On a page that rests at 0.75 a landscape iPhone's 59 points would be 79 px and pass a threshold written in px. The pre-paint script reads `env()` through an element it adds to the root and removes again, which gives points with no correction. The module reads the corrected inset and multiplies by the resting scale.

The placement, the corner allowance in decision 22 and the status corner in decision 23 are one pure function of the viewport, the four insets, the resting scale and whether the page is an installed app. One writer stamps all three before the split is laid out, since the split's panes start where they say.

### 3. Anchor the rail to the bottom

The system grows its status cluster down from the top of the column. It ends about 233 px down on the outer display and 190 px on the inner. Safari starts its own buttons at about 193 px on the outer display. Folded, four 56 px tabs and the switcher button anchored above the bottom inset start at about 364 px. Unfolded in landscape the rail also holds the Split control and starts at about 300 px. Both leave room and put the tabs under the thumb.

The screenshots of 15 December put the cluster higher than that: it ends 157 points down folded and 100 points down unfolded in landscape. A rail cell is 56 CSS px, which is 42 points on a page that rests at 0.75. Five cells folded start 434 points down and six unfolded start 383 points down, so the rail has more room above it than the first numbers gave.

The rail has no background of its own. The surface beside it already paints under the column, and the status cluster above the rail sits on the same colour.

While the composer has focus the bottom bar hides, and the rail hides with it. The keyboard covers the lower part of the column, which is where the rail is.

There is no API for the cluster's height. If a real device shows the cluster reaching the tabs, the fallback is one attribute: stamp `bottom` and the bar returns to where it is today.

### 4. One layout function, two pane boxes

A pure function takes the viewport size, insets, bar placement, split choice, stored ratio, keyboard-visible height and reported segments. It returns the arrangement and two rectangles. A thin writer puts them on `<html>` as `data-split="off" | "side" | "stacked"` and custom properties for the primary pane and the Preview pane. Surface rules position themselves from the pane they are in. This is the shape `chatConfigurationPickerGeometry` and `desktop-viewport.ts` already have.

Media queries cannot do this job. They see the viewport, not the insets, the stored ratio, or the keyboard.

Whether a viewport is roomy is judged in screen points: the usable area in CSS px times the resting scale from decision 12. The Duo's installed app rests at 0.75, so its folded display is 621 by 904 CSS px. In CSS px that passes the stacked shape, and a folded phone would get two panes. In points it is 466 by 678 and stays single. Pane rectangles, the minimums and the snap distance stay in CSS px, because they are written into CSS.

The writer also says when the Preview pane is 640 px wide or narrower (`data-split-preview="narrow"`). Preview's header and metadata card have a phone layout behind a `max-width: 640px` media query, and a media query reads the window, not the pane. The same rules are repeated under the attribute.

Segments are read in the same function when `window.viewport?.segments` exists and has two entries. Then each pane takes a segment, and a hinge with width lies between the panes: the writer gives the lower pane of a stacked split its own top (`--split-primary-top`), as Preview's left edge is its own in a side split. Otherwise the stored ratio applies. The default puts the divider on the viewport's centre line, not at half of the usable area. In landscape that gives Chat 475 px and Preview 391 px beside the 84 px status column. In portrait the tab bar sits under the bottom pane, and halving what is left would put the divider off the fold. The `change` event on `navigator.devicePosture`, where present, triggers a recompute. Nothing else touches these APIs, so a change to the preview APIs is a change to one function.

Two cases came out of review. The keyboard's field can be Preview's own, its find bar. When a stacked split has no room for two panes of 300 px above the keyboard, the function then keeps Preview and gives the surface under it no height, and the writer hides that surface (`data-split-primary="hidden"`). Hiding Preview there, as for a field in Chat, would have taken the field the reader is typing in. And a reported hinge keeps the divider while typing as long as each pane has its 300 px on its own side. When one does not, the split shows one surface, since the stored ratio would put the divider inside the hinge.

Safari on the unfolded Duo leaves about 461 usable points in landscape after the tab bar and home indicator. The side-by-side minimum is 460 points so the split fits there.

Chat hides the bottom tab bar while its input has focus. A 950 by 510 window has only 454 px under a 56 px bar. Judging it by the visible bar made it split the moment the input took focus. The layout now uses the visible bar to place the panes and the space the bar normally reserves to decide whether they fit.

A reported hinge is in the page's coordinates, while the panes are laid out from the visible area's top once a keyboard is up. The writer added the pan to a hinge that had not moved: a hinge at 575 with the visible area 100 px down the page put the divider at 675. The segments are now moved into the visible area's coordinates before the layout runs, so the pan the writer adds puts the divider back on the hinge.

A third round was about the surface that waits under Preview's find, which is hidden and is still the active tab. Two readers took the active tab for what is on screen. Chat's own test of whether it is in view said yes, so a reply that landed there was marked seen, on the Chat tab and in the Hub's switcher, before anyone saw it. The test now reads the hidden stamp, and Chat watches the stamp so its return runs the usual acknowledgement. The terminal's fit ran on a pane with no height, and a fit there is one row: the PTY was told so and a full-screen program redrew for it. A terminal hidden that way keeps its grid, and its pane's size change refits it on return. The same round found that a stack collapsed by the keyboard cleared the visible area's edges, so Files, alone and typed in, fell back to the whole window. The writer keeps those two properties while Preview is hidden for typing. And a divider held by a fold now says `aria-disabled="true"`: it said it with an empty attribute, which a screen reader does not read as disabled.

Writing the terminal test turned up one more. Escape leaves the Terminal tab in touch mode, which was right while the terminal was the only surface on screen. Beside Preview it took an Escape typed in Preview's find field and switched tabs with the find bar still open. An Escape from inside Preview's pane is now left to Preview.

A fourth round found three places that still measured from the wrong box. The outline is Preview's, but it hangs beside the pane in the document, so a field in it, the heading filter, was taken for the active surface's: its keyboard hid Preview and the outline with it, the field included. The function is now told the outline's fields are Preview's, and the terminal's Escape leaves the outline alone as it leaves the pane. A drag of the stacked divider read the pointer on the page while the layout ran from the visible area's top, so under a keyboard that had moved that area the divider jumped by the pan. The pointer is now moved into the layout's coordinates. And Chat's controller capped a draft at 40% of the band it measures, which in a stack is the whole window: in a 320 px pane the input could grow taller than the pane. It now takes off what Preview has above the pane before it sets the caps.

A fifth round found two things the function was not told. A docked player sits on the tab bar or on the keyboard and takes its room from the panes, and the function sized a stack as if it were not there: the divider could go down until the lower pane was behind the player, and an expanded player could cover the pane and the divider with it. The dock's height is now an input. The panes end at its top, each floor is kept above it, and where an expanded player leaves less than two panes they share what is left with the divider between them. The dock does not change which arrangement a viewport has room for. A reported fold holds the divider under a player that leaves the lower pane its 320 px. The other was Find. A stacked split with the keyboard open for the other pane and no room for both has Preview out of sight, and the tab bar's rule for a split, leave the active tab alone, left it there: the shortcut was taken and the find field could not take focus in a hidden pane. Find now asks for Preview on screen. In that state the split takes focus from the field that has it and lays the panes out as they are with no keyboard, so the find field can take focus, and from then on the keyboard is Preview's. Testing that turned up the same fault the other way round. With Preview's find holding the keyboard and Files waiting out of sight under it, Project Search was already on the active tab, so nothing changed and its field could not take focus. It asks the split for its pane the same way.

A sixth round corrected both. Under a reported fold, the fifth round let an expanded player move the divider off the hinge so the panes could share what was left, which put a pane across the hinge, and the fold's rule is one pane a segment with nothing over the boundary. A player that leaves the pane under the hinge less than 320 px now leaves one surface, the active one, in the room above the player, as a keyboard does. Preview comes back when the player is made smaller. Until then a pick from Files goes to Preview's tab, since nobody can say when that will be. And Project Search asked for its pane only when Files was already the active tab. From Chat or Terminal the tab changed under Preview's find and the new tab was as hidden as the old. Any change to a tab in that state now shows it: the find field gives up focus, whichever shortcut asked.

A seventh round was about the divider and what stands beside the split. Where an expanded player leaves under two floors the divider sits in the middle, and it still read as movable: a drag or an arrow key changed nothing on screen and rewrote the stored ratio, so making the player small again put the divider somewhere the reader had not left it. It is held there now, as a fold holds it, with a range of one point and `aria-disabled`, and a key that cannot move a divider at the end of its range stores nothing. The terminal's transcript covers the window and made the shell and the tab bar inert. The divider is a sibling of both, so it stayed a Tab stop under the transcript and took the arrow keys. It is parked with them. And the outline again: it is Preview's, and the tracker that routes Find by where the reader last worked did not know it, so Find after a tap in its filter searched Chat. The tracker counts the outline as Preview.

An eighth round found a reported side hinge exempt from the 320 px minimum. With segments 240 and 720 px wide the split made a 240 px pane, and the divider's value sat below its own minimum. The panes never cross a hinge, so where either side of one is narrower than a pane there is one surface, the answer a tall player under a stacked hinge already gets. The reason is named for the fold now and not for the dock, and a file pick goes to Preview's tab while it lasts. A held divider's range is the one place it can be, so the value assistive technology reads is never outside it. The same round found the cap on Chat's input undone in a stacked pane. The cap was set from the pane's height when the viewport changed, and from the window's when Chat's own chrome changed height: a notice or the work dock resizing let a long draft take the pane again. Both paths use the pane's heights.

A ninth round asked for the same minimum on both sides of a stacked hinge at rest, which the eighth had left out on purpose: the laptop posture on the scale-1 form of the display leaves 240 px under the hinge, and the unit case had that number in it. The device does not. Its page is 892 px tall in that posture and the lower segment keeps about 340 px above the bar. So the rule is one rule now: at rest, a hinge with less than 320 px of the visible area on either side of it, in either arrangement, with a docked player or without, leaves one surface. The round also found the split letting go of the keyboard too early. The split believed the reader's keyboard only while a text control had focus, and a press on a button, Find's Next for one, can take focus before an overlay keyboard has gone. The panes then ran to the bottom of the window, under the keyboard, and a match the find stepped to could count as visible there. The reader says when the keyboard has gone, as it does for Chat. Focus only says which pane the keyboard is for, and that pane is remembered while the keyboard outlasts the field. When Find or Project Search asks for the hidden pane, the pane asked for is the one remembered.

A tenth round found two more ways into a state the layout had ruled out. A fold reported while a finger is on the divider holds the divider on the hinge, but the drag went on in the handler: the pointer stayed captured, and letting go stored the position under the finger as the reader's ratio, a ratio they never saw. The drag ends when the layout takes the divider away or holds it, and nothing is stored. The other was a search result picked in Files while the keyboard, open for the search field, had hidden Preview in a stacked split. The pick left the active tab alone because the split was on, so the document loaded and the match was scrolled to in a pane nobody could see. A navigation to Preview and Find now ask the same thing through `revealPreviewSurface()`: where the pane is hidden for the keyboard it is put back, as it already was for Find.

An eleventh round found the keyboard changing the arrangement after all, through the tab bar. The arrangement is judged on the resting height less what the bar reserves, and the bar's height was read from the stylesheet as it stood. A keyboard that shortens the window to 500 px or less brings on the short screen's slim bar, 40 px for 56, so a usable area 724 px wide and 714 tall read as 730 tall: taller than wide, a stacked split, and stacked is off by default, so Preview left while its find field was being typed in. The stylesheet now names the bar of a screen that is not short, and where the resting height is over 500 px that is the one the arrangement is judged with. The same round found the drag that a fold ends still alive across a rotation with both splits on. The divider is there before and after, so nothing was held, and the finger's release on the new axis was stored as the other arrangement's ratio. A drag belongs to the arrangement it began in and ends, storing nothing, when that changes.

A twelfth round found focus on a slider read as typing. The split asked whether the focused element was an input at all, so focus going from Preview's find field to the player's position slider, before the keyboard had gone, made the keyboard the other pane's and hid Preview. It asks what the viewport reader asks, whether the element takes text. And a drag the platform cancels was handled as a release: the position of an event that was never a release was stored. A cancelled drag stores nothing and the divider goes back to the ratio it had.

A thirteenth round found Escape leaving the Terminal tab with Preview's find bar still open beside it. The terminal lets an Escape typed in Preview's pane go to Preview, but focus can move on from the find field to the divider, which is in neither pane, and there the terminal took the key and changed tabs before find saw it. While Preview's find bar shows beside the terminal, the Escape that would leave the tab closes the bar. The terminal's own sheets and dialogs still take Escape first.

A seventeenth round found the same with the outline. Open beside the terminal, with focus moved on to the divider, it stayed open while Escape changed tabs: the terminal stopped the key before the outline's own handler saw it. The Escape that would leave the tab is left to the outline while the outline shows, as it is to the find bar.

An eighteenth round found three more in the split. The terminal's new-pane shortcut did nothing in a session where the Terminal tab had never been opened: the panel is hidden until then, and the shortcut gave up on a hidden panel as it does on a desktop. In touch mode it now opens the tab, whose first terminal is the new one. The reading position is noted during a scroll only while the window has the size the layout was written for, and that size was recorded only when something was written. A stack made wider writes nothing, so every note of a scroll after it was refused, and leaving the split before the scroll rested put the reader back where they were before the window widened. The size is recorded whenever the layout is measured. And the slash-command list took its height from the screen: 304 px above the composer of a Chat pane 320 px tall, with its first commands cut off at the pane's top where no scroll reaches. In a stack its share is of the pane's height.

CI found a fourth on a slow runner, in the test for a terminal hidden under Preview's find. A keyboard hides the tab bar, and Chat's controller shows it again a frame after the keyboard has gone. The terminal sizes itself on the keyboard's own event and took the bar's height as it found it, which was none: for a frame or two it was 7 rows taller, and a program running in it was resized twice. Main has the same formula, so the terminal's own keyboard did this before the split existed. With no keyboard the terminal now takes the bar's inset as it is when the bar shows (`tabBarRestingInset()`). The test's program looks at its size every 20 ms and not every 100, so the two frames are seen on a fast machine too.

A nineteenth round found four places where two things that each worked met. The outline's sheet in a pane pads for the top inset, and it padded for all of it wherever it started: 18 px down the inset it put its heading 18 px low, and under an open find bar, clear of the inset already, a whole inset low. It pads for what its position leaves. The same sheet starts under an open find bar, and was told when the bar showed, hid or moved, but not when it grew: the count "No results" takes a row of its own in a narrow pane, and the bar's lower row and Close went under the sheet. The bar's box is observed. The switcher folds its status card and footer away when the visible area is under 280 px, and its sheet starts under the top inset: on the unfolded display in portrait, 380 px above a keyboard left the sheet 259 and nothing folded. It goes by the sheet's own height. And the docked player pads for the screen's bottom edge when no bar is under it and nothing is hidden below the visible area, which is also true above a keyboard that shrinks the window: it then stood higher than its controls need by the bottom inset less its own 6 px, and a stacked split measured that room as the player's. It does not pad while a keyboard is read.

A twentieth round found two more, and two that end in the spec's words. The terminal's shortcut for a new pane, pressed with the panel closed, opens the Terminal tab and stops, since a tab opened for the first time opens with its one new terminal. A closed panel can hold saved terminals: desktop layout hides the panel without ending its sessions, and touch layout comes back to it hidden. The tab then brought those back and the shortcut added nothing. It now adds the new pane whenever opening the tab restored any. The Files filter's three modes were one row that could not shrink or wrap. In a pane 320 px wide with the text twice its size the row ran to 361 px, and Changed was cut off where no scroll reaches it. The group may now shrink to the toolbar's width and wrap its modes. The same was true on a 320 px phone before this change. The split is what puts a 320 px pane on a wide screen.

The same round read the spec's "usable area" as starting below the whole top inset, and under a status band it does not: the surfaces start 18 points down (decision 23), and the split judges the shape of the room its panes get. A 740 by 830 window with a 90 px band has 756 px for the panes, taller than wide, and splits stacked. Judged from below the band it would be 684 px, wider than tall, and would put two 370 px columns in room that is taller than it is wide. On the Duo both readings give the same answer. The spec's terms now say where the usable area starts under a band, with a scenario for that window.

A twenty-first round found two. Side by side under a status band, the surface on the left kept the cluster's 150 points free in its header though Preview was the pane under the cluster. At 320 px Chat's header had 55 px left for the conversation picker. A stacked split already set the reserve to nothing for the lower pane, and a side-by-side split now does it for the left one. The Duo has the band in portrait, where it stacks, so this is for a band on a display wider than tall. The other is Preview's own divider between Source and Rendered. It lets neither be under 160 px, and in a container shorter than both its least ratio is above its greatest: any drag ended at one clamped ratio and stored it over the reader's. That code is older than this change, and a Preview pane 320 px tall in a stacked split is what makes the container that short. A drag there now starts nothing.

A twenty-second round found three, and checking the third found a fourth that was older and worse. Several things in Chat size themselves by a share of its visible height: the slash-command list, the Plan usage readout, the question panel and the work dock. In a stacked split the surface is shorter than that height, and the eighteenth round had given the pane's height to the command list alone. The readout, opened from the header of a Chat pane 320 px tall, still capped itself by the whole screen and ended under the pane's edge. The stacked split now sets one property on the surface, `--chat-pane-height`, and all of them read it before the visible height, so the next one that sizes this way has one name to use. The switcher's build line could not wrap inside a word: a branch name with no hyphen or slash ran off the sheet with the commit at its end. It may now break anywhere.

The third said the reading position was written to the wrong scroller on the way from a split to the Preview tab with Source and Rendered both open. It was written to the right one. What was wrong is that Preview alone showed nothing in that layout: in touch mode the shell is as tall as its content, the two-pane layout takes what height is left over, and left over from nothing is nothing. The document was 0 px tall behind a header, on this branch and on main alike. In a split the pane has a fixed box, so the layout worked there, and the split is the way in: pick Side by side in Preview's pane, tap the Preview tab or fold the phone, and the document is gone. Preview alone in that layout now takes the height the page leaves it, from the surface's top to the tab bar or a docked player, and its panes scroll as they do on a computer. Its header had also been pushed down by the top offset it sticks at while the page scrolls, over the layout chooser, which on a phone could no longer be tapped to get back to Single. In that layout the offset is 0, as it is in a split's pane. The position then carries as it should, since the Rendered pane is the scroller in both places.

A twenty-third round found two. Chat's prompt rail is centred on the surface and is as tall as its dots, twelve at most. On a surface 390 px tall, the unfolded display in portrait with a keyboard up, twelve dots started 76 px down, under the clock, and the reserve in the corner is 109 px. Starting the rail at the inset alone would have put its last dots over the composer, beside Stop. The rail is now kept on the transcript: the script gives the transcript's top and bottom from the surface's top and the number of dots, and the stylesheet clamps the rail's centre between them and below the top inset. With less room than twelve full dots need, the dots close up, down to 0.6rem each, and all twelve stay reachable. Under that the oldest are cut off at the top and the scrub passes them over. The rule is the same on every touch device, since the rail is centred the same way on all of them.

The other was in last round's fix. The reading position is noted as a block of the document under the reading line, found by probing 120 px in from Preview's left edge. With Source and Rendered side by side that point is in the Source pane, so the block noted was a line of Source, and its movement was applied to Rendered. Last round's test passed because Chromium keeps a scroller's place through a change of width by itself. With Source wrapped and read to its end, the wider pane unwraps it, its scroll falls back, and Rendered went from section 13 to section 61. When the Rendered pane is the scroller, the probe is taken inside it and a block outside it is not accepted.

A twenty-fourth round found two. One is the find bar in a narrow pane under the status cluster, told with the bar's own notes further down. The other is the terminal in a stacked split, hidden while the keyboard is up for Preview's find and not fitted while hidden. When the keyboard closes, the split hears the viewport's event first: it puts the terminal back and announces a resize from inside that event, before the terminal's own listener has written the height the screen now has. So the terminal was fitted once to its pane's top and the height under the keyboard, 120 px in the test, and a frame later to the right one. The program in it never saw the short grid, the PTY being told only after the second fit, but xterm had cut its buffer to it, and with the scrollback full the 28 oldest lines were gone for good. The terminal's resize handler now reads the viewport before it fits.

The stacked divider's touch strip extends 14 px into Chat. Its header leaves at least that much space above the first row so a tap at the top of the Plan usage chip reaches the chip.

A fifteenth round found two more. The terminal's shortcut for a new pane asked only whether the panel had been closed, and in touch mode a panel can be shown and out of sight: with another tab in front, or under Preview while its find field has the keyboard in a stacked split. There the shortcut made a terminal, or opened the session sheet, where nobody could see it. It asks for its surface first through `revealTerminalSurface()`, as Project Search asks for Files. And a keyboard that leaves exactly two typing panes, 600 px, gave the divider a range of one place and still let a drag begin, so a release stored that forced place as the reader's ratio and the split came back off centre when the keyboard closed. A divider whose range is one place is held, the same as one with less room than that.

A sixteenth round found one more in the drag. The divider took any pointer put down on it, so a second finger landing on it during a drag became the drag's pointer, and lifting that finger stored its place as the ratio while the first finger was still down. The divider keeps the pointer it has until that pointer lifts or is cancelled, and ignores a second one.

### 5. Split on by default side by side, off by default stacked

Side by side on the unfolded display gives two panes that are each wider than the folded phone's usable 382 px.

Stacked in portrait was first drawn with a 73 px band lost at the top and Files as a stack of panes. That gave two panes about 390 px tall, each with a header taking a third of it, Chat with two and a half lines of transcript and Files with its list cut off. As built it is not cramped. The surfaces start in the band (decision 23) and Files is #696's accordion, so on the phone the panes are 400 to 460 points tall: Chat shows its header, the conversation and the composer, and Files lists eleven rows. The captures are `split-portrait-chat-preview` and `split-portrait-files-preview`.

It is still off until the user turns it on. Held upright, the display gives one surface a full page, which is what a reader or a long conversation wants, and the stacked split is the natural fit for a half-open laptop posture. The two arrangements keep separate choices.

### 6. Preview scrolls in its pane only when split

Alone, Preview keeps scrolling the page. That is today's behaviour on every phone, and it keeps the status-bar tap and Safari's collapsing chrome. In an installed app the page is scrolled by the body and not by the window, for the reason decision 24 gives. In a split, Preview becomes a contained scroller, as it is in desktop mode. On the change between the two, the layout module carries the first visible block across so the reader stays put.

Making Preview a contained scroller everywhere would give one scroll model. It would also change how the app feels on every iPhone, which is outside this change.

The block the reader is on is noted when Preview's scroll comes to rest, not at the moment the arrangement changes. A fold has already resized the window by the time the change is seen, and the pane's old box no longer holds the document, so a reading taken then lands a section or more off. A scroll that has not come to rest yet is read at the change only when the window kept its size, which covers the split control, a tab switch and the keyboard. A hidden pane forgets its scroll position, so the note is also what brings Preview back after a stacked split hides it for typing. Rest alone was not enough. A scroll with momentum reports for a second or more and does not rest in that time, so a fold in the middle of one put the reader back where the scroll began. The block is also noted every 100 ms while a scroll goes on, as long as the window still has the size the layout was written for.

A position cannot be put back into a hidden Preview. Turning the split off beside Chat hides the pane, so the position is owed and is put back when Preview next shows, on its own tab or in a pane again. A document rendered in the meantime starts at its top, as it always did.

A live reload of the document being read replaces its blocks and leaves the scroll offset alone. The noted block is then no longer in the document, and the next change of scroller had nothing to put back: a reader who had not scrolled since the save landed at the top. Preview's content is watched for that. When the noted block has left the document, the position is noted again from the new one, 120 ms after the reload. A reload while Preview is hidden still starts at the top, because a pane that is not laid out has no position to read.

The block under the reading line is found with a hit test, and a rendered diff keeps its lines in a shadow root: the hit test returned the diff's host element, which is no block, so nothing was noted and a reader in a diff went back to the top on every change of scroller. The hit test now goes on into shadow roots, and a block counts as Preview's when it is in Preview's tree or in a shadow tree under it.

The hit test is made near the pane's left edge, where prose begins, and looks for a block: a paragraph, a heading, a row, a picture. A diagram is drawn in the middle of a box as wide as the pane, so inside a tall, narrow one every probe lands in the box beside the drawing, which is none of those. Nothing was noted, and the block noted before stayed: the paragraph above the diagram, with the offset it had then, so a move to Preview's own tab put the reader back there. Where no probe finds a block, what the first probe was in is the place.

The hit test took the topmost element at each point, and that is not always the document. In a pane 320 px wide the find bar is as wide as the pane and the outline is a sheet over what is left, so every probe hit one of the two. Find stepping down the document match by match then moved the reader with nothing noted, and a move to Preview's own tab put them back where the last note was made, 21 sections up in the test. The probe takes the first element at the point that is inside Preview, whatever lies over it.

The pane is `position: fixed` with its own overflow. That makes it a stacking context, so the outline, which is a sibling of Preview and not a child, is lifted above the pane in a split and starts below an open find bar. Code that scrolls Preview asks for its scroll root on each call, so find, outline navigation and history restore follow the pane or the page, whichever scrolls at that moment.

### 7. Consumers read the pane, not the viewport

`ChatViewportController`, the terminal panel's visual-viewport sizer and the configuration sheet take their box from the pane their surface is in. `tabBarBottomInset()` returns 0 when the bar is a rail. The sheet uses the pane's content box, which fixes the reported bug on both displays. Modal dialogs clamp their position and size to the usable area through the same properties. The outline's sheet is as wide as the Preview pane and pads for no side inset there, since the pane already clears it.

Checking each overlay on the folded display and on the unfolded one in portrait found seven that the properties alone did not fix. The side answer and the action confirmation were centred on the whole screen and ran under the status column: both are now centred and sized between the side insets. The worktree dialog and its confirmation did the same and started at a fixed 24 px: they are laid out in the usable area, on the workspace page and on the Hub's pages, which now define the usable right, bottom and left. The outline's sheet reserved the rail's height as a bottom strip and padded twice for the side insets: it now fills the surface. The terminal transcript scrolls the page, so its lines ran through the top inset: a strip in the terminal's colour covers it. The stale-client notice pads its message and Reload by the usable area and ends beside a rail, so the rail's tabs stay in reach while it shows.

Two more came out of review. The transcript's Done footer is fixed over the end of the page, and the text kept clear of it by the tab bar's height, which is zero beside a rail: the newest lines sat under the footer at maximum scroll. The text now keeps clear by the footer's own measured height. And the media viewer's toolbar and caption are scaled back by the page's scale so they keep their size on screen, which puts every length in their rules in points. Main read `env()` there, which is in points. The usable-area properties are CSS px, a third larger on a page that rests at 0.75, so the viewer multiplies them by the resting scale first. Without that step its chrome sat a third further in from each inset: 19 px off centre beside the folded display's status column and 36 px low under the unfolded display's band.

And two after that. Chat puts Send beside the input in a short band when it has 600 px for the row. It measured its pane, and a status column on Chat's side of the screen is inside the pane: 634 px of pane held 522 px of composer, and Send was cut off. The measure is the pane less the side insets the surface pads by. The Hub's Add workspace, Create workspace, rename and credential dialogs were centred on the screen, 480 px wide, and ended 41 px inside the folded display's status column. Their box is the usable area now and the browser centres them in it.

The media dock stays one bar under both panes, beside a rail or above the bottom bar, and both panes end at its top, compact or expanded. A video's picture stays in Preview while Preview is on screen, which in a split is every tab. Before the split, touch mode moved the picture to the dock whenever the active tab was not Preview, and in a split that left an empty frame in the pane beside a thumbnail in the dock. The dock takes the picture when Preview goes: a fold, the split turned off, a stacked split hidden for typing. It takes it in the step that writes the layout, so the picture is never drawn hidden, which is when WebKit pauses a video. When the pane comes back and still shows that clip, Preview takes the picture back, unless the dock was expanded to show it. Without that step an unfold left the pane with an empty frame and the picture in the dock. A change of mode was the one case left that took the picture whatever followed: the dock parks it because every surface moves, and it did so after the split had already shown Preview beside Chat and Preview had taken the picture back. A switch to touch layout that lands in a split leaves the picture in the pane. The last case was Preview's own tab. With the split turned off beside Files the dock has the picture, and a tap on Preview's tab showed the clip's frame empty with the picture still in the dock: Preview took the picture back only when a pane returned, and its own tab is not a pane. That is what any phone did before this change after leaving Preview and coming back, so the rule is now one rule for both: when Preview is back on screen showing that clip, in a pane or on its tab, it takes the picture, unless the dock was expanded.

The panes also follow the visible area down the page. The installed app in the simulator, unfolded, with the Chat keyboard up in a side-by-side split:

| | Window | Root's client height | Visual viewport | Preview pane |
| --- | --- | --- | --- | --- |
| At rest | 951 by 669 | 648 | 951 by 669 | 18 to 635 |
| Keyboard up, first build | 951 by 337 | 648 | 337 tall, 311 px down | 293 px above the visible area, its header off screen |
| Keyboard up, as built | 951 by 337 | 648 | 337 tall, 311 px down | 18 to 337 of the visible area |

A fixed box is placed in the block the page is laid out in, which keeps its 648 px, and the keyboard shows the lower 337 of them. Chat already took its top from the visual viewport's offset. The split now does the same: with a keyboard up it lays the panes out in the visible area and adds the offset to every top it writes, Preview's, the divider's and the lower pane's in a stack. It listens for the visual viewport's `scroll` as well as its `resize`, since the pan is a scroll. With no keyboard the offset is not used.

The split tells a keyboard by the reader's one keyboard height, which a pan does not change. It first compared what is covered below the visible area with 80 px, and on a platform where the keyboard overlays the page that shrinks as the pan grows: 520 px visible, panned 310 px down a layout viewport of 892, leaves 62.

Three more consumers read the window where they needed the pane or the rail, found in review. The preview's deferred image viewer asks whether Preview is the surface in front, and in touch mode that was only its tab: it now counts a pane too. Chat's full-area shell output took its work area from a bottom bar or a left rail and ran over a right one. The find bar's compact and wrapping rules were media queries on the window's width, so a 320 px pane in a 1268 px window got the wide layout: in a split the find slots are size containers and the same rules go by their width.

A second round found two more. Files has no viewport controller of its own, so in a split it kept the window's whole height with a keyboard up. Project Search's field could sit above the visible area and its results ran under the keyboard, while Preview beside it ended at the keyboard. While a keyboard is up the writer now gives the primary pane's bottom too (`--split-primary-bottom`), and Files takes its top and bottom from the split as Preview does. And Chat puts Send beside the input in a short band that is 600 px wide or more, which it judged by the window. That row needs 508 px, so in a 320 px pane Send went past the pane's edge. It is judged by Chat's pane now.

The outline's sheet is lifted over Preview's pane in a split, and the pane holds the find bar. The sheet was started 3.75 rem down to leave room for an open bar, which assumed the bar sits at the pane's top. It does only once the document has scrolled: at the top it sits under the header, two rows tall in a narrow pane, and the sheet covered it whole. The outline now measures the open bar and starts under it, and measures again when the bar opens, closes or moves with a scroll.

The outline's other form, the rail beside a wide pane, had the same fault in a corner. It hangs at the pane's right edge from just under the header, which is where an open find bar keeps Previous, Next and Close, and it is lifted over the pane as the sheet is. The rail starts under the open bar too.

The rail cleared the bar where the bar was when the rail was laid out, and only the sheet was laid out again on a scroll. Find opened with the document scrolled has its bar at the pane's top, over the header, and the rail hangs from the header. Scrolled back to the top, the bar is under the header and was under the rail. A scroll that moves the bar from where it was measured lays the rail out again.

The shell output window had been taught that a rail in the right inset already keeps it out of that inset, so it pads for none there. A rail in the left inset, the cover display turned the other way, got no such answer and the output began 112 px in. It has the same answer now.

Under the status cluster the find bar hangs below it. It first sat beside the cluster, kept to the width the cluster leaves, 692 px on the inner display in portrait, and wrapped there when the text was large. A twenty-fourth round of review found where that fails: a Preview pane 320 px wide leaves 146 px beside the cluster. At the usual text size the bar folded into four rows of that width, though with the document at its top it hung below the cluster already, and with the text doubled its buttons left the pane on the left. The slot the bar hangs from now stops at the cluster's lower edge, so the bar has the surface's or the pane's whole width at every text size, with the document at its top or scrolled, and the rule that kept it beside the cluster is gone. The cost: with the document scrolled the bar no longer lies over the header's first row but under the cluster's line, over the header's lower edge and the first lines of the document.

A pane of a split had the same fault with the same text. The rules that tighten the bar and wrap it went by a width in px, 480 and 360, of the window and, in a split, of the pane. Every size in the bar is in rem, so with the text doubled the six buttons and the field's least are 435 px, and a pane 416 px wide, over the cutoff, kept one row and clipped the last of them. The slot is a container in every touch layout now and the cutoffs are 30rem and 22.5rem of it: 480 and 360 px at the usual text size, twice that with the text doubled. They are measured on the surface, which a rail or a split makes narrower than the window.

The configuration sheet takes the Chat surface's content box. Unfolded in portrait the surface pads 24 px at its top, not the 109 px of the inset, because its header shares the band with the status cluster (decision 23), and a sheet as wide as the surface cannot share it. With two models the sheet is short and never reached the band. With the keyboard up for its search field, or a long list, it grew to the surface's padding and put Done under the cluster. Its top limit is the surface's padding and the height the cluster takes below that, which is 0 in a pane under Preview.

The terminal's session sheet is placed on the panel's padding box, so the room the panel's padding keeps for its content was not kept for the sheet. Folded, with the tabs in the right rail, each row's Kill button was under the rail, and the rail is stacked above Terminal: a tap there changed tabs. The sheet keeps to the panel's content at the sides and ends at the rail.

Keeping to its panel left the sheet modal over the terminal and no further. Beside it in a split, Preview and the divider are outside its backdrop, as the tabs always were, and a press there worked while a dialog marked modal stayed open behind the focus. Leaving the Terminal tab already closed the sheet. A press or focus that lands outside the panel now closes it the same way, the pressed control gets the press, and focus stays where it went. Making Preview inert was the other answer: it would leave a pane in full view that does nothing when touched, on a screen where the reader has two panes to work in.

Two smaller things came from the same round. On a screen 500 px tall or less the bottom bar drops its labels to become a slim row of icons, and that rule reached the rail, whose 44 px cells still hold an icon and a name: the rail keeps the names, set a little closer to the icons. And the label the prompt rail shows under a finger was up to 352 px wide in a Chat pane of 320, hung from the pane's right edge, so the surface clipped the start of the prompt it names. Its width is capped by the pane, so the end is what the ellipsis takes. The test for that label found the rail itself under the divider: the divider's strip takes touches 14 px into each pane, and the dots sat in those 14 px, so a touch on a dot moved the divider. In a side-by-side split the rail, its label and the strip the transcript keeps clear for them stand 14 px further in.

Desktop mode's chat panel has a guard that collapses the panel when the work row is too narrow. Touch mode hides the work row behind Chat and shows it again beside Chat in a split, so the guard flipped on every rotation and split change and announced a surface change after the layout had moved. Chat notes its reading position on that announcement, so it took the position from the new layout and a reader scrolled back in a conversation lost their place about every other rotation. The guard is not judged in touch mode. It is judged again on the switch to desktop mode.

The first render of a document waits while Preview is hidden, which in touch mode used to mean any tab but Preview. Beside another tab in a split, Preview is on screen, so that wait reads the split's state too. Without it a reload on Files, Chat or Terminal left the pane saying no document was selected until Preview had once been the active tab, which the simulator showed after every restart.

### 8. Detect the keyboard without relying on layout height

Today a keyboard is "layout height minus visual height over 80 px". Where the platform shrinks both, that difference is zero. The controller instead remembers the tallest visual height it has seen for the current viewport width with no text control focused, and reports a keyboard when a text control has focus and the visual height is more than 80 px below that. The baseline resets when the width changes, which covers rotation and folding.

The first task confirms with the probe page that the layout height does shrink on this display. If it does not, the blank strip has another cause and this decision is revisited before it is built.

The comparison is made in screen terms, through the reader in decision 13, so a zoomed page gives the same answer as an unzoomed one.

As built, the reader keeps the baseline and reports one keyboard height from two readings, the larger of them: the layout height less the visible height, which is today's rule and still holds where the keyboard overlays the page, and the baseline less the visible height while something that takes text has focus. The iPhone Duo simulator's installed app confirmed the premise: with the Chat keyboard up, `innerHeight` equals the visual height and the root's client height stays. Chat, the terminal panel and the split read that one height.

The reader also reports the layout height the window has with no keyboard up: the layout height where the keyboard overlays the page, and the layout height plus what the keyboard took where the platform shrinks both. The split and the screen edges judge the display by that resting height. Judged by the shortened window, an unfolded display in landscape with 333 points left above the keyboard was no longer roomy and no longer large enough for a corner allowance, so the first key press in Chat would have closed a side-by-side split and moved every surface up 18 points. The panes still end at the real window's bottom, and a stacked split still hides Preview when two panes of 300 px do not fit above the keyboard.

A reading made with nothing focused is the baseline: a window that got shorter is the new screen. One reading is not taken at its word. For 600 ms after a field that had a keyboard loses focus, a shorter reading is that keyboard on its way out, so the taller height is kept, and the reader looks again when the 600 ms are up. The first version kept the tallest reading for as long as the width stayed. That made a window shortened with nothing focused, a browser window dragged or an iPad window resized, read as a keyboard the next time a field took focus, and the existing e2e cases that shorten the window to stand in for a small screen found it.

A shape first seen with a field in focus has no such reading. A fold, an unfold or a rotation forgets the baseline, and if the field keeps its focus through it, nothing is read unfocused before the next keyboard comes. In the simulator that keyboard was not detected: the split closed and the display was judged by the 337 px window. Where the keyboard shortens the window, the root's client height does not follow, as the table in decision 7 shows. So while a field has focus, the root's client height is a floor under the baseline. Where the keyboard overlays the page the root is no taller than the window, and the floor changes nothing.

After 600 ms the reader still counts a keyboard it saw if the root remains taller than the window. Where both heights shrink, it keeps the baseline while a button such as Find's Next has focus and the window is still short. A width change clears the baseline.

Only devices with touch points or a coarse pointer use this baseline. Otherwise dragging a desktop window shorter with the composer focused would hide Chat's task, subagent and wakeup lists.

### 9. While typing, the transcript gets the room

When a text control in Chat has focus, the keyboard is open, and the transcript would be left with less than 240 px, the conversation header hides and the transcript extends to the top of the visible area, scrolling under the top inset with a fade where the system draws. The header returns when the keyboard dismisses. The composer drops its home-indicator padding in every keyboard-open state.

This rule is about height, not about the Duo. It will also apply to an ordinary iPhone whose transcript falls under 240 px while typing. That is intended, and it is a visible change on those phones.

Scrolling content under an inset is what native iOS apps do with the status bar. Controls stay out of it.

As built, the rule is `chatHeaderYields` in `chat/viewport.ts` and the controller stamps `data-chat-typing-room` on the root. The transcript's height is measured with the header showing, so a header that is already hidden is judged by the height it would leave if it came back, and the state does not flip on its own effect. It does not apply while a question from the agent is being answered, which has its own layout. The fade is a mask on the transcript, as tall as the top inset. Where the surface starts in the band beside a status cluster (decision 23) there is no inset to run under: the transcript takes the header's place and the mask fades only the corner the cluster's box covers.

A header that has yielded returns when the keyboard goes, not when focus leaves the field. A tap on Stop, on Send or on the transcript takes focus from the input a moment before the keyboard leaves, and a header that came back for that moment moved the layout twice: an e2e case that focuses Stop with the keyboard up found the button under the queue's header for a frame. Focus on a control outside Chat, the find bar in a split's Preview pane, does end it, since the keyboard is then up for something else.

The rename form is the exception. It sits under the header and belongs to it, and with the header gone it was the surface's first row: its field and both buttons were under the top inset, where only transcript text may go. While the form is open the header does not yield, however little the transcript is left with. The transcript can then be shorter than the prompt rail, which is centred on it and would reach up over the form and the status area, so the rail is hidden while the form is open over a keyboard.

Chat's find bar is the other one. Find opens from a keyboard's shortcut, and a phone with a keyboard attached can still have the software one up. In touch mode the bar was placed from the top of Chat's surface, which is the top of the screen: on every phone it sat in the status area, header or no header, and at the folded display's right edge it ran under the rail's inset. It now hangs from the header's lower edge inside the usable sides, as the terminal's bar hangs under the terminal's header. Focus in it keeps the header, and brings back one that had yielded, and the prompt rail is hidden for it as for the rename form. A desktop window keeps the bar where it was, over the top of the panel.

The status line under the header is the third (#735). An empty conversation shows its invitation to a first message there, and on an iPhone a tall keyboard left the transcript under 240 px: the header yielded, the line went up under the status bar with it, and everything above the composer was blank, with no transcript to have gained the room. While the line shows, the header stays.

The same walk reported a header shown faded under the status bar while typing in a conversation with a reply, neither hidden nor clear of the inset. The emulation shows what sits there in that state: the header has yielded, and the day's label and the conversation's first question are drawn under the status bar in its fade. The transcript ran to the top of the screen with the timeline's own small padding, so whatever starts it, and the label that pins at that padding's edge, sat in the fade. The timeline now pads for the top inset while the header has yielded. Text scrolled past still runs under the inset, which is the room the header gave; a short conversation starts below it and the label pins below it, and a jump lands under both.

### 10. Keep the composer clear of the bar above the keyboard

In landscape the bar covers the bottom 58 px of the visible area and nothing in the page's geometry says so. The first task looks for a signal, starting with whether `visualViewport` differs between the two orientations in a way that separates them. If there is none, the fallback is a fixed allowance under the composer while the keyboard is open and the visible area ends at the keyboard. A wrong allowance costs 58 px of blank space, and no allowance hides the Send row's neighbours and attachment chips, so the allowance is the safer error.

Not built. The screenshots this decision came from were taken before decision 8, when the composer sat where the layout viewport put it. With the keyboard read from the visual viewport, the simulator in landscape showed the bar between the composer and the keyboard, covering nothing, and the walk on the phone on 16 December 2026 turned up no covered composer. No signal was looked for and no allowance was added. The requirement this decision had in the touch navigation spec is removed with it: nothing in the app enforces it, and an allowance for a bar that covers nothing would be 58 px of blank space.

### 11. Split state

`⌘F` keeps main's rule: find acts on the surface the user works in, which is tracked from interaction. A split adds no rule of its own. From Files, find searches Preview in its pane and Files stays the tab. Beside Chat or Terminal, a tap in the Preview pane makes Preview the working surface, and `⌘F` then opens there. Without that tap it opens Chat's or the terminal's find, as it does when they are alone.

`appState` gains a split choice and a ratio for each arrangement. They persist per device through the presentation storage `ui-mode.ts` uses. The active tab stays the single source of which surface is primary, so its persistence, its ARIA state and the mode-switch normalization are untouched.

### 12. No text control zooms on focus

Every text input, text area, dropdown and editable region has text of at least 16 points on the glass wherever the device has a touch screen. That is 16 px on a page that rests at scale 1 and 16 px divided by the resting scale where it rests lower: 21.34 px on the Duo. The condition is `any-pointer: coarse`, not touch mode, so an iPad in desktop mode and an iPad with a trackpad are covered. A computer with no touch screen keeps today's sizes.

The stylesheets write the line as `var(--zoom-free-text, 16px)`. `shared/zoom-free-text.ts` sets the property on the root when the page rests below 1. The resting scale is the scale the viewport reports while the whole layout width is visible. It is read at rest and held through a zoom, because the reported scale lags the rectangle while iOS animates and a line that moved during a pinch would resize every field under the fingers. The Hub's pages embed the same function in their head.

The size is worked out from the scale as the viewport reports it, and only the result is rounded, up to hundredths. The scale used to be rounded to thousandths first, for the insets, and a page resting at 0.7496 got 21.34 px, which is 15.996 points and zooms. The insets still divide by the rounded scale. The two properties are written separately: a page resting at 0.996 needs 16.07 px and no correction to its insets.

The rules are built in two parts. A default at the line on the element types, written with zero specificity, covers every control whose own rule sets no size, so a control added later is covered without anyone remembering. Each existing rule that sets a smaller size gets a raise beside it with the same selector, the larger of the line and its own size. Touch mode's own rules that fix a control at 16 px are raised the same way, since 16 px is under the line on the Duo. The Hub's pages get both parts in `hub/pages.ts`, and a stylesheet that loads after `styles.css` holds the raise for its own controls.

A single rule that overrode every other size was built first and dropped. It flattened sizes that are deliberate: with text enlarged to 200%, the composer is held at 16 px while the conversation dropdown grows with the text, and the override gave both the same size and pushed the chat header off the screen. A raise keeps a rule's own size whenever that size is 16 px or more.

The cost is that a new rule which sets a small or fixed size on a text control needs its own raise. An e2e check catches a missed one. It walks every surface, dialog and Hub page in a touch context and fails on any text control under 16 px, and again on a page that rests at 0.75, where it fails on any control under 21.33 px.

The worktree dialog renders in a shadow root, which no page rule reaches, and the walk did not enter shadow roots either. Its two fields stayed at 14.4 px and the check passed without measuring them. The dialog's own stylesheet now carries the raise, the property being inherited from the root, and the walk enters every open shadow root.

On the Duo the fields are then visibly larger than the text around them: 16 points in fields against 12 for a 16 px label. That is the size iOS zooms to today, without the zoom.

The terminal's hidden field is in scope. If the device check shows iOS zooms for it, it gets the same 16 px. The field is invisible, so this changes nothing the user sees.

`maximum-scale=1` in the viewport meta might also stop the focus zoom, and it would leave the fields at their own size. In an installed app it may turn pinch zoom off. Pinch zoom may go if it has to: it stays only as long as it is harmless. Whether `maximum-scale=1` works in the installed app is not measured yet, as the zoom section explains. If the device check shows it does, it can replace the larger fields or sit beside them. Until then the larger fields are the fix, because the rule they rest on is measured.

Neither was applied. The walk on the phone on 16 December 2026, in the installed app, turned up no page that zoomed on focus, which is hard to miss. It was not a field-by-field record, so it does not say the terminal's hidden field was tried on its own. The hidden field keeps the terminal's text size and the viewport meta is as it was. The larger fields are the whole fix.

Controls grow where they were smaller. The find bar, project search and the two dropdowns each gain a few pixels of height on touch devices. That is the cost, and it also makes them easier to hit.

The find bar on a phone already hung off the left edge of the screen, and a larger field makes that worse. In touch mode the bar is held inside the screen, its field gives up width first, and at 360 px and under it wraps to two rows.

### 13. One viewport reader that corrects for zoom

`shared/visual-viewport.ts` gains a reader that returns what every consumer needs in screen terms: the visible height, the keyboard's height, and whether the page is zoomed.

Zoom is measured from widths, never from the reported scale alone. The magnification is the width the page shows at rest divided by the width visible now. It is 1 on the Duo at rest, where the scale says 0.75, and 1.33 after iOS zooms that page to scale 1. Visible height times magnification is the height the screen shows, whatever the zoom. The width at rest is the larger of `window.innerWidth` and the root element's client width. WebKit's inner width follows the zoom, so the root's box is the one that holds there. Chromium on a phone shows an overflowing page with its whole content width visible, and there the inner width is the one that holds. The chat controller, the desktop shell, the media dock, the terminal panel, the configuration sheet, the switcher and the aside dialog all read it. The three early returns go.

While zoomed, surfaces are laid out as they would be unzoomed, against the layout viewport, with the keyboard's height taken off the bottom. The user pans the magnified page to see the rest. Pans change only the viewport's offset, which the reader ignores while zoomed, so a pan costs no layout and no scroll correction. That keeps what the early returns were written for.

At normal zoom the reader returns the numbers each consumer computes today, so nothing changes there, including the pan iOS makes when the keyboard opens.

Scrolling a control to where the reader can see it is the one use that wants the zoomed window and not the screen. Chat brings a question's field and its answer buttons to the bottom of the band above the keyboard. Read from the screen with zoom taken out, that band is twice as tall at 2x as what shows, and its bottom is under the keyboard. So the reader has a second answer, `visibleBand`: the screen at rest, and on a zoomed page the visual viewport's own rectangle, pan included. Sizes come from the first and reveals from the second.

The early returns could stay if zoom never happened. Decision 12 removes the known causes, and a pinch is still allowed, so the layout has to be right when zoomed.

The probe confirms that iOS reports `window.innerWidth` and `innerHeight` as the zoomed window: 669 by 869 for a layout viewport of 892 by 1159. While zoomed, the reader takes the larger of the window's inner size and `document.documentElement`'s client size.

### 14. Testing

- Unit tests run the layout function over every row of the tables above, plus an iPhone and an iPad in both orientations.
- A new e2e file sets the viewport, the four `--device-safe-*` properties and the visual height to emulate each reported state, then resizes between them to cover fold, unfold and rotation.
- The discipline test from decision 1.
- The text control walk from decision 12, and e2e cases for each row of the zoom table, driven by a viewport that reports a scale. Emulation cannot zoom a page, so these assert the layout and not the magnification.
- A device checklist for what emulation cannot show: the real insets, the status cluster with a Live Activity, the real keyboard and its bar, whether iOS reloads the page on a fold, and whether any field still zooms.

Screenshots come from the e2e suite through `tests/e2e/evidence.ts`, and the change's `screenshots/` folder is assembled from them at PR time. The `mockups/` folder was design illustration and was removed before the PR. Its pictures predate #696's tab bar and Files, and the screenshots show what was built.

### 15. The installed app covers the whole screen

The workspace page and the Hub's pages declare `apple-mobile-web-app-status-bar-style` as `black-translucent`. In that style the web view covers the screen in every orientation and iOS reports the status area as an inset, so there is no band for iOS to add, keep or drop. The page pads for the inset through the usable-area properties, as it does for the side column.

Nothing else removes the band. In the default style iOS owns it, and the measurements above show it surviving rotations and folds it should not.

This changes every installed iPhone and iPad, not only the Duo. In portrait the page now runs to the top of the screen and reads a top inset. Chat, Files and Terminal already pad for one. Preview does not, so it gains the top and side padding, a header that sticks below the inset, and a strip in the page's colour over the status area so text does not scroll through the clock.

iOS reads the style when the app is added to the Home Screen. An app installed before this keeps the default style until it is removed and added again.

The Hub's pages are the ones most people add to the Home Screen, so their head decides the style for the whole installed app. They get `viewport-fit=cover` and pad their body by the same corrected insets, with the same strip over the status area and the Back bar sticking below it. Leaving the fit to iOS would also work on paper, but then the Hub's layout under a full-screen web view is whatever iOS decides, and this way it is the page's own.

### 16. Build time beside the build identifier

The switcher's footer and the Hub dashboard's version line show when the build was made, in the viewer's time zone. A test hub and a production hub can run the same version and commit with different working trees, and the identifier alone cannot tell them apart. The time comes from the build information already compiled into the binary and the page's script. No API carries it.

A run from source has no build, so it shows no time. Its build information is read when the module loads, and a time taken then would be the hub's start on the dashboard and the page's last load in the switcher, each reading as a newer build after a restart or a reload of the same code. The build script sets the time, and without it the line is the identifier alone.

The identifier has the same gap in a run from source: the page's script has none compiled in and a browser cannot ask Git, so the footer said `main@unknown` beside a build badge that named the branch and commit. The server sends its identifier with every state payload, which is where the badge gets it, and the footer shows that one when the script has none of its own.

### 17. Put a stray pan back

Four screenshots from the installed app on 15 December, measured in device pixels (3 per point):

| Screenshot | What it shows |
| --- | --- |
| Portrait, Files with Preview stacked | Everything starts 246 px down, which is the 82 pt status band. |
| Landscape, Files with Preview beside it | The same 246 px band at the top, though the clock is in the right column. Files has `top: 0` and its own white background, and the band is not white, so the page's origin is at 246. |
| Portrait, Chat, after a rotation | The band, then another 244 px of empty page, then Chat. The composer is pushed under the tab bar by the same amount. |
| Landscape, a field focused, keyboard open | The band, then nothing but the page's background down to the keyboard. |

Two things follow. The web view still starts under the status band, in both orientations, so the status bar style from decision 15 is not in effect on that icon. And in the third screenshot Chat sits one band lower than the page's origin with nothing focused. Chat's top is `visualViewport.offsetTop`, so the platform reported a pan of 109 CSS px that it did not draw. Taps in that state miss the tab bar until a pinch, which is what a page hit-tested at one offset and drawn at another looks like.

At rest, with no text control focused and the page not magnified, the visual viewport has no reason to be panned on a touch surface. When it is, the app asks the platform to put it back: it scrolls the window one pixel and back, and if the pan is still reported it writes the viewport declaration again. It tries twice and then leaves the page alone. It does nothing while a text control has focus or the page is magnified, because those pans are the keyboard's and the reader's.

This is a workaround for a platform fault seen in screenshots, not measured. Which of the two steps clears it, if either, is for the device to say. The staging build carries a readout for that: a log of the viewport's numbers on every change and of where each tap landed. The readout is not part of the change and comes out before the pull request. The spec gains a requirement once the fix is seen to hold.

#### What the readout showed with the icon added again

The same evening the icon was removed and added, so `black-translucent` is in effect (`navigator.standalone` true, the page drawn from the top of the screen). No stray pan was reported in that session, so the correction above is still untested. The log and three screenshots show a different fault:

| State | Layout viewport, CSS px | Insets, CSS px | Screen |
| --- | --- | --- | --- |
| Folded, portrait | not logged | right 112 by the screenshot, top 0 | Page from the top edge, status column on the right. |
| Unfolded, landscape, angle 270 | 1268 by 892 | right 112, bottom 45.3 | Whole screen. |
| Unfolded, portrait | 892 by 1159 | top 109.3, bottom 45.3 | 1268 tall. The page is 109 short. |
| Unfolded, landscape, angle 90, after portrait | 1268 by 783 | right 112, bottom 45.3 | 892 tall. The page is 109 short for as long as it was watched, 5 s, and the screenshot shows the 109 px under the tab bar as bare background. Turning to angle 270 gave 892. |

So with the page under the status band, the platform still lays it out for the screen less the band, and carries that height into the landscape it rotates to. `innerHeight`, the root's client height and the visual viewport all agree on the short number, so nothing the page reads says the screen is taller. Other things seen in the log:

- `screen.width` and `screen.height` are 466 by 678 in every state, the folded display. They cannot be used.
- During a rotation the visual viewport passes through 892 by 892 while the layout viewport is still 892 by 1159. That reads as a keyboard with nothing focused, and the tab bar hides for those frames. Decision 8's rule, a keyboard only while a text control has focus, removes it.
- The insets are one event late: the first `resize` in landscape still has the portrait ones.

A page whose document is taller than this short viewport is known to get the full height on other iPhones, which is where the `min-height: calc(100% + top inset)` rule seen in installed web apps comes from. That rule cannot fix the landscape case, where the top inset is zero and the page is still short. The readout now logs the four viewport units, the document height and where a box fixed to all edges lands, and has two switches to try on the device: A, the root at 100% plus the top inset, and B, the root at `100lvh`. The fix is decided from what those show.

#### Withdrawn after the simulator ran it

The correction was built and went to staging. It ran for the first time in the simulator, in the state decision 20 describes: a pan of 15 px reported after a fold, nothing focused. The one-pixel scroll did not clear the pan and did not come back either. The window stayed scrolled by one pixel, with the tab bar and Chat one pixel high. Writing the viewport declaration again had already been seen to change nothing for the faults in decisions 18 and 19.

So the correction is removed. Decision 20 makes the layout independent of a pan reported after a change of shape with nothing focused, which is the state this one was built for, and it does so without asking the platform for anything. The readings above stay because the later decisions rest on them.

### 18. In an installed app the root is as tall as the large viewport

The iPhone Duo simulator in Xcode 27.1 shows the short layout too. A page with the touch shell's structure (root and body at 100%, body not scrolling, one box fixed to the top and one to the bottom) was added to the Home Screen with `black-translucent` and opened unfolded. Readings in points at scale 1, on the 951 by 669 inner display:

| Root rule | `innerHeight`, visual viewport, a box fixed to all edges | `100lvh` | `100svh`, `100dvh` | Bottom box | Tap 10 pt above the screen's bottom edge |
| --- | --- | --- | --- | --- | --- |
| `height: 100%` | 648 | 669 | 648 | 558 to 648, with 21 pt of bare page background under it | Not delivered to the page |
| plus `min-height: 100lvh` | 669 | 669 | 648, then 669 for `dvh` | 579 to 669, the screen's bottom edge | Lands on the bottom box at 659 |

So the large viewport unit carries the screen's real height when nothing else the page reads does, and a root that tall makes the platform lay the page out for the whole screen. The page does not start scrolling: the document is exactly as tall as the new layout viewport. Two other attempts did nothing. Writing the viewport declaration again left 648. Sizing the fixed boxes in `lvh` moved their geometry but the platform still drew and hit-tested 648.

The workspace page therefore gives the root `min-height: 100lvh` while `display-mode` is `standalone`. In a browser tab the rule must not apply: Safari's large viewport is the height with its toolbar minimized, 618 against 543 in the same simulator, and a root that tall would make the page scroll by the difference. In an installed app on a desktop or a tablet the large viewport is the window, so the rule changes nothing there.

What the simulator could not show:

- The size of the shortfall differs. The simulator is 21 pt short in the landscape it opens in, where the phone was right in that state and 82 pt short after a rotation. The mechanism is taken to be the same, a layout viewport shorter than the web view, but the phone decides.
- The simulator's unfolded display does not rotate from the command line (`devicectl device orientation set` reports the change and the interface stays), so the portrait state and the landscape after it are not reproduced. On the phone the staging readout's switch B is this rule and its log line carries `lvh`.
- Why the simulator is short by 21 pt is not known. The top inset is 0 there, the right 84 and the bottom 34.

The spec gains its requirement, the installed app's layout reaching every edge of the screen in each orientation, once the phone shows the rule holding through a rotation. There is no e2e test for it: the browsers the suite drives lay an installed page out at the window's height, so the rule has nothing to correct there.

The simulator session is driven without a pointer: a page that reports its viewport and runs scripts sent to it, a UI test that taps for it, and the hinge set from the host. Those tools are scratch files outside the repository.

### 19. A visual viewport that cannot be a screen is ignored

With the workspace page installed in the simulator and the hinge moved from the host, the visual viewport's height was read after each change of display:

| Step | Layout viewport | `visualViewport` width by height |
| --- | --- | --- |
| Unfold | 951 by 669 | 951 by 669 for 100 ms, then 951 by 0, and still 0 half a minute later |
| Fold | 466 by 678 | 466 by 0, then 466 by -33554432 |
| Unfold again | 951 by 669 | 951 by 669 |

The width, the offsets and the scale stay right. Nothing was focused and the page was at rest. A one-pixel scroll, writing the viewport declaration again and focusing a field all left the height as it was. It happened with and without decision 18's root rule, and not on every change.

Every surface that sizes itself by the visible screen reads it through the one reader from decision 13. Given a height of 0 the reader said the whole screen was occluded, which downstream is a keyboard covering everything: the tab bar hid, Chat got a height of 0, and the split had nothing to show beside Preview. That is the white page after a fold or an unfold.

The reader now treats a reading whose height, width or scale is not a positive finite number as no reading, and the layout viewport stands in, as it does on a platform with no visual viewport. A keyboard open during such a reading goes unseen until the next good one. That costs a composer under the keyboard for as long as the fault lasts, against a blank screen.

This does not cover a reading that is wrong but plausible, like the 892 by 892 the phone reported for a few frames in a rotation. Decision 8's rule, a keyboard only while a text control has focus, is what removes that one.

### 20. After the display changes shape, a keyboard needs a focused field

Decision 19's guard was on, and the installed app was folded in the simulator with the Chat keyboard up:

| Step | Layout viewport | Visual viewport | On screen |
| --- | --- | --- | --- |
| Composer focused, unfolded | 951 by 333 | 951 by 333, 315 px down | Keyboard up, composer above it. |
| Folded | 466 by 678 | 466 by 321, 27 px down | No keyboard. Its toolbar sits at y 688, below the screen. Chat fills the top half, the rest is bare background, and there is no tab bar. |
| Field blurred by script | 466 by 678 | 466 by 321, 27 px down | The same, for as long as it was watched. |

The reading is plausible, so decision 19 lets it through. It is also wrong twice: nothing covers the bottom of the screen, and the 27 px pan is not drawn. The phone showed the second fault on its own in decision 17, a pan of 109 px reported and not drawn after a rotation with nothing focused, and a third kind during a rotation, where the visual viewport passed through 892 by 892 inside a layout viewport of 892 by 1159.

All three follow a change in the display's shape, and a software keyboard needs something to type into. So the reader keeps one fact per page: whether the layout viewport's width has changed since a field last took focus. While it has, a keyboard is believed only if something that takes text has focus. Otherwise nothing the visual viewport says about height or vertical offset is used, and the answer is the layout viewport from its top edge. Width and horizontal offset are left as reported. They were right in every fault seen, and they are not the keyboard's. The doubt ends with the first `resize` the visual viewport sends after a field next takes focus: that is a keyboard reporting itself afresh. Focus alone is not enough. A field focused by script brings no keyboard and no report, and in the simulator it left the stale reading exactly as it was.

The width is the root element's client width, which is the layout viewport's on every engine. The window's inner width is not used: WebKit's follows a pinch, and Chromium's on a phone grows when content overflows, and neither is a change of shape.

What takes text is a text area, a select, an input that is not a button, checkbox, radio, range, colour, file or image input, an element being edited in place, and a frame, since the page cannot see what has focus inside one.

A keyboard takes a moment to leave after focus does, and the page stays panned until it has. The reader therefore keeps using the visual viewport for 600 ms after text focus is lost. If the viewport still differs from the layout viewport when that time is up, the surfaces are told to measure again through a `resize` event on the visual viewport, which each of them already listens for. In the ordinary case the platform's own event came first and nothing more happens.

#### Why not whenever nothing takes text

The first build applied the rule at all times: no focused field, no keyboard. It fixed the same faults and was wrong for a state that exists. On a platform where a tap moves focus to the button tapped, Send with the keyboard up leaves a button focused and the keyboard on screen for a moment or for good, and the existing e2e suites model that state in a dozen places. Before any change of shape the visual viewport has given no reason to be doubted, so there it is read as it always was.

This is the first half of decision 8 in a narrower form, and it is what removes the tab bar's blink in a rotation. The second half stays as written: the simulator's first row shows the installed app shrinking the layout viewport with the visual one, so a keyboard that is up is still not reported as one there, and task 6.1 builds the baseline for that.

One state was left: a change of shape with the keyboard up leaves focus in the field, so the stale reading is still believed. Unfolding in the simulator with the Chat keyboard up showed it at its worst. No keyboard was drawn, the window had its whole 669 px, the visual viewport still said 337 px tall and 148 px down, and Chat and Preview were laid out in that band in the middle of the screen until a tap.

A window at its whole height is the tell where the keyboard shortens the window. The reader notes when it has seen that happen on this page: a field focused and the window shorter than the root's client height, with the page not magnified. From then on, a doubted reading with a field focused is believed only while the window is shortened. With the rule, the same unfold ends in the resting layout with no tap, and tapping the field brings a keyboard that is read at once through decision 8's floor. Where the keyboard overlays the page the window is never shortened, the note is never made, and a keyboard that stays up through a rotation is believed as before.

That leaves the overlay platforms, where a stale reading with the field still focused is used until the reader taps the field, which brings the keyboard and a fresh reading, or taps the transcript or another control. A tap on bare background does not take focus from a field on iOS. Blurring the field on every change of width would fix it and would also dismiss a keyboard that is really up on every rotation. Whether the phone keeps its keyboard through a fold, as the simulator does not, is for the device check to say.

A rotation is not a fold (#735). A keyboard stays up when the screen turns, and on an iPhone's installed app the composer went under it after a rotation: the header and the empty conversation's line showed and the field being typed in did not. The phone's readings were not logged; the window at its whole height on the new side, after a portrait keyboard had shortened it, is the likeliest reading to give that picture: with a field in focus, no answer running, the page not zoomed and a usable reading, only this rule sizes Chat taller than the visible area. A visual viewport reported 0 px tall in the rotation (decision 19) would give it too, and the device check should log which it is. So the reader notes the tallest the shape has been, the window or the block it lays out in, and a new width within a pixel of it is the screen turned, after which the window's whole height does not overrule a focused field. A fold changes the width to something else and keeps the rule. The turn has to be made while typing, and what it carries belongs to the field: when focus leaves for anything but another text field, the rule is back. A script can focus a field within the time a keyboard is given to leave, as New conversation can when its request returns, and that field brings no keyboard, whatever the visual viewport still reports. Nor does the next turn carry one: where the rule had already ruled a keyboard out on the old side, a focused field is not enough to bring it back on the new one. The cost is a script that blurs and focuses again while the keyboard stays up and nothing is reported: that reading is doubted, as it was before.

An e2e test that resizes the window and then stands in a keyboard has to focus a field first, as a person would have.

### 21. A window scrolled past its document is put back

The same session, unfolding with the Chat keyboard up:

| Step | `scrollY` | Document height | Layout viewport height | On screen |
| --- | --- | --- | --- | --- |
| Composer focused, folded | 357 | 678 | 321 | Keyboard up. The platform scrolled the page to show the field. |
| Unfolded | 374 | 669 | 669 | No keyboard. The whole page is drawn 374 px up: the tab bar sits in the middle of the screen and the lower half is bare background. |
| `window.scrollTo(0, 0)` by script | 0 | 669 | 669 | The page is back, and the visual viewport reports again a moment later. |

The platform scrolls the window to bring a focused field above the keyboard, and after the change of display it leaves the window there. The document is exactly as tall as the viewport, so there is nothing to scroll and no gesture brings it back. A page drawn part of a screen too high, with bare background under it, is what the phone's screenshots of margins after a rotation look like, though that has not been measured there.

A window cannot be scrolled further than its document is taller than the viewport. When it is, with no keyboard up and the page not magnified, the app scrolls it to the furthest position the document allows. It checks 300 ms after the last scroll, resize or loss of focus, so it never acts while the platform is still moving things. It leaves a keyboard alone, because the scroll under one is the platform's and is within the document's range there, as the first row shows.

The first build left any focused field alone. The unfold in the second row keeps the field focused, so the window stayed where it was until focus moved, and a tap on the transcript did not always move it. A focused field with no keyboard read is now treated like no field at all, and decision 20 is what says no keyboard is up there.

This is unlike the correction withdrawn in decision 17. That one asked the platform to measure again in the hope a reported pan would go away. This one corrects a position the page can read to be impossible, with the request that was seen to fix it.

No browser in the e2e suite can be left in this state, since each clamps its own scroll. A unit test covers the rule and the simulator covers the fix.

### 22. A bare corner of the screen gets a top allowance

iOS reports no corner radius to a page. The Xcode 27.1 simulator's device profile for the iPhone Duo does: 55 points on all four corners of the inner display, and on the cover display 59 points on the right and 8 points on the hinge side. Its mask for the inner display, measured row by row, cuts this far in from the side edge:

| Points down from the top edge | 0 | 5 | 10 | 16 | 21 | 27 | 32 | 48 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Points cut from the side | 68 | 31 | 22 | 15 | 11 | 7 | 5 | 1 |

An inset on either edge of a corner keeps content out of it. Unfolded in landscape the status column covers both right corners, and the 34 point bottom inset covers the bottom left one: 34 points up, the curve is 5 points in, and no surface has a gutter that narrow. The top left corner has no inset on either edge. Files starts its logo 15 points in and 10 down, and Chat starts its workspace label 9 points in and 7 down. Both are under the curve. The simulator's screenshots with the mask on show it, and it was reported from the phone.

So where a top corner is bare, the usable top is 18 points. The narrowest gutter a surface has is 9 points, and its first line of text starts about 7 points below the surface's top edge. 25 points down the curve is 9 points in. The allowance is on the top edge and not the left one because a strip across the top costs 18 of 669 points once, while a wider left gutter would cost width on every row of the pane. Backgrounds still run to the edge.

A top corner is bare when the top inset is under 18 points and the side inset at that corner is under 16. The allowance applies only where all of these hold:

- The page is an installed app. In a browser tab the page's top edge is under the browser's toolbar, not at the screen's corner.
- The device reports an inset somewhere. A window on a desktop reports none and has square corners.
- The display is at least 600 points on its short side. That leaves the folded display alone, whose bare top corner is on the hinge side and 8 points round. This comes from the simulator's profile, not from the phone. If the phone clips there, the size condition goes and the folded display pays the 18 points too.

The allowance is part of `--usable-top`, so every surface, sheet and notice gets it from the one place. The Hub's own pages have the same corner over them, so they apply the same rule: the function is self-contained and the Hub embeds its source in each page's head. There the display's height is the larger of the window's inner height and the root's client height, because WebKit shortens the first for a pinch and for the installed app's keyboard, and judged by it the display fell under 600 points and the allowance went while typing. An iPhone in landscape has side insets on both top corners, an iPhone in portrait and an iPad have a top inset, and none of them changes.

The number is a constant and not a function of a radius, because no radius is reported. 18 points clears a 55 point corner. A display with rounder corners and no insets at its top corners would need more, and none is known.

### 23. Unfolded in portrait, the surfaces use the band beside the status cluster

In the installed app, unfolded in portrait, iOS reports a top inset of 82 points across the whole 669 point width. The screenshots of 15 December show what it draws there: the clock and the ring from 549 to 645 points across and from 28 to 70 points down. The other 549 points of the band are empty, and every surface starts below it.

Where the top inset is 72 points or more on a display at least 600 points wide, the status area is taken to be a box in the top right corner and not a bar: 150 points wide and as tall as the inset. The four surfaces start at the corner allowance from decision 22, 18 points down, since the top left corner is then theirs to clear. Whatever a surface puts in its first rows keeps the box's width free on the right: the Files header, the Chat header and the header of a transcript opened from it, the Terminal header, the Preview header and the find bar. In a stacked split only the top pane is at the top, so only Preview does this. Side by side the cluster is over the right pane, which is Preview and never narrower than the box, so the surface on the left keeps no room for it.

Sheets, dialogs, menus, viewers, notices and the switcher keep the whole inset. They open over a surface for a moment, a full-width title bar under the clock is how they are drawn, and each would need its own reserve.

The two thresholds keep other devices out. An iPhone's top inset is 47 to 68 points with its island in the middle of a screen no wider than 440. An iPad's is 24 to 32. Neither meets both conditions.

150 points is the cluster's 96, the 24 between it and the edge, and 30 beside it. No API gives the cluster's size, so this is a number read off a screenshot of one state.

What is not known:

- What iOS draws in the band during a call, a screen recording or a Live Activity. If the cluster grows to the left, the headers' right ends are under it.
- Whether the inner display has a camera in the band away from the cluster. A screenshot does not show a cutout.

If either turns out to matter, the fallback is the one attribute: without `data-status-corner` the surfaces start below the inset as before.

Decision 9's typing layout ran the transcript under the status row with a fade. With the surfaces already in the band there is no row to run under: the header hides as decision 9 says and the transcript takes its place, with the same reserve on the right.

### 24. In an installed app the body scrolls, not the window

On 16 December the phone showed the tab bar going up the screen with the document when Preview was scrolled, folded and unfolded. The simulator shows the same, and shows when: after a fold or an unfold, in the state decision 19 describes, where the visual viewport's height reads 0.

| Step, Preview alone | `scrollY` | Visual viewport, top in the page | Tab rail, top to bottom |
| --- | --- | --- | --- |
| Unfolded, fresh launch, one finger drag up | 325 | 325 | 299 to 669: in place, and the header sticks |
| Folded from there, at rest | 324 | 324 | 364 to 678: in place |
| The same drag again | 773 | 773, and 449 px down the layout viewport | -85 to 229: the rail and Preview's header went up 449 px with the document and stayed there |
| `window.scrollTo(0, 0)` by script, then to 600 | 600 | 600, and 600 px down the layout viewport | -236 to 78 |

The platform moves the layout viewport, which is what fixed and sticky boxes are placed in, only when the visual viewport leaves it. A visual viewport with no height takes a whole screen of scrolling to leave, so the fixed layer stays behind by up to that much and is drawn scrolling with the document. Nothing the page did brought the height back: a scroll by script, writing the viewport declaration again, a taller root, the body's overflow turned off and on, the root hidden and shown.

Only a window that scrolls can show this, and in touch mode two things scroll it: Preview alone, and the terminal's transcript. So in an installed app neither does. The root clips, which makes the body's overflow the body's own instead of the viewport's, and the document scrolls inside a body that is exactly the screen. The layout does not change by a pixel: the same boxes, the same sticky header, the same strip over the status area. The window's scroll stays 0, so a layout viewport that will not follow has nothing to follow. In the simulator, with the visual viewport still reading 0 after a fold and after an unfold, the rail and the header stay through every drag.

`screen-edges-stamp.ts` writes `data-installed` on the root, from the same test the corner allowance uses. `shared/page-scroller.ts` says which element scrolls the page, from the two computed overflows, and Preview's scroll root and the transcript ask it. The root's scroll padding is for whatever scrolls the page, so the body inherits it.

A browser tab keeps the window's scroll. Decision 6's reasons stand there, and the fault has only been seen in the installed app. The installed app loses the tap on the status bar that scrolls to the top, which works on the window alone. Making Preview a fixed pane, as in a split, was the other way to keep the window still. It needs a second set of rules for the header, the status band, the outline and the player, where this needs none.

The seventeenth review found one reader of the window that the change had missed. Zoomed media hands a drag that reaches its top or bottom edge on to the page, and it looked for the page's scroller by walking up to the body and then taking the document's. In an installed app that element does not scroll, so the rest of the drag was lost. It asks `pageScroller()` now, as the terminal and Preview do.

No browser in the e2e suite can be put in the fault, as with decision 21. The suite holds what makes the fault harmless: with the page marked installed, a finger drag scrolls the body, the window stays at 0 and the tab bar's box does not change. Every Duo display in the suite is marked installed, so the suites for Preview, find, the outline, the transcript and the fold run on the body.

## Risks / Trade-offs

Several of the risks below named a check on the phone as their answer. That check was one walk of the installed app on a real iPhone Duo on 16 December 2026, on build 0874fff, which found nothing that did not work. It was a walk of the app, not a run of the probe page, so it shows the layout holds on the device and does not give the numbers. Where a risk asked for a number, the number is still the simulator's or the screenshot's.

- [The root rule in decision 18 is seen to work in the simulator only, in one orientation] → The staging build carried it for the walk on the phone, which turned up no strip under the tab bar. If a phone's `lvh` is as short as its `innerHeight` after a rotation, the rule does nothing there and the fault needs another answer.

- [Every installed-app number comes from screenshots] → The probe page measured them in the simulator and, for the states decision 17's table lists, on the phone. The walk on the phone found the layout right in every state it reached. The specs are written against insets and heights, so different numbers move a threshold. If iOS reports no side inset in the installed app, neither the rail nor the overlap fix can be detected, and the work stops there for a new design.
- [The band at the top of the unfolded landscape display] → Gone with decision 15: the page reads no top inset there and starts at the top of the screen. Decision 22 keeps 18 points of it clear for the corner.
- [The corner allowance is a constant taken from the simulator's mask] → 18 points clears the 55 point corner the profile gives. The phone decides whether the glass matches the profile, on the inner display and on the cover display's hinge side.
- [The status box in decision 23 is sized from one screenshot] → The headers keep 150 points clear for a 96 point cluster. A call, a recording or a Live Activity may widen it. The fallback is one attribute.
- [No signal may exist for the bar above the keyboard] → None was needed: the bar covers nothing of the composer as built. Decision 10 was not built.
- [The keyboard inference may be wrong] → The probe page records layout and visual height with the keyboard open before decision 8 is built.
- [The status cluster may grow taller than observed, for example during a call or screen recording] → Bottom anchoring, a device check with a Live Activity, and the one-attribute fallback to the bottom bar.
- [Hiding the chat header while typing removes the conversation switcher until the keyboard closes] → It returns on dismissal, and it only hides when the transcript would be under 240 px.
- [The split changes touch mode on iPad in landscape] → It is on by default there because that is the point of the change. The control turns it off and the choice persists.
- [Files may be cramped in a stacked split] → Not as built. #696's accordion gives the expanded pane the room, and the capture `split-portrait-files-preview` shows eleven rows. Stacked is off by default for the reason decision 5 gives.
- [The 21.34 px line is inferred from three field sizes, not yet seen to hold] → The probe now has a field at that size and one at 22 px. The device check focuses both in the installed app.
- [Whether `maximum-scale=1` stops the zoom in the installed app is not measured] → Still not measured, and not needed: the walk on the phone turned up no zoom with the larger fields alone.
- [The resting scale may be a setting on one phone] → The design does not depend on which. Any page that rests below 1 gets the same treatment, and one that rests at 1 is unchanged.
- [Every layout number read off a screenshot is in screen points, and the page works in CSS px a third larger on this phone] → Groups 3 to 10 start from the measured table, not the screenshot tables. A 466 px wide folded screen is a 621 px wide page.
- [Decision 20 assumes the layout viewport is right after a change of shape when no field has focus] → That held in every reading from the simulator and the phone. Where the layout viewport is itself short, as in decision 17's table, this neither helps nor hurts.
- [`black-translucent` is not yet seen on the device] → It is the documented way to get a full-screen web view, and the landscape readings show iOS reporting its status column as an inset when the view is full screen. If a state reports no inset for a status area the page is under, that state needs its own answer. The app has to be removed and added again to test it.
- [The inset unit is inferred from two numbers and a screenshot] → If the insets were CSS px after all, every padding on the Duo would be a third too wide: 28 px on the right and 11 at the bottom. Too wide costs room. Too narrow puts controls under the clock.
- [The page reads no side inset folded in portrait, where the screenshots show a status column] → Settled by decision 15: with the installed app covering the whole screen, the page reads the status column as an inset, and the rail keys on it. The phone shows the rail there.
- [Larger text in small controls changes dense desktop-mode layouts on tablets] → The e2e walk runs at iPad sizes in desktop mode, with evidence screenshots of the find bar, the sidebar panes and the chat header.
- [A taller Preview clips the reading position while Find hides the lower pane] → Save the offset and selection generation before Preview grows. When the lower pane returns, restore the offset only if the selection generation is unchanged and Preview is still at the clipped end. Re-rendering the same document keeps the saved offset. Following a different document discards it.
- [The phone's fault is taken to be the simulator's] → The symptom is the same and the fix does not depend on the cause: a window that never scrolls cannot take the fixed layer with it. The staging build carries it for the phone.
- [A bottom tab bar crosses a reported hinge that has a physical gap, and a tab's icon can sit in the gap] → Left as it is. The fold requirement is the split's: each pane keeps to its segment. A single surface across a fold fills the usable area, and the tab bar spans it the same way. Only a hinge with width hides anything, and only two-screen devices report one. The iPhone Duo reports no segments and its crease has no width. Keeping tabs out of a hinge means two groups of tabs with a gap between, a layout with no device here to check it on.
- [A window made shorter by hand on a touch screen can read as a keyboard] → A height-only resize while typing looks like a keyboard that shrinks both heights. The reading can persist while a button has focus. See decision 8.
- [Two scroll models for Preview] → The position carries across on every change, with an e2e test for fold and unfold while reading.
- [Rewriting 40 inset rules could shift iPhone and iPad layouts] → With no rail, each new property resolves to the same value as the `env()` it replaces. `chat-mobile-layout`, `ipad-desktop-viewport` and `media-layout` e2e suites cover the existing layouts.
- [The posture and segment APIs are a flagged preview and may change] → One function reads them, behind feature detection. Without them the default divider lands on the fold anyway.
- [iOS may reload the page when the app moves between displays] → The active tab, split choice and selections already restore from storage. The simulator shows no reload, and focus and the open conversation survive the fold.
- [The hinge direction is inferred] → If it is wrong, the default split is still a sensible division, and segment reports correct the divider where they exist.

## Migration Plan

The plan was four pull requests, each releasable alone. It was built on one branch and goes in as one pull request, because the parts turned out to share the viewport reader and the screen-edge stamp and were checked together on the device. The order they were built in, and the order the commits keep:

1. Zoom: the text size floor and the viewport reader. It affects every iPhone and iPad and the fault is in v0.8.0, so the release notes carry it as a visible `fix`.
2. Usable-area properties, the overlay fixes, the discipline test and the side rail. This fixes the sheet on both displays.
3. Keyboard detection and the typing layout.
4. The split view.

The `touch-navigation` delta is written on top of `add-workspace-switcher`'s delta. That change archives before this one, or its switcher scenarios are copied into this delta again at archive time.

No stored data changes shape. New storage keys default as decision 5 describes. Rollback is a revert of the pull request.

## Open Questions

- Do Home Screen web apps expose the posture and segment APIs once Apple ships them unflagged? The design works either way.
- Does the rail threshold want to be 72 px or something closer to the measured inset? It stays 72 px: the inset reads 84, and the rail shows where it should on the phone.
- Why does every page on the Duo rest at scale 0.75? If it is a setting, such as Safari's page zoom, other users have it too and the design holds. If it is the device, every Duo has it.
- Are the safe-area insets on the Duo in CSS px or in screen points? The page reads 84 px for a column that is about 84 points wide.
- Does the fullscreen media viewer follow the zoomed window or the unzoomed screen? It is built to follow the window the reader actually sees, and it still does. The zoomed-layout requirement says every overlay uses the one measurement, so either the viewer moves onto the reader or the requirement names it as the exception.
