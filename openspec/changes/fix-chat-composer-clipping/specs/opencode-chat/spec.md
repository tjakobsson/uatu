## ADDED Requirements

### Requirement: Touch composer input grows to a bounded share of the visible Chat

In touch mode the composer input SHALL show at least two lines of text, except under the one-line fallback below. It SHALL grow with its draft and then scroll internally. One cap SHALL apply in every touch composer state: the smaller of 40% of the visible Chat height (the visual-viewport band Chat occupies) and the room that band leaves the input's row beside the rest of the Chat chrome at its minimum. The cap SHALL never be below the line floor.

#### Scenario: An empty draft shows two lines
- **WHEN** a touch user opens Chat at 390×844 or 320×568 with an empty draft and the keyboard closed
- **THEN** the input is at least two text lines tall
- **AND** it is no taller than two lines plus its padding

#### Scenario: A long draft stays editable with the keyboard open
- **WHEN** a touch user at 390×844 pastes a multi-paragraph draft while the software keyboard reduces the visible band to 380px
- **THEN** the input grows to the 40% cap of that band, not to a single line
- **AND** the rest of the draft scrolls inside the input, with the caret line visible, also when the input shrinks under it (the keyboard opening, the image count appearing); a caret elsewhere is scrolled to no further than its line, and for a selection the caret is its active end (the start of a selection made backwards)
- **AND** Send, Stop and the input remain inside the visible band above the keyboard

#### Scenario: A long draft is capped with the keyboard closed
- **WHEN** a touch user's draft is taller than 40% of the visible Chat height and the keyboard is closed
- **THEN** the input stops growing at that cap and scrolls internally
- **AND** the transcript keeps the remaining height

#### Scenario: The cap follows the visible band
- **WHEN** the keyboard opens or dismisses, the device rotates, or the page returns from the background while a long draft is present
- **THEN** the input is re-clamped to 40% of the new visible Chat height
- **AND** the draft text and caret position are unchanged

#### Scenario: Expanded cards and staged images keep the controls in the band
- **WHEN** a touch user at 390×844 has two staged images, both work cards expanded and a long draft while the software keyboard reduces the visible band to 380px
- **THEN** the input grows only into the room the band leaves its row, below 40% where that room is smaller, and scrolls internally
- **AND** the image count, Send and Stop remain inside the visible band, and the Chat surface does not overflow

#### Scenario: Short landscape keeps two lines
- **WHEN** a touch user at 844×390 edits with a 230px visible band and two lines fit with the composer controls
- **THEN** the input shows at least two lines and grows no taller than 40% of the band

### Requirement: The touch composer as a whole takes at most half the visible Chat

In every touch state, keyboard open or closed, portrait or landscape, the composer as a whole (attachments or their count, the input, the actions, notices and padding) SHALL take at most about 50% of the visible Chat height. The input SHALL give way first, never below its line floor; where the other parts alone exceed half, the floor wins.

#### Scenario: A keyboard band just over the compact line
- **WHEN** a touch user at 390×844 with three staged images, a long draft and a visible send error edits with a 460px keyboard band
- **THEN** the images show as the count, the composer takes at most half the band, and transcript remains visible above it

#### Scenario: Short landscape with the keyboard closed
- **WHEN** a touch user at 844×390 with staged images and a long draft views Chat with the keyboard closed
- **THEN** the thumbnail strip shows, and the composer takes at most half the visible Chat height, the input keeping its two-line minimum

### Requirement: Touch composer input falls back to one line only where two lines cannot fit

Where a two-line input cannot fit in the visible Chat band together with the composer controls and the rest of the Chat chrome at its measured minimum, the input SHALL fall back to a one-line minimum so the controls stay inside the band. While it applies, the input SHALL grow no further than the band leaves room for, never below one line. The fallback SHALL end as soon as two lines fit again.

#### Scenario: One line only where two lines cannot fit
- **WHEN** a touch user at 844×390 with 200% text edits in a 230px visible band while both work cards are expanded, so the app header, the cards at their minimum and a two-line composer exceed the band
- **THEN** the input falls back to a one-line minimum
- **AND** Send, Stop, Attach and the picker remain inside the visible band
- **AND** the input returns to its two-line minimum once the band, text size or cards let two lines fit

#### Scenario: A long draft under the fallback keeps the controls in the band
- **WHEN** the one-line fallback applies and the user types or pastes a draft of six or more lines
- **THEN** the input grows only into the room the band leaves its row, and scrolls internally beyond that
- **AND** Send, Stop, Attach and the picker remain inside the visible band

