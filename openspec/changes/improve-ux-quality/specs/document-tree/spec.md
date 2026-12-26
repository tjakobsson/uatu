## MODIFIED Requirements

### Requirement: Manual ancestor collapse closes the active document
When the user manually collapses any ancestor directory of the active file, the system SHALL clear the application's active document selection, clear the preview, and turn Follow off. This SHALL apply in both All and Changed views, for pointer, touch, and supported keyboard collapse operations. The resulting intentional emptiness SHALL persist locally for the workspace until explicit navigation or enabling Follow ends it.

#### Scenario: Ancestor collapse clears all selected-document presentation and preserves usable focus
- **WHEN** the user manually collapses an active-file ancestor
- **THEN** the preview SHALL no longer present the closed file's title, path, or content, and the tree SHALL have no selected row
- **AND** focus SHALL remain on the operated directory while it remains displayed so native keyboard navigation can continue
- **AND** if closing removes that directory (Changed showed it only for the open active file), focus SHALL move to a remaining visible row; the filter SHALL NOT retain an otherwise-excluded row merely to hold focus
- **AND** the action SHALL NOT automatically switch touch devices from Files to Preview
- **AND** a previously initiated preview load SHALL NOT repopulate the preview after explicit deselection

#### Scenario: Intentional emptiness survives reconciliation without changing first-visit defaults
- **GIVEN** manual ancestor collapse intentionally cleared selection
- **WHEN** the folder reopens, content/index refreshes, files are added/removed/renamed, filters transition, reconnect/resume reconciliation runs, or the page reloads
- **THEN** intentional empty selection SHALL survive; none of these operations SHALL restore the closed file, choose a default document, or enable Follow
- **AND** current session location and remembered selection SHALL represent deselection rather than restoring the closed file

#### Scenario: Deliberate deselection does not change first-visit defaults
- **WHEN** a client has not deliberately deselected a document
- **THEN** existing first-visit/default selection behavior SHALL remain unchanged

#### Scenario: Explicit navigation or Follow enable ends intentional emptiness
- **WHEN** the user explicitly navigates to a document or enables Follow after intentional deselection
- **THEN** existing selection behavior SHALL resume and intentional emptiness SHALL end

#### Scenario: Browser-local deselection does not replace Hub-backed preferences
- **WHEN** intentional deselection is persisted or another tab reconciles in the background
- **THEN** only the intentional-deselection indication SHALL be persisted in this browser, scoped to the workspace; existing document-path, Follow, and other personal preferences SHALL retain Hub-backed persistence
- **AND** the indication SHALL NOT become a new personal-state API field, propagate to another browser, or force already-open clients to navigate
- **AND** another tab's background reconciliation SHALL NOT erase it for future reloads

#### Scenario: Ordinary directory interaction conveys expansion rather than file selection
- **WHEN** a user clicks, taps, or keyboard-navigates a directory row
- **THEN** clicking/tapping SHALL only expand or collapse it
- **AND** pointer/touch interaction SHALL NOT leave a focus ring; only keyboard navigation SHALL show it
- **AND** on devices without hover support a tapped row SHALL NOT retain a hover tint resembling selection
- **AND** clicking a directory that is not a collapsing active-file ancestor SHALL keep the active file selected
- **AND** unrelated collapse, opening, focus movement without collapse, or collapse without an active document SHALL NOT close a document or change Follow

#### Scenario: Directory rows never show a selected-file state
- **WHEN** a directory row is displayed, including after programmatic changes
- **THEN** it SHALL never be presented as selected

#### Scenario: Programmatic directory changes are not manual collapse
- **WHEN** directory changes are programmatic, including rebuilds, filter reconciliation, and restoration of expansion
- **THEN** they SHALL NOT count as manual collapse

#### Scenario: Pointer collapse closes a nested active document
- **GIVEN** `guides/setup.md` is active and `guides/` is expanded
- **WHEN** the user clicks to collapse `guides/`
- **THEN** there is no active or selected file and the preview is empty
- **AND** Follow is off and keyboard focus remains on `guides/`

