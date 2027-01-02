## ADDED Requirements

### Requirement: Hub pages ask in their own dialogs
Every confirmation and text question on the Hub's pages SHALL be a dialog of the Hub's own, never the browser's confirm or prompt. Cancel and Escape SHALL change nothing, and a destructive question SHALL start with Cancel focused.

#### Scenario: Destructive confirmations look alike
- **WHEN** a confirmation on a Hub page or in the worktree dialog would end running work or delete files
- **THEN** its confirming button SHALL be the workspace's filled red one with white text, in light and dark

#### Scenario: Every dialog has one look
- **WHEN** any dialog of the Hub's pages, the worktree dialog, or the workspace's own confirmation opens, on any screen, light or dark
- **THEN** it SHALL be centred in the usable area, with the same width, title and text size, field groups, and a footer of right-aligned buttons that ends with the primary one
- **WHEN** a list opens inside the dialog, or a footer button is tapped while that list is open
- **THEN** no control SHALL move between the press and the release, and the tap SHALL do what the button says and nothing else

### Requirement: Hub controls are easy to reach and keep the user's place
The Hub's pages SHALL use the app's interface font and its one visible focus ring on every control. After an action replaces or removes the control that had focus, focus SHALL move to its nearest successor, never to the page body, and the result SHALL be announced.

#### Scenario: Stop, start and remove by keyboard
- **WHEN** the user stops a workspace, or a start fails
- **THEN** focus SHALL be on that workspace's Start, in its row, and a status message SHALL name the workspace and its new state
- **WHEN** a removed workspace's row is gone
- **THEN** focus SHALL be on the heading of the list it was in
- **WHEN** a worktree has been created from the dashboard
- **THEN** focus SHALL be on the new row's Start and open, unless the user has moved it elsewhere

#### Scenario: A row's menu does not hide its row
- **WHEN** a row's More or New worktree menu is open, wherever the row is in the window
- **THEN** the menu SHALL NOT cover the button that opened it, its accessible name SHALL name the workspace or folder for More, and that row SHALL be marked for as long as it is open
- **AND** a menu that fits neither under nor over its button SHALL open beside it, or scroll, with every item reachable

#### Scenario: A result out of sight is brought into view
- **WHEN** a credential has been generated, imported or saved
- **THEN** its form SHALL fold away and its card SHALL be in view with focus on it
- **WHEN** an action on Add workspace refuses a value or fails in a dialog
- **THEN** the reason SHALL be in view at the field or the row it concerns, and focus SHALL be on that field, that row's Start, or the button pressed
- **WHEN** Create folder only has made a folder
- **THEN** a message beside the button SHALL say so

#### Scenario: Targets are large enough
- **WHEN** a Hub page is used with a mouse
- **THEN** no link, button, disclosure or labelled checkbox SHALL offer less than 24px in either direction
- **WHEN** it is used by touch or at 600px or narrower
- **THEN** buttons, fields, disclosures and links SHALL be at least 44 points tall on the glass, with at least 12px between a row's Open and Stop
- **AND** on a page that rests below scale 1, as on an iPhone Duo, text, room and controls SHALL grow together, no text below 11 points, on the Hub's pages, in the worktree dialog and in its menus, without anything being cut on any of its displays

### Requirement: Hub pages keep clear of the home indicator
Every Hub page, sign-in and the stopped-workspace page included, SHALL cover the bottom safe area with its own background, so that no control or text is shown or can be pressed there, at rest or at any scroll position.

#### Scenario: A page scrolls under the home indicator
- **WHEN** any Hub page is shown on a phone with a bottom safe area, on every iPhone Duo display, and is scrolled anywhere
- **THEN** the area under the home indicator SHALL show only the page's background, and the page's last content SHALL scroll clear of it

### Requirement: Hub pages spend little of a short window on their chrome
In a window up to 640px high, the Hub's brand and navigation SHALL share one line where they fit, and the build identifier SHALL be at the page's end. Where shown, the link back to the last workspace SHALL lie in a slim pinned band in the page's colour.

#### Scenario: A folded Duo on its side
- **WHEN** the dashboard is shown on an iPhone Duo folded in landscape, or in any window of 640px or less in height with room for one line
- **THEN** the brand and the four navigation entries SHALL be on one line, at the same place on every Hub page, with touch targets of 44 points

#### Scenario: The page scrolls under the link back
- **WHEN** a Hub page with the link back is scrolled
- **THEN** the band SHALL reach both edges of the usable area with a line under it, nothing SHALL show beside the link, and the band SHALL stay out of the device's side insets without widening the page

### Requirement: Settings and Add workspace name their controls
Settings and Add workspace SHALL give every text field a visible label, group Add workspace's open, create and clone tasks under headings, keep the same navigation links as the other Hub pages, and offer only controls that can act.

#### Scenario: Controls that cannot act are disabled
- **WHEN** workspace defaults cannot be read
- **THEN** their controls SHALL be disabled with the reason and a Retry
- **WHEN** that Retry fails too
- **THEN** the message SHALL say that it is still unavailable and what to do next
- **WHEN** no default workspace parent is saved
- **THEN** Clear SHALL be disabled

#### Scenario: Add workspace asks for each thing once
- **WHEN** Add workspace is shown
- **THEN** opening an existing folder, creating a workspace and cloning a repository SHALL be three sections, the last two naming the browsed folder they will use
- **AND** Create a workspace SHALL say that it runs git init in the new folder, and the Add workspace dialog of a folder without Git SHALL say that adding it runs git init there once the user has agreed
- **AND** the clone section SHALL lead with the URL and Clone, then the destination and Start after clone, and hold the optional names, the credentials and the credential notice under **More options**, whose line SHALL say when a stored credential fits the typed URL
- **AND** a **Change folder** link beside each named folder SHALL go to the folder path field, with its text selected
- **AND** no form SHALL show a credential list that offers only None; the clone section SHALL say so when no credentials are stored, with a link to store them
- **AND** a listed folder's row SHALL show what it offers as a workspace and More, which SHALL hold Rename folder and a destructive-coloured Remove folder
- **AND** each section SHALL have one filled button: the shown folder's own action, Create workspace, and Clone; the listed folders' actions and Create folder only SHALL be ordinary buttons
- **AND** Create a workspace SHALL ask for the folder name once, on the page; its dialog SHALL show the resulting path and offer Create and open, Create stopped and the optional names and credentials

#### Scenario: A folder name that cannot be used is refused where it was typed
- **WHEN** Create workspace is pressed with an empty name, a name with a slash, a leading dot or invisible characters, or the name of a listed folder
- **THEN** no dialog SHALL open; the reason SHALL stand directly under the page's name field, above any button that has dropped below it, and the field SHALL have focus
- **WHEN** the Hub refuses the name after the dialog's Create, such as one a file has
- **THEN** the dialog SHALL keep its choices and show a name field with focus and the reason under it

#### Scenario: Generated keys say that they need a passphrase
- **WHEN** a form generates an SSH or OpenPGP key
- **THEN** its passphrase label SHALL say that it is required

#### Scenario: Fields and chips are legible and named
- **WHEN** either page renders in light or dark
- **THEN** both private key fields SHALL have distinct accessible names, and status chips and primary buttons SHALL meet 4.5:1 contrast, chips at 11px or more

#### Scenario: A credential's purposes are easy to tick
- **WHEN** a credential form's purposes, or Start after clone, are shown
- **THEN** each checkbox SHALL share a row with its label, all of it clickable, at least 36px high, and 44 points on touch or at 600px and below

