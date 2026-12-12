// Dev-bundle e2e: boots the REAL CLI from source WITHOUT NODE_ENV=production,
// so the session serves Bun's dev bundle — what `bun run dev` and every
// source-run hub serve. Every other suite runs the production bundle
// (`development: false` in tests/e2e/server.ts, NODE_ENV=production in
// base-path.e2e.ts), which scope-hoists modules: there an import cycle is
// harmless as long as module-scope code only reads hoisted function
// declarations. Bun's dev runtime instead hands each module its imports as
// objects, and an import still evaluating higher up a cycle is `null` until
// it finishes. A module-scope read of such an import (`lookup: fn` rather than
// `lookup: id => fn(id)`) then throws during evaluation and the shell never
// boots — which only this suite can see.
//
// Like base-path.e2e.ts, this file owns its server child (real-cli.ts), so it
// imports from @playwright/test directly instead of the worker fixture.

import { test, expect } from "@playwright/test";

import { startRealCli, type RealCli } from "./real-cli";
import { revealTreeRow, treeRow } from "./tree-helpers";

let cli: RealCli | null = null;
let sessionUrl = "";

test.beforeAll(async () => {
  cli = await startRealCli({
    name: "uatu-dev-bundle-e2e",
    files: { "README.md": "# Dev Bundle\n\nhello from the dev bundle\n" },
    // What `bun run dev` and every source-run hub serve.
    bundle: "dev",
  });
  sessionUrl = cli.url;
});

test.afterAll(async () => {
  await cli?.stop();
});

test("the dev bundle evaluates every module and boots the shell", async ({ page }) => {
  // Bun's dev runtime catches a module-evaluation error and reports it to the
  // console (and its <bun-hmr> overlay) rather than as an uncaught page error.
  const evaluationErrors: string[] = [];
  page.on("pageerror", error => evaluationErrors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error" && /\b(?:TypeError|ReferenceError)\b/.test(message.text())) {
      evaluationErrors.push(message.text());
    }
  });

  await page.goto(sessionUrl);
  // The dev bundle is what is under test, not the production chunks.
  await expect(page.locator('script[src*="/_bun/client/"]')).toHaveCount(1);
  try {
    await revealTreeRow(page, "README.md");
    await treeRow(page, "README.md").click({ timeout: 15_000 });
    await expect(page.locator("#preview")).toContainText("hello from the dev bundle");
  } finally {
    // A shell that never booted fails on the error that stopped it, not on
    // the timeout it causes.
    expect(evaluationErrors).toEqual([]);
  }
});