### Requirement: Touch staged attachments sit directly above the input

In touch mode, staged attachments SHALL appear immediately above the composer input in every composer state, with no other composer row between them and the input. On a phone (a viewport whose shorter side is under 600px) they SHALL collapse to one count control above the input whenever the software keyboard is open, at any visible band height; on any device they SHALL collapse in the compact state. The full strip SHALL return when that ends.

#### Scenario: Thumbnails sit above the input with the keyboard closed
- **WHEN** a touch user stages two images with the keyboard closed, at 390×844 or 844×390
- **THEN** the removable thumbnails appear directly above the input
- **AND** the composer actions appear below or beside the input, never between the thumbnails and the input

#### Scenario: An open keyboard shows a count above the input
- **WHEN** a touch user at 390×844 has staged images and the software keyboard is open, whether the visible band is 450px or less or just over it (about 460px on an iPhone 13)
- **THEN** a count control reading "2 images" appears directly above the input in place of the thumbnails
- **AND** the input, Send and Stop remain inside the visible band

#### Scenario: Short landscape puts the count on the input's row
- **WHEN** a touch user at 844×390 with three staged images opens the software keyboard
- **THEN** the count sits on the row the input shares with the actions, just before Attach, with no row of its own, and every control keeps its 44px target

#### Scenario: A narrow landscape phone stacks the notice, not the controls
- **WHEN** a touch user at 667×375 or 844×390 with a staged image and a visible send error opens the software keyboard
- **THEN** the count, Attach, the model pill, Send and Stop stay inside the composer and the band, side by side without overlapping, each a 44px target
- **AND** where input, notice, count and actions cannot share one row (narrower than about 720px), the notice moves to the row below

#### Scenario: Tapping the count dismisses the keyboard
- **WHEN** a touch user taps the attachment count with the keyboard open
- **THEN** the input loses focus, so the software keyboard can dismiss
- **AND** once the keyboard closes, the full removable thumbnail strip appears directly above the input
- **AND** the draft text and staged attachments are unchanged
- **AND** focus is not left on the hidden count

#### Scenario: The count is an accessible control
- **WHEN** the attachment count is shown
- **THEN** it is a button whose accessible name states the number of staged attachments
- **AND** its hit target is at least 44×44 CSS pixels without overlapping the hit region of the input or another composer control

#### Scenario: Many staged images stay one bounded row
- **WHEN** a touch user at 844×390 with 200% text and the keyboard closed has four staged images with long names
- **THEN** the thumbnails form one row directly above the input that scrolls sideways rather than wrapping
- **AND** the input, Send and Stop remain inside the visible Chat surface, and every remove control stays reachable

#### Scenario: A tablet with the keyboard open keeps the full strip
- **WHEN** a touch user at 768×1024 has staged images and the software keyboard leaves a visible band taller than 450px
- **THEN** the composer is not compact and the full thumbnail strip appears directly above the input

### Requirement: Touch plan usage is a one-line indicator in the Chat header

In touch mode, plan usage SHALL be one line at the right end of the workspace line above the conversation picker, the label truncating first and the line no taller. Where a short band hides that line, it SHALL sit on the composer action row. It is touch's composer summary for plan standing. It SHALL open the usage readout and be hidden while the keyboard is open. Desktop keeps its chips.

#### Scenario: The indicator shows the most-used window in the header
- **WHEN** an agent reports a week window at 77% and a session window at 9%, and a touch user views Chat at 390×844 or 320×568 with the keyboard closed
- **THEN** "Week 77%" with a chevron sits at the right end of the workspace line, which keeps its height, with the workspace label truncating first
- **AND** its hit area extends invisibly within the header without reaching the picker, rename or new-conversation controls, which keep their taps
- **AND** the composer action row holds only Attach, the model pill, Send and Stop

#### Scenario: Short landscape puts it on the action row
- **WHEN** a touch user views Chat at 844×390, where the short band hides the workspace line
- **THEN** the indicator is a 44px-tall chip on the composer action row, every row control keeping its 44px target with 8px gaps
- **AND** on a narrow row (568×320) the model pill gives way first, then the chip truncates, never below 44px, keeping Stop inside the row; its accessible name and the readout keep the full words
- **AND** it returns to the workspace line when the band is tall again

