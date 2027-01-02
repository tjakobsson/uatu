## ADDED Requirements

### Requirement: Notification settings name each workspace unambiguously
The workspace list in the notification settings SHALL name a linked worktree by its workspace and its branch, and SHALL list it directly after that workspace.

#### Scenario: Two workspaces have worktrees on the same branch
- **WHEN** workspaces `atlas-docs` and `field-notes` each have a worktree on `feature/judge` and the notification settings open
- **THEN** the choices SHALL read `atlas-docs`, `atlas-docs · feature/judge`, `field-notes` and `field-notes · feature/judge`, in that order

### Requirement: Enabling notifications needs a workspace
On a device without notifications, `Enable notifications` SHALL be available only while at least one workspace, or the rule for all of them, is chosen, and the dialog SHALL say so. No workspace SHALL be chosen for the user.

#### Scenario: Nothing chosen yet
- **WHEN** the notification settings open on such a device
- **THEN** `Enable notifications` is disabled and the dialog reads `Choose at least one workspace to enable notifications on this device.`
- **WHEN** the user ticks a workspace
- **THEN** the button is enabled
