# src/shared/

Cross-cutting helpers.

## Modules

- `chat-limits.ts` — Prompt byte limit shared by the prompt route and review panel.
- `corner-allowance.ts` — the top allowance under a rounded corner no inset covers, self-contained so the Hub's pages embed its source.
- `document-updates.ts` — versioned snapshots/patches and the keyed reducer used by Hub and browser.
- `git-fetch-failure.ts` — what a failed `git fetch` said, for Hub and child.
- `github-contract.ts` — the pull request wire types shared by child and browser.
- `html.ts` — html escape.
- `hub-return.ts` — the Back location's storage key and record, `createHubReturnRules` (its URL, label and credential rules) and `writeWhileShown` (when to write it, shared by the session page and the stopped-session page).
- `license-check.ts` — license check.
- `link-click.ts` — whether a link click carries a modifier, shared by inline zoom and the preview's anchors.
- `page-scroller.ts` — which element scrolls the page: the body in an installed app in touch mode, the document's scroller anywhere else.
- `provider-cli-version.ts` — CLI version floors shared by the Hub and session.
- `pull-request-fetch-timeouts.ts` — Git and browser deadlines for an explicit pull request fetch.
- `render-viewport.ts` — Viewport choices and bounds for `render_open`.
- `render-wrapper-url.ts` — Wrapper URL rules for the token route, bridge and performer.
- `review-comments.ts` — Comment shape and limits shared by the Hub and review panel.
- `revision-url.ts` — adds and removes the revision in a watched file's URL, for the preview's images, SVG loader and media-zoom identity.
- `srcset.ts` — a srcset's candidates by the HTML parsing rules, shared by the preview's pick and `render/`'s sanitizer.
- `tree-order.ts` — the Files pane's path order, shared by the pull request scope and Files changed.
- `types.ts` — types.
- `version.ts` — build version.
- `while-inert.ts` — runs a step with an element inert, then restores its original state.
- `worktree-branches.ts` — the branch/destination rules shared by client and Hub.
- `worktree-contract.ts` — the worktree wire DTOs/errors shared by client and Hub.
- `zoom-free-text.ts` — the text size that keeps a touch text control from zooming on focus, and the page's resting scale on the root, which the device insets are divided by; `inset-discipline.test.ts` keeps `env()` insets to the two `--device-safe-*` definitions.