#### Scenario: Changed-view collapse that removes the operated directory moves focus
- **GIVEN** the Changed view shows unchanged `guides/setup.md` only because it is the active document, and `other/changed.md` is changed
- **WHEN** the user collapses `guides/`
- **THEN** the document selection and preview clear and Follow turns off
- **AND** `guides/` leaves the Changed view and keyboard focus moves to a remaining visible row

#### Scenario: Collapsing any ancestor closes the active document
- **GIVEN** `guides/deep/nested.md` is active
- **WHEN** the user collapses either `guides/` or `guides/deep/`
- **THEN** the document selection and preview clear and Follow turns off
- **AND** unrelated expanded directories remain expanded

#### Scenario: Keyboard collapse is equivalent to pointer collapse
- **GIVEN** an expanded ancestor of the active document has keyboard focus
- **WHEN** a supported keyboard interaction actually collapses that directory
- **THEN** the document selection and preview clear and Follow turns off
- **AND** subsequent keyboard navigation continues from the directory

#### Scenario: Keyboard focus movement is not deselection
- **GIVEN** a document is active
- **WHEN** a keyboard action moves focus without collapsing an ancestor of that document
- **THEN** the active document, preview, and Follow state remain unchanged

#### Scenario: Touch collapse stays in Files and clears Preview
- **GIVEN** the active document is nested under an expanded directory and the touch Files tab is displayed
- **WHEN** the user taps to collapse its ancestor
- **THEN** Files remains the displayed tab and Follow is off
- **AND** opening the Preview tab shows an empty preview

#### Scenario: Directory clicks only toggle expansion
- **GIVEN** `guides/setup.md` is active
- **WHEN** the user clicks `metadata/` to open it and clicks it again to close it
- **THEN** `metadata/` is never presented as selected and shows no focus ring
- **AND** `guides/setup.md` remains the selected file
- **AND** moving focus with the keyboard afterwards shows the focus ring on the focused row

#### Scenario: A tapped folder is not tinted on touch devices
- **GIVEN** a touch device without hover support, such as iOS Safari, which keeps `:hover` on the last tapped element
- **WHEN** the user taps `metadata/`
- **THEN** `metadata/` has the same background as other unselected rows
- **AND** a selected file still shows its selection background

#### Scenario: Reopening does not reselect or reopen the document
- **GIVEN** a manual ancestor collapse cleared the active document
- **WHEN** the user expands that directory again
- **THEN** no row, including that directory, is selected and the preview remains empty
- **AND** Follow remains off until explicitly enabled

#### Scenario: Unrelated collapse leaves the active document alone
- **GIVEN** `guides/setup.md` is active and `metadata/` is expanded
- **WHEN** the user collapses `metadata/`
- **THEN** `guides/setup.md` remains active and its preview stays displayed
- **AND** Follow retains its prior state

#### Scenario: Collapse without an active document does not change Follow
- **GIVEN** there is no active document
- **WHEN** the user collapses a directory
- **THEN** no document is selected and the preview remains empty
- **AND** Follow retains its prior state

#### Scenario: A background update cannot undo deliberate deselection
- **GIVEN** a manual ancestor collapse cleared selection and turned Follow off
- **WHEN** the former document or another file changes and the refresh is applied
- **THEN** the selection and preview remain empty and Follow stays off
- **AND** surviving folder state is preserved under the active filter's existing expansion policy

#### Scenario: Filter transitions do not restore an intentionally closed document
- **GIVEN** a manual ancestor collapse cleared selection
- **WHEN** the user switches between All and Changed
- **THEN** selection and preview remain empty and Follow stays off
- **AND** the filter retains its existing directory-expansion policy

#### Scenario: Manual ancestor collapse also closes the document under Changed
- **GIVEN** Changed is active and a document is selected under an expanded directory
- **WHEN** the user manually collapses that ancestor
- **THEN** selection and preview clear and Follow turns off
- **AND** subsequent filter reconciliation does not recreate a document selection

#### Scenario: Programmatic folder changes are not user deselection
- **GIVEN** a document is active
- **WHEN** a path rebuild, filter transition, or expansion restoration changes directory visibility without a manual collapse action
- **THEN** that programmatic directory change does not clear the active document or turn Follow off