#### Scenario: Colour, content and name
- **WHEN** the most-used window is at 50%, 80% or 95% judged on the unrounded figure, or only cost is reported, or a rate-limit standing has no figures
- **THEN** the indicator is grey, amber or red; or reads "Cost" and the amount; or "Limit" and the reset, a reset on another day shown whole while the label truncates
- **AND** a rate-limit warning makes it at least amber and a rejection red
- **AND** its accessible name starts with what it shows, then any standing with its reset, then the other windows

#### Scenario: The indicator opens the readout
- **WHEN** a touch user taps the indicator in the header
- **THEN** the full usage readout opens below the header line inside the visible Chat surface, with its heading reachable, and tapping again closes it

#### Scenario: No usage, no indicator
- **WHEN** the agent reports no plan usage, no cost and no rate-limit standing
- **THEN** no indicator is shown

#### Scenario: Keyboard open hides it
- **WHEN** the software keyboard is open
- **THEN** the indicator is hidden, in the header and on the action row, including while a rate-limit warning or rejection stands

#### Scenario: Pending actions and worker Stop keep their taps
- **WHEN** a Pending row or a worker's Stop sits directly above the composer, with the keyboard closed or a 380px keyboard band
- **THEN** a tap on Steer, Edit, Remove or Stop acts on that control and does not open the usage readout

### Requirement: Compact composer notices show only errors and action feedback

While the compact touch composer is active, its notice band SHALL show only error and action-feedback notices. Informational hints, such as the keyboard hint, queue discovery and configuration scope, SHALL be withheld until the compact state ends. An empty notice band SHALL take no space.

#### Scenario: Hints are withheld in the compact state
- **WHEN** a hint that is visible with the keyboard closed would apply while the compact composer is active
- **THEN** the hint is not displayed and the notice band takes no space
- **AND** the hint returns, if it still applies, when the compact state ends

#### Scenario: Errors remain visible in the compact state
- **WHEN** sending fails or an action reports feedback while the compact composer is active
- **THEN** the notice band shows that error or feedback inside the visible band

### Requirement: Touch composer leaves no empty space below its controls

In touch mode the composer SHALL end at its last visible row plus its normal padding. It SHALL add the bottom safe-area inset only when nothing below it already accounts for that inset. Neither a software keyboard (detected by shrinking or panning) nor the tab bar SHALL leave blank space inside the composer.

#### Scenario: Keyboard open with an empty draft
- **WHEN** a touch user at 390×844 with a 34px bottom safe-area inset focuses an empty composer and the software keyboard reduces the visible band
- **THEN** the space between the composer's last row and its bottom edge is no more than its normal padding
- **AND** the composer's bottom edge meets the bottom of the visible band

#### Scenario: A panning keyboard leaves no gap
- **WHEN** the software keyboard opens on a device that pans the page rather than only shrinking it
- **THEN** the composer adds no bottom safe-area inset and shows no blank band below its controls

#### Scenario: Keyboard closed with the tab bar visible
- **WHEN** touch Chat shows the tab bar and the composer is not being edited
- **THEN** the composer adds no bottom safe-area inset of its own, because the tab bar accounts for it

#### Scenario: Hardware-keyboard editing keeps one inset
- **WHEN** a touch user edits with no software keyboard present and the tab bar hidden
- **THEN** the composer adds the bottom safe-area inset exactly once

### Requirement: Touch composer layout is the same for every agent

The touch composer's geometry SHALL be the same for every agent integration. The only difference SHALL be the attach control, which is absent when the agent does not declare the attachments capability. Its absence SHALL leave no empty slot and SHALL NOT change input sizing, chip placement, notices or spacing.

#### Scenario: Agents with and without attachments share the layout
- **WHEN** the same draft is composed at the same touch viewport and keyboard state for an agent that declares attachments and for one that does not
- **THEN** the input's height, minimum and cap, the usage indicator placement and the space below the composer match
- **AND** the agent without attachments shows no attach control, attachment strip or count, and no empty space where they would be

## MODIFIED Requirements

### Requirement: Compact touch composition preserves safe targets and conversation space

Compact touch Chat SHALL retain inline primary actions, one configuration/context pill, safe targets and bounded independent work cards without manual Continue UI. Viewport layout, safe areas, menus, reading anchors and request answering SHALL preserve reachable controls/drafts. Visible controls SHALL activate on the first tap during composition, with or without live updates. No manual Continue supersedes earlier availability/suppression rules without changing delivery/background API semantics.

