# Contributing to uatu

Thanks for helping improve uatu. This guide is the canonical workflow for
developing, validating, and merging changes. Maintainers should also read
[the release runbook](./docs/RELEASING.md).

## Development setup

uatu requires Bun 1.3.5 or newer. CI currently pins the exact project runtime
shown in `.github/workflows/ci.yml`. The OpenSpec CLI runs on Node.js and
needs 22.20 or newer.

```bash
bun install
bunx playwright install chromium
bun run dev
```

`bun run dev` starts a dev hub at `http://127.0.0.1:4702/` with
`testdata/watch-docs` registered and opens it. Sign in as `dev` with password
`dev`; [dev/README.md](./dev/README.md) has the details.
[ARCHITECTURE.md](./ARCHITECTURE.md) describes the runtime, state, request,
terminal, and extension points.

## Changes and branches

1. Start from an up-to-date `main` and create a focused branch.
2. For behavior or workflow changes, create an OpenSpec change under
   `openspec/changes/<name>/` before implementation.
3. Keep implementation, tests, documentation, and the OpenSpec task list in
   sync as work progresses.
4. Open a pull request and address required CI and review findings.
5. Squash-merge with a Conventional Commit title. A ruleset on `main`
   enforces this flow: direct pushes are rejected, and merging requires
   the CI `validate` check to pass.
6. Sync changed capability specs and archive completed OpenSpec artifacts as
   part of the change before its final merge.

OpenSpec's normal lifecycle is:

```bash
bun run openspec new change <name>
bun run openspec status --change <name>
bun run openspec validate <name> --strict
```

Use `bun run openspec`, which runs the version `package.json` pins, rather than
a globally installed `openspec`, which may be older.

The proposal, design, delta specs, and tasks describe intent and acceptance
criteria. Current behavior belongs in `openspec/specs/`; completed planning
artifacts belong in `openspec/changes/archive/`.

Keep each requirement body at or below 500 characters, with detailed cases
in scenarios using `WHEN`/`GIVEN` and `THEN` steps. Move examples and edge
cases into scenarios, or split independent behaviors into separate requirements
without losing their acceptance criteria. OpenSpec 1.14.1 and later report
overlong main-spec and ADDED requirement bodies as warnings, and OpenSpec 2
also reports MODIFIED ones; both fail the repository's strict validation.
Headings and scenario text do not count toward the body limit.

Preserve each clause's scope and strength when moving it: an unconditional
rule must not acquire a narrower scenario trigger, and examples or rationale
must not become new obligations. Express scenario acceptance in concrete
`WHEN`/`THEN` steps rather than leaving prose before or after the steps.
`tests/openspec-discipline.test.ts` checks for newly stranded
scenario prose; semantic preservation still needs a clause-by-clause review.

The generated OpenSpec skills are committed in `.agents/skills/`, and
`.claude/skills/` links to them. When adopting a CLI release, run
`bun run openspec:skills` and commit the result. The script fixes the workflow
selection, so machine-local settings cannot change it, and CI fails when the
committed skills differ from what the pinned version generates.

## Avoiding merge conflicts

Several branches are usually open at once, and the same few files collect
most of the conflicts: large modules that many features grow
(`src/chat/ui.ts`, `src/styles.css`, `src/hub/pages.ts`,
`src/index.html`), shared registries (the e2e harness and
fixtures, union types, validator key lists), and shared documents
(`CLAUDE.md`, `ARCHITECTURE.md`, `GLOSSARY.md`, `api/CHANGELOG.md`). These
rules decide where a change lands and how long its branch lives. When a
needed change cannot follow one, make the change anyway and say why in the
pull request.

Shape the change:

- **Give new behavior its own module.** Put a new feature's code,
  stylesheet, test file, and test fixtures in new files beside the code they
  extend, and register them in the shared file with one line. Before
  changing a concept inside a large module, extract that concept into its own
  module as a separate commit or pull request.
- **Write shared lists one entry per line, in sorted order, with trailing
  commas**: imports, union members, validator key lists, fixture options,
  glossary terms. Two branches then add different lines instead of rewriting
  the same one. Leave the wrapping of paragraphs and lists you are not
  changing as it is.
- **Describe a module next to its code**, in its header comment. Folder
  detail belongs in `src/<folder>/README.md`, one bullet per new module, sorted by
  module name (older modules may be missing); architecture detail belongs in `docs/architecture/`.
  `CLAUDE.md` and `ARCHITECTURE.md` stay indexes.
- **Regenerate generated files instead of merging them.** For `bun.lock`,
  take `main`'s copy and run `bun install`. Refresh `tests/unit-timings.json`
  in its own pull request. Add an API change's changelog entry as its own
  file in `api/changelog.d/`, and bump an API revision after the branch's last
  sync with `main`.

Manage the branch:

- **Keep branches short.** Merge `main` into your branch every day or two
  while it is open, and aim to merge within about a week. Split work that
  grows past about 3,000 changed lines into reviewable steps, unless it is a
  mechanical move.
- **Stack at most one level.** Build on `main` or on a single unmerged
  branch, and merge that base before stacking further.
- **Land mechanical moves first and alone.** Announce a file split, move, or
  rename in its issue or pull request and merge it promptly; branches that
  touch the same files then sync with `main`.
- **Sync deliberately.** Rebase only a branch you have not pushed; merge
  `main` into any pushed one. `git config rerere.enabled true` replays
  conflict resolutions you have already made. After every sync, run
  `bun run test:ci` before pushing, because two changes can merge cleanly and
  still break each other.

