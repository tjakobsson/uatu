# release-distribution Delta

## MODIFIED Requirements

### Requirement: uatu is installable from the edge channel via the tap

Every successful edge workflow, including skipped builds, SHALL regenerate `Formula/uatu-edge.rb` in `tjakobsson/homebrew-tap` from published edge checksums. Stable and edge formulas SHALL declare reciprocal `conflicts_with`; edge publishing MUST leave stable version and URLs unaffected. Both formulas SHALL use `scripts/generate-formula.ts`, parameterized by formula name and release tag, with unit tests for both channels.

#### Scenario: Regenerate edge installation metadata from the published release
- **WHEN** an edge workflow succeeds, even if its build was skipped
- **THEN** the tap formula is generated from the edge release's SHA256SUMS with the edge version string and `edge` tag CLI archive URLs
- **AND** a previously failed tap update can thereby self-heal without rebuilding

#### Scenario: Keep the two CLI formulas mutually exclusive
- **WHEN** stable and edge formula metadata is generated
- **THEN** `uatu-edge` declares a conflict with `uatu` and `uatu` declares the reciprocal conflict, because both install `bin/uatu`
- **AND** the shared generator uses formula-name and release-tag parameters as the cask generator does, with unit tests covering both channels

#### Scenario: Opting into the CLI edge channel

- **WHEN** a user runs `brew install tjakobsson/tap/uatu-edge` on macOS or Linux
- **THEN** the latest edge build of `main` installs, and a later `brew upgrade` after a new edge build moves them forward

#### Scenario: Channels are mutually exclusive

- **WHEN** a user with the stable `uatu` formula installed attempts to install `uatu-edge` (or vice versa)
- **THEN** Homebrew reports the conflict instead of shadowing one binary with the other

#### Scenario: Tap update self-heals after a transient failure

- **WHEN** an edge run published CLI archives but its tap update failed transiently
- **THEN** the next run regenerates `Formula/uatu-edge.rb` from the published release without rebuilding

#### Scenario: Stable formula version untouched by edge

- **WHEN** an edge build publishes
- **THEN** `Formula/uatu.rb` still points at the latest stable release's tag and checksums
