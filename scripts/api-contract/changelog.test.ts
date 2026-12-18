import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  assembleChangelog,
  changelogEntries,
  parseFragment,
  readApiChangelog,
  readFragments,
  releaseApiChangelog,
} from "./changelog";
import { assertCompatibilityPolicy } from "./compatibility";

const INTRO = "# API changelog\n\nIntro.\n\n";
const RELEASED = `${INTRO}## Hub 1 / Workspace 2 - v0.1.0\n\nCompatibility: additive\n\n### Changes\n\n- Old.\n\n### Migration\n\nNone.\n`;
const body = (migration = "None.") => `Compatibility: additive\n\n### Changes\n\n- A change.\n\n### Migration\n\n${migration}\n`;

async function withApiDir(fragments: Record<string, string>, run: (changelogPath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "uatu-api-changelog-"));
  try {
    await writeFile(path.join(dir, "CHANGELOG.md"), RELEASED);
    if (Object.keys(fragments).length > 0) await mkdir(path.join(dir, "changelog.d"));
    for (const [name, text] of Object.entries(fragments)) await writeFile(path.join(dir, "changelog.d", name), text);
    await run(path.join(dir, "CHANGELOG.md"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("API changelog fragments", () => {
  test("a fragment declares its revision pair and an optional title", () => {
    expect(parseFragment("login", `## Hub 15 / Workspace 39 (agent login)\n\n${body()}`))
      .toEqual({ slug: "login", hub: 15, workspace: 39, title: "agent login", body: body().trim() });
    expect(parseFragment("plain", `## Hub 3 / Workspace 4\n\n${body()}`).title).toBeNull();
  });

  test("a fragment without its pair, a section, or with a release label is rejected", () => {
    expect(() => parseFragment("x", `## Hub 3 / Workspace 4 - Unreleased\n\n${body()}`)).toThrow("changelog.d/x.md");
    expect(() => parseFragment("x", body())).toThrow("must start with");
    expect(() => parseFragment("x", "## Hub 3 / Workspace 4\n\nCompatibility: additive\n\n### Changes\n\n- A.\n")).toThrow("### Migration");
    expect(() => parseFragment("x", `## Hub 3 / Workspace 4\n\n${body()}\n## Hub 3 / Workspace 5\n`)).toThrow("exactly one");
  });

  test("fragments order newest pair first, then by file name", async () => {
    await withApiDir({
      "b-second.md": `## Hub 2 / Workspace 5\n\n${body()}`,
      "a-first.md": `## Hub 2 / Workspace 5\n\n${body()}`,
      "older.md": `## Hub 2 / Workspace 3\n\n${body()}`,
      "hub-bump.md": `## Hub 3 / Workspace 3\n\n${body()}`,
      "notes.txt": "ignored",
    }, async changelogPath => {
      const fragments = await readFragments(path.join(path.dirname(changelogPath), "changelog.d"));
      expect(fragments.map(fragment => fragment.slug)).toEqual(["hub-bump", "a-first", "b-second", "older"]);
    });
  });

  test("the assembled view puts labelled fragments between the intro and the released entries", async () => {
    await withApiDir({ "meter.md": `## Hub 2 / Workspace 3 (meter)\n\n${body()}` }, async changelogPath => {
      const assembled = await readApiChangelog(changelogPath);
      expect(assembled.startsWith(`${INTRO}## Hub 2 / Workspace 3 - Unreleased (meter)\n\nCompatibility: additive`)).toBe(true);
      expect(assembled.endsWith(RELEASED.slice(INTRO.length))).toBe(true);
      expect(changelogEntries(assembled).map(entry => [entry.hub, entry.workspace])).toEqual([[2, 3], [1, 2]]);
    });
  });

  test("without fragments the view is the released file", async () => {
    await withApiDir({}, async changelogPath => {
      expect(await readApiChangelog(changelogPath)).toBe(RELEASED);
    });
    expect(assembleChangelog("# API changelog\n", [parseFragment("x", `## Hub 1 / Workspace 1\n\n${body()}`)]))
      .toBe(`# API changelog\n\n## Hub 1 / Workspace 1 - Unreleased\n\n${body()}`);
  });

  test("release stamps fragments with the tag, keeps the view's order, and removes them", async () => {
    await withApiDir({
      "a.md": `## Hub 2 / Workspace 3 (a)\n\n${body()}`,
      "b.md": `## Hub 2 / Workspace 4 (b)\n\n${body()}`,
    }, async changelogPath => {
      const before = await readApiChangelog(changelogPath);
      expect(await releaseApiChangelog(changelogPath, "v0.2.0")).toBe(2);
      const released = await readFile(changelogPath, "utf8");
      expect(released).toBe(before.replaceAll(" - Unreleased", " - v0.2.0"));
      expect(await readdir(path.join(path.dirname(changelogPath), "changelog.d"))).toEqual([]);
      expect(await readApiChangelog(changelogPath)).toBe(released);
      expect(await releaseApiChangelog(changelogPath, "v0.2.1")).toBe(0);
    });
    await expect(releaseApiChangelog("unused", "0.2.0")).rejects.toThrow("release tag");
  });

  test("the compatibility gate finds migration guidance in any fragment for the proposed pair", () => {
    const fragments = [
      parseFragment("additive", `## Hub 2 / Workspace 1 (additive)\n\n${body()}`),
      parseFragment("breaking", `## Hub 2 / Workspace 1 (breaking)\n\n${body("Hub clients must regenerate.")}`),
    ];
    const result = { changedDomains: ["hub" as const], breaking: { hub: ["GET /api/hub/state: removed response 401"], workspace: [] } };
    const policy = (changelog: string) => () => assertCompatibilityPolicy(result, { hubApiRevision: 1, workspaceApiRevision: 1 }, { hubApiRevision: 2, workspaceApiRevision: 1 }, changelog);
    expect(policy(assembleChangelog(RELEASED, fragments))).not.toThrow();
    expect(policy(assembleChangelog(RELEASED, fragments.slice(0, 1)))).toThrow("migration guidance");
    // `Hub 2 / Workspace 10` is a different pair, not a prefix match.
    expect(policy(assembleChangelog(RELEASED, [parseFragment("other", `## Hub 2 / Workspace 10\n\n${body("Hub clients must regenerate.")}`)]))).toThrow("migration guidance");
  });
});