#### Scenario: Touch Chat presents composer actions and configuration, with or without Hub automatic-steer policy
- **WHEN** touch Chat presents composer actions and configuration, with or without Hub automatic-steer policy
- **THEN** Touch chat SHALL keep inline Attach, one two-line agent/mode/model/effort and actual-context pill, Send with described Space-hold Queue access, and separate Stop.
- **AND** The pill SHALL directly open the existing single adaptive configuration picker and SHALL show actual occupancy plus used/limit where known, explicitly distinguishing unreported/estimated values from cumulative usage.
- **AND** The top Options trigger/panel and duplicate touch context circle SHALL be absent.
- **AND** Unique account usage SHALL remain reachable.
- **AND** Manual Continue and What continues UI SHALL be absent in all chat modes, including standalone, with no replacement menu; the existing background API and authenticated automatic-steer policy SHALL remain unchanged.
- **AND** Standalone SHALL NOT gain automatic Hub policy.
- **AND** Visible composer action targets SHALL be at least 44×44 CSS pixels, with at least 8px separation between adjacent mutation actions, visible focus and non-overlapping hit regions.
- **AND** Unsupported actions SHALL be absent.
- **AND** Fixed keyboard delivery SHALL follow the approved Steer default; touch Enter newline semantics SHALL remain unchanged.

#### Scenario: Touch work cards retain layout budgets across disclosure and viewport states
- **WHEN** touch worker or pending cards are displayed, whether or not disclosure, viewport geometry, focus or text size changes
- **THEN** the in-flow dock SHALL retain its normal aggregate visual-height caps when both cards are collapsed: 35%, 25% from 48rem width, and 24% during hardware-keyboard editing.
- **AND** Loaded collapsed phone layouts SHALL leave at least 40% of the visual band for the transcript, and tested collapsed tablet layouts at least 35%, wherever measured minimum headers, whole action rows and composer physically permit it.
- **AND** When either card is expanded, the measured expanded-card policy below SHALL replace those caps and reading shares.
- **AND** In insufficient short bands the transcript SHALL yield space while both card headers and composer remain visible; touch SHALL NOT introduce a Show work fallback or hide either header.
- **AND** The worker disclosure SHALL remain below the transcript and above the composer through focus, repaint, keyboard show/hide, viewport resize and pan, rather than implicitly becoming a top sheet or reordering those regions.
- **AND** The sibling cards SHALL have independently scrolling content panes and no shared outer scroller, remaining content-sized for short lists.
- **AND** Opening and closing details SHALL preserve composing drafts and owned focus without forced keyboard blur.
- **AND** Composer Attach/picker/Send/Stop and existing pending replacement/batch safety SHALL remain reachable.
- **AND** Safe-area handling, measured desktop geometry, explicit bottom pinning, remote reading anchors and interaction-request answering SHALL be preserved.
- **AND** Larger text SHALL retain readable warnings and reachable primary controls using scrolling/reduced secondary content rather than shrunken targets.

#### Scenario: Menus fit and dismiss without activating underlying controls
- **WHEN** a reader opens, navigates or dismisses a menu
- **THEN** the menu fits the visual viewport and supports keyboard navigation and one-layer Escape with invoker restoration
- **AND** outside touch dismissal is consumed without activating the underlying action

#### Scenario: Visible controls activate on the first tap throughout composition
- **WHEN** a reader first taps any visible control during composition, whether incoming live updates are arriving or not
- **THEN** the control activates on that first tap without discarding the draft or attachment/configuration state

#### Scenario: Live and reduced-motion presentation preserve focus and truthful announcements
- **WHEN** Chat presents live updates or reduced-motion presentation
- **THEN** it does not steal focus or fabricate completion announcements

#### Scenario: Keyboard and landscape keep conversation space
- **WHEN** loaded touch chat uses 390px width with a 380px or 450px visual band, or 844px landscape width with a 230px visual band and the existing safe-area fixtures
- **THEN** Attach, the real picker, Send and Stop fit inside the visual band with their minimum targets/gaps
- **AND** collapsed cards leave at least 40% wherever measured minimum chrome permits it; expanded cards use the measured small-strip policy, and insufficient short bands retain both headers and reachable pending replacement/batch safety instead

#### Scenario: Two closed cards in the insufficient landscape keyboard band
- **WHEN** a 230px visual band has a 44px app header, a composer whose input holds its two-line minimum, and two closed cards plus spacing requiring 72px
- **THEN** the conversation keeps the space that remains after the header, the composer and both card headers, rather than the infeasible 92px normal floor
- **AND** both card headers and composer actions remain fully visible without a touch Show work fallback
- **AND** the composer input is not reduced below two lines to give the conversation more room; only the one-line fallback, where two lines cannot fit with the controls, applies