#### Scenario: An agent's login state is said once
- **WHEN** Settings lists an agent that is installed but not logged in
- **THEN** its status SHALL read `Not logged in` once, and the line under its name SHALL say what logging in is for
- **AND** Agent accounts SHALL come before Credentials

#### Scenario: The credential notice shows that it opens
- **WHEN** the shared-UID advisory is shown closed
- **THEN** its line SHALL end in a visible Details cue that opens it, without a disclosure triangle beside it

#### Scenario: Signing out stands apart
- **WHEN** a signed-in Hub page shows its navigation
- **THEN** a rule and a wider gap SHALL separate Sign out from the page links, and all four SHALL share one line at 390px

#### Scenario: Notifications does not move the navigation
- **WHEN** Settings offers notification enrollment
- **THEN** its control SHALL be in the page, not among the navigation links

### Requirement: A refused sign-in keeps the user name
After a refused sign-in the form SHALL keep the submitted user name, leave the password empty and focused, and announce the error. The answer MUST NOT differ between a known and an unknown user name.

#### Scenario: Wrong password
- **WHEN** a sign-in is refused for invalid credentials
- **THEN** the user name is filled in, the password field has focus and is described by the error, which SHALL read `Wrong user name or password.`

## MODIFIED Requirements

### Requirement: Hub-served sessions expose hub navigation
Hub-served sessions SHALL expose the workspace switcher (workspace-switcher) for dashboard, Settings and workspace navigation. Opening it SHALL never interrupt the current page or its terminal connections; outside a hub the switcher MUST stay hidden. The hub's brand header SHALL show the logo and the wordmark side by side, centered, and no tagline.

#### Scenario: Hub context exposes named navigation
- **WHEN** the Hub proxy's page marker (`<meta name="uatu-hub">`), a hub-session-shaped base path and an answering hub API at the origin root establish hub serving
- **THEN** the switcher SHALL name the current checkout and list every other registered workspace under Other workspaces by name with its running or stopped state, with `Hub dashboard` and `Settings` in its footer
- **AND** duplicate names SHALL be disambiguated by path or stable-id detail
- **AND** the switcher SHALL NOT offer Sign out; it stays on the Hub's own pages

#### Scenario: Current workspace navigation respects browser intent
- **WHEN** the switcher is open
- **THEN** the current running workspace is named in its status card and is not a navigation target, so the page, its document URL and its terminals stay as they are
- **WHEN** explicit browser gestures open another checkout's row in another tab or window
- **THEN** normal link behavior SHALL remain

#### Scenario: A stopped current workspace retains recovery navigation
- **WHEN** the current workspace is stopped
- **THEN** the status card SHALL offer Start and in-place recovery

#### Scenario: A page has no Hub serving context
- **WHEN** the page is outside a hub, including a source-run child at the default path or bare `--base-path`
- **THEN** the switcher MUST NOT be offered: neither the chip nor the touch button shows

#### Scenario: Switching workspaces from inside a session
- **WHEN** a user inside a hub-served session opens the switcher
- **THEN** they see the dashboard and Settings links and the other workspaces with running or stopped state
- **AND** activating another running workspace navigates to its stable session URL, while a stopped workspace is started first

#### Scenario: Selecting the current running workspace
- **WHEN** the user opens the switcher on the current running workspace
- **THEN** that workspace is the status card, not a row to activate, so the switcher closes on Escape or a tap outside with the current page and document URL unchanged
- **AND** open terminals retain their panes, connections, and shell processes without showing a takeover action

#### Scenario: Opening the current workspace in another tab
- **WHEN** the user explicitly opens a workspace's link in a new tab or window using browser link gestures (another checkout's row in the switcher, or the dashboard's row for this one)
- **THEN** the browser opens the workspace there normally
- **AND** the original page and its terminal connections remain intact

#### Scenario: Starting the current stopped workspace
- **WHEN** the current workspace is stopped and the user activates Start in the switcher's status card
- **THEN** the Hub starts that workspace and the current page recovers in place without navigating

#### Scenario: Duplicate names are distinguishable
- **WHEN** two registered workspaces share one display name
- **THEN** the switcher provides path or stable-id detail that distinguishes them without requiring names to be unique

#### Scenario: No hub affordance outside a hub
- **WHEN** the SPA runs under a source-run session child or under a base path with no hub answering at the origin root
- **THEN** no Hub navigation is shown

### Requirement: Clone page handles interactive clone progress
The authenticated `/clone` page SHALL stream clone output and phase, support masked interactive responses and cancellation, and distinguish terminal outcomes. Credentials and optional session startup SHALL remain explicit.

#### Scenario: Clone prompts can be answered without storing secrets
- **WHEN** a clone is in progress
- **THEN** live terminal output and current phase SHALL be shown with an always-available masked input that writes one response without displaying or retaining it
- **AND** recognized credential, trust, or verification prompts MAY focus or label that input, but unrecognized prompts MUST remain answerable

#### Scenario: Stored clone credentials unlock through their masked secret path
- **WHEN** a selected stored credential is unlocked for cloning, including before the clone starts
- **THEN** unlocking SHALL use the credential operation's masked secret path

#### Scenario: Every clone PTY response remains a one-operation input
- **WHEN** a response is entered into the clone PTY
- **THEN** it SHALL remain a one-operation input and MUST NOT silently create or update a stored credential

#### Scenario: Clone terminal outcomes settle controls and navigation
- **WHEN** a clone is active or reaches a terminal outcome
- **THEN** cancellation SHALL be available while active, and cancellation, timeout, clone failure, registration failure, optional session-start failure, and completion SHALL be reported distinctly
- **AND** successful clone/registration SHALL leave the workspace stopped unless Start after clone was selected; only successful requested start SHALL navigate into its session
- **AND** at any terminal outcome prompt and cancellation controls SHALL no longer appear active, failure output SHALL remain visible, and the form SHALL allow retry

#### Scenario: Selected credential requires unlock
- **WHEN** a selected stored credential is locked when the user submits a clone
- **THEN** the clone page requests an unlock through the credential flow before starting Git
- **AND** the passphrase is not written to clone output or retained as clone input

#### Scenario: SSH passphrase is answered on the clone page
- **WHEN** an SSH clone with no selected stored credential prompts for a private-key passphrase
- **THEN** the prompt appears in clone output and the user can submit the passphrase through the masked response input
- **AND** the submitted passphrase is neither displayed nor added to the Hub credential catalog

#### Scenario: HTTPS credentials are answered on the clone page
- **WHEN** an HTTPS remote with no selected stored credential requests a username, password, or token
- **THEN** the prompt appears in the clone output and the user can submit each requested value through the response input
- **AND** the submitted values are not stored automatically

#### Scenario: Unrecognized prompt remains answerable
- **WHEN** Git or SSH emits an interactive prompt the clone page does not recognize
- **THEN** the user can still read it in the streamed output and submit a response

#### Scenario: User cancels a clone
- **WHEN** the user activates cancel while a clone is running or waiting for input
- **THEN** the clone terminates, the clone page reports it as cancelled, and no workspace is registered

#### Scenario: Clone fails and can be retried
- **WHEN** the clone reaches a failure or timeout
- **THEN** its output and terminal status remain visible
- **AND** prompt input and cancellation are hidden while the clone form is available for retry

#### Scenario: Clone succeeds without requested start
- **WHEN** the user completes an interactive clone with Start after clone off
- **THEN** the clone page reports that the workspace was added and can be started from its folder row, with Start and open, or the dashboard

