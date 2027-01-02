## ADDED Requirements

### Requirement: Facts and Git status never move the document
The facts strip SHALL be one line of constant height whatever it holds, leaving out whole facts that have no room, the last first; more room SHALL never show fewer. Pending or repeated Git reads SHALL be named in it only once they take longer than about 700 ms. Author and commit already shown SHALL stay while they are read again.

#### Scenario: Files are saved repeatedly
- **WHEN** the shown file is saved several times in a row, with Git answering quickly or slowly
- **THEN** the header, the document and the sidebar's panes stay at the same position and height throughout

#### Scenario: The preview gets wider
- **WHEN** a file with uncommitted changes is shown in previews from 400 to 1100 px wide
- **THEN** its author, its age and `uncommitted` are shown in each, but in the one-row header of a short touch screen, which shows those that have room beside the path

#### Scenario: An ordinary save
- **WHEN** Git answers within half a second of a save
- **THEN** no Git status is shown at any time

#### Scenario: A slow read
- **WHEN** Git has not answered a second after a save
- **THEN** the strip reads `Refreshing Git…` after the facts it already showed

### Requirement: A file's age is the same everywhere
The relative modification time in the facts strip and the file's age in the Files pane SHALL be reckoned from the same write time and the same clock reading, and SHALL advance together, at least every minute and when the page is shown again, without a server request.

#### Scenario: A file stays open
- **WHEN** an uncommitted file is open for several minutes without being written
- **THEN** the strip's `modified 5m ago` and the tree row's `5m` advance together

## MODIFIED Requirements

### Requirement: Diff-view strip content
In Diff view, the strip SHALL show, in order, the additions and deletions of the active file, the compare base ref they are against, and the last-commit author and short SHA. Additions and deletions SHALL be visually distinguished (added vs. removed styling).

#### Scenario: Modified file in Diff view
- **WHEN** a file with changes against the compare target is shown in Diff view
- **THEN** the strip reads like `+12 −4 · vs main · Tobias Jakobsson · dfe9088a`
