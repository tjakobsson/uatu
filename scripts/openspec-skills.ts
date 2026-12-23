// Generates the committed OpenSpec skills with the version package.json pins.
// Without `--check` it refreshes them. With it (CI's validate-specs job), it
// fails when the committed files differ from what that version generates.
//
// `openspec update` reads its workflow selection from the user's global
// config. The config here is the repository's own, so every machine generates
// the same set.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CONFIG = { profile: "custom", workflows: ["propose", "explore", "apply", "update", "sync", "archive"] };

const root = path.resolve(import.meta.dir, "..");
const check = process.argv.includes("--check");
const configHome = mkdtempSync(path.join(tmpdir(), "uatu-openspec-"));
try {
  mkdirSync(path.join(configHome, "openspec"));
  writeFileSync(path.join(configHome, "openspec", "config.json"), JSON.stringify(CONFIG));
  const result = Bun.spawnSync(
    [path.join(root, "node_modules/.bin/openspec"), "update", ...(check ? ["--dry-run", "--json"] : [])],
    {
      cwd: root,
      env: { ...process.env, XDG_CONFIG_HOME: configHome, OPENSPEC_TELEMETRY: "0" },
      stdin: "ignore",
      stdout: check ? "pipe" : "inherit",
      stderr: "inherit",
    },
  );
  if (!result.success) throw new Error(`openspec update exited with ${result.exitCode}`);
  if (check) {
    const plan = JSON.parse(result.stdout!.toString()) as {
      changes: Array<{ action: string; path: string }>;
      failures: unknown[];
    };
    if (plan.failures.length) throw new Error(`openspec update reported failures: ${JSON.stringify(plan.failures)}`);
    if (plan.changes.length) {
      console.error("The committed OpenSpec skills differ from what the pinned version generates:");
      for (const change of plan.changes) console.error(`  ${change.action} ${change.path}`);
      console.error("Run `bun run openspec:skills` and commit the result.");
      process.exitCode = 1;
    } else console.log("OpenSpec skills are up to date.");
  }
} finally {
  rmSync(configHome, { recursive: true, force: true });
}
