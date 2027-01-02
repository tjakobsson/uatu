import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The Hub's pages have a stylesheet of their own, so the look its dialogs
// share with the workspace's is written twice.
const tokens = (file: string) => [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^\s*(--dialog-[a-z-]+):\s*(.+);$/gm)]
  .map(([, name, value]) => `${name}: ${value}`).sort();

test("the Hub's pages and the workspace define one dialog look", () => {
  const workspace = tokens("../styles.css");
  // Eight values, and the button height for a finger.
  expect(workspace).toHaveLength(9);
  expect(tokens("../hub/pages.ts")).toEqual(workspace);
});
