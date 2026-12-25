import { defineConfig, devices } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assignLegs, parseLeg, type Timings } from "./scripts/e2e-legs";
import { testWorkers } from "./scripts/test-workers";

// Per-worker servers are spawned by the `serverPort` fixture in
// `tests/e2e/fixtures.ts`; the global `webServer` config is intentionally
// omitted so each worker can bring up its own server on a distinct port
// + workspace. Tests should import `{ test, expect }` from `./fixtures`
// rather than from `@playwright/test` so the worker-scoped fixture runs.

// Tests tagged `@perf` hold a frame, interaction, or load budget that
// neighbouring workers can eat into. They form their own project with a
// lower worker limit; every other test is in `e2e`. The two patterns are
// exact complements, so each test belongs to exactly one project and
// `playwright test` still runs the whole suite.
const PERF = /@perf\b/;

// CI runs the `e2e` project in four legs: `UATU_E2E_LEG=k/N` (e.g. `2/4`)
// runs leg k of N. `--shard` splits by test count in file order, and a
// hand-kept file list balanced test counts, but WebKit-heavy files cost far
// more per test, so one leg ran ~25 min while the other took ~17. Instead
// scripts/e2e-legs.ts packs whole spec files largest first by the measured
// worker time in tests/e2e-timings.json (refreshed from CI logs with
// scripts/e2e-timings.ts). Each file lands in exactly one leg, including a
// new file missing from the timings (scripts/e2e-partition.test.ts).
// Unset, the project runs the whole suite. No test's project or identity changes.
const E2E_DIR = fileURLToPath(new URL("./tests/e2e", import.meta.url));

function legFiles(): { testMatch?: string[] } {
  const leg = parseLeg(process.env.UATU_E2E_LEG);
  if (!leg) return {};
  const files = readdirSync(E2E_DIR, { recursive: true, encoding: "utf8" })
    .map(file => file.replaceAll("\\", "/"))
    .filter(file => file.endsWith(".e2e.ts"));
  const timings = JSON.parse(readFileSync(new URL("./tests/e2e-timings.json", import.meta.url), "utf8")) as Timings;
  return { testMatch: assignLegs(files, timings.files, leg.count)[leg.index - 1]!.map(file => `**/${file}`) };
}

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: true,
  // One worker per available core, capped; UATU_TEST_WORKERS overrides
  // (scripts/test-workers.ts). The global setup checks that the ports for
  // the resolved count fit (tests/e2e/ports.ts).
  workers: testWorkers(),
  globalSetup: "./tests/e2e/global-setup.ts",
  // CI re-runs failed tests up to twice so parallel-worker flakes don't
  // block PRs; real regressions still fail consistently. Locally `retries:
  // 0` keeps tests strict so flakes surface immediately. The per-project
  // `trace` settings below keep debug artifacts on the first retry,
  // so chronic flakes remain investigable.
  retries: process.env.CI ? 2 : 0,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  // CI runs the suite in parallel jobs (legs of `e2e`, plus `perf`); each
  // writes a blob report that the workflow merges into one HTML report.
  // Incremental stdout identifies in-flight tests even if a hard job timeout
  // prevents blob finalization/upload. It logs test boundaries, never steps.
  reporter: process.env.CI
    ? [["./scripts/ci-progress-reporter.ts"], ["github"], ["blob"]]
    : [["list"], ["html", { open: "never" }]],
  use: {
    ...devices["Desktop Chrome"],
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "e2e",
      grepInvert: PERF,
      ...legFiles(),
      use: {
        // Recording page activity and API calls on every first attempt, then
        // discarding passing traces, is costly. Three paired CI-mode local runs
        // cut hot scrollback medians by 38–44% with retry-only tracing; the
        // complete Linux job must confirm the margin. Trace the first retry
        // instead: a non-reproducing flake loses its original failing trace,
        // but retains attempt timing and existing failure diagnostics.
        // Configured pages also retain a screenshot on failure; manually
        // opened contexts continue to use their existing diagnostic helpers.
        trace: "on-first-retry",
        screenshot: process.env.CI ? "only-on-failure" : "off",
      },
    },
    {
      name: "perf",
      grep: PERF,
      // Tracing slows exactly what these tests measure, so they keep
      // `on-first-retry`, and run at most two at a time.
      workers: 2,
    },
  ],
});