#### Scenario: Clone succeeds after interaction
- **WHEN** the clone, registration, assignment, and requested session start all succeed
- **THEN** the clone page reports completion and navigates to the workspace's stable session URL

### Requirement: The switcher surfaces other workspaces' activity
The in-session switcher SHALL report other accessible workspaces' live activity, with the badge and menu-state rules below. Viewing finished Chat SHALL clear its state across devices. Activity presentation MUST NOT reveal conversation content or titles, and MUST NOT vary by mode beyond the switcher's existing placement rules.

#### Scenario: Other-workspace activity is presented privately and consistently
- **WHEN** the brokered activity topic reports other accessible workspaces
- **THEN** the switcher SHALL show session running state, agent work, awaiting interaction, and finished work since last viewing Chat
- **AND** a Checkouts row's running state SHALL read `Needs your answer`, `Working` (with a spinner in place of its status dot), `Finished`, or idle by absence of a word
- **AND** the collapsed chip and the touch switcher button SHALL carry a badge while any other workspace awaits the user, a distinct badge while any other workspace has finished unviewed work, and SHALL distinguish both from mere agent activity; when several apply the chip shows the most urgent in the order awaiting, finished, working
- **AND** presentation MUST NOT reveal conversation content/titles or vary by mode beyond existing placement rules
- **WHEN** a finished workspace's Chat is opened
- **THEN** its entry and badge SHALL clear on every device without reload

#### Scenario: An agent finishes in another workspace
- **WHEN** an agent in a workspace the user is not viewing transitions from working to idle
- **THEN** that workspace's Checkouts row changes from working to finished without the switcher being reopened
- **AND** the collapsed chip shows a finished badge

#### Scenario: Background work reads as working
- **WHEN** an agent in another workspace has ended its turn but still holds a backgrounded task
- **THEN** that workspace's entry still reads as working

#### Scenario: Opening the finished workspace clears the state
- **WHEN** the user opens a finished workspace and its chat surface is in view
- **THEN** the workspace's entry no longer reads finished and the badge clears on the user's other open pages

#### Scenario: A question elsewhere badges the chip
- **WHEN** an agent in another running workspace asks the user a question
- **THEN** the collapsed switcher chip shows an awaiting-interaction badge
- **AND** that workspace's Checkouts row names it as awaiting the user
- **AND** the badge clears once the interaction is answered from any device

#### Scenario: Awaiting outranks finished on the chip
- **WHEN** one other workspace awaits the user and another has finished unviewed work
- **THEN** the collapsed chip shows the awaiting badge
- **AND** each Checkouts row still names its own state

### Requirement: Settings manages Hub credentials and tool readiness
The authenticated `/settings` page SHALL manage credential identity, readiness, assignments, secret-safe actions, and tool configuration. Workspace start and credential changes SHALL preserve contextual feedback, explicit confirmation, and credential readiness boundaries.

#### Scenario: Credentials are browsed and expanded
- **WHEN** an authenticated user opens the Credentials area on `/settings`
- **THEN** it SHALL list credential type, declared purpose, public identifier, lock/readiness state, workspace assignments, and required-tool status
- **AND** cards SHALL be collapsed by default, retain expansion across catalog refreshes, and summarize name, type, enabled state, useful lock state, aggregate readiness, and deduplicated assigned workspace names and count without interactive summary controls
- **WHEN** a card is expanded
- **THEN** it SHALL provide generate, import, unlock, lock, disable, test, and delete actions as applicable to its type, mask every submitted secret, and never redisplay stored private keys or tokens

#### Scenario: Workspace assignments and tools are configured
- **WHEN** `/settings` displays assignment management
- **THEN** it SHALL be left out while no credential is stored and no workspace waits for a restart after a credential change, and otherwise be workspace-oriented and collapsed by default, with assigned workspaces listing authentication and signing credentials, role icons, and removal controls
- **AND** one stable-layout form SHALL let any registered workspace receive separate authentication and signing credentials together, state default-replacement behavior, and keep the authentication-host control visible but disabled until authentication is selected
- **WHEN** tooling is missing or incompatible
- **THEN** it SHALL show an actionable explanation, detected path, optional absolute-path override, and Test action

#### Scenario: Shared navigation and UID advice remain consistent
- **WHEN** `/settings` or `/clone` is shown and a credential is stored
- **THEN** the shared-UID advisory SHALL appear, use one per-user browser dismissal key across both pages, and SHALL NOT require repeated confirmation during assignment

#### Scenario: Shared navigation and dashboard contents are rendered
- **WHEN** a Hub page displays shared navigation
- **THEN** it SHALL link Dashboard, Clone, Settings, and sign out
- **WHEN** the dashboard is displayed
- **THEN** it SHALL contain sessions and workspaces only, apart from shared chrome

#### Scenario: Credential changes require stopping affected activity
- **WHEN** an assignment is removed from a running workspace
- **THEN** the warning SHALL say stopping terminates its shells
- **WHEN** a provider CLI token is disabled or its deletion is confirmed
- **THEN** the warning SHALL say running workspaces still using it may stop, without claiming current assignment rows identify which sessions projected it
- **WHEN** either an assignment-removal or token-change stop confirmation is accepted
- **THEN** confirmation SHALL stop required workspaces before changing the assignment or token catalog
- **WHEN** either confirmation is cancelled or a required stop fails
- **THEN** the catalog SHALL remain unchanged

#### Scenario: Credential failures and SSH import stay local and secret-safe
- **WHEN** a create/import form, card action, assignment area, or tool override row fails
- **THEN** its own controls SHALL have a contextual alert; the page-level alert SHALL be reserved for load failures
- **WHEN** SSH keys are imported
- **THEN** file upload SHALL be preferred, paste SHALL remain secondary, exactly one source SHALL be required, files larger than 1 MiB SHALL be rejected before reading, and file and secret inputs SHALL clear after each attempt

#### Scenario: Workspace credential summaries govern start confirmation and unlock
- **WHEN** running or stopped workspace rows are displayed
- **THEN** they SHALL show neutral assigned authentication and signing credential names deduplicated by role, or `No credentials assigned` if both roles are empty, with a link to the workspace's assignment in Settings, which while no credential is stored SHALL land on the ways to store one
- **AND** the worktree-capable dashboard SHALL leave that text out while no workspace on the Hub has credentials assigned and none needs a restart for them
- **AND** More SHALL offer **Assign credentials** for a workspace without any, whether or not the text is shown
- **AND** neither link SHALL be on a linked worktree, which inherits its parent's credentials
- **WHEN** a stopped workspace with no assignments is started or resumed
- **THEN** it SHALL start at once, without a question, wherever the start was requested
- **WHEN** any assignment exists
- **THEN** the dashboard MUST NOT treat assignment presence as readiness
- **AND** Resume SHALL request required passphrases in a contextual dialog and continue the same start after every unlock succeeds; disabled or otherwise unavailable credentials remain startup errors

#### Scenario: User tests a configured signing tool
- **WHEN** an authenticated user opens Credentials, configures a signing-tool path, and activates Test
- **THEN** settings reports binary, agent, and signing readiness separately with sanitized diagnostics

#### Scenario: Stored token is never redisplayed
- **WHEN** a user returns to a saved HTTPS/provider credential
- **THEN** settings shows its host, capabilities, state, and assignments
- **AND** no API response or form value contains the saved token

