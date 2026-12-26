# Proposal

## Why

The edge channel publishes once a night, so a merged fix can take a day to reach the people testing `main`, unless a maintainer starts the workflow by hand.

## What Changes

- The Edge workflow also runs on every push to `main`.
- The nightly run stays as the retry for a merge run that failed or never got a macOS runner. It still exits early when the current `main` is already published.
- Runs stay serialized and are never cancelled mid-publish. Merges that land during a build share the next one, which builds the newest `main`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `desktop-distribution`: the edge workflow's triggers.
- `release-distribution`: the edge formula follows the latest edge build, not the latest nightly one.

## Impact

- `.github/workflows/edge.yml`, `scripts/release-config.test.ts`, `README.md`.
- More macOS runner time, notarization requests, attestations and tap commits: up to one of each set per merge.
- No change to signing, versioning, assets or the stable channel.
