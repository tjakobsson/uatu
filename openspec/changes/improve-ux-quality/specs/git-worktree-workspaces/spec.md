## MODIFIED Requirements

### Requirement: Manual deletion is guarded and distinct from forgetting
Deletion SHALL be limited to verified Uatu-created linked trees and require explicit confirmation and authoritative safety rechecks. Local data SHALL require exact disclosed acknowledgement without bypassing other blockers. Branches SHALL remain; Forget SHALL only unregister stopped workspaces and remove Hub personal state.

#### Scenario: Delete confirmation authorizes only known Uatu activity and verified checkout removal
- **WHEN** deletion of a linked tree is requested
- **THEN** deletion SHALL be limited to verified Uatu-created trees, with explicit confirmation identifying parent display name / branch and label Delete worktree if stopped or Stop and delete if running
- **AND** clean-checkout destructive action SHALL authorize stated Uatu stop/removal without another checkbox, while internal path/identity checks MUST remain authoritative without metadata-heavy dialogs
- **AND** the Hub SHALL fence starts, await in-flight starts, stop Uatu sessions/agents/terminals, respect locks, revalidate identity, and inspect tracked/untracked/ignored data before removal
- **AND** the UI MUST NOT imply it can stop unknown external applications

#### Scenario: Non-data safety blockers cannot be acknowledged away
- **WHEN** deletion finds locks, nested dependencies, Git operations in progress, external activity/ownership, or uncertain state
- **THEN** short actionable reasons SHALL replace normal consequences and block removal, and data acknowledgement SHALL NOT override them
- **AND** nested dependencies SHALL include nested linked worktrees, initialized submodules, and nested Git repositories including bare repositories anywhere inside the checkout except deeper inside an ignored directory

#### Scenario: Local-data disclosure requires exact permanent-deletion acknowledgement
- **WHEN** staged/unstaged tracked changes, untracked files, or ignored files are present without other blockers
- **THEN** confirmation SHALL retain normal consequences and warn listed files will be permanently deleted with the worktree and cannot be recovered
- **AND** each present category SHALL show entry count and a short sorted checkout-relative, never absolute, path sample plus remaining count when truncated; whole folders SHALL be marked and explained as deleted with all contents
- **AND** a required checkbox SHALL confirm permanent deletion of those files; the Delete worktree and Stop and delete labels SHALL remain
- **AND** unchecked submission SHALL delete nothing and say confirmation is required and nothing changed

#### Scenario: Cancelling any deletion leaves the worktree unchanged
- **WHEN** deletion is cancelled, with or without local data
- **THEN** the worktree SHALL remain unchanged

#### Scenario: Rechecks bind removal force to the reviewed data set
- **WHEN** deletion rechecks local data before removal
- **THEN** acknowledgement SHALL cover exactly the reported local-data status entries, and unacknowledged/different data SHALL block with a short actionable local-data explanation retaining checkout and registration
- **AND** local data SHALL NOT be removed without explicit acknowledgement; when no local data remains deletion SHALL proceed with or without acknowledgement
- **AND** removal SHALL be non-force unless the acknowledged, still-matching local data includes tracked changes or untracked files; only then SHALL the Hub pass Git a single force, and never the double force that overrides a Git lock

#### Scenario: Removal completion and Forget retain branches and recoverable state
- **WHEN** stop/removal fails
- **THEN** registration and files SHALL remain
- **WHEN** removal succeeds
- **THEN** verified removal SHALL precede unregister/metadata cleanup with recoverable cleanup failure, close the popup, remove the row, and safely navigate an active removed context
- **AND** branches SHALL always remain, leaving committed work and repository stashes unaffected; branch-deletion UI/operations are out of scope
- **WHEN** Forget is used
- **THEN** it SHALL only unregister a stopped workspace and remove Hub personal state, retaining checkout, branch, and provenance

#### Scenario: Known running Uatu workspace can be stopped and deleted
- **WHEN** the user explicitly selects Stop and delete for a known running Uatu workspace
- **THEN** the operation attempts to stop its Uatu activity and performs every safety recheck before removal, without another hidden confirmation requirement
- **AND** unrelated external activity remains a blocker rather than an activity Uatu claims it can stop

#### Scenario: Clean owned tree is deleted
- **WHEN** the user confirms deletion and all activity, identity, lock and data checks pass and the checkout has no local data
- **THEN** no acknowledgement checkbox is shown, non-force Git removal deletes the linked checkout, Hub removes its registration and associated state, and the branch remains

