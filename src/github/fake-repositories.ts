// MOCKED GITHUB DATA, continued. The repositories the in-memory fake
// (src/github/fake.ts) answers for: octo-org/uatu (./fake-data.ts, the
// default for any checkout whose remote names none of these) plus two more
// fictional ones, octo-org/atlas and octo-org/handbook, so a demo Hub can
// show pull requests across several repositories. Every login, branch,
// commit id and file body is invented; nothing is read from or sent to
// GitHub.

import type { GithubRepositoryRef, MergeMethod } from "../shared/github-contract";
import { FAKE_CURRENT_PULL_REQUEST, FAKE_REPOSITORY, FAKE_REPOSITORY_SETTINGS, seedPullRequests, type SeedPullRequest } from "./fake-data";

export type FakeRepositorySeed = {
  repository: GithubRepositoryRef;
  settings: { allowed: MergeMethod[]; deleteBranchOnMerge: boolean; requiredApprovals: number };
  // The pull request reported when the checkout's branch names none:
  // octo-org/uatu always has one (#642), the others none.
  fallbackPullRequest: number | null;
  pullRequests: () => SeedPullRequest[];
};

const ATLAS_MAIN = "3a7c1e9b5d2f4a6c8e0b1d3f5a7c9e1b3d5f7a9c";
const HANDBOOK_MAIN = "5e1a9c3b7d0f2e4a6c8b0d2f4e6a8c0b2d4f6e8a";

// --- octo-org/atlas: a small map tile library -------------------------

const ATLAS_README = `# atlas

A small library that cuts map data into vector tiles and serves them.

- \`src/tiles/\` builds and caches tiles
- \`src/projection.ts\` converts between coordinates and tiles
- \`docs/\` explains the tile scheme
`;

const ATLAS_CACHE_OLD = `// Tile cache: tiles live in memory for the life of the process.
export class TileCache {
  private readonly tiles = new Map<string, Uint8Array>();

  get(key: string): Uint8Array | undefined {
    return this.tiles.get(key);
  }

  set(key: string, tile: Uint8Array): void {
    this.tiles.set(key, tile);
  }
}
`;

const ATLAS_CACHE_NEW = `// Tile cache: tiles live in memory and on disk, so a restart keeps them.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export class TileCache {
  private readonly tiles = new Map<string, Uint8Array>();

  constructor(private readonly directory: string) {
    mkdirSync(directory, { recursive: true });
  }

  get(key: string): Uint8Array | undefined {
    const cached = this.tiles.get(key);
    if (cached) return cached;
    const file = this.fileFor(key);
    if (!existsSync(file)) return undefined;
    const tile = new Uint8Array(readFileSync(file));
    this.tiles.set(key, tile);
    return tile;
  }

  set(key: string, tile: Uint8Array): void {
    this.tiles.set(key, tile);
    writeFileSync(this.fileFor(key), tile);
  }

  private fileFor(key: string): string {
    return path.join(this.directory, \`\${key.replaceAll("/", "-")}.pbf\`);
  }
}
`;

const ATLAS_CACHE_DOC_OLD = `# Caching

atlas keeps every tile it builds in memory.
`;

const ATLAS_CACHE_DOC_NEW = `# Caching

atlas keeps every tile it builds in memory and writes it to the cache
directory, so a restart serves tiles without rebuilding them.

## Where tiles go

| Setting | Default |
| --- | --- |
| \`cacheDir\` | \`.atlas/tiles\` |
| file name | \`<z>-<x>-<y>.pbf\` |

Delete the directory to rebuild every tile.
`;

const ATLAS_PROJECTION_OLD = `// Web Mercator: longitude/latitude to tile coordinates.
export function tileFor(lon: number, lat: number, zoom: number): { x: number; y: number } {
  const n = 2 ** zoom;
  const rad = (lat * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return { x, y };
}
`;

const ATLAS_PROJECTION_NEW = `// Web Mercator: longitude/latitude to tile coordinates.
// Mercator is undefined at the poles; clamp to the tile grid's edge.
const MAX_LATITUDE = 85.05112878;

export function tileFor(lon: number, lat: number, zoom: number): { x: number; y: number } {
  const n = 2 ** zoom;
  const clamped = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat));
  const rad = (clamped * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return { x: Math.min(x, n - 1), y: Math.min(Math.max(y, 0), n - 1) };
}
`;