#### Scenario: Hardware keyboard and tablet budgets stay bounded
- **WHEN** loaded 390×844 chat is focused without a software keyboard, or the tested 768×1024 and 1024×768 tablet layouts are used
- **THEN** collapsed cards respect their applicable height cap and expanded cards use the measured small-strip policy, retaining the bottom safe inset
- **AND** the transcript keeps the applicable collapsed share or expanded strip without outer-surface scrolling

#### Scenario: Options dismiss without executing an underlying action
- **WHEN** a touch user taps outside the configuration picker over Revert, Send or Stop
- **THEN** only the picker dismisses and no underlying mutation is sent
- **AND** Escape closes only the top layer and restores its invoker or surviving equivalent

#### Scenario: Disclosure changes preserve the reading intention
- **WHEN** pending/worker details expand, collapse or settle while the reader is remotely scrolled or explicitly bottom-pinned
- **THEN** the current reading anchor or explicit bottom-pin intention is preserved respectively
- **AND** controls remain hit-testable after final layout reservation and reduced-motion handling

### Requirement: Automatic background outcomes never erase or resend accepted steer actions

Automatic-background outcomes SHALL remain separate from accepted primary steer/resume outcomes without restoring, resending, or rolling back accepted input. Account-scoped bounded receipts SHALL retain uncertainty and prevent replay while retained; recovery and persistent guidance SHALL remain read-only and page-local.

#### Scenario: A primary steer or resume is accepted and automatic backgrounding succeeds, fails, times out, or remains ambiguous
- **WHEN** a primary steer or resume is accepted and automatic backgrounding succeeds, fails, times out, or remains ambiguous
- **THEN** Affected action responses SHALL distinguish the primary steer/resume outcome from any automatic-background outcome.
- **AND** Once primary acceptance is confirmed, a follow-up refusal, unavailable evidence, timeout or ambiguous response SHALL preserve and report the accepted primary action through the unchanged API; it SHALL NOT restore it as a failed draft, roll it back to the queue, or resend it.
- **AND** Background acknowledgement SHALL mean only request acceptance, not a count of affected workers, immediate steer delivery or worker completion.
- **AND** Successful outcomes SHALL produce no UI confirmation notice.
- **AND** Actionable partial/unknown outcome text SHALL remain visible outside collapsed details with read-only state recovery, without manual Continue/help UI or automatic mutation retry.

#### Scenario: A composite action is retried while its account-scoped receipt is retained or its receipt lifetime ends
- **WHEN** a composite action is retried while its account-scoped receipt is retained or its receipt lifetime ends
- **THEN** The composite operation SHALL share original admission ordering and retain primary plus follow-up results under an initiating-account-scoped receipt.
- **AND** While retained, a same-identifier retry SHALL return the same result without repeating primary admission/resume or backgrounding, reevaluating a changed preference or affecting later blockers.
- **AND** A primary-unknown or follow-up-unknown outcome SHALL be retained rather than treated as a retryable deleted failure; no follow-up SHALL start after a timed-out primary or from late evidence.
- **AND** The client SHALL NOT automatically replay uncertain mutations across reconnect/reload.
- **AND** Receipt expiry, capacity eviction, adapter recreation or restart end deduplication; the system SHALL NOT promise durable exactly-once execution across those boundaries.

#### Scenario: Native steer admission or resume becomes unconfirmed without usable automatic-policy context or after browser transport failure or server 5xx
- **WHEN** native steer admission or resume becomes unconfirmed without usable automatic-policy context or after browser transport failure or server 5xx
- **THEN** Native steer/resume unknown retention SHALL remain active without automatic-policy context, including degraded Hub and standalone operations.
- **AND** Queue → Steer and held/paused Send now browser transport failures or server 5xx SHALL produce persistent page-local unconfirmed guidance and read-only reconciliation, without changing an unrelated composing draft or retrying the mutation.
- **AND** Definite refusals SHALL retain their existing handling.

#### Scenario: Background fails after steer acceptance
- **WHEN** the provider confirms the steer but definitively refuses its background follow-up
- **THEN** the action reports the accepted steer and failed/unavailable follow-up separately with explanatory text
- **AND** the accepted message is neither restored to the draft nor requeued/resubmitted

#### Scenario: Uncertain action feedback identifies its source and actual status read
- **WHEN** a primary or automatic-background outcome is unknown
- **THEN** the warning names the originating action and bounded safe plain-text excerpt or short attachment-only identifier
- **AND** checking language follows the real read-only snapshot request and changes to checked-but-unconfirmed or check-unavailable when it settles, never implying that the read confirmed the mutation
- **AND** unrelated success does not dismiss the warning; notices remain bounded and page-local, without persisted receipts, automatic resend or duplicate controls