#### Scenario: Local data is disclosed before deletion
- **WHEN** a verified Uatu-created checkout has tracked changes, untracked files or ignored entries, and nothing else blocks
- **THEN** the confirmation keeps its normal consequences and warns that the listed files will be permanently deleted with the worktree and cannot be recovered
- **AND** for each category present, it states the count and lists a short sample of checkout-relative paths, noting how many more exist when the sample is truncated
- **AND** a folder entry is marked as a folder that will be deleted with everything inside it
- **AND** it shows a required checkbox confirming permanent deletion of those files, the destructive button reads Delete worktree, or Stop and delete when the workspace is running, and Cancel is offered

#### Scenario: Unchecked checkbox cannot delete
- **WHEN** the user submits a confirmation that disclosed local data without ticking the checkbox
- **THEN** nothing is sent to delete the worktree, and the dialog stays open and states that confirmation is required and nothing changed

#### Scenario: Acknowledged local data is deleted with the worktree
- **WHEN** the user ticks the checkbox and confirms, and every recheck finds the same local-data entries the confirmation reported, and no other blocker
- **THEN** Git removes the checkout together with that data, including modified, staged and untracked files and ignored entries, and Hub removes its registration and associated state
- **AND** removal uses a single force only when the data includes tracked changes or untracked files, and non-force removal otherwise
- **AND** the branch and its commits remain

#### Scenario: Local data changes after review
- **WHEN** the set of local-data entries differs at any recheck from the set the user acknowledged, for example because a file was modified, staged, created or deleted, a new top-level ignored entry appeared, or the ignore rules changed
- **THEN** deletion is refused with a short local-data explanation that the worktree changed while deletion was prepared and must be reviewed again
- **AND** the confirmation shows the refusal together with the local data as it is now, with the checkbox unticked, or the blocker it now finds in place of the normal consequences
- **AND** both checkout and registration are retained and nothing is removed

#### Scenario: Local data or lock blocks deletion
- **WHEN** a deletion request that does not acknowledge local data reaches a checkout that contains local data, or the checkout has a Git lock
- **THEN** deletion reports the blocker, naming the local-data category or the lock, and retains both checkout and registration
- **AND** Git removal does not run

#### Scenario: Cancel keeps the worktree unchanged
- **WHEN** the user cancels a confirmation that warned about local data
- **THEN** nothing is stopped or removed, and the checkout, its local data, its registration and its branch remain as they were

#### Scenario: Local data acknowledgement is not a force option
- **WHEN** the checkout has a Git lock, a nested linked worktree, an initialized submodule or nested Git repository (bare or not), a Git operation in progress, external activity or uncertain identity, whether or not it also has acknowledged local data with a matching fingerprint
- **THEN** deletion reports that blocker, offers no acknowledgement in its place, and retains both checkout and registration
- **AND** Git never receives more than one force, so a Git lock is never overridden

#### Scenario: Stop fails or new activity races
- **WHEN** stopping required Uatu activity fails or a concurrent start arrives during deletion
- **THEN** failed stop prevents removal and concurrent start cannot use a partially removed checkout

#### Scenario: External checkout is forgotten
- **WHEN** a stopped external workspace is removed from Hub
- **THEN** its registration and associated Hub state are removed while Git metadata, branch and files remain untouched
- **AND** worktree deletion is not offered as an external ownership action

#### Scenario: Branch deletion is not offered
- **WHEN** a user reviews or completes checkout deletion
- **THEN** no branch-deletion choice exists and the branch and its recorded creation history remain

### Requirement: External discovery does not imply ownership or navigation
The Hub SHALL reconcile authoritative Git inventory through the existing picker without automatic navigation or ownership inference. External registration SHALL preserve path/provenance and require explicit action; missing or replaced checkouts SHALL remain unavailable rather than silently recreated or forgotten.

#### Scenario: Inventory refresh is authoritative and non-navigating
- **WHEN** navigator/workspace opens, relevant activity is observed, a bounded periodic refresh occurs, or manual refresh is requested
- **THEN** the Hub SHALL reconcile authoritative Git worktree inventory
- **AND** inventory updates including external discovery/reconnect MUST NOT change active workspace, selected document/preview, terminal context, or selected conversation
- **AND** missing/replaced paths SHALL expose unavailable/identity-conflict state without silent recreation, forgetting, fallback, or workspace/conversation switching

#### Scenario: Committed Uatu-created results immediately notify interested clients
- **WHEN** Uatu-created results commit
- **THEN** interested clients SHALL be notified immediately