const ATLAS_PROJECTION_TEST_NEW = `import { expect, test } from "bun:test";

import { tileFor } from "./projection";

test("the north pole lands on the top row", () => {
  expect(tileFor(0, 90, 3)).toEqual({ x: 4, y: 0 });
});
`;

const ATLAS_STYLES_OLD = `// Loads a style sheet and every sprite it names, in one function.
export async function loadStyle(url: string): Promise<Style> {
  const style = (await (await fetch(url)).json()) as Style;
  style.sprites = await Promise.all(style.spriteUrls.map(async sprite => (await fetch(sprite)).arrayBuffer()));
  return style;
}
`;

const ATLAS_STYLES_NEW = `// Loads a style sheet; sprites load separately and only when drawn.
export async function loadStyle(url: string): Promise<Style> {
  return (await (await fetch(url)).json()) as Style;
}

export async function loadSprites(style: Style): Promise<ArrayBuffer[]> {
  return Promise.all(style.spriteUrls.map(async sprite => (await fetch(sprite)).arrayBuffer()));
}
`;

const ATLAS_PROJECTIONS_DOC = `# Projections

atlas draws tiles in Web Mercator (EPSG:3857).

## From a coordinate to a tile

\`\`\`mermaid
flowchart LR
  coord[lon, lat] --> clamp[clamp latitude]
  clamp --> mercator[Web Mercator]
  mercator --> tile[z/x/y tile]
\`\`\`

Other projections are out of scope for now.
`;

const ATLAS_SERVE_OLD = `export function parseArgs(argv: string[]): { port: number } {
  return { port: Number(argv[0] ?? 8080) };
}
`;

const ATLAS_SERVE_NEW = `export function parseArgs(argv: string[]): { port: number; watch: boolean } {
  const watch = argv.includes("--watch");
  const rest = argv.filter(arg => arg !== "--watch");
  return { port: Number(rest[0] ?? 8080), watch };
}
`;

const ATLAS_TREE = {
  "README.md": ATLAS_README,
  "docs/caching.md": ATLAS_CACHE_DOC_OLD,
  "src/projection.ts": ATLAS_PROJECTION_OLD,
};

