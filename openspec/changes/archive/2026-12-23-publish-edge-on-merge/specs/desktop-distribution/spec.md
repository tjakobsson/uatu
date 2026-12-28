# desktop-distribution Delta

## REMOVED Requirements

### Requirement: A nightly edge workflow builds signed desktop apps from main
**Reason**: Edge builds now follow every merge to `main`, not only the nightly schedule.
**Migration**: Replaced by "An edge workflow builds signed desktop apps on every merge to main", which keeps the skip, smoke-test and signing rules.

## ADDED Requirements

### Requirement: An edge workflow builds signed desktop apps on every merge to main
A workflow triggered by every push to `main`, a nightly cron and manual `workflow_dispatch` SHALL build, from `main`, both UatuCode Desktop apps using the same embed/sign/notarize/staple pipeline as releases and the four cross-compiled uatu CLI archives under the stable release naming contract. It SHALL skip fully published unchanged builds and gate publication on smoke testing and signing credentials.

#### Scenario: Unchanged main is skipped only after complete publication
- **WHEN** an edge run checks whether `main` has moved since the last fully published edge build
- **THEN** it SHALL exit early without building only when the `edge` tag points at `main`'s HEAD AND the release carries the complete asset set: desktop app archives, CLI archives, every archive's provenance bundle, SHA256SUMS, and VERSION

#### Scenario: Smoke testing and signing gate every edge publication
- **WHEN** an edge run prepares to publish
- **THEN** the freshly compiled host-platform CLI binary the runner can execute SHALL first pass `bun run smoke`, mirroring the stable release's pre-publication gate
- **AND** unavailable Developer ID signing secrets MUST fail the workflow loudly without publishing anything; unsigned edge builds are never distributed, so bad secret rotation cannot silently stop the channel

#### Scenario: main moved

- **WHEN** an edge run finds `main` ahead of the commit recorded on the edge release
- **THEN** it builds, signs, notarizes, and publishes both app archives and the four CLI archives

#### Scenario: main unchanged

- **WHEN** an edge run finds the edge release already points at `main`'s HEAD with the complete asset set present
- **THEN** it exits early without building or notarizing

#### Scenario: signing secrets missing

- **WHEN** any Developer ID or notary secret is absent
- **THEN** the run fails with an error and publishes nothing

#### Scenario: broken CLI binary blocks publication

- **WHEN** the smoke test fails against the freshly compiled binary
- **THEN** the run fails and neither CLI nor desktop assets publish — the previously published assets remain in place

#### Scenario: merges during a build share the next one
- **WHEN** one or more pull requests merge while an edge run is in progress
- **THEN** the running build finishes uncancelled, and one further run builds the newest `main`

#### Scenario: a merge run could not publish
- **WHEN** a merge's edge run fails or never gets a runner, and nothing else merges
- **THEN** the nightly run builds and publishes that `main`