#### Scenario: Picker discovery lists only unregistered Git checkouts
- **WHEN** users access creation, discovery, or switching
- **THEN** the in-workspace switcher (workspace-switcher) SHALL be primary, with its status card's repository-then-branch reading alike for main/child and no separate repository title above it
- **AND** its **Other workspaces** heading SHALL carry one text **+ New worktree in <repository>** control, named `New worktree in <repository>`, for the current repository's main checkout only, in place of the old dropdown's trailing fork on every repository header; its repository groups SHALL be separated, with no row indentation
- **AND** other repositories' fork controls SHALL remain on the Hub dashboard, whose repository headings keep their fork glyph
- **AND** Add existing worktree SHALL open one compact list of only Git-listed unregistered checkouts; registered checkouts SHALL remain picker/dashboard rows without a duplicate inventory surface

#### Scenario: External registration preserves ownership and explicit policy disclosure
- **WHEN** an external checkout is discovered or registered
- **THEN** it SHALL remain external, require explicit open/registration, and SHALL NOT be automatically cleaned up
- **AND** registration SHALL preserve existing path/provenance, disclose live parent policy, and name the child by exact local branch

#### Scenario: Every surface labels ownership without guessing branch origin
- **WHEN** any surface presents checkout ownership or origin
- **THEN** grouping and conventional paths SHALL NOT imply creation ownership
- **AND** it SHALL use `External worktree` for registered external checkouts, `Ownership uncertain` for unverifiable ones, and reserve `origin unknown` for Uatu-owned branches without recorded creation history

#### Scenario: Native agent creates a checkout
- **WHEN** a refresh observes a new tree created by an agent or external Git tool
- **THEN** the picker's Add existing worktree list offers explicit registration of that checkout, marked `External worktree` with its branch and path, and leaves the current workspace, document/preview, terminal context and conversation selected
- **AND** a Uatu-created checkout whose registration did not complete appears in that same list with Try adding again on that same checkout

#### Scenario: Native provider worktrees remain native
- **WHEN** Claude or OpenCode uses its own worktree or subagent behavior beside Uatu
- **THEN** Uatu leaves that lifecycle configuration intact and any discovered checkout remains external unless Uatu has verified creation provenance

#### Scenario: Registered external checkout disappears
- **WHEN** a registered external path is missing or belongs to a different checkout
- **THEN** the registration remains visible with a missing/identity-conflict explanation and start is refused until resolved

### Requirement: Creation supports explicit branch modes without force
The Hub SHALL create ordinary linked worktrees from explicit new-local, existing-local, or remote-tracking branch choices, validating paths, refs, names, availability, and occupancy without replacement, reset, or forced duplicate checkout. Loading/errors SHALL be inline. Compact client dialogs SHALL preserve exact branch intent and predetermined safe destinations.

#### Scenario: Parent forks offer explicit creation and unregistered-checkout choices
- **WHEN** a parent fork is opened
- **THEN** it SHALL offer From a new branch, From an existing branch, and Add existing worktree, the latter listing only Git-listed checkouts of that repository not registered by Uatu
- **AND** new creation SHALL show the title `New worktree in <repository>`, New branch name, Create from, and Create worktree/Cancel; Create from and Existing's Branch SHALL share accessible editable fuzzy local/remote semantics, badges, qualified refs, keyboard/touch, and empty results
- **AND** both dialogs SHALL be client-rendered from published worktree JSON with these roles, labels, copy, and keyboard behavior, no settings/details/ownership/extra metadata, and compact viewport-safe expanded lists with safely reachable buttons

#### Scenario: Branch lists default conservatively and exclude occupied targets
- **WHEN** Create from initially opens
- **THEN** it SHALL prefer local main, otherwise sole remote named main; ambiguous/absent mains SHALL require explicit choice, never current HEAD fallback

#### Scenario: Every branch-list opening exposes its full eligible listing
- **WHEN** either branch list opens, before anything is typed
- **THEN** it SHALL open expanded: Create from with full local/remote listing, Existing's Branch only unheld branches, excluding locals checked out by any listed checkout and remotes whose derived local tracking names exist locally
- **AND** when Existing's Branch has no eligible refs, it SHALL show `Every branch is already checked out. Create a new branch instead.` with Create disabled
- **WHEN** an explicit fetch completes
- **THEN** the same filtering SHALL apply, including the no-remaining-branches message and disabled Create

#### Scenario: Checked-out bases remain valid without forcing occupied targets
- **WHEN** creation validates a target or starting branch
- **THEN** checked-out targets MUST NOT be forced into another checkout, but a checked-out starting branch SHALL remain valid for a different new branch