#### Scenario: SSH import validates its source locally
- **WHEN** a user submits both an uploaded key and pasted key, neither source, or an uploaded file larger than 1 MiB
- **THEN** settings reports the error next to the SSH import controls without reading an oversized file or using the page-level error

#### Scenario: User resumes a workspace without credential assignments
- **WHEN** a stopped workspace has no authentication or signing assignments and the user opens its page
- **THEN** the page says that none are assigned and that Git authentication and signing may not work, with a link to assign them
- **AND** starting it, there or from the dashboard, uses the normal start operation without asking first

#### Scenario: Assigned credential is not treated as missing
- **WHEN** a stopped workspace has any credential assignment whose credential is locked, disabled, or unavailable
- **THEN** the dashboard does not say `No credentials assigned`
- **AND** a locked credential opens a masked unlock dialog that resumes the workspace after successful unlock
- **AND** backend startup validation reports a disabled or otherwise unavailable credential

### Requirement: Clone page adds folders through a server-side directory browser
The authenticated `/clone` page SHALL register workspaces through server-side directory browsing or explicit cloning, with separate checkout and workspace naming, compatible credentials, and opt-in startup. Non-Git registration SHALL require Git initialization confirmation.

#### Scenario: Directory browsing exposes registration-aware choices
- **WHEN** an authenticated user opens `/clone`
- **THEN** the page SHALL offer registration by browsing the hub host's filesystem, and the hub SHALL expose a directory-listing API
- **AND** that API SHALL start at the available configured default workspace parent, otherwise the daemon user's home, and return parent and child directories with name, Git status, registration identity, and running state
- **AND** it SHALL list directories only, hiding dot-directories
- **AND** a folder path field SHALL take the browser straight to a typed folder without registering it, and one full-width row SHALL lead to the parent folder
- **AND** the folder being shown SHALL have a row of its own with Add workspace, or Start or Open when it is a workspace, and a folder without subfolders SHALL say so
- **WHEN** a typed folder cannot be read
- **THEN** the message SHALL say whether the folder does not exist or may not be read, with its path; the field SHALL have focus, and the typed path and the listing SHALL stay as they were
- **WHEN** Go to folder or Clone is pressed with its field empty
- **THEN** a message at the field SHALL ask for the path or URL, the field SHALL have focus, and typing SHALL take the message away
- **WHEN** a listed folder is chosen
- **THEN** an unregistered repository SHALL open Add workspace, a registered stopped workspace SHALL offer Start, and a running one SHALL offer Open
- **AND** adding a non-Git folder SHALL require explicit Git initialization confirmation before registration

#### Scenario: Listed folders lead in and stay in their box
- **WHEN** the browser lists folders
- **THEN** each listed folder's name SHALL have a folder icon before it and a chevron after it, and be underlined on hover and keyboard focus; the shown folder's own name SHALL have none of these
- **AND** a list taller than 20rem, or half of the window where that is less, SHALL scroll in its own box by touch, wheel and keyboard focus, with its last lines faded while more follows
- **AND** a repaint of the same folder SHALL keep the list's place, and a folder just created SHALL be brought into the list's view

#### Scenario: Clone options preserve explicit credential and startup intent
- **WHEN** the user prepares `git clone <url>`
- **THEN** the page SHALL offer a browsed destination, optional visible single-segment checkout folder defaulted from the remote, independently editable workspace display name defaulted from that folder, compatible clone authentication and retained workspace authentication/signing assignments where a stored credential can serve them, and Start after clone defaulting off
- **AND** clone MUST NOT inherit an ambient external SSH agent, fall back automatically to unselected stored credentials, persist interactive credentials, or pass `--force` to the server
- **AND** the local-backend warning SHALL explain same-UID processes can bypass normal tool configuration

#### Scenario: Browsing to and adding a folder
- **WHEN** the user selects a Git repository folder and completes Add workspace with Add stopped
- **THEN** the Hub registers it stopped with a stable id, display name, and chosen assignments

#### Scenario: Registered folders are marked while browsing
- **WHEN** the directory browser lists a registered workspace
- **THEN** it offers Start when stopped and Open when running rather than offering Add

#### Scenario: Non-git folder is initialized and served
- **WHEN** the user selects a non-Git folder, confirms initialization, and completes Add workspace
- **THEN** the Hub runs `git init`, records the workspace configuration, and starts and opens it unless Add stopped was selected

#### Scenario: Declined initialization leaves no trace
- **WHEN** the user adds a non-git folder and declines initialization
- **THEN** no session starts and the folder is not added to the registry

#### Scenario: Clone into a browsed destination
- **WHEN** the user submits a repository URL, chooses checkout and workspace names, selects compatible credentials, and leaves Start after clone off
- **THEN** the Hub clones into the selected child folder and registers the result stopped with those assignments

#### Scenario: Clone with a custom checkout folder
- **WHEN** the user submits a valid custom checkout folder name
- **THEN** the Hub clones into that folder independently of the workspace display name
- **AND** path-like names and dot segments are rejected before a clone job starts

#### Scenario: Already-loaded SSH key is used without prompting
- **WHEN** the clone URL uses SSH and the selected clone credential is unlocked and usable
- **THEN** the clone uses the Hub-managed agent and completes without asking for the key passphrase again

#### Scenario: Failed clone or init is reported
- **WHEN** `git clone` or `git init` exits non-zero
- **THEN** the clone page shows the Git error output and no workspace is registered
- **AND** the outcome SHALL be shown and coloured as an error, and the note about answering prompts SHALL be gone
- **WHEN** Git's answer is about the address: an unknown host, one that does not answer, an unsupported kind of address, or no repository there
- **THEN** the URL field SHALL be marked invalid with a short reason beside it, and SHALL have focus unless the user has moved on

#### Scenario: A running clone is in view
- **WHEN** the Hub has accepted a clone
- **THEN** its progress panel SHALL be brought into view with focus on it, without animation where reduced motion is preferred

#### Scenario: An address Git cannot clone starts nothing
- **WHEN** the submitted source has no colon, so that Git could only read it as a path, and neither a folder nor a bundle is there
- **THEN** the Hub SHALL refuse it before starting a clone, with the reason at the URL field
- **AND** every URL, scp-like address and existing path SHALL be left for Git to judge

### Requirement: Dashboard configures a workspace before first start
Selecting an unregistered Git repository SHALL open a configuration form before registration or startup. Add and open SHALL be its primary action and register, start and open it; Add stopped SHALL register it stopped, and cancellation SHALL leave existing state unchanged.

#### Scenario: Add form configures identity and credentials before registration
- **WHEN** an unregistered Git repository is selected in the directory browser
- **THEN** Add workspace SHALL open rather than immediately register/start it, show the canonical path, prefill an editable display name from the basename, and allow separate compatible authentication and signing selections
- **AND** Add and open SHALL be primary, with Add stopped beside it for a workspace that stays stopped, and the form SHALL say so; cancelling SHALL leave folder, registry, credentials, and sessions unchanged

#### Scenario: Existing repository is added stopped
- **WHEN** a user selects an unregistered Git repository, accepts the default display name, optionally selects credentials, and activates Add stopped
- **THEN** the Hub registers the workspace and its selected assignments without starting a session
- **AND** the dashboard shows it in the stopped workspace list ready to **Start and open**

#### Scenario: User explicitly adds and starts
- **WHEN** the same user activates Add and open
- **THEN** the Hub commits the workspace configuration before starting its session
- **AND** startup uses the selected credential assignments