#### Scenario: Reload remembers deliberate deselection
- **GIVEN** a manual ancestor collapse cleared selection and turned Follow off
- **WHEN** the page reloads
- **THEN** no document is selected or previewed and Follow remains off
- **AND** the former stored document path does not restore the closed document
- **AND** the folders that were open are open again

#### Scenario: Reconnect retains intentional emptiness
- **GIVEN** the selection was deliberately cleared by a manual ancestor collapse
- **WHEN** the live connection reconnects or the page resumes and reconciles fresh state
- **THEN** the document selection and preview remain empty and Follow remains off

#### Scenario: Deliberate emptiness is browser-local and workspace-scoped
- **GIVEN** a manual ancestor collapse established intentional emptiness in workspace A
- **WHEN** another workspace opens in this browser or workspace A opens in another browser
- **THEN** the intentional-deselection indication does not affect that other workspace or browser
- **AND** their existing saved document and Follow preferences retain their normal behavior

#### Scenario: Another tab's background reconciliation does not erase deliberate emptiness
- **GIVEN** one tab deliberately cleared its document and another tab remains on a document in the same workspace
- **WHEN** a background update reconciles the other tab and the empty tab subsequently reloads
- **THEN** the reloaded tab remains empty with Follow off
- **AND** the other already-open tab is not forced to clear its document

#### Scenario: First visit still uses normal startup selection
- **GIVEN** the user has not deliberately cleared document selection in this workspace
- **WHEN** the page boots without a selected document
- **THEN** the existing startup/default-document selection rules still apply

#### Scenario: Explicit navigation resumes document viewing
- **GIVEN** selection and preview are intentionally empty after an ancestor collapse
- **WHEN** the user explicitly navigates to a document
- **THEN** that document is selected, revealed, and displayed through the normal navigation flow
- **AND** its selection replaces the remembered intentional-empty state

#### Scenario: Enabling Follow resumes its normal selection behavior
- **GIVEN** selection and preview are intentionally empty and at least one eligible document exists
- **WHEN** the user enables Follow
- **THEN** the normal Follow rule selects and reveals the appropriate document and displays its preview
- **AND** the intentional-empty state is cleared

#### Scenario: A late preview response cannot reopen a closed document
- **GIVEN** a preview request for the active document is in flight
- **WHEN** the user collapses an ancestor and then that request completes
- **THEN** selection and preview remain empty and Follow stays off
- **AND** no title, path, rendered content, source, or diff from that old request replaces the empty preview

### Requirement: Preserve manual directory open/closed state in the document tree
Directories in the sidebar tree SHALL render collapsed (closed) by default, matching common file trees (VS Code, Finder, GitHub). Manual open/closed choices SHALL survive selections and file-driven rebuilds except for additive reveal of a newly active document. Manual ancestor collapse SHALL clear the document under the requirement below; Changed-filter policies SHALL remain unchanged and separate from manual deselection.

#### Scenario: New active documents add required ancestors to manual expansion choices
- **WHEN** a document becomes active by initial default, Follow auto-switch, or explicit navigation
- **THEN** the system SHALL expand every ancestor between watched root and document, then mark its row selected
- **AND** reveal MUST be purely additive, never closing user-opened directories
- **AND** explicit expansion/collapse choices SHALL persist across document selections and file-driven sidebar re-renders, including filesystem-driven library `resetPaths`, except ancestors required by a newly active document

#### Scenario: Unchanged-selection refresh preserves surviving directory state
- **GIVEN** the All view's document selection is unchanged, including intentionally empty selection
- **WHEN** content refreshes or the file list rebuilds
- **THEN** surviving directories' open/closed state MUST be preserved; refresh/rebuild MUST NOT itself request reveal or choose a document

#### Scenario: Changed policies are not manual deselection
- **WHEN** Changed-filter expansion or filter-transition policies apply
- **THEN** those policies remain unchanged and MUST NOT be mistaken for manual deselection

#### Scenario: Reload persistence differs for expansion and intentional deselection
- **WHEN** the page reloads
- **THEN** open folders SHALL persist as "Open folders survive leaving the workspace" says, and intentional document deselection as specified below