#### Scenario: Live events overtake the status read
- **WHEN** the read-only status read for an uncertain action stays owned by the same selection, but live events advance the conversation past the snapshot it returns
- **THEN** the client discards that snapshot and reads again from the newer state, a bounded number of times, rather than reporting the check as unavailable
- **AND** the warning changes to checked-but-unconfirmed when a read covers the live state, and to check-unavailable only when the reads fail or stay overtaken

#### Scenario: Upstream background response is lost after application
- **WHEN** native backgrounding may have applied but Uatu cannot confirm its response
- **THEN** the accepted primary result retains an unknown follow-up receipt and neutral uncertainty feedback
- **AND** retrying the same identifier while retained issues neither a second steer/resume nor another background request

#### Scenario: Browser loses a known composite result
- **WHEN** Uatu retained the accepted composite result but the browser lost its response, another blocker appeared and the account changed its preference
- **THEN** the same-account same-identifier retry returns the original result/policy without repeating either native mutation

#### Scenario: Primary admission response is unknown
- **WHEN** the provider may have accepted a steer/resume but its acknowledgement is lost
- **THEN** the primary-unknown receipt is retained, no background request is made and the action's message/attachments remain available as unconfirmed rather than automatically resubmittable failed input
- **AND** same-identifier retries while retained do not duplicate the primary action

#### Scenario: Late response and ended receipt lifetime
- **WHEN** a timed-out native operation later settles, or its receipt expires, is evicted or is lost on adapter/process recreation
- **THEN** read-side evidence can update visible state without initiating a delayed follow-up or automatic mutation replay
- **AND** old request identifiers are not claimed to remain deduplicated after receipt loss

#### Scenario: Shared-workspace users reuse an identifier
- **WHEN** A and B issue actions in the same conversation using the same client request identifier but opposite personal preferences
- **THEN** neither receives the other's personal action receipt or policy metadata
- **AND** each action uses its own authenticated initiating-account scope while conversation/worker state remains shared

#### Scenario: Unrelated mutations preserve unresolved operation feedback

- **WHEN** Remove, a delivery change or a later successful steer follows an unknown, failed or unavailable automatic-background outcome
- **THEN** the unresolved feedback remains tied to its source operation and is not cleared by the unrelated result or ordinary status settlement
- **AND** constrained touch layouts retain visible, scrollable feedback without consuming the usable draft field or hiding the inline picker

#### Scenario: Settings browser cannot read saved policy

- **WHEN** the Settings browser fails to read personal preferences
- **THEN** it reports that it cannot confirm the saved setting, without promising automation is disabled
- **AND** saved server policy continues to govern independently admitted steers in other tabs or devices

#### Scenario: Unknown retention survives unavailable bootstrap
- **WHEN** native steer admission or resume applies but its acknowledgement is lost while private Hub policy trust is unavailable
- **THEN** an immediate same-account same-identifier retry retains unknown with only one native primary mutation
- **AND** no automatic background request or unsigned policy context is introduced

#### Scenario: Queue action loses its browser acknowledgement
- **WHEN** a Queue → Steer, held Send now or paused-batch Send now result is lost to browser transport failure or a server 5xx
- **THEN** unconfirmed guidance remains visible through read-only reconciliation and later paints
- **AND** the unrelated composing draft stays unchanged and reconnect/reload sends no automatic mutation retry

### Requirement: Chat adapts to the desktop split, touch, and software-keyboard viewports

Preview and Chat SHALL remain co-visible and stateful on desktop; touch SHALL use a full-screen Chat tab with keyboard-aware geometry. Foreground recovery, caret movement, and request answering SHALL preserve reading position and keep focused controls reachable without page zoom.

#### Scenario: Desktop Chat changes panel state or touch Chat opens, resizes, or dismisses the software keyboard
- **WHEN** desktop Chat changes panel state or touch Chat opens, resizes, or dismisses the software keyboard
- **THEN** In desktop mode Preview and Chat SHALL be co-visible primary surfaces sharing the main work area alongside the existing sidebar and independently dockable terminal; there SHALL NOT be a mode that replaces Preview with Chat.
- **AND** Collapsing, expanding, or resizing the Chat panel MUST NOT remount either surface or lose its state.
- **AND** In touch mode Chat SHALL occupy its own full-screen tab surface.
- **AND** The composer SHALL remain reachable above the visual viewport and safe-area inset while the software keyboard is present, and keyboard opening, resizing, or dismissal MUST NOT hide the input or cause the current reading position to jump.