#### Scenario: Add is cancelled
- **WHEN** the user closes or cancels the Add workspace form
- **THEN** no registration, assignment, filesystem, or session mutation occurs

### Requirement: Dashboard creates a new stopped workspace
The Hub SHALL create new Git workspaces with explicit display/folder names, parent directory, and optional credentials. Create and open SHALL be the primary action; Create stopped SHALL leave the workspace stopped. Failures SHALL be actionable without starting sessions or silently adopting existing folders.

#### Scenario: Create workspace initializes and registers only a new destination
- **WHEN** the dashboard presents its Create workspace flow
- **THEN** it SHALL offer a display name, visible single-segment folder name, absolute parent defaulted from Hub Settings, and optional authentication/signing credentials
- **AND** success SHALL create the child folder, initialize an empty Git repository, register the chosen display name and assignments, then start and open it, or leave it stopped when Create stopped was chosen
- **AND** the dialog's Cancel, Create stopped and Create and open SHALL share one line at 390px and wider
- **AND** existing destinations, invalid names, unavailable parents, Git initialization failures, and configuration persistence failures SHALL yield actionable errors without session start or silent adoption

#### Scenario: New workspace is created under the default parent
- **WHEN** a user accepts the configured default parent, enters workspace and folder names, selects credentials, and chooses Create stopped
- **THEN** the Hub creates and initializes the child repository
- **AND** it appears as a stopped workspace with the selected display name and assignments

#### Scenario: Workspace and folder names differ
- **WHEN** a user enters display name `Payments API` and folder name `payments-service`
- **THEN** the workspace is shown as `Payments API`
- **AND** its source path ends in `payments-service`

#### Scenario: Destination already exists
- **WHEN** the requested child folder already names any filesystem entry
- **THEN** creation fails without registering, starting, replacing, or modifying that entry

### Requirement: Hub accounts have personal synchronized chat preferences
Authenticated Hub Settings SHALL offer an account-scoped automatic-backgrounding preference, default ON when absent, saved as soon as it is switched. Policy SHALL be authoritative across devices and workspaces, preserve accepted-action snapshots, and reject stale conflicting saves.

#### Scenario: Personal preference controls disclose scope and effects
- **WHEN** Personal chat preferences is displayed
- **THEN** a compact **Keep workers running when I steer** switch SHALL default ON without a saved value, say in one plain sentence what it does and for which agent, and save when switched, without a Save button, with a target at least 44px tall
- **AND** a closed disclosure after that sentence SHALL explain steer and queue in the words Chat uses, name the agents that offer Steer and those that offer only Queue, and say that the switch applies to the user's account on this Hub
- **AND** the setting SHALL apply only to the initiating account on this Hub across devices/workspaces, persist through restart, and never change another account's value
- **AND** its text SHALL say that everything a steered turn is waiting on, shell commands included, goes on in the background; the remaining caveats belong in the chat documentation

#### Scenario: Switching saves and says so
- **WHEN** the user switches the preference
- **THEN** it SHALL show that it is saving, then a short confirmation once the Hub has stored it
- **WHEN** the save cannot be confirmed
- **THEN** the switch SHALL show the value the Hub holds, with what happened and what to do; no refresh SHALL replay the save
- **WHEN** another device changed the setting first
- **THEN** the switch SHALL show that device's value and say that this change was not saved

#### Scenario: Refresh and concurrent saves retain authoritative policy snapshots
- **WHEN** Settings is entered, returns to visibility/focus, or reconnects
- **THEN** it SHALL load the current value and show saved confirmation only after persistence succeeds
- **WHEN** an eligible action occurs
- **THEN** policy SHALL resolve from authoritative Hub state, not a device's cached display
- **WHEN** a setting change completes
- **THEN** it affects subsequent actions and SHALL NOT retroactively add or cancel follow-ups for an action already accepted under a prior policy snapshot
- **WHEN** a stale concurrent update is submitted
- **THEN** it SHALL report a conflict with current own-account state rather than silently overwrite a newer save

#### Scenario: New and existing accounts have the requested default
- **WHEN** an account with no personal chat preference opens Settings, including after upgrading an existing Hub
- **THEN** automatic backgrounding on accepted steers is ON for that account
- **AND** no operator configuration or other user's preference is rewritten

#### Scenario: Saved OFF is shared by the account's devices
- **WHEN** one device saves OFF and another device for the same account re-enters or refreshes Settings, even in another workspace after a Hub restart
- **THEN** it reads OFF
- **AND** subsequent steer actions from either device use OFF even if an earlier page had displayed ON

#### Scenario: Other accounts remain independent in a shared workspace
- **WHEN** A saves ON and B saves OFF while both use the same workspace
- **THEN** A's qualifying actions use ON and B's actions use OFF
- **AND** shared worker effects do not change either account's setting or cause one device to display the other's preference

#### Scenario: Concurrent settings updates do not overwrite silently
- **WHEN** two devices save changes based on the same saved revision and one has already committed
- **THEN** the stale save reports a conflict and the account's current value
- **AND** the first committed value remains until another explicitly resolved update succeeds

#### Scenario: Settings navigation is available from the workspace
- **WHEN** an authenticated user opens the workspace switcher with touch, pointer or keyboard and activates its footer's labelled Settings link
- **THEN** Settings opens at its top, from which Personal chat preferences is reachable, without adding permanent chat toolbar controls
- **AND** switcher refresh and dismissal retain existing focus and outside-tap safety

### Requirement: Dashboard lists sessions and workspaces with live status
The hub SHALL serve an authenticated dashboard listing running sessions and stopped registered workspaces, with live shell status and explicit Open or Start actions under the hub origin.

#### Scenario: Dashboard rows identify workspaces and shell state
- **WHEN** the authenticated dashboard renders its rows
- **THEN** every row SHALL use the mutable workspace display name as title and source path as secondary text; stable ids MAY appear as advanced URL details but MUST NOT be the primary label
- **AND** running rows with terminals SHALL say in words how many are open and how many run in the background, with each best-effort foreground-process label from the child's terminal session inventory, and rows without any SHALL say nothing; stopped rows SHALL offer **Start and open**
- **AND** a row SHALL lead with its name, its agents' state and Open or Start on one line where they fit, with Open and Start the primary action
- **AND** a path too long for its row SHALL be cut in its parent folders, keeping the last folder's name whole where it fits, with the full path as its tooltip and in More's **Copy path** where the browser can copy
- **AND** Open SHALL navigate to `/s/<id>/`, and the dashboard SHALL share the hub origin and PWA installation with its linked sessions

#### Scenario: Rows say what their agents do
- **WHEN** an agent in a running workspace awaits an answer
- **THEN** its row SHALL show `Needs your answer` as a link that opens the workspace with Chat in front on the waiting conversation
- **WHEN** an agent works and none awaits an answer
- **THEN** its row SHALL show `Working`, from the same activity facts as the switcher, as a link that opens the workspace with Chat in front on the running conversation, the most recent one if several run
- **AND** if none runs any more when the workspace opens, Chat SHALL open as it does without a named conversation

#### Scenario: Rows use the width there is
- **WHEN** the window is 800px or wider
- **THEN** the worktree-capable dashboard SHALL be up to 1000px wide, with a checkout's name, state and actions on one line, Open the only filled button, and New worktree and More the quietest; path, terminals and credentials SHALL share the line below while they fit
- **WHEN** a row has less room, as on a phone
- **THEN** every row, a main checkout beside worktrees included, SHALL show Open and More beside the name, and More SHALL lead with **New worktree**, where the row has it, and a destructive-coloured **Stop workspace**, which asks the same question as Stop

