## Why

On a folded iPhone Duo the installed app puts controls under the system's status column. The chat configuration sheet in the reported screenshot has its Done button and half its search field covered by the clock and battery ring. Unfolded, the app shows one surface at a time on a 669 by 951 point display, so half the screen does nothing a 6-inch phone could not do. Most of our users run uatu from the iPhone Home Screen, so this is their daily device.

Typing on the unfolded display is worse than on an ordinary phone. In landscape a 73 px band at the top is empty, the transcript is left with about 66 px, and the bar iOS floats above the keyboard covers the bottom of the composer. In portrait the composer carries a 40 px blank strip because the app does not notice the keyboard is open.

Typing also zooms the page into the text field, on the Duo and on any iPhone or iPad, and iOS does not zoom back out. On a folded Duo the pinch to undo it is hard to make. While the page is zoomed the app's surfaces stop agreeing about the screen's size. In the worst case the chat keeps its keyboard-open height after the keyboard closes, half the screen is blank and the tab bar stays hidden. This is in v0.8.0 and nothing on main fixes it.

What we know, and how:

- Outer display, measured in the Xcode 27.1 iPhone Duo simulator. The screen is 466 by 678 CSS px at 3x. The system keeps a status column about 84 px wide on the right edge. Safari shrinks its viewport to 382 px to stay clear of it and puts its own buttons in the lower part of that column.
- Installed app, read off four device screenshots. Folded, the page covers the full 466 px with insets of about 84 px right and 34 px bottom. Unfolded in landscape, 951 by 669, the status cluster is again a column on the right with the same 84 px inset, plus about 73 px at the top where nothing is drawn. Unfolded in portrait, 669 by 951, the status cluster is a row at the top right with about 73 px of top inset.
- Zoom, from the code on main and an emulated reproduction. Three parts of the app stop measuring while the page is zoomed and three others follow the zoomed size. Seven text controls in touch mode, most controls in desktop mode on a tablet, and the Hub's fields have text under 16 px, the size below which iOS zooms on focus. The chat field is at 16 px and zooms anyway. The probe page on the device shows why: every page on this phone rests at scale 0.75, iOS wants 16 points on the glass, and a 16 px field is 12. The same resting scale means the three parts that stop measuring never measure on this phone at all.
- The Device Posture and Viewport Segments APIs exist in Safari 27.1 behind feature flags. The post says nothing about Home Screen web apps. We cannot depend on either API.

design.md has the full tables and says which numbers are inferred.

## What Changes