#### Scenario: Touch Chat returns to the foreground or the keyboard pans rather than shrinks the page
- **WHEN** touch Chat returns to the foreground or the keyboard pans rather than shrinks the page
- **THEN** The touch surface's geometry SHALL follow the viewport that is actually visible.
- **AND** It SHALL be re-derived whenever the page returns to the foreground and not only when the platform announces a viewport change, so a keyboard dismissed while the app was backgrounded leaves no keyboard-sized surface behind and the user does not have to open and dismiss the keyboard to recover the full height.
- **AND** Detection of the software keyboard SHALL hold on platforms that pan the page under the keyboard rather than only shrinking it, and on touch devices that shrink the layout viewport along with the visible one while a text control has focus. A keyboard that is closing, or focus moving between text controls, SHALL NOT be mistaken for a smaller full layout.
- **AND** It SHALL be re-derived when the device rotates. On the Chat tab, with no keyboard up and no text control focused, or after a keyboard seen during the current focus has closed, the document SHALL be returned to zero scroll, so a rotation leaves no offset between where controls are drawn and where they take taps. A keyboard that is opening SHALL keep the page scroll that reveals the caret.

#### Scenario: Pinned tracks expand or a text caret moves while the keyboard is present
- **WHEN** pinned tracks expand or a text caret moves while the keyboard is present
- **THEN** While the keyboard is present the pinned progress tracks SHALL yield so the composer stays inside the visible viewport, and every pinned track that can grow SHALL be bounded, so no combination of populated and expanded tracks can push the composer out of view.
- **AND** Moving the text caret inside a chat text control MUST NOT move the conversation's reading position, even when the platform pans the viewport to follow the caret.
- **AND** A reading-position correction withheld while the page is hidden SHALL be applied once the page is visible again rather than dropped.

#### Scenario: A request text control gains or loses focus on a touch device
- **WHEN** a request text control gains or loses focus on a touch device
- **THEN** While a text control that belongs to a request has focus on a touch device, the surface SHALL give the transcript the visible band: chrome that cannot be used while the keyboard is open SHALL sit beneath the keyboard rather than above it, so the band above the keyboard belongs to the transcript and the request; it SHALL reappear as the keyboard dismisses; the transcript SHALL keep enough scroll room below its last entry that a request at the end of the conversation can still be lifted above the keyboard.
- **AND** The focused control SHALL be kept inside the visible viewport once the keyboard geometry has settled.
- **AND** Focusing that control MUST NOT change the page's scale.
- **AND** When focus leaves the request, the surface SHALL return to its normal arrangement.

#### Scenario: Preview updates while the conversation stays visible
- **WHEN** a desktop user prompts the agent and it modifies the currently
  previewed document
- **THEN** the live preview updates while the conversation, its streaming
  output, and the composer remain visible

#### Scenario: Desktop collapse and reopen preserves both surfaces
- **WHEN** a desktop user collapses the Chat panel and reopens it
- **THEN** the same conversation, draft, loaded history, and reading position
  are retained
- **AND** the Preview document and scroll position are unchanged
- **AND** terminal attachment and visibility are unchanged

#### Scenario: iPhone keyboard keeps composer visible
- **WHEN** a touch user focuses the Chat composer and the software keyboard
  reduces the visual viewport
- **THEN** the composer remains fully visible above the keyboard and bottom
  safe area
- **AND** the timeline resizes without placing the active content behind the
  composer

#### Scenario: Returning from the background restores the surface
- **WHEN** a touch user focuses the composer, backgrounds the app with the
  keyboard open, and returns to it with the keyboard dismissed and no
  viewport-change notification from the platform
- **THEN** the Chat surface again fills the visible viewport with no
  keyboard-sized strip below it
- **AND** the composer is reachable without opening and dismissing the
  keyboard again
- **AND** the conversation shows the reading position it held

#### Scenario: A panned keyboard is still a keyboard
- **WHEN** the software keyboard opens on a device that pans the page upward,
  so the strip occluded below the visible viewport is smaller than the
  keyboard itself
- **THEN** Chat treats the keyboard as present
- **AND** the pinned progress tracks give up their rows as they do when the
  keyboard shrinks the viewport without panning

#### Scenario: Pinch zoom is not a software keyboard
- **WHEN** the browser magnifies the page and reduces the visual viewport at a
  non-default scale