function atlasPullRequests(): SeedPullRequest[] {
  const common = { baseRefName: "main", baseRefOid: ATLAS_MAIN, headTree: ATLAS_TREE, comments: [] };
  return [
    {
      ...common,
      number: 214,
      title: "feat(tiles): cache vector tiles on disk",
      author: "octo-author",
      headRefName: "feat/tile-cache",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: false,
      headRefOid: "4b8d2f6a0c1e3b5d7f9a1c3e5b7d9f1a3c5e7b9d",
      commits: 3,
      createdHoursAgo: 28,
      updatedHoursAgo: 2,
      body: "Tiles survive a restart: the cache writes each tile to `cacheDir` and reads it back on a miss.\n\n- [x] unit tests\n- [ ] measure a cold start",
      files: [
        { path: "src/tiles/cache.ts", old: ATLAS_CACHE_OLD, new: ATLAS_CACHE_NEW },
        { path: "docs/caching.md", old: ATLAS_CACHE_DOC_OLD, new: ATLAS_CACHE_DOC_NEW },
      ],
      checks: [
        { name: "test", state: "SUCCESS", detail: "48s" },
        { name: "lint", state: "SUCCESS", detail: "12s" },
      ],
      requestedReviewers: ["octo-reviewer", "octo-maintainer"],
      reviewerStates: { "octo-reviewer": "REQUESTED", "octo-maintainer": "REQUESTED" },
      reviews: [],
      threads: [
        {
          id: "thread-214-filename",
          path: "src/tiles/cache.ts",
          line: 28,
          comments: [{ author: "octo-maintainer", body: "Could two keys map to the same file name once `/` becomes `-`?", hoursAgo: 2 }],
        },
      ],
      comments: [{ author: "octo-author", body: "Cold start on the demo data went from 41 s to 3 s.", hoursAgo: 2 }],
    },
    {
      ...common,
      number: 211,
      title: "fix(projection): clamp latitude at the poles",
      author: "octo-contrib",
      headRefName: "fix-poles",
      headOwner: "octo-contrib",
      isCrossRepository: true,
      isDraft: false,
      headRefOid: "6d0f4b8c2e3a5d7f9b1c3e5a7d9f1b3c5e7a9d1f",
      commits: 1,
      createdHoursAgo: 50,
      updatedHoursAgo: 6,
      body: "`tileFor(0, 90, z)` returned `NaN` for y. Latitude is now clamped to Web Mercator's limit.",
      files: [
        { path: "src/projection.ts", old: ATLAS_PROJECTION_OLD, new: ATLAS_PROJECTION_NEW },
        { path: "src/projection.test.ts", old: "", new: ATLAS_PROJECTION_TEST_NEW },
      ],
      checks: [{ name: "test", state: "SUCCESS", detail: "51s" }, { name: "lint", state: "SUCCESS", detail: "11s" }],
      requestedReviewers: [],
      reviewerStates: { "octo-maintainer": "APPROVED" },
      reviews: [
        { id: "review-211-maintainer", author: "octo-maintainer", state: "APPROVED", body: "Thanks, clear fix.", hoursAgo: 6, threadIds: [] },
      ],
      threads: [],
    },
    {
      ...common,
      number: 208,
      title: "refactor(styles): load sprites only when drawn",
      author: "octo-intern",
      headRefName: "refactor/lazy-sprites",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: false,
      headRefOid: "8f2b6d0e4a5c7f9b1d3e5a7c9f1b3d5e7a9c1f3b",
      commits: 2,
      createdHoursAgo: 80,
      updatedHoursAgo: 20,
      body: "Splits `loadStyle` so sprites load on first draw.",
      files: [{ path: "src/styles.ts", old: ATLAS_STYLES_OLD, new: ATLAS_STYLES_NEW }],
      checks: [{ name: "test", state: "FAILURE", detail: "2 failed" }, { name: "lint", state: "SUCCESS", detail: "12s" }],
      requestedReviewers: [],
      reviewerStates: { "octo-reviewer": "CHANGES_REQUESTED" },
      reviews: [
        {
          id: "review-208-reviewer",
          author: "octo-reviewer",
          state: "CHANGES_REQUESTED",
          body: "Callers of `loadStyle` still read `style.sprites`; they break.",
          hoursAgo: 20,
          threadIds: ["thread-208-callers"],
        },
      ],
      threads: [
        {
          id: "thread-208-callers",
          path: "src/styles.ts",
          line: 3,
          comments: [{ author: "octo-reviewer", body: "`render.ts` reads `style.sprites` right after this.", hoursAgo: 20 }],
        },
      ],
    },
    {
      ...common,
      number: 205,
      title: "docs: add a projections guide",
      author: "octo-maintainer",
      headRefName: "docs/projections",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: true,
      headRefOid: "a1c3e5b7d9f1a3c5e7b9d1f3a5c7e9b1d3f5a7c9",
      commits: 1,
      createdHoursAgo: 100,
      updatedHoursAgo: 70,
      body: "Draft: what atlas assumes about projections.",
      files: [{ path: "docs/projections.md", old: "", new: ATLAS_PROJECTIONS_DOC }],
      checks: [],
      requestedReviewers: [],
      reviewerStates: {},
      reviews: [],
      threads: [],
    },
    {
      ...common,
      number: 199,
      state: "MERGED",
      title: "feat(cli): add atlas serve --watch",
      author: "octo-author",
      headRefName: "feat/serve-watch",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: false,
      headRefOid: "c3e5a7b9d1f3c5e7a9b1d3f5c7e9a1b3d5f7c9e1",
      commits: 2,
      createdHoursAgo: 240,
      updatedHoursAgo: 200,
      body: "Rebuilds tiles when the source data changes.",
      files: [{ path: "src/cli/serve.ts", old: ATLAS_SERVE_OLD, new: ATLAS_SERVE_NEW }],
      checks: [{ name: "test", state: "SUCCESS", detail: "47s" }],
      requestedReviewers: [],
      reviewerStates: { "octo-maintainer": "APPROVED" },
      reviews: [],
      threads: [],
    },
  ];
}

