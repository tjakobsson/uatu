// The API changelog has two parts: released entries in `api/CHANGELOG.md`,
// and one fragment file per unreleased change in `api/changelog.d/`. Parallel
// branches each add their own fragment, so they never edit the same lines.
// Every consumer reads the assembled view through `readApiChangelog`, and
// release prep folds the fragments into `CHANGELOG.md` with
// `bun run scripts/api-contract/changelog.ts release vX.Y.Z`.
//
// A fragment starts with `## Hub <n> / Workspace <n>`, optionally followed by
// ` (<title>)`, then the usual body: a `Compatibility:` line, `### Changes`
// and `### Migration`. The tooling adds the ` - Unreleased` or ` - vX.Y.Z`
// label, so a fragment never carries one.
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export type ChangelogFragment = {
  /** File name without `.md`; the tie-break within one revision pair. */
  slug: string;
  hub: number;
  workspace: number;
  title: string | null;
  body: string;
};

export type ChangelogEntry = { hub: number; workspace: number; text: string };

const FRAGMENT_HEADING = /^## Hub (\d+) \/ Workspace (\d+)(?: \((.+)\))?$/;
const ENTRY_HEADING = /^## Hub (\d+) \/ Workspace (\d+)\b/;
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

export function fragmentsDirectory(changelogPath: string): string {
  return path.join(path.dirname(changelogPath), "changelog.d");
}

export function parseFragment(slug: string, text: string): ChangelogFragment {
  const fail = (problem: string): never => {
    throw new Error(`changelog.d/${slug}.md: ${problem}`);
  };
  const [first = "", ...rest] = text.trim().split("\n");
  const heading = FRAGMENT_HEADING.exec(first.trim());
  if (!heading) fail("must start with `## Hub <n> / Workspace <n>`, optionally followed by ` (<title>)`, and no release label");
  const body = rest.join("\n").trim();
  if (/^## /m.test(body)) fail("must hold exactly one level-two heading");
  if (!/^Compatibility: (initial|additive|breaking)/m.test(body)) fail("needs a `Compatibility: initial|additive|breaking` line");
  if (!/^### Changes\n\n\S/m.test(body)) fail("needs a non-empty `### Changes` section");
  if (!/^### Migration\n\n\S/m.test(body)) fail("needs a non-empty `### Migration` section (write `None.` when there is none)");
  return { slug, hub: Number(heading![1]), workspace: Number(heading![2]), title: heading![3] ?? null, body };
}

// Newest first, like the released entries: by revision pair, highest first,
// so a fragment sits where its pair belongs whatever order branches merged
// in. Entries sharing a pair are independent, so their file names break the
// tie; that keeps the view identical on every checkout.
export function compareFragments(a: ChangelogFragment, b: ChangelogFragment): number {
  return b.hub - a.hub || b.workspace - a.workspace || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
}

export async function readFragments(directory: string): Promise<ChangelogFragment[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const fragments = await Promise.all(names
    .filter(name => name.endsWith(".md"))
    .map(async name => parseFragment(name.slice(0, -3), await readFile(path.join(directory, name), "utf8"))));
  return fragments.sort(compareFragments);
}

export function renderFragment(fragment: ChangelogFragment, label: string): string {
  const title = fragment.title === null ? "" : ` (${fragment.title})`;
  return `## Hub ${fragment.hub} / Workspace ${fragment.workspace} - ${label}${title}\n\n${fragment.body}\n`;
}

/** Puts the fragments, labelled, above the released entries and below the intro. */
export function assembleChangelog(released: string, fragments: ChangelogFragment[], label = "Unreleased"): string {
  if (fragments.length === 0) return released;
  const firstEntry = released.search(/^## /m);
  const intro = firstEntry < 0 ? `${released.trimEnd()}\n\n` : released.slice(0, firstEntry);
  const entries = firstEntry < 0 ? "" : released.slice(firstEntry);
  const rendered = fragments.map(fragment => renderFragment(fragment, label)).join("\n");
  return entries === "" ? `${intro}${rendered}` : `${intro}${rendered}\n${entries}`;
}

/** The changelog every consumer sees: released entries plus unreleased fragments. */
export async function readApiChangelog(changelogPath = "api/CHANGELOG.md"): Promise<string> {
  const released = await readFile(changelogPath, "utf8");
  return assembleChangelog(released, await readFragments(fragmentsDirectory(changelogPath)));
}

/** Splits an assembled changelog into its `## Hub <n> / Workspace <n>` entries. */
export function changelogEntries(changelog: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  for (const section of changelog.split(/^(?=## )/m)) {
    const heading = ENTRY_HEADING.exec(section);
    if (heading) entries.push({ hub: Number(heading[1]), workspace: Number(heading[2]), text: section });
  }
  return entries;
}

/**
 * Release prep: writes the fragments into `CHANGELOG.md` under `tag` and
 * deletes them. Returns how many entries it released.
 */
export async function releaseApiChangelog(changelogPath: string, tag: string): Promise<number> {
  if (!RELEASE_TAG.test(tag)) throw new Error(`expected a release tag like v1.2.3, got ${JSON.stringify(tag)}`);
  const directory = fragmentsDirectory(changelogPath);
  const fragments = await readFragments(directory);
  if (fragments.length === 0) return 0;
  await writeFile(changelogPath, assembleChangelog(await readFile(changelogPath, "utf8"), fragments, tag));
  await Promise.all(fragments.map(fragment => rm(path.join(directory, `${fragment.slug}.md`))));
  return fragments.length;
}

if (import.meta.main) {
  const [command, tag, changelogPath = "api/CHANGELOG.md"] = process.argv.slice(2);
  if (command === "print") {
    process.stdout.write(await readApiChangelog(tag ?? changelogPath));
  } else if (command === "release" && tag) {
    const count = await releaseApiChangelog(changelogPath, tag);
    console.log(count === 0
      ? "No unreleased API changelog fragments; nothing to release."
      : `Released ${count} API changelog ${count === 1 ? "entry" : "entries"} as ${tag} in ${changelogPath}.`);
  } else {
    console.error("Usage: bun run scripts/api-contract/changelog.ts release vX.Y.Z [api/CHANGELOG.md]\n"
      + "       bun run scripts/api-contract/changelog.ts print [api/CHANGELOG.md]");
    process.exit(1);
  }
}