#### Scenario: Row actions share their columns
- **WHEN** the dashboard lists single checkouts, main checkouts, worktrees and stopped workspaces
- **THEN** every running row SHALL have the same actions, each at the same place on every row: Open, Stop, New worktree where the row has it, and More, with an empty place where it has not
- **AND** a stopped row SHALL have **Start and open** in the place of Open and Stop, a grey dot, and the rest as a running row

#### Scenario: Checkout links are told apart without their surroundings
- **WHEN** two repositories both have `main` checked out
- **THEN** each checkout link's accessible name SHALL hold the workspace's name and the branch shown

#### Scenario: Running session shows live shell detail
- **WHEN** a session has two shells, one running a long-lived TUI, and the user opens the dashboard
- **THEN** the session's row reports the shells and the foreground-process label under its workspace display name

#### Scenario: Jump into a session
- **WHEN** the user activates Open on a running session's entry
- **THEN** the browser navigates to that session's stable `/s/<id>/` URL and the SPA loads

#### Scenario: Resume a stopped workspace
- **WHEN** the user activates **Start and open** on a stopped workspace, on the dashboard, in the folder browser or on the stopped-session page
- **THEN** the hub starts a session for it via the workspace's backend, the entry becomes running and the workspace opens

### Requirement: Dashboard can stop a running session
The dashboard SHALL offer a stop action per running session that terminates the session's server after an explicit confirmation in the Hub's own dialog naming the workspace. A stop that races an in-flight session start SHALL await the start and then terminate the child, so no session can come alive after its stop was reported.

#### Scenario: Stop requires confirmation
- **WHEN** the user activates stop on a running session and confirms
- **THEN** the session's child process is terminated and the workspace moves to the stopped list

#### Scenario: The confirmation names only what will end
- **WHEN** the stop confirmation is shown
- **THEN** it SHALL say in one line that the workspace's agents and terminals will stop and that its files stay as they are
- **AND** it SHALL name what is under way only when there is some: the agent at work or awaiting an answer, and how many terminals run
- **AND** Cancel SHALL hold focus, and Cancel or Escape SHALL leave the workspace running

### Requirement: Worktree-capable dashboard uses selected Active groups layout
Active groups SHALL be the sole worktree-capable dashboard layout, preserving original presentation, lifecycle actions, exact branches, provenance, and safety. Repository headings SHALL own the fork; main checkouts SHALL have independent rows with their own lifecycle and More menu. No-capability product behavior SHALL remain unchanged.

#### Scenario: Active groups remain stable across dashboard operations
- **WHEN** the dashboard loads, reloads, creates, deletes, starts, or stops a checkout
- **THEN** it SHALL use reusable actual dashboard presentation with no discarded alternative or layout toggle
- **AND** original row styling/actions, exact branches, provenance, and safety SHALL remain, with no-capability behavior unchanged
- **AND** a separate main row SHALL expose its actual branch and independent lifecycle

#### Scenario: A repository with one checkout is one row
- **WHEN** a repository has no linked worktree in UatuCode
- **THEN** it SHALL be one row without a separate heading or a `Main checkout` label: the repository's name as a heading that opens the checkout, its state and branch, its path, and Open, Stop, **New worktree** and More, of which a narrow row keeps Open and More
- **AND** once it has a linked worktree it SHALL have its heading and separate rows, enclosed in an outline of their own with space after it, while their text and actions stay in the columns of the rows outside

#### Scenario: Repository actions align and share the fork glyph
- **WHEN** a repository heading renders at desktop or narrow width
- **THEN** the fork SHALL be its only action, in the column New worktree has in a wide row and at the rows' trailing edge in a narrow one, on the name's line where it fits and beneath it otherwise, without horizontal overflow

#### Scenario: Rare actions are in More
- **WHEN** a checkout's row, main or linked, offers Rename workspace, Copy path, Assign credentials, Remove from UatuCode or Delete worktree
- **THEN** they SHALL be in its labelled More menu, operable by keyboard, with focus back on More when the menu or a dialog it opened is dismissed
- **AND** what takes something away SHALL come last there, after a line, with Remove from UatuCode at the end; for a running workspace it SHALL be listed as unavailable with `Stop the workspace first`
- **AND** More and New worktree SHALL carry a caret, at every width, as they open a menu
- **AND** a missing or replaced checkout SHALL keep Stop, Remove from UatuCode and Retry refresh in its row, at any width, under the warning

#### Scenario: Every fork control uses the same single-definition glyph
- **WHEN** a fork control renders on a dashboard repository heading
- **THEN** it SHALL draw one shared glyph defined in a single place

#### Scenario: The switcher offers + New in place of group-header forks
- **WHEN** the workspace switcher (workspace-switcher) offers creation, in place of the old dropdown's per-repository group-header forks
- **THEN** its **Other workspaces** heading carries a text **+ New worktree in <repository>** button, named `New worktree in <repository>`, for the current repository's main checkout only, without the glyph; other repositories' forks remain on the dashboard

#### Scenario: Main stops while a child runs
- **WHEN** main Stop is activated
- **THEN** only main stops and child runtime remains unchanged; children can also start while main is stopped
- **AND** the repository stays under Active with a clearly stopped main row until the last running checkout stops

#### Scenario: Active and inactive group treatment
- **WHEN** the worktree-capable dashboard loads
- **THEN** groups with any running checkout appear first under Active, stopped children are under expandable `N stopped worktrees`, and entirely stopped repositories are under Inactive, unfolded, as the same rows and headings as active ones
- **AND** a stopped checkout in a group under Active SHALL say `Stopped` beside its name
- **AND** the fork control, or its entry in a narrow row's More, SHALL carry the visible label `New worktree`, and a worktree created from the dashboard SHALL be unfolded, highlighted and brought into view
- **AND** desktop/touch keyboard disclosures and mixed/all-stopped evidence are required

### Requirement: Worktree dialogs are client-rendered from the published JSON
One unchanged client dialog module SHALL render every worktree view from published Hub JSON in both the workspace switcher and the dashboard. The published contract, capability discovery, contextual recovery, and prefix-aware requests SHALL support equivalent behavior without server-rendered fragments or redirects. One shared rule SHALL decide which of Delete worktree, Remove from UatuCode and Retry refresh a row offers on both surfaces.

#### Scenario: Both entry points discover and render the entire worktree family
- **WHEN** the switcher or the dashboard offers worktree views
- **THEN** the same unchanged client module SHALL render the unregistered-checkout list, new/existing-branch create, delete, register, forget, and retry-open from published JSON with identical roles, labels, copy, and keyboard behavior
- **AND** the Hub SHALL NOT serve HTML fragments or action redirects, and no worktree path SHALL be excluded from the published API contract
- **AND** discovery SHALL use published state's worktree API field only when served, a boolean main-checkout fork marker, and existing parent configuration navigation
- **AND** client requests SHALL use the application URL helper for relocated sessions

#### Scenario: Dialog results stay in their originating flow
- **WHEN** creation succeeds on any entry path
- **THEN** its dialog SHALL close, source lists refresh, and a small success-coloured `Created <branch>` confirmation with explicit Start and open SHALL appear at the bottom of the usable area, clear of the Hub's navigation and the touch tab bar, without automatic switching, and SHALL leave by itself unless pointed at, focused or reporting an Open
- **WHEN** an operation is refused or registration fails after checkout retention
- **THEN** a short actionable reason SHALL replace normal consequences in the originating flow, with retry only where meaningful and registration retry on that same retained checkout

