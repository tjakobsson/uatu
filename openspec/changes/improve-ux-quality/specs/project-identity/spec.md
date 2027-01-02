## MODIFIED Requirements

### Requirement: Session derives a stable project label
The client SHALL derive a project label from the state payload's roots: the first root's label when one root is watched, and `<first-label> +N` (where N is the count of additional roots) when several are watched. When the payload carries no roots, the label SHALL be absent and identity surfaces SHALL fall back to plain `UatuCode` branding.

#### Scenario: Single root uses its label
- **WHEN** the state payload contains one root labeled `my-project`
- **THEN** the derived project label is `my-project`

#### Scenario: Multiple roots use first label plus count
- **WHEN** the state payload contains three roots and the first is labeled `docs`
- **THEN** the derived project label is `docs +2`

#### Scenario: No roots falls back to plain branding
- **WHEN** the state payload contains no roots
- **THEN** the tab title is `UatuCode` and no project marker is shown

### Requirement: Tab title carries the project label
The client SHALL set `document.title` to `<open-file-name> · <project-label> — UatuCode`, or `<project-label> — UatuCode` when no file is open. It SHALL update whenever a state payload is applied and whenever the previewed file changes, without a reload.

#### Scenario: Title set on boot
- **WHEN** the app boots against a session watching a root labeled `my-project`
- **THEN** `document.title` ends in `my-project — UatuCode`

#### Scenario: Title tracks state refreshes
- **WHEN** a subsequent state payload changes the watched roots
- **THEN** `document.title` reflects the newly derived label

#### Scenario: Title names the open file
- **WHEN** `guides/setup.md` is open in a session labeled `my-project`
- **THEN** `document.title` is `setup.md · my-project — UatuCode`

#### Scenario: No project label
- **WHEN** a session watches no root and no file is open
- **THEN** `document.title` is `UatuCode`

### Requirement: Change Overview names each repository with an identity badge

Change Overview SHALL identify each Git repository, in its details, with a path-derived hue badge matching the favicon derivation and a full-root-path tooltip. The sidebar brand block MUST NOT duplicate the project label.

#### Scenario: Change Overview renders repository identity badges alongside the sidebar brand block
- **WHEN** Change Overview renders repository identity badges alongside the sidebar brand block
- **THEN** The client SHALL render each repository's name in the Change Overview pane's details as a badge tinted with an identity hue derived from that repository's watched roots' paths — the same derivation the favicon uses, so a single-repository session's badge color matches the favicon exactly.
- **AND** The badge SHALL carry a tooltip (`title` attribute) listing the full path of every watched root belonging to that repository.
- **AND** A folder outside any Git repository SHALL carry the badge only beside other repositories, where it tells them apart.
- **AND** The sidebar brand block SHALL NOT carry a separate project label — the Change Overview badge is the in-app marker.

#### Scenario: Badge shows the repository name with hue and paths tooltip
- **WHEN** the app boots against a session watching a repository labeled `docs`
- **THEN** the opened details of the Change Overview name the repository with a badge reading `docs`
- **AND** the badge background uses the identity hue
- **AND** the badge tooltip lists the watched roots' full paths

#### Scenario: Badge matches the favicon color for single-repository sessions
- **WHEN** the session watches a single repository and the badge and favicon are rendered
- **THEN** both derive their color from the same identity hue

## ADDED Requirements

### Requirement: Identity badge and favicon text stays readable
The repository badge and the favicon initial SHALL be white or black, whichever contrasts more with the identity colour, giving at least 4.5:1 on every hue.

#### Scenario: A light hue
- **WHEN** the identity hue is yellow or green
- **THEN** the badge and favicon text are black
