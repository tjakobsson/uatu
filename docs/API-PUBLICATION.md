# API contract publication

The public documentation root is <https://tjakobsson.github.io/uatu/>. The machine-readable contract is served directly under `/api/`:

- `contract.json`, `contract.schema.json`, `openapi.yaml`, `streaming.yaml`, `operations.yaml`, `exclusions.yaml`, `agent.md`, `CHANGELOG.md`, and `SHA256SUMS.json`

Consumers should read `contract.json` first — it reports the API revision pair, stability, and the `sourceCommit` it was built from — then follow migration guidance in the API changelog. `llms.txt` at the site root links every artifact.

The published `CHANGELOG.md` is assembled at build time: every unreleased fragment in `api/changelog.d/`, headed `Unreleased`, followed by the released entries in `api/CHANGELOG.md`. `scripts/api-contract/changelog.ts` is the one reader; the site assembly and the CI contract checks all use it. A change to the public contract adds its own fragment and leaves `api/CHANGELOG.md` alone; release prep folds the fragments in (see `docs/RELEASING.md`).

The contract covers the Hub API, including the personal-state operations the Hub serves itself under `/s/{workspaceId}/`. `exclusions.yaml` lists every internal route family, including the workspace API the Hub proxies under that prefix, so the route coverage check can tell a deliberate omission from a forgotten one.

## How it publishes

`.github/workflows/pages.yml` runs on every push to `main` (and on `workflow_dispatch`). It validates the contract, builds the site with Astro, checks the built output's content and links, and deploys `site/dist` to GitHub Pages. There is exactly one publication path and one contract: the site is the complete build output of one commit, so no deployment depends on state left behind by an earlier one.

Releases do not publish contract channels. `release.yml` is unaffected by this workflow.

## Repository settings

Configure **Settings > Pages > Build and deployment > Source** to **GitHub Actions**. This is the only prerequisite; it also creates the `github-pages` environment the deploy job targets. Until it is set, the workflow fails at the `Configure Pages` step.

Do not grant repository-wide workflow write permissions: the workflow declares empty top-level permissions and grants `pages: write` and `id-token: write` to the deploy job alone. `scripts/api-contract/workflows.test.ts` enforces that, along with the rule that no workflow may check out a ref derived from event payload data.

## Recovery

Redeploy by dispatching the `Pages` workflow on `main`. The deploy job is guarded to `refs/heads/main` and skips on any other ref, so an unmerged branch cannot be published: `contract-fast` and `contract-integration` gate at the merge layer, and a branch that never merged has never had to pass them.

Because every deployment rebuilds the whole site from source, there is no publication history to repair and no rollback state to restore. To roll back, revert on `main` — the next deployment reflects it.
