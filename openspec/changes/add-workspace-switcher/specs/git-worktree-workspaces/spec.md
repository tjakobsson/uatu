## MODIFIED Requirements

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
- **AND** its Checkouts heading SHALL carry one text **+ New** control, named `New worktree in <repository>`, for the current repository's main checkout only, in place of the old dropdown's trailing fork on every repository header; its repository groups SHALL be separated, with no row indentation
- **AND** other repositories' fork controls SHALL remain on the Hub dashboard, whose repository headings keep their fork glyph
- **AND** Register worktree… SHALL open one compact list of only Git-listed unregistered checkouts; registered checkouts SHALL remain picker/dashboard rows without a duplicate inventory surface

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
- **THEN** the picker's Register worktree… list offers explicit registration of that checkout, marked `External worktree` with its branch and path, and leaves the current workspace, document/preview, terminal context and conversation selected
- **AND** a Uatu-created checkout whose registration did not complete appears in that same list with Retry registration on that same checkout

#### Scenario: Native provider worktrees remain native
- **WHEN** Claude or OpenCode uses its own worktree or subagent behavior beside Uatu
- **THEN** Uatu leaves that lifecycle configuration intact and any discovered checkout remains external unless Uatu has verified creation provenance

#### Scenario: Registered external checkout disappears
- **WHEN** a registered external path is missing or belongs to a different checkout
- **THEN** the registration remains visible with a missing/identity-conflict explanation and start is refused until resolved