#### Scenario: Pending and returning selections distinguish new navigation from continuous retention
- **WHEN** a selected path first becomes representable or returns after temporary absence
- **THEN** a new selection SHALL receive its pending reveal on first availability, completing the selection change rather than counting as unchanged-selection refresh
- **AND** a previously represented same-path selection SHALL synchronize without new reveal only if continuously retained as the requested selection

#### Scenario: Navigation away or explicit clearing makes reselection new
- **WHEN** navigation goes to another document, even an unavailable one, and returns, or selection is explicitly cleared and the same document is selected again
- **THEN** it SHALL count as a new selection, even if that path was already representable in the tree

#### Scenario: Directories start collapsed
- **WHEN** the document tree is first rendered and the default document is at a watched root with no ancestor directories, and no open folders are remembered for this workspace
- **THEN** nested directories render collapsed and only top-level documents are visible until the user expands a directory

#### Scenario: Initial selection inside a nested directory is revealed on first paint
- **WHEN** the SPA boots with an initial selected document inside a nested directory (e.g. follow-mode was on and the latest file is in `guides/`)
- **THEN** the tree renders with every ancestor directory of that document expanded
- **AND** the row for that document is rendered as selected

#### Scenario: Follow-mode auto-switch reveals the path to the newly active document
- **WHEN** follow mode is enabled and a different file inside a nested directory changes on disk
- **THEN** the preview switches to that file
- **AND** every ancestor directory from the watched root down to the file renders as expanded
- **AND** the row for the previously-selected document is no longer rendered as selected
- **AND** the row for the newly-selected document is rendered as selected

#### Scenario: Reveal is purely additive — it never closes anything
- **WHEN** the active document changes (initial default, follow-mode auto-switch, or user click)
- **THEN** directories the user has expanded remain expanded
- **AND** only the new document's ancestor directories are added to the expanded set

#### Scenario: A manually expanded directory stays expanded across file selections
- **WHEN** a user expands a directory by clicking its row
- **AND** then selects a different file in the tree
- **THEN** the directory remains expanded

#### Scenario: Manual expansion state survives sidebar re-renders driven by file changes
- **WHEN** a user expands a directory and an unrelated file is modified on disk, triggering a sidebar re-render
- **THEN** the directory remains expanded
- **AND** any directories that are newly required by reveal (because the selection changed) are added to the expanded set on top of the user's choices

#### Scenario: Updating a document does not reveal it after manual deselection
- **GIVEN** the Files-pane filter is All
- **AND** manually collapsing `guides/` cleared the formerly active `guides/setup.md`
- **WHEN** `guides/setup.md` is modified and the refresh is applied
- **THEN** `guides/` remains collapsed
- **AND** the document selection and preview remain empty and Follow remains off

#### Scenario: Adding an unrelated file preserves both open and closed directories
- **GIVEN** the Files-pane filter is All and Follow is off
- **AND** the user selected `guides/setup.md`, collapsed `guides/`, and expanded `metadata/`
- **WHEN** an unrelated file is added and appears in the refreshed file list
- **THEN** `guides/` remains collapsed and `metadata/` remains expanded
- **AND** the selection and preview remain empty after the ancestor collapse

#### Scenario: Removing or renaming an unrelated file preserves surviving directories
- **GIVEN** the Files-pane filter is All and Follow is off
- **AND** the user has manually expanded some directories and collapsed an ancestor of the formerly active document, clearing selection
- **WHEN** an unrelated file is removed or renamed and the refreshed file list reflects that change
- **THEN** every surviving directory retains its previous open/closed state
- **AND** no document is selected and the preview remains empty

#### Scenario: A temporarily unavailable selection returns without a new reveal
- **GIVEN** the Files-pane filter is All and Follow is off
- **AND** the active document was represented in the tree before it became unavailable
- **AND** the application continuously retains that requested document without manual ancestor collapse or other explicit deselection
- **WHEN** the same active document becomes available again at the same path
- **THEN** surviving directory expansion state is preserved without a new reveal
- **AND** that document remains selected rather than choosing a fallback document

#### Scenario: Expanded descendants survive beneath a collapsed ancestor
- **GIVEN** the Files-pane filter is All and `guides/deep/` is expanded beneath manually collapsed `guides/`
- **WHEN** an unrelated file is added, removed, or renamed without new document navigation
- **THEN** `guides/` remains collapsed
- **AND** reopening `guides/` shows `guides/deep/` still expanded
- **AND** reopening does not select a document that was cleared by the earlier collapse