// --- octo-org/handbook: a team handbook --------------------------------

const HANDBOOK_README = `# Handbook

How the team works. Start with [your first week](onboarding/first-week.md).
`;

const FIRST_WEEK_OLD = `# Your first week

1. Get a laptop.
2. Read the wiki.
3. Ask someone for access.
`;

const FIRST_WEEK_NEW = `# Your first week

## Day one

- [ ] Pick up your laptop from IT.
- [ ] Sign in to chat and say hello in **#general**.
- [ ] Your buddy walks you through [the handbook](../README.md).

## By Friday

- [ ] Ship one small change, however small.
- [ ] Join an on-call shadow shift (see [on-call](../oncall.md)).
`;

const ONCALL_OLD = `# On-call

The on-call engineer answers pages during their week.
`;

const ONCALL_NEW = `# On-call

The on-call engineer answers pages during their week.

## Escalation

\`\`\`mermaid
flowchart TD
  page[Page arrives] --> ack{Acknowledged in 15 min?}
  ack -- yes --> fix[On-call handles it]
  ack -- no --> second[Secondary is paged]
  second --> lead[Team lead after 30 min]
\`\`\`

See [the incident template](https://handbook.example.invalid/incident).
`;

const TRAVEL_OLD = `# Travel

Book travel through the travel portal. Recieve approval from your lead
before you book, and keep every reciept.
`;

const TRAVEL_NEW = `# Travel

Book travel through the travel portal. Receive approval from your lead
before you book, and keep every receipt.
`;

const SECURITY_NEW = `= Passwords
:toc:

Use the team password manager for every shared secret.

== Rules

* Never paste a secret into chat.
* Turn on two-factor sign-in everywhere it is offered.

NOTE: Lost a device? Tell security first, then reset.
`;

const WIKI_OLD = `# Links

- Old wiki: https://wiki.example.invalid/
`;

const WIKI_NEW = `# Links

- Handbook: this repository
`;

const HANDBOOK_TREE = {
  "README.md": HANDBOOK_README,
  "oncall.md": ONCALL_OLD,
  "policies/travel.md": TRAVEL_OLD,
};