#### Scenario: An unusable branch name is explained
- **WHEN** the typed branch name cannot be used
- **THEN** Create SHALL stay disabled and the dialog SHALL say why beside the field, offering a hyphenated name when spaces are the reason

#### Scenario: Removing a registration reads as harmless
- **WHEN** Remove from UatuCode is confirmed for a checkout
- **THEN** the dialog SHALL say in plain words that files and branch stay on disk, with Cancel and one neutral Remove from UatuCode button and no checkbox
- **AND** the file-deleting Delete worktree action SHALL be the destructive-coloured one, on the dashboard and in its dialog

#### Scenario: Every missing or replaced path offers refresh without recreation
- **WHEN** a switcher or dashboard row shows a missing or replaced path
- **THEN** it SHALL offer Retry refresh (inline on the dashboard, in the row's More actions in the switcher) and MUST NOT recreate a checkout

#### Scenario: Live inventory and branch selection preserve the active workspace
- **WHEN** `worktrees` invalidation reaches an open register list
- **THEN** it SHALL refresh without changing active document, terminal context, or conversation
- **WHEN** any branch list opens or an option is chosen
- **THEN** it SHALL open expanded with full local/remote listing, and pointer, touch, and keyboard selection SHALL commit the option and enable Create alike

#### Scenario: The switcher's rows act on their checkouts
- **WHEN** the user opens a workspace row's More actions menu
- **THEN** it offers Delete worktree for a present Uatu-created worktree, Remove from UatuCode for a stopped Git checkout or any missing or replaced registration, and Retry refresh for a missing or replaced path, as the dashboard's row for the same workspace does
- **AND** a row with none of these has no More actions button
- **AND** Delete worktree and Remove from UatuCode open the same confirmations the dashboard opens, over the switcher, which stays open; a refusal shows the Hub's reason in that dialog
- **AND** when the menu or the dialog closes, focus returns to the row's More actions button, or, when that row is gone (its checkout deleted or removed), to where the switcher starts focus

#### Scenario: The checkout you are in is not acted on from inside itself
- **WHEN** the switcher is open in a worktree's own session
- **THEN** that checkout is the status card, not a row, and nothing in the switcher deletes or removes it

#### Scenario: Both entry points render the same dialog
- **WHEN** a user opens worktree creation, deletion, registration or forget from the workspace switcher and from the Hub dashboard
- **THEN** each renders from the published worktree JSON with the same dialog roles, labels and copy, and no navigation to a server-rendered worktree page or redirect occurs

#### Scenario: Refusal is shown where the user is working
- **WHEN** an operation is refused, whether by validation, a safety blocker or a failed stop
- **THEN** the originating dialog shows its short actionable reason in place of the normal consequences, keeps the user's valid draft where one exists, and nothing is mutated

#### Scenario: Unavailable checkout offers refresh, not recreation
- **WHEN** a registered checkout's path is missing or now holds a different checkout
- **THEN** the row stays visible and cannot be opened, with a Retry refresh that re-reads authoritative inventory, and no create or recreate action is offered
- **AND** once the path is restored, Retry refresh makes the row openable again

### Requirement: Hub offers explicit worktree lifecycle navigation
The workspace switcher SHALL focus on switching, on creating worktrees in the current repository through **+ New worktree**, and on each other checkout's lifecycle through its row's More actions, with explicit checkout identity. Real switcher and dashboard surfaces SHALL preserve lifecycle, provenance, safety, accessible interaction, and independent workspace context without generic Details navigation.

#### Scenario: Picker repository identity and grouping are unambiguous
- **WHEN** the switcher shows workspaces with or without repository-family membership
- **THEN** the status card SHALL name the current checkout's repository followed by its branch, identically for main and child, and the chip and touch button SHALL name the repository first and the branch as secondary text
- **AND** workspace rows SHALL share one left edge without indentation or tree lines, naming a main checkout by its repository and a worktree by its branch, with the branch and one state on a muted second line; checkouts of more than one repository SHALL be grouped under compact repository headings (one with a row that awaits the user first, then those with a running one, the stopped and the unavailable; the current repository first among equals), and a row never repeats its repository
- **AND** workspaces without a repository family SHALL keep only their display name without branch; grouping and identity MUST NOT be inferred from names

#### Scenario: Dashboard hierarchy preserves focused lifecycle and policy access
- **WHEN** the dashboard or switcher exposes worktree actions
- **THEN** the switcher SHALL have switching, one **+ New worktree** for the current repository's main checkout, and each row's More actions (Delete worktree, Remove from UatuCode, Retry refresh, as that row allows), without Details or other repositories' forks (those stay on the dashboard)
- **AND** the dashboard SHALL retain original rows/actions, explicit parent/repository hierarchy, exact branch child names and parent forks, with all group rows on one left edge and no child indentation/tree lines
- **AND** generic Details SHALL be absent; live-inherited parent credentials/shared policy SHALL be managed on the Hub's Settings page, without heading/child Configure controls; only a main or ordinary row with no credentials MAY link to its assignment there
- **AND** Open/Start/Stop and Remove from UatuCode (unregister) remain distinct from guarded owned-only Delete worktree, on the dashboard in each row's More

#### Scenario: Worktree recovery and opening preserve context on real surfaces
- **WHEN** the real switcher or dashboard surfaces are displayed
- **THEN** inventory, discovery, recovery, and missing-path states SHALL be reviewable, and errors SHALL provide relevant inline retry/actions
- **AND** compact creation omits policy/path/base readouts and defaults stopped without switching; explicit Open SHALL use separate stable `/s/<workspace-id>/` context and restore its own files/preview/terminal/chat without conversation migration
- **AND** external registration preserves path/ownership; missing/uncertain trees remain unavailable without silent recreation
- **AND** keyboard, touch, themes, and titlebar inset SHALL be supported, with no-capability dashboard behavior unchanged

#### Scenario: Fork targets the selected main workspace
- **WHEN** the reviewer activates **+ New worktree** in the switcher or the fork on either of two main workspace rows on the real dashboard
- **THEN** a small dropdown named **New worktree** offers From a new branch, From an existing branch and Add existing worktree, and creation targets that parent only without a source/path readout in the popup
- **AND** Add existing worktree opens a compact list of only the checkouts Git lists for that repository that Uatu has not registered — each with its branch, ownership label and path, offering Add worktree for an external tree and Try adding again for a retained Uatu-created checkout — with `Every worktree Git lists is already in UatuCode.` and Cancel when there are none
- **AND** neither child has a fork action or independent credential/settings form

#### Scenario: Compact creation has an explicit starting branch
- **WHEN** From a new branch is selected
- **THEN** the popup contains the title `New worktree in <repository>`, New branch name, Create from and Create worktree/Cancel; Create from uses the shared local/remote editable fuzzy combobox plus adjacent Fetch
- **AND** initial choice prefers local main then sole remote main, otherwise stays empty; current checkout does not control defaults and refetch never reapplies them
- **WHEN** From an existing branch is selected
- **THEN** an editable fuzzy combobox covers all local/remote branches with badges and qualified names; picking fills the input exactly, edits clear selection and disable Create, reopening permits reviewing all refs, and arrows/Enter/Escape, focus, touch and empty results are supported
- **AND** the adjacent Fetch remote branches icon explicitly refreshes cached refs, preserving query and a valid choice or invalidating a disappeared choice, with loading and inline errors; opening does not fetch
- **AND** neither popup contains extra metadata/configuration/ownership readouts, only one line that names the folder it will create; cancellation and no submission do not mutate
- **AND** clicking an initial local or remote row without typing commits the exact input value and enables successful Create

#### Scenario: Preserve dashboard and existing lifecycle access
- **WHEN** worktree capability data is present
- **THEN** the original dashboard row renderer, paths, status dots, shell/credential summaries, style and applicable Rename/Stop/Start/Remove actions remain, the rare ones in More, augmented by nesting, branch labels and parent forks
- **AND** children follow their parent while retaining truthful individual status/actions, and child rename remains excluded
- **AND** there is no generic Details navigation or per-repository Configure control, and the switcher's worktree controls are **+ New worktree** and each row's More actions; parent policy stays on the Hub's Settings page, and the dashboard keeps its relevant recovery actions and guarded owned-only Delete

#### Scenario: Nested rows show unobtrusive truthful provenance
- **WHEN** child workspaces appear on the original-style dashboard
- **THEN** their exact branch remains primary and a small muted label states ownership first (the switcher's rows leave provenance out and show the branch and state instead): `External worktree` for a registered external tree, `Ownership uncertain` for an unverifiable one, and otherwise `from <recorded-source-ref>` or, for a Uatu-owned branch with no recorded history, `origin unknown`
- **AND** new branch sources reflect the exact selected starting ref, remote-created tracking branches show their selected remote ref, and existing-local/external branches without recorded history remain unknown
- **AND** labels do not change with parent checkout/configuration or upstream updates

#### Scenario: Current main checkout is not creation provenance
- **WHEN** the main workspace is checked out on feature/foo
- **THEN** dashboard and switcher display feature/foo compactly, distinct from repository identity and child origin labels
- **WHEN** the checkout changes, is detached, or its branch is unknown
- **THEN** refresh reflects the current ref or explicit Detached HEAD / Branch unknown state without guessing main or modifying child sourceRef

#### Scenario: Picker labels every checkout the same way and groups without indentation
- **WHEN** a user opens the switcher from a child worktree of a repository
- **THEN** the status card reads that checkout's repository followed by its branch, in the same weight and size as a main checkout's own repository-then-branch reading, and the chip keeps its running/stopped indicator and its activity badge
- **WHEN** the switcher lists checkouts of two repositories
- **THEN** **+ New worktree** in the **Other workspaces** heading belongs to the current repository, each repository's rows sit under its own small heading, and every row shares one left edge with no indentation or tree lines
- **AND** the switcher fits a 390 px viewport without horizontal overflow in both colour schemes

#### Scenario: Worktree actions are available without leaving the workspace
- **WHEN** a user opens the switcher while viewing a document or conversation
- **THEN** worktree registration, create and explicit switch actions are available there without first visiting the Hub dashboard
- **AND** opening or refreshing that list does not change the active document, terminal or conversation context

#### Scenario: Created workspace is opened deliberately
- **WHEN** creation succeeds without a start request
- **THEN** the popup closes, the source list/switcher/dashboard refreshes, the source remains selected and a small `Created <branch>` confirmation, rendered at the bottom of the usable area, above the touch tab bar, and in the app's success colour, offers Start and open while leaving the child stopped
- **AND** no Worktree ready, Details or registration popup opens automatically on any SPA, dashboard or review creation path
- **AND** only explicit Start and open starts then navigates to its separate stable session URL displaying its own files, preview, terminal and chat

#### Scenario: Partial creation is not described as total failure
- **WHEN** checkout creation succeeds but registration fails
- **THEN** a compact actionable error in the originating flow explains that the checkout and branch remain and offers same-checkout Try adding again rather than duplicate Create or a metadata dump

#### Scenario: Small screen deletion remains intelligible
- **WHEN** a touch user reviews deletion
- **THEN** the compact `Delete worktree?` dialog identifies `<parent display name> / <branch>` with no full path, internal IDs, ownership, status card, duplicate fields or configuration inside
- **AND** stopped copy is “The worktree’s files will be removed. The Git branch will be kept.” with Cancel and destructive Delete worktree
- **AND** running copy is “Its UatuCode terminal and agent sessions will stop, then the worktree’s files will be removed. The Git branch will be kept.” with Cancel and destructive Stop and delete, with no extra checkbox
- **AND** normal cases fit the phone viewport without dialog overflow or scrolling

#### Scenario: Safety blocker stays compact and cannot be bypassed
- **WHEN** preflight or recheck identifies dirty/untracked/ignored data, a lock, external ownership/activity, nested dependency or stop failure
- **THEN** a short actionable reason replaces normal deletion consequences and prevents proceeding, with Cancel/Close and retry only where meaningful
- **AND** files and registration remain; no force action or promise to stop unknown external applications is shown
- **WHEN** explicitly authorized known Uatu activity stops successfully and all checks pass
- **THEN** deletion closes the dialog and removes the row, preserves the branch, and uses existing safe navigation if the removed workspace was active

#### Scenario: Back restores usable navigation
- **WHEN** the user opens a worktree and returns via the switcher or browser history
- **THEN** the opening indicator clears, authoritative or explicitly stale checkout state is shown, and the returning workspace restores its own document/preview, terminal context and selected conversation
- **AND** neither workspace's conversations are migrated or replaced by those from the other checkout

### Requirement: Workspace and filesystem actions use distinct language
Workspace and directory rows SHALL distinguish display-name editing, filesystem rename/removal, unregistration, and guarded worktree deletion. Git dependency safety SHALL constrain folder moves independently of runtime state.

#### Scenario: Workspace naming is separate from folder movement
- **WHEN** workspace or directory row actions are shown
- **THEN** they SHALL distinguish Rename workspace, Rename folder, Remove from UatuCode, Remove folder, and Delete worktree
- **AND** Rename workspace SHALL remain available for ordinary/main workspaces while stopped or running and SHALL change only the display name; linked child names SHALL reflect exact local branches, with independent child and branch renaming out of scope
- **WHEN** Rename folder would break linked-checkout, main/common-directory, or ancestor dependencies, including outside the Hub registry
- **THEN** it SHALL be refused with an explanation that stopping cannot make it safe and display-name editing offered only where applicable, without a separate folder-policy dialog
- **WHEN** a folder move is permitted by those guards
- **THEN** it SHALL retain existing coordinated filesystem behavior and stable URL id

#### Scenario: Removal and lifecycle actions communicate distinct effects
- **WHEN** a row offers removal or lifecycle actions
- **THEN** Remove from UatuCode SHALL preserve the folder; Remove folder SHALL remain empty-directory-only; Delete worktree SHALL be separate and guarded for verified UatuCode-created linked checkouts
- **AND** stopped registered directories SHALL offer Start and open, not Open; running workspaces SHALL offer Open

#### Scenario: Running workspace display name is changed
- **WHEN** a user renames a running workspace from `API` to `Payments API`
- **THEN** Hub-owned workspace lists and navigation show `Payments API`
- **AND** its session, folder path, stable id, and URL remain unchanged

#### Scenario: Stopped registered folder is selected
- **WHEN** the directory browser lists a registered workspace with no running session
- **THEN** its primary action is Start and open
- **AND** activating it uses the normal credential-aware start flow rather than navigating to an unavailable session

#### Scenario: Unsafe folder move is explained
- **WHEN** a proposed folder rename would invalidate worktree links
- **THEN** the browser reports the refusal without stop as a bypass; ordinary/main display-name editing remains available, while a child's name continues to follow its branch