#### Scenario: A new selection is revealed when it first becomes available
- **GIVEN** the Files-pane filter is All
- **AND** the application selected a different document while that document was unavailable
- **WHEN** that selected document first becomes available in the tree
- **THEN** its ancestors expand and its row is selected, completing the pending selection reveal
- **AND** other manually expanded directories stay expanded

#### Scenario: Reselecting a document after clearing selection requests a reveal
- **GIVEN** manually collapsing an ancestor cleared the active document selection
- **WHEN** an explicit document-navigation action selects that same document again
- **THEN** its ancestors expand and its row is selected as a new selection
- **AND** the preview displays the selected document

#### Scenario: Returning after navigating to an unavailable document requests reveal
- **GIVEN** document A was represented and the application subsequently selected unavailable document B
- **AND** A's folder was collapsed while it was unrelated to the requested document B
- **WHEN** the application explicitly selects A again
- **THEN** A's ancestors expand and its row is selected as a new selection
- **AND** unrelated expanded directories remain expanded

#### Scenario: Follow does not reveal again when the active document stays the same
- **GIVEN** the Files-pane filter is All and Follow is on
- **AND** the user has arranged unrelated folders while leaving the active document's ancestors open
- **WHEN** that document is updated and remains the active document after refresh
- **THEN** its preview refreshes without changing the existing folder arrangement
- **AND** Follow remains on

### Requirement: Reveal the active document via temporary inclusion when follow crosses the filter boundary

When the filter is `Changed` and follow-mode auto-switches the active document to a path that is not in the filtered set, the path set fed to the library MUST be expanded to include exactly that path plus its ancestor directories, so the row is rendered and selected. Reveal MUST NOT toggle the user's filter setting: `Changed` remains active throughout.

#### Scenario: Temporary active-path inclusion is distinguishable and replaced on selection change
- **WHEN** a Follow-revealed temporary row is shown or the active document subsequently changes
- **THEN** the row MUST have a distinguishing cue (italics and a `not changed` mark, at full contrast) separating "here because Follow asked" from change-set membership
- **AND** every subsequent active-document change, to an in-set or out-of-set path, MUST recompute temporary inclusion and remove the previous temporary row, adding the new one only when outside the set

#### Scenario: Follow auto-switch to an unfiltered path reveals only that one row
- **WHEN** the filter is `Changed`
- **AND** follow-mode auto-switches the active document to `docs/glossary.md` which is not in the change set
- **THEN** the tree includes `docs/glossary.md` and its ancestor directories
- **AND** every other row in the tree continues to be a change-set entry or its ancestor
- **AND** the filter chip continues to read `Changed`

#### Scenario: The temporarily-revealed row carries a visual cue
- **WHEN** a row was added to the tree solely because it is the follow-revealed active path
- **THEN** that row reads `not changed` and is in italics, distinct from the rows around it
- **AND** its text keeps the contrast of any other row, and its accessible name says that it is the open file and not changed

#### Scenario: Switching the active document to another unfiltered path replaces the temporary inclusion
- **WHEN** the filter is `Changed`
- **AND** a temporary reveal is showing path P1
- **AND** follow-mode auto-switches the active document to a different unfiltered path P2
- **THEN** P1 is no longer included in the tree
- **AND** P2 (and its ancestors) is now included with the same visual cue

### Requirement: Display sidebar file count breakdown
The sidebar SHALL display one quiet count of eligible file entries in the selected All, Recent, or Changed view after visibility, filename/path, and media-type filtering. Its accessible name SHALL identify it as a file/result count.

#### Scenario: File count measures eligible entries rather than visible rows or subcounts
- **WHEN** the sidebar count is computed
- **THEN** it SHALL include eligible entries outside the viewport and exclude directories; All SHALL count files regardless of collapsed folders
- **AND** Changed SHALL count changed files only, not an unchanged file listed because it is open
- **AND** the count MUST NOT display binary subcounts, hidden counts, or N-of-M wording