- Focusing a text control never zooms the page, on any device with a touch screen, in touch mode and desktop mode, in the terminal and on the Hub's pages. Every text control gets text of at least 16 points on the screen there: 16 px on most devices, 21.34 px on a Duo. Pinch zoom stays.
- The layout stays correct while the page is zoomed. One shared measurement tells every surface the screen's size and the keyboard's height at any zoom, on a page that rests at any scale, so the keyboard is recognised, the tab bar comes back when it closes, and no two surfaces disagree.
- Every touch-mode surface, sheet, dialog, popover and notice stays inside the usable area on all four edges. Today each one reads the safe-area insets on its own, and several read none. The configuration sheet, the image viewer's close button and the files options popover are confirmed to ignore the side inset.
- The installed app covers the whole screen in every orientation. Today iOS keeps a status bar band above the page in portrait and sometimes leaves it there after a rotation. The app has to be removed from the Home Screen and added again to pick this up.
- Insets are corrected for a page that rests below scale 1. The Duo reports an 84 point status column, and its page works in px that are three quarters of a point.
- The switcher's footer and the Hub dashboard say when the build was made.
- When a side inset is wide enough to hold the tabs, the tab bar becomes a vertical rail inside that inset, anchored to the bottom. This is where Safari puts its own controls on the outer display. It applies folded and unfolded in landscape, the two cases with a status column. The surfaces get back the 56 px the bottom bar used. Devices without such an inset keep the bottom bar.
- The app recognises an open keyboard even where iOS shrinks the whole viewport, and drops the home-indicator padding under the composer.
- While typing, when the transcript would be left with less than 240 px, the conversation header hides and the transcript runs to the top of the visible area. The header returns when the keyboard closes. This applies to any phone that meets the condition.
- The composer stays clear of the bar iOS floats above the keyboard.
- On a roomy viewport, touch mode can show Preview beside the active surface. Files, Chat or Terminal sits in one pane and Preview in the other. Tapping the Preview tab shows Preview alone. A split control in the tab bar turns the second pane on and off. The split runs side by side in landscape and stacked in portrait, with the divider on the Duo's fold in both. It is on by default side by side and off by default stacked, because two 390 px panes in portrait are cramped.
- With Preview visible in a split, picking a file updates the Preview pane and leaves the active tab where it is.
- Folding and unfolding keep the draft, conversation, selected document, terminal session, scroll positions and playback. Layout follows the new viewport without stale keyboard or inset geometry.
- Where the platform reports viewport segments, the divider sits on the fold. Where it does not, the default half-and-half split lands on the same line.
- **Behaviour change on iPad.** The split is decided by viewport size, not by device model, so an iPad in touch mode in landscape also gets Preview beside the active surface by default. The split control turns it off and the choice persists.
- **Behaviour change on touch devices.** The find bar, project search, the rename field, the outline filter, the terminal login field, two dropdowns and the Hub's fields get larger text and grow a few pixels. An iPad in desktop mode gets the same in most of its fields. Computers with no touch screen are unchanged.
- **Behaviour change on iPhone.** The typing rule above is about height, so an ordinary iPhone whose transcript falls under 240 px while typing also loses the conversation header until the keyboard closes.

## Capabilities

### New Capabilities

- `touch-split-view`: on a roomy touch-mode viewport, Preview shown beside the active surface, with its control, divider, fold alignment and keyboard behaviour.

### Modified Capabilities

- `touch-navigation`: the tab bar may render as a side rail, more than one surface may be visible, a preview-bound navigation no longer always changes tab, the tab bar gains the split control, every touch surface must stay inside the usable area, focusing a text control never zooms the page, the layout stays correct while zoomed, the keyboard is recognised and typing gets its own layout, and display changes must preserve working state. The delta is written on top of `add-workspace-switcher`'s unarchived delta for the same spec.

## Impact

- `src/styles.css`. About 40 rules read `env(safe-area-inset-*)` directly. They move to one set of usable-area custom properties. The touch shell rules that pin each surface to the whole viewport move to two named pane boxes.
- `src/shell/tab-bar.ts`, `src/shell/state.ts`, `src/shell/ui-mode.ts`. Rail placement, split state and its persistence, the reveal rule for preview-bound navigation.
- `src/shared/visual-viewport.ts`. The zoom-corrected reader. `src/chat/viewport.ts`, `src/shell/desktop-viewport.ts` and `src/media/dock.ts` lose their early return on zoom and read it, as do `src/terminal/panel.ts`, `src/chat/configuration-picker.ts`, `src/shell/switcher.ts` and the aside dialog in `src/chat/ui.ts`.
- `src/styles.css` and `src/hub/pages.ts`. The 16 px floor for text controls on devices with a touch screen.
- `src/chat/configuration-picker.ts`, `src/chat/viewport.ts`, `src/chat/ui.ts`. Sheet geometry from the surface's content box, chat geometry inside a pane, keyboard detection, the typing layout.
- `src/terminal/panel.ts`, `src/media/`. Terminal and player sizing inside a pane and beside a rail.
- `src/preview/`. Preview scrolls inside its pane when split, where today it scrolls the page.
- `src/shell/worktree-dialog.ts`, `src/preview/mermaid-viewer.ts`, `src/hub/pages.ts`. Dialogs and Hub pages checked against the side inset.
- `tests/e2e/`. A new suite that emulates the three Duo viewports through the usable-area properties, a walk over every text control, and cases for a zoomed viewport.
- Release notes. The zoom fix is a visible `fix`, since the fault is in v0.8.0.
- No server, API, session-contract or desktop app changes. No new dependencies.
