# Device checklist

What the iPhone Duo simulator showed, row by row: iOS 27.1, the app added to the Home Screen, driven on 16 December 2026 against a build of this branch.

"Not run" means nobody tried it. "Cannot" means the simulator has no way to reach the state.

The phone has no column. On 16 December 2026 Tobias walked the installed app on a real iPhone Duo, on build 0874fff from the staging hub, and found nothing that did not work. That walk was not recorded row by row, and it stands as the device check for this change. It covers the states the simulator cannot reach as far as he went through them. The app in a Safari tab on the phone was not part of it.

## Layout at rest

| Row | Simulator |
| --- | --- |
| Folded, portrait: one surface, tabs as a rail under the clock, rail ends at the bottom safe edge | Holds. Window 466 by 678, rail 84 wide from y 364 to 678. |
| Folded, landscape | Cannot: the simulator does not rotate the installed app. |
| Unfolded, landscape: Preview beside the active surface, rail with Split, 18 points clear of the top left corner | Holds. Window 951 by 669, Chat 0 to 475.5, Preview 475.5 to 867, rail 84 wide. |
| Unfolded, portrait: surfaces start in the band, headers clear of the status cluster, bottom bar | Cannot. |
| Unfolded, portrait, Split on: Preview stacked above the active surface | Cannot. |
| The tab bar or rail ends at the screen's bottom edge and a tap there lands on it | The rail ends at the window's bottom, y 678 folded and y 669 unfolded. Taps on its lowest button land. |
| The strip under the tab bar is gone in portrait and in the landscape after it | Cannot. |
| Files, Preview, Chat and Terminal each, folded and unfolded | Chat and Preview seen. Files and Terminal not run on this build. |
| The configuration sheet stays in Chat's pane | Holds unfolded: the sheet is inside Chat's pane. |
| The other overlays: switcher, outline, side answer, action confirmation, worktree dialog, image viewer, stale-client notice | Not run. Covered in emulation by `foldable-overlays.e2e.ts`. |
| Dark theme | Not run. Covered in emulation. |
| A Live Activity, a call or a recording in the status cluster | Not run. |
| Safari tab instead of the installed app | Not run. |

## Typing

| Row | Simulator |
| --- | --- |
| Folded: the keyboard leaves no blank strip under the composer, and the transcript takes the header's room | Holds. Window 466 by 326 with the keyboard up, Chat 326 tall. |
| Unfolded, landscape, split on: both panes end at the keyboard's top and Preview's header is on screen | Holds. Window 951 by 337, visible area 311 px down the page, Chat 337 tall, Preview from 18 to 337 of the visible area. |
| Unfolded, portrait, stacked: both panes stay while each has 300 px, then Preview hides | Cannot. |
| The bar iOS floats above the keyboard does not cover the composer | Not judged. In landscape the bar sat between the composer and the keyboard and covered nothing. |
| No field zooms the page on focus | Chat's field does not. The find bar, project search and the terminal not run. |
| Pinch in while typing, close the keyboard while zoomed, pinch back out | Not run. |

## Fold and unfold

| Row | Simulator |
| --- | --- |
| Fold and unfold at rest with Chat in a split: tab bar and both panes in place | Holds. The visual viewport reports a height of 0 or of -33554432 afterwards and is ignored. |
| Fold with the Chat keyboard up: the window is not left scrolled (9.4) | Holds. `scrollY` 0, Chat fills the cover display. The keyboard is not drawn after the fold and the field keeps its focus. |
| The same, then a tap outside the field: the rail returns (9.8) | Holds. Focus moves to the transcript and the rail is back. |
| Unfold with the Chat keyboard up: resting layout, `scrollY` 0 (9.9) | Holds with no tap. Before the rule in decision 20 the layout sat in a band in the middle of the screen until a tap. |
| The same, then a tap on the field: its keyboard is read and the split stays | Holds. |
| The same, then a tap on the transcript: the rail returns | Holds once focus leaves the field. While the field has focus the rail is hidden, as the tab bar is on any phone. |
| After a fold or an unfold, a finger scroll in Preview leaves the tab bar and Preview's header in place | Holds on the build with decision 24, folded and unfolded, with the visual viewport still reading a height of 0. Before it the rail and the header went up with the document, which is what the phone showed on 16 December. |
| Does the phone keep its keyboard through a fold or an unfold? | The simulator does not. |
| Does iOS reload the page when the app moves between displays? | No reload seen: focus and the open conversation survive. |
| Rotation with the keyboard up | Cannot. |
