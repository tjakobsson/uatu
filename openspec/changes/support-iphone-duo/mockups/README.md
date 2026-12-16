# iPhone Duo mockups

These are the real app, driven at the Duo's screen sizes with the safe-area insets read off the device screenshots. The "today" shots are the current code. The "proposed" shots add throwaway styling on top to show the idea. None of it is implemented, and spacing is not tuned.

The status cluster, keyboard and the floating bar above the keyboard are drawn stand-ins for what iOS paints over the page.

## Folded, 466 by 678

Today the configuration sheet runs under the status column. Done and the search field are covered.

![Today, configuration sheet](folded-2-today-sheet.png)

Proposed. The sheet stops at the column.

![Proposed, configuration sheet](folded-4-proposed-sheet.png)

Today the tab bar stops short of the column and the column below the status cluster is empty.

![Today, Chat](folded-1-today-chat.png)

Proposed. The tabs move into the column. Chat gets the 56 px the bar used.

![Proposed, Chat](folded-3-proposed-chat.png)

![Proposed, Files](folded-5-proposed-files.png)

![Proposed, Preview](folded-6-proposed-preview.png)

## Unfolded in landscape, 951 by 669

Insets used: top 73, right 84, bottom 33.

### Typing

Today. A 73 px band at the top is empty, the transcript gets a few lines, and the bar above the keyboard covers the composer.

![Today, typing](unfolded-landscape-2-today-typing.png)

Proposed. The conversation header hides while you type and the transcript runs to the top of the screen. The composer sits above the keyboard's bar. Preview stays beside Chat.

![Proposed, typing](unfolded-landscape-7-proposed-typing.png)

### Configuration sheet

Today. Same bug as folded, the sheet runs under the status column.

![Today, sheet](unfolded-landscape-3-today-sheet.png)

Proposed.

![Proposed, sheet](unfolded-landscape-6-proposed-sheet.png)

### Not typing

Today. One surface, an empty band at the top, an empty column on the right.

![Today, Chat](unfolded-landscape-1-today-chat.png)

Proposed. Chat up to the fold, Preview from the fold to the status column, tabs and the Split control in the column. The 73 px band at the top is still empty here. Whether anything may go there is an open question.

![Proposed, Chat and Preview](unfolded-landscape-4-proposed-chat-preview.png)

![Proposed, Files and Preview](unfolded-landscape-5-proposed-files-preview.png)

## Unfolded in portrait, 669 by 951

Insets used: top 73, bottom 33.

### Typing

Today. On the device the composer also has a 40 px blank strip under its buttons, which this emulation does not reproduce. See design.md for why.

![Today, typing](unfolded-portrait-2-today-typing.png)

Proposed. The header hides and the transcript runs under the status row, faded where the system draws.

![Proposed, typing](unfolded-portrait-5-proposed-typing.png)

### Not typing

Today.

![Today, Chat](unfolded-portrait-1-today-chat.png)

Proposed with Split on. Each pane is about 390 px tall and its header takes a third of that. This is cramped, which is why the proposal leaves Split off by default in portrait.

![Proposed, Chat and Preview](unfolded-portrait-3-proposed-chat-preview.png)

![Proposed, Files and Preview](unfolded-portrait-4-proposed-files-preview.png)

## Zoomed page, 466 by 678

These three are a reproduction, not a proposal. They were taken on main at `b8315c6a`. The browser cannot be made to zoom, so the page reports a zoom of 1.14 and the shots show the layout the app is left with, not the magnification. The grey block stands in for the keyboard.

For comparison, the keyboard open with no zoom. This works.

![Keyboard open, not zoomed](zoom-1-keyboard-normal.png)

The keyboard opens while the page is zoomed. The chat does not notice, and the composer is under the keyboard.

![Keyboard open while zoomed](zoom-2-keyboard-while-zoomed.png)

The keyboard closes while the page is zoomed. The chat keeps the keyboard-open height, the lower half is blank, and the tab bar stays hidden.

![Keyboard closed while zoomed](zoom-3-keyboard-closed-while-zoomed.png)

The folded and unfolded mockups above predate #696. Its tab bar has a fifth button, the workspace switcher, and Files is now an accordion. Task 7.1 redoes the ones that changes.
