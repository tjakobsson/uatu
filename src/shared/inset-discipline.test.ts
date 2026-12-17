// One place decides where content may go. `env(safe-area-inset-*)` is read
// only by the `:root` definition of `--device-safe-*` in styles.css and in
// the Hub's page styles, which also corrects the insets for a page that rests
// below scale 1. Every other
// rule pads by `--usable-*` (or `--device-safe-*` in desktop mode). A rule
// that read `env()` itself would be a third too narrow on an iPhone Duo and
// would not follow the tab bar when it moves into a side inset.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SRC_ROOT = path.resolve(import.meta.dir, "..");
const REPO_ROOT = path.resolve(SRC_ROOT, "..");

const RAW_INSET = /env\(\s*safe-area-inset-/;
// The definition itself: `--device-safe-top: calc(env(safe-area-inset-top, 0px) / …);`
const DEFINITION = /^\s*--device-safe-(top|right|bottom|left):\s*calc\(env\(safe-area-inset-\1, 0px\) \/ var\(--rest-scale, 1\)\);\s*$/;

// The workspace page's stylesheet, and the Hub's pages, which carry their own.
const DEFINING_FILES = new Set(["src/styles.css", "src/hub/pages.ts"]);

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(absolute);
    else if (entry.isFile() && /\.(css|ts|html)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) yield absolute;
  }
}

export function rawInsetUses(file: string, text: string): string[] {
  const offenses: string[] = [];
  text.split("\n").forEach((line, index) => {
    if (!RAW_INSET.test(line)) return;
    if (DEFINING_FILES.has(file) && DEFINITION.test(line)) return;
    offenses.push(`${file}:${index + 1}: ${line.trim()}`);
  });
  return offenses;
}

describe("safe-area insets are read in one place", () => {
  test("no rule, inline style or script reads env(safe-area-inset-*) itself", () => {
    const offenses: string[] = [];
    for (const absolute of walk(SRC_ROOT)) {
      const file = path.relative(REPO_ROOT, absolute);
      offenses.push(...rawInsetUses(file, readFileSync(absolute, "utf8")));
    }
    expect(offenses).toEqual([]);
  });

  test.each(["styles.css", "hub/pages.ts"])("%s defines all four device insets, each divided by the resting scale", file => {
    const css = readFileSync(path.join(SRC_ROOT, file), "utf8");
    const defined = css.split("\n").filter(line => DEFINITION.test(line)).map(line => line.trim().split(":")[0]);
    expect(defined).toEqual(["--device-safe-top", "--device-safe-right", "--device-safe-bottom", "--device-safe-left"]);
  });

  test("a raw use anywhere else is an offense, and so is a definition without the correction", () => {
    expect(rawInsetUses("src/styles.css", ".sheet { padding-right: env(safe-area-inset-right); }")).toHaveLength(1);
    expect(rawInsetUses("src/media/dock.css", "  --device-safe-top: calc(env(safe-area-inset-top, 0px) / var(--rest-scale, 1));")).toHaveLength(1);
    expect(rawInsetUses("src/styles.css", "  --device-safe-top: env(safe-area-inset-top, 0px);")).toHaveLength(1);
    expect(rawInsetUses("src/chat/ui.ts", "el.style.top = 'env(safe-area-inset-top)';")).toHaveLength(1);
  });
});