#### Scenario: Fetch and combobox interaction preserve exact creation intent
- **WHEN** either branch combobox is displayed
- **THEN** it SHALL show cached refs without automatic network calls and an adjacent Fetch remote branches control, with inline loading/errors
- **WHEN** Fetch remote branches is activated
- **THEN** fetch SHALL retain name/query/valid choice, invalidate disappeared refs, and MUST NOT reapply defaults or substitute refs silently
- **WHEN** the user clicks, taps, presses Enter, edits, reopens, or dismisses a list
- **THEN** click/tap/Enter SHALL commit the exact ref and confirm choice, Enter MUST NOT submit, and touch SHALL commit options and activate footer actions like pointer clicks
- **AND** edits SHALL clear choice and disable Create; invalid/empty Name or pending operation SHALL disable new Create; reopening SHALL offer all refs
- **AND** Escape SHALL close list before popup, blur/click-away SHALL close list without losing first-click footer actions, and Cancel/reopen SHALL discard drafts and apply initial defaults only

#### Scenario: New Create is disabled for invalid names and pending operations
- **WHEN** Name is invalid or empty, or an operation is pending, regardless of list interaction
- **THEN** new Create SHALL be disabled

#### Scenario: Checkout destinations and branch names remain separate
- **WHEN** a new checkout is created from the selected repository and explicit branch mode
- **THEN** it SHALL use a new local branch from the selected starting branch, an existing local branch, or a new local tracking branch from the selected remote ref
- **AND** destination SHALL be predetermined sibling `<main-folder>.worktrees/<safe-branch-folder>`
- **AND** the dialog SHALL say where that is before anything is written: the folder new worktrees go in, and once a branch is named or chosen the full path, without a further request
- **AND** sanitized collisions SHALL be deterministic without overwrite, refusing if the disambiguated destination remains occupied

#### Scenario: Existing child workspace names reflect the current local branch
- **WHEN** a child workspace exists, including after an external branch switch
- **THEN** the child workspace name SHALL equal the exact current local branch, including slashes, not its sanitized folder name

#### Scenario: Branch occupancy checks are scoped to repository identity before creation
- **WHEN** branch occupancy is checked, including before a checkout is created
- **THEN** branch occupancy SHALL be scoped to repository identity, not globally to the displayed branch string

#### Scenario: Worktree controls do not offer destination forms or child branch rename
- **WHEN** worktree controls are displayed, including for an existing child outside creation
- **THEN** no destination/name form or child branch rename SHALL be offered

#### Scenario: Two branches sanitize to the same folder
- **WHEN** `feature/login` and `feature-login` target the same parent
- **THEN** their displayed names remain exact and their destinations are safely disambiguated by a deterministic suffix or refused without overwriting existing content

#### Scenario: Same branch in separate repositories
- **WHEN** two different main repository identities have children on `feature/login`
- **THEN** each displays that exact branch beneath its own main parent and neither conflicts with the other's checkout

#### Scenario: New branch defaults independently of current checkout
- **WHEN** the parent checkout is on feature/current and local main exists
- **THEN** initial Create from selects main, and creation uses that chosen base, not feature/current
- **WHEN** local main is absent
- **THEN** only a sole remote main is selected automatically; multiple remote mains or none leave the choice empty and Create disabled

#### Scenario: Explicit base and refetch retain intent
- **WHEN** a user selects another local or remote starting branch and explicitly fetches
- **THEN** name/query/valid selection remain exact, including after auth/network errors; a disappeared choice is cleared without redefaulting
- **WHEN** creation succeeds
- **THEN** the stopped child records the exact selected sourceRef, independently of subsequent parent checkout changes

#### Scenario: Existing branch can be selected
- **WHEN** a user selects an existing local branch not checked out elsewhere
- **THEN** creation uses that branch without reset or force

#### Scenario: Remote ref becomes a tracking branch
- **WHEN** a user selects a remote-qualified branch in the combined selector and confirms Create
- **THEN** creation derives its local name by removing the remote prefix and establishes that branch with the selected upstream; the popup closes, lists refresh and a small `Created <branch>` confirmation at the bottom of the usable area, clear of navigation, offers explicit Start and open while the child remains stopped and the source remains selected
- **AND** an existing local name is refused without reset and cached refs are not described as network-fresh

#### Scenario: Checked-out branch offers opening
- **WHEN** Git reports the requested branch is checked out elsewhere, including a race after validation
- **THEN** creation is refused without force and the existing checkout is offered for explicit open or registration

#### Scenario: Stale refs and failed fetch are recoverable
- **WHEN** the user requests fetch from a stale remote listing and authentication or network access fails
- **THEN** the error and stale state remain visible, no checkout is created, and the user can correct credentials and retry or explicitly use a displayed cached ref