- **THEN** Chat retains its last normal-scale layout and keyboard state without
  treating the zoom as a keyboard or correcting the browser's zoom pan
- **AND** normal viewport measurement resumes when the scale returns to normal

#### Scenario: Expanded progress tracks cannot displace the composer
- **WHEN** the task list, the subagent list, and the background-task list are
  all populated and expanded while the keyboard is open
- **THEN** the composer and its send control remain inside the visible
  viewport
- **AND** the transcript absorbs the reduction instead of the composer

#### Scenario: Moving the caret does not move the conversation
- **WHEN** a touch user moves the text caret inside the composer or a
  request's answer field and the platform pans the visible viewport to follow
  it
- **THEN** the conversation's reading position is unchanged
- **AND** repeated pans during one caret movement do not each reposition the
  transcript

#### Scenario: The transcript holds still while an answer is typed
- **WHEN** a touch user has a request's answer field focused and the platform
  autoscrolls the transcript while the caret is dragged
- **THEN** the transcript returns to the position that keeps the field in view
- **AND** it scrolls freely again once the field loses focus

#### Scenario: Resolving a focused answer removes the answering state
- **WHEN** answering, rejecting, or a remote update removes a focused request
  field, including on a browser that emits no focusout for a removed node
- **THEN** the editing and answering state is cleared and the detached field no
  longer holds the transcript
- **AND** the normal tabs and chrome return and the transcript can scroll freely

#### Scenario: Answering temporarily preserves the reader's follow choice
- **WHEN** a reader following the newest content answers a request and its
  temporary positioning hold ends
- **THEN** following resumes for the agent's next message
- **AND** a reader who was already reading older content is not forced to follow
- **AND** an explicit transcript gesture or Latest action ends the answer hold

#### Scenario: A live refresh preserves an actual answer hold
- **WHEN** an authoritative snapshot refresh cancels pending scroll work while a
  focused request field is held in its parent or drill-down timeline
- **THEN** the retained field is held again after the refresh
- **AND** a hold already ended by explicit reader action is not resurrected

#### Scenario: Dragging a question choice scrolls the conversation
- **WHEN** an upward transcript drag starts on a radio or checkbox choice
- **THEN** following pauses as it does for the same drag starting on its label
- **AND** caret gestures inside text-editing controls do not pause following

#### Scenario: A keyboard resize and pan together keep the answer visible
- **WHEN** a touch user is answering a request and the visual viewport's height
  and offset change together while the chat surface retains its layout height
- **THEN** the focused field and its submit and cancel controls are repositioned
  inside the new visible band without waiting for another viewport notification
- **AND** a subsequent pan with no height change does not reposition the transcript

#### Scenario: A direct focus transfer holds the new answer field
- **WHEN** focus moves directly between two independently answerable request
  fields without leaving the answering state
- **THEN** subsequent platform autoscroll is corrected for the newly focused
  field rather than the previous field
- **AND** the previous field's timeline hold is released

#### Scenario: Returning with retained answer focus restores the hold
- **WHEN** the app returns from the background with a request's answer field
  still focused and without a new focus event
- **THEN** the field's timeline hold is restored in its parent or drill-down
  transcript
- **AND** later caret autoscroll is corrected after foreground recovery settles

#### Scenario: Answering a request on touch puts the chrome under the keyboard
- **WHEN** a touch user focuses a request's free-form answer field and the
  software keyboard opens while the task, subagent and background-task tracks
  are populated and the conversation has a composer
- **THEN** the composer and the pinned tracks lie beneath the keyboard's edge
  rather than above it
- **AND** the chat header remains visible
- **AND** the answer field and the request's submit and cancel controls are
  inside the visible viewport
- **AND** the field and its submit and cancel controls sit directly above the
  keyboard's edge, with the conversation filling the band above them
- **AND** the composer and the pinned tracks are back above the keyboard's
  former edge once it dismisses

#### Scenario: A parent request pill cannot override child answer clearance
- **WHEN** a parent request is outstanding while a child request is answered in
  the pushed drill-down with the keyboard open
- **THEN** the answering keyboard inset takes precedence over the pill's normal
  reservation even if the pill's hidden attribute is unset
- **AND** the child's field and action row remain above the keyboard

#### Scenario: Focusing the answer field does not zoom the page
- **WHEN** a touch user focuses a request's free-form answer field
- **THEN** the page's scale is unchanged
- **AND** the field's text renders at the same size as the composer's