#### Scenario: Counter shows only the total when the tree is uniform
- **WHEN** All contains three eligible text files
- **THEN** the quiet count is 3 and its accessible label identifies three files

#### Scenario: Counter surfaces the binary subcount
- **WHEN** All contains a mix of text and binary files
- **THEN** the count includes all eligible files without a binary subcount

#### Scenario: Counter never includes a hidden segment
- **WHEN** exposure or visibility rules omit files
- **THEN** the count reflects the eligible set and has no hidden segment

#### Scenario: Counter shows `N of M` form under the Changed filter
- **WHEN** Changed contains 12 eligible entries in a workspace with 1,840 indexed entries
- **THEN** the quiet count is 12 rather than 12 of 1,840

#### Scenario: Binary subcount under filter reflects the visible binary count
- **WHEN** two of Changed's 12 eligible files are binary
- **THEN** the quiet count remains 12 with no separate binary statistic

#### Scenario: Collapsed folders do not shrink the count
- **WHEN** All contains 128 eligible files and most containing directories are collapsed
- **THEN** the count remains 128 rather than counting mounted rows

## ADDED Requirements

### Requirement: Ignored files stay readable
A row for an ignored file SHALL be quieter than a tracked file's, in the tree and in Recent, with its name at a contrast of at least 4.5 to 1 in both themes.

#### Scenario: Ignored files shown in the light theme
- **WHEN** ignored files are shown in the tree or in Recent
- **THEN** their names are greyer than a tracked file's and keep a contrast of at least 4.5 to 1 against the row

### Requirement: Open folders survive leaving the workspace
The folders open in the full tree SHALL be kept per workspace for the browser tab's session, and opened again when the page returns or reloads, each as soon as it is listed. A new tab SHALL start from the folders the workspace was last left with in this browser. A folder Git ignores as a whole SHALL NOT be opened again unasked, since that would list its contents.

#### Scenario: To another workspace and back
- **WHEN** the user opens `guides`, goes to another workspace in the same tab, and returns
- **THEN** `guides` is open

#### Scenario: A new tab
- **WHEN** the user leaves the workspace with `guides` open and opens it in a new tab or in the installed app started again
- **THEN** `guides` is open
- **AND** closing it there is what that tab remembers from then on

#### Scenario: Left while Changed was shown
- **WHEN** the page is left with Changed selected and the user selects All after returning
- **THEN** the folders that were open under All are open

### Requirement: Tree rows suit the pointer and show the open file
File rows SHALL be at least 44px tall in touch mode and keep their compact height in desktop mode, with the tree's scrolling and keyboard use following the row height. When the tree first shows, and when its pane changes size before the user works in it, the open file's row SHALL be in view. A file opened from outside the tree SHALL bring its row into view.

#### Scenario: Rows on a phone
- **WHEN** the Files tab is shown in touch mode
- **THEN** each row is 44px tall and a tap anywhere on it opens that row
- **AND** a switch to desktop mode restores the compact rows with the same folders open and the same file selected

#### Scenario: The open file is far down the tree
- **WHEN** a page loads with a file selected that is below the visible rows
- **THEN** the tree scrolls until its row is in view
- **AND** once the user scrolls or uses the tree, a pane resize no longer moves it

#### Scenario: Another file opens while the tree is scrolled away
- **WHEN** Follow, a link or a search result opens a file whose row is out of view
- **THEN** the tree scrolls until that row is in view, without taking focus
- **AND** it stays where it is while the pointer or the keyboard focus is in the tree

### Requirement: A row says when its file was written
A file row SHALL show how long ago its file was written, whole at any sidebar width: the file's name gives way first. The clock mark SHALL belong to the most recently written of all files, and show only when that file is listed.

#### Scenario: A filter hides the newest file
- **WHEN** `NOTES.md` was written last and the filter lists only `README.md`
- **THEN** no row carries the mark

#### Scenario: What a row is called
- **WHEN** a screen reader reads a row's age, in the tree or in Recent
- **THEN** it hears words such as `Written 5 minutes ago`, and `Latest write` first for the marked file in the tree

#### Scenario: A narrow phone
- **WHEN** the Files tab is 320px wide and a file name is long
- **THEN** the name is cut with an ellipsis and the age is whole
