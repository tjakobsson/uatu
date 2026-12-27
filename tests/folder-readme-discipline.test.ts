// Module descriptions live beside the code, in src/<folder>/README.md, and
// CLAUDE.md keeps one line per folder that points readers there.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SRC_ROOT = path.join(REPO_ROOT, "src");

const codeFolders = readdirSync(SRC_ROOT, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .filter(entry =>
    readdirSync(path.join(SRC_ROOT, entry.name), { recursive: true, encoding: "utf8" })
      .some(file => /\.(ts|js|css|html)$/.test(file)),
  )
  .map(entry => entry.name);

describe("folder README discipline", () => {
  test("every code folder under src/ has a README.md", () => {
    expect(codeFolders.filter(name => !existsSync(path.join(SRC_ROOT, name, "README.md")))).toEqual([]);
  });

  test("CLAUDE.md names every code folder under src/", () => {
    const guidance = readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8");
    expect(codeFolders.filter(name => !guidance.includes(`- \`${name}/\``))).toEqual([]);
  });
});
