# Releasing uatu

This is the maintainer runbook for preparing, publishing, verifying, and
recovering uatu releases. Contributor conventions that feed this process live
in [CONTRIBUTING.md](../CONTRIBUTING.md).

## Version semantics

`package.json` contains the latest published version between releases. It does
not predict the next version while development is in progress. Development
builds identify themselves as `<branch>@<sha>`; released binaries identify
themselves as `v<version> · <sha>`.

Release Please derives the next version from squash-merged Conventional
Commits after the latest version tag:

| Commit | Result |
| --- | --- |
| `fix` or `perf` | Patch release |
| `feat` | Minor release |
| `!` or `BREAKING CHANGE:` | Major release |
| `chore`, `ci`, `test`, `build`, `refactor`, `docs` | No release by itself |

Only Features, Bug Fixes, and Performance are visible in public release notes
by default. The notes describe the user-visible delta from the latest stable
tag, not every intermediate correction made while developing the next release.
Routine dependency, CI, test, documentation, and repository maintenance remain
in git history without clouding the user-facing changelog. Only dependency
updates that remediate a known vulnerability are visible `fix(deps)` entries.
Use a `Release-As: X.Y.Z` commit footer only when intentionally overriding the
derived version.

When a squash-merged `fix` only repairs functionality added after the latest
stable tag, preserve the truthful commit but add this to the source PR body:

```text
BEGIN_COMMIT_OVERRIDE
chore(scope): stabilize the unreleased feature before release
END_COMMIT_OVERRIDE
```

Release Please then treats the commit as hidden release metadata without
rewriting Git history. Add the override before merge when possible. If it is
added to an already-merged PR, rerun the Release Please workflow manually; an
edited PR body does not itself push to `main`.

## Repository prerequisites

Release Please uses the `RELEASE_PLEASE_TOKEN` Actions secret. It must be a
fine-grained personal access token restricted to `tjakobsson/uatu` with:

- Contents: read and write
- Issues: read and write
- Pull requests: read and write

This dedicated token is required because pull requests and tags created with
the default `GITHUB_TOKEN` do not trigger downstream Actions workflows. Do not
reuse `HOMEBREW_TAP_TOKEN`; that credential is deliberately restricted to the
tap repository.

Under repository **Settings → Actions → General → Workflow permissions**,
allow GitHub Actions to create pull requests. Branch protection on `main`
should require the normal CI checks on the generated release PR.

## Release lifecycle

1. User-facing Conventional Commits land on `main` through squash-merged PRs.
2. `.github/workflows/release-please.yml` creates or updates the release PR.
3. Review the proposed `package.json` version and `CHANGELOG.md` as a
   stable-to-stable user-facing delta. Correct unwanted entries through commit
   overrides on their source PRs, rerun Release Please, and wait for all
   required checks.
4. Release the API changelog. Every fragment in `api/changelog.d/` ships in
   this release. On a branch, run
   `bun run scripts/api-contract/changelog.ts release vX.Y.Z` with the
   version the release PR proposes: it moves the fragments into
   `api/CHANGELOG.md` under `- vX.Y.Z` and deletes them. Merge that change
   in a docs-only PR before the release PR. The compatibility gate matches
   entries by revision pair, so the label does not affect it.
5. Merge the release PR when its contents represent the intended release.
6. Release Please creates `vX.Y.Z` and a draft GitHub Release.
7. The tag triggers `.github/workflows/release.yml`, which validates that the
   tag matches `package.json`, cross-compiles four binaries, smoke-tests the
   linux-x64 artifact, verifies its version, packages archives, writes
   `SHA256SUMS`, creates provenance attestations, and attaches each
   archive's attestation as a `<archive>.sigstore.json` release asset.
8. The workflow uploads all assets and publishes the draft release.
9. The dependent tap job regenerates and pushes `Formula/uatu.rb` using
   `HOMEBREW_TAP_TOKEN`.

Do not manually bump `package.json`, manually maintain future sections of the
root `CHANGELOG.md`, or manually create the normal release tag. The API
changelog under `api/` is hand-written as one fragment per change; Release
Please does not touch it.

### First activation check

After the Release Please adoption change merges, inspect its first workflow run
and generated release PR. Confirm it considers only commits after `v0.1.1`,
proposes the expected semantic version and changelog entries, and receives the
same required CI checks as an ordinary pull request.

## Verification

After publication:

```bash
gh release view vX.Y.Z
gh release download vX.Y.Z --pattern SHA256SUMS
brew update
brew upgrade uatu
uatu --version
```

Verify that:

- Four platform archives, their `<archive>.sigstore.json` provenance
  bundles, and `SHA256SUMS` are attached.
- The release is public rather than draft.
- The release notes contain user-facing changes without routine chores.
- `gh attestation verify <archive> --repo tjakobsson/uatu` succeeds.
- Without `gh`, the attached bundle verifies with standard Sigstore
  tooling, e.g.
  `cosign verify-blob-attestation --bundle <archive>.sigstore.json --new-bundle-format --certificate-identity-regexp 'github.com/tjakobsson/uatu' --certificate-oidc-issuer https://token.actions.githubusercontent.com <archive>`.
- `tjakobsson/homebrew-tap` contains the matching formula version and hashes.
- `brew test uatu` succeeds where Homebrew verification is available.

## Failure recovery

### Release Please workflow fails

Check that `RELEASE_PLEASE_TOKEN` exists, has not expired, has the documented
repository permissions, and that Actions may create pull requests. Correct the
credential or setting, then rerun the failed workflow.

### Release PR has the wrong version or notes

Do not hand-edit generated version metadata as the primary fix. Correct the
offending squash commit through Release Please's documented commit override,
or add a deliberate `Release-As: X.Y.Z` commit when the version itself must be
forced, then rerun Release Please. Confirm the manifest remains aligned with
the latest published tag.

### Artifact publication fails while the release is a draft

The draft is intentionally not public. Fix transient infrastructure or code
issues and rerun the failed tag workflow; uploads use `--clobber`, so reruns
replace partial assets safely. If the tagged source itself is invalid, delete
the draft release and tag, fix the problem through a normal PR, and let Release
Please create a corrected release. Never move an already published version
tag to different source.

### Homebrew tap update fails

The GitHub Release remains valid. Fix `HOMEBREW_TAP_TOKEN` or the tap issue and
rerun the failed `update-tap` job. It downloads `SHA256SUMS` from the published
release and is idempotent.

### A published artifact is invalid

Do not replace assets silently or retarget the version tag. Publish a new patch
release through the normal release PR lifecycle and document the correction.
