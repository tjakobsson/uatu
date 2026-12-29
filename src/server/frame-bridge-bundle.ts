// Build-time bundler for the HTML preview's frame bridge, imported only as a
// Bun macro (`with { type: "macro" }`). The macro runs when the importing
// module is transpiled — at `bun run`/`bun test` load and inside
// `bun build --compile` — so the bundled script is inlined as a string and
// the compiled binary needs no source files. Bun.build cannot run inside a
// macro (the bundler would wait on itself), so this spawns the Bun CLI.

import path from "node:path";

const ENTRY = path.join(import.meta.dir, "..", "preview", "frame-bridge", "bridge.ts");

export function bundleFrameBridge(): string {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "build", ENTRY, "--target=browser", "--format=iife", "--minify"],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`frame bridge bundle failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}