## Pull requests and commits

Pull requests are squash-merged, so the PR title becomes the commit seen by
Release Please. Titles must follow Conventional Commits:

```text
<type>[optional scope][!]: <description>
```

Examples:

```text
feat(terminal): add searchable session history
fix(review): wrap long base refs in the burden meter
perf(diff): avoid repeated base resolution
chore(deps): refresh the lockfile
ci: pin the release action digest
```

Release behavior:

| Type | Public changelog | Version effect |
| --- | --- | --- |
| `feat` | Features | Minor |
| `fix` | Bug Fixes | Patch |
| `perf` | Performance | Patch |
| Any type with `!` or `BREAKING CHANGE:` | Breaking change | Major |
| `chore`, `ci`, `test`, `build`, `refactor`, `docs` | Hidden by default | None by itself |

Use a user-facing type only when users of the latest stable release need the
change. Public notes describe the stable-to-stable user-visible delta; Git
history can retain the intermediate work that produced it. Routine dependency
updates, including runtime dependency updates, are `chore(deps)`. Only an
update that remediates a known vulnerability is `fix(deps)`, and its summary
should state the security reason rather than only the version bump.

When a separate PR fixes functionality introduced after the latest stable tag,
keep the truthful `fix(...)` PR title and squash commit in Git, but add a
Release Please override to the PR body before merging so the correction does
not appear as a bug stable users experienced:

```text
BEGIN_COMMIT_OVERRIDE
chore(scope): stabilize the unreleased feature before release
END_COMMIT_OVERRIDE
```

This override workflow depends on squash merging. A fix for behavior that does
exist in the latest stable release remains a normal visible `fix(...)` with no
override.

## Validation

To look at the app as it is on an iPhone Duo without the phone, run
`bun tests/e2e/duo-device.ts > /tmp/duo.js` and load that file as an init
script in a Chromium browser sized to one of the displays in
`tests/e2e/foldable-helpers.ts` (`DUO`). It draws the glass's corners, the
status area and the cover's camera. It is not iOS: check the keyboard, touch and
Safari itself on a device or in the Xcode simulator.

Changes that add or change functionality must include tests. Verify
user-facing behavior with a Playwright e2e test in `tests/e2e/` that drives it
with real clicks and keys, at desktop and touch sizes where both apply. Keep
unit tests, in the colocated `*.test.ts` files, for pure rules: parsers,
classification, contracts and Git readers. A test waits for the event it
asserts on, never for a fixed delay.

Run the checks relevant to your change. Before requesting final review, the
same core checks as CI should pass:

```bash
bun run typecheck
bun run audit
bun run test:ci
bun run check:licenses
bun run build
bun run smoke
bun run test:e2e
bun run openspec validate --all --strict
bun run openspec:skills --check
```

### Agent SDK coverage

The [Agent SDK coverage dashboard](https://github.com/tjakobsson/uatu/issues/480)
records, for every message type, content-block or part type, and tool the
installed agent SDKs declare (for Antigravity, the Agent Client Protocol's
session updates, methods and tool kinds), what uatu does with it: dedicated, generic,
ignored, unhandled, or behavior-missing. It is not committed. The `Agent SDK
coverage` workflow (`.github/workflows/agent-coverage.yml`) regenerates it after
every push to `main`, and when a merge adds or removes SDK vocabulary it posts a
comment on the issue naming what changed. An agent SDK bump
(`@anthropic-ai/claude-agent-sdk`, `@anthropic-ai/sdk`, `@opencode-ai/sdk`,
`@opencode/client`, `@agentclientprotocol/sdk`) has nothing to regenerate.

To preview what your branch would publish:

```bash
bun run coverage:agents                       # the dashboard body, on stdout
gh issue view 480 --json body --jq .body > /tmp/published.md
bun run coverage:agents --previous /tmp/published.md > /dev/null
                                              # the comment it would post, on stderr
```

`bun test` fails a bump only when uatu itself has to change, never because a
version moved or coverage is incomplete. Only two things are written by hand,
in `src/chat/claude/sdk-coverage.ts`, `src/chat/opencode/sdk-coverage.ts` and
`src/chat/antigravity/sdk-coverage.ts`:
why an ignored type is dropped (every one needs a reason; a key ending in `*`
covers a family), and which entries render without working (and what fixes
them, by name). The generator, and with it `bun test`, rejects an annotation
naming anything the installed SDK does not declare, and an ignored type nobody
has explained — state why, or stop ignoring it so it reports as unhandled.

### Antigravity prices

Antigravity reports tokens but no price, so Chat prices its turns from a
table built into the binary, `src/chat/antigravity/prices.ts`. It is
generated, never edited by hand, and records its source and snapshot date.
To refresh it:

```bash
bun run scripts/update-antigravity-prices.ts                # fetches models.dev
bun run scripts/update-antigravity-prices.ts --input api.json  # a saved copy
```

The first form makes a network request, so it is a deliberate step, never part
of a build or test. A run that cannot find a model's entry fails and names it;
correct `MODELS_DEV_SOURCES` in the script rather than editing the table.

The full Playwright suite takes longer than unit tests. Focused Playwright
files are appropriate while iterating, but CI remains the final full-suite
gate. Playwright is development-only and is not included in the compiled uatu
binary.

## Releases

Do not manually bump `package.json`, edit generated future changelog sections,
or push version tags. Release Please keeps a release PR current from the
Conventional Commits on `main`. Maintainers merge that PR when ready; see
[docs/RELEASING.md](./docs/RELEASING.md) for publication and recovery steps.