function handbookPullRequests(): SeedPullRequest[] {
  const common = { baseRefName: "main", baseRefOid: HANDBOOK_MAIN, headTree: HANDBOOK_TREE, comments: [] };
  return [
    {
      ...common,
      number: 58,
      title: "docs(onboarding): rewrite the first-week checklist",
      author: "octo-maintainer",
      headRefName: "docs/first-week",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: false,
      headRefOid: "7b1d5f9a3c4e6b8d0f2a4c6e8b0d2f4a6c8e0b2d",
      commits: 2,
      createdHoursAgo: 30,
      updatedHoursAgo: 1,
      body: "The checklist was three lines. It now says what to do on day one and by Friday.",
      files: [{ path: "onboarding/first-week.md", old: FIRST_WEEK_OLD, new: FIRST_WEEK_NEW }],
      checks: [{ name: "markdown-lint", state: "SUCCESS", detail: "9s" }, { name: "link-check", state: "SUCCESS", detail: "31s" }],
      requestedReviewers: [],
      reviewerStates: { "octo-reviewer": "APPROVED" },
      reviews: [
        {
          id: "review-58-reviewer",
          author: "octo-reviewer",
          state: "APPROVED",
          body: "Much better. One wording nit.",
          hoursAgo: 1,
          threadIds: ["thread-58-buddy"],
        },
      ],
      threads: [
        {
          id: "thread-58-buddy",
          path: "onboarding/first-week.md",
          line: 7,
          comments: [
            { author: "octo-reviewer", body: "Who assigns the buddy? Worth a link.", hoursAgo: 1 },
            { author: "octo-maintainer", body: "Their lead does; I'll add it in a follow-up.", hoursAgo: 1 },
          ],
        },
      ],
    },
    {
      ...common,
      number: 57,
      title: "docs(oncall): add an escalation flowchart",
      author: "octo-author",
      headRefName: "docs/escalation",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: false,
      headRefOid: "9d3f7b1c5e6a8d0f2b4c6e8a0d2f4b6c8e0a2d4f",
      commits: 1,
      createdHoursAgo: 40,
      updatedHoursAgo: 5,
      body: "Draws the escalation path as a flowchart.",
      files: [{ path: "oncall.md", old: ONCALL_OLD, new: ONCALL_NEW }],
      checks: [{ name: "markdown-lint", state: "SUCCESS", detail: "8s" }, { name: "link-check", state: "FAILURE", detail: "1 broken link" }],
      requestedReviewers: ["octo-reviewer"],
      reviewerStates: { "octo-reviewer": "REQUESTED" },
      reviews: [],
      threads: [],
    },
    {
      ...common,
      number: 55,
      title: "docs: fix typos in the travel policy",
      author: "octo-fan",
      headRefName: "patch-1",
      headOwner: "octo-fan",
      isCrossRepository: true,
      isDraft: false,
      headRefOid: "b5f9d3e7a8c0f2b4d6e8a0c2f4b6d8e0a2c4f6b8",
      commits: 1,
      createdHoursAgo: 70,
      updatedHoursAgo: 30,
      body: "Two spelling fixes.",
      files: [{ path: "policies/travel.md", old: TRAVEL_OLD, new: TRAVEL_NEW }],
      checks: [{ name: "markdown-lint", state: "SUCCESS", detail: "8s" }],
      requestedReviewers: ["octo-reviewer"],
      reviewerStates: { "octo-reviewer": "REQUESTED" },
      reviews: [],
      threads: [],
    },
    {
      ...common,
      number: 53,
      title: "docs(security): password guidance",
      author: "octo-intern",
      headRefName: "docs/passwords",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: true,
      headRefOid: "d7b1f5a9c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0",
      commits: 1,
      createdHoursAgo: 120,
      updatedHoursAgo: 90,
      body: "Draft, AsciiDoc on purpose: it will move to the security site.",
      files: [{ path: "policies/passwords.adoc", old: "", new: SECURITY_NEW }],
      checks: [],
      requestedReviewers: [],
      reviewerStates: {},
      reviews: [],
      threads: [],
    },
    {
      ...common,
      number: 50,
      state: "CLOSED",
      title: "docs: retire the old wiki links",
      author: "octo-author",
      headRefName: "docs/no-wiki",
      headOwner: "octo-org",
      isCrossRepository: false,
      isDraft: false,
      headRefOid: "f9d3b7c1e2a4d6f8b0c2e4a6d8f0b2c4e6a8d0f2",
      commits: 1,
      createdHoursAgo: 300,
      updatedHoursAgo: 280,
      body: "Superseded by the handbook move.",
      files: [{ path: "links.md", old: WIKI_OLD, new: WIKI_NEW }],
      checks: [],
      requestedReviewers: [],
      reviewerStates: {},
      reviews: [],
      threads: [],
    },
  ];
}

export const FAKE_REPOSITORIES: readonly FakeRepositorySeed[] = [
  { repository: FAKE_REPOSITORY, settings: FAKE_REPOSITORY_SETTINGS, fallbackPullRequest: FAKE_CURRENT_PULL_REQUEST, pullRequests: seedPullRequests },
  {
    repository: { host: "github.com", owner: "octo-org", name: "atlas" },
    settings: { allowed: ["MERGE", "SQUASH"], deleteBranchOnMerge: false, requiredApprovals: 1 },
    fallbackPullRequest: null,
    pullRequests: atlasPullRequests,
  },
  {
    repository: { host: "github.com", owner: "octo-org", name: "handbook" },
    settings: { allowed: ["SQUASH"], deleteBranchOnMerge: true, requiredApprovals: 1 },
    fallbackPullRequest: null,
    pullRequests: handbookPullRequests,
  },
];

// The seeded repository a remote names (owner and name, any case), or null.
export function fakeRepositoryFor(ref: GithubRepositoryRef | null): FakeRepositorySeed | null {
  if (!ref) return null;
  const key = `${ref.owner}/${ref.name}`.toLowerCase();
  return FAKE_REPOSITORIES.find(seed => `${seed.repository.owner}/${seed.repository.name}`.toLowerCase() === key) ?? null;
}
