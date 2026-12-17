import { defineConfig, devices } from "@playwright/test";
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

// CI runs the `e2e` project in two legs. `--shard` split it by test count in
// file order, which put the heavy chat-shell suites in one shard and left it
// minutes behind the other. Instead, `UATU_E2E_LEG=1` runs the files below
// and `UATU_E2E_LEG=2` runs every other file, so each test is in exactly one
// leg and a new file lands in leg 2. Run 39258146264 had 408 tests in leg 1
// (14.1m) versus 873 in leg 2 (cancelled at the 25m job limit). Moving the
// three large new chat suites gives 636 versus 645. Counts guard against
// drift (scripts/e2e-partition.test.ts); CI worker time remains the authority
// for rebalancing, especially for suites that launch WebKit. The workspace
// switcher's suite is short and in leg 1; hub-return lands in leg 2. The pull
// request suites that replaced the ux-loop probes (pull-request-read,
// pull-request-review-touch) are short and in leg 1 too.
// The foldable suites all landed in leg 2 and added about 10 worker-minutes
// to it: run 49745135558 spent 96 worker-minutes there on 4 workers and was
// stopped at the 25m step limit with every failure passed on retry, while
// leg 1 took 21m as a job. The five that cost most (7.4 worker-minutes, 131
// tests) went to leg 1; the count guard's 1.25 left no room for the rest.
// Later tests in those files took leg 1 past the guard, and screen-edges
// (30 tests, 1.4 worker-minutes) went back to leg 2.
// Unset, the project runs the whole suite. No test's project or identity changes.
const LEG_ONE_FILES = [
  "asciidoc", "chat-agents", "chat-cost-receipt", "chat-hold-to-queue",
  "chat-inventory-presentation", "chat-mobile-layout", "chat-panel", "chat-queue",
  "chat-reversible-history", "chat-shell-output", "chat-shell-scrollback",
  "chat-steering", "chat-touch", "chat-unavailable", "code-blocks",
  "diff-view", "fold-unfold", "foldable-layout-hub", "git-log", "identity",
  "ipad-desktop-viewport", "ipad",
  "media-browsing", "media-layout", "media-navigation", "media-playback", "media-workflow",
  "media-zoom", "metadata-card", "mobile", "notification-layout",
  "notification-presence", "notifications", "outline-presentation", "preview-renderers",
  "project-search", "pull-request-read", "pull-request-review-touch", "pwa", "recent-files",
  "split-view",
  "terminal-clipboard", "terminal-font",
  "terminal-session-manager", "terminal-switcher", "terminal", "theme",
  "touch-scroll", "typing-layout", "view-and-layout", "workspace-switcher",
].map(name => `**/${name}.e2e.ts`);

function legFiles(): { testMatch?: string[]; testIgnore?: string[] } {
  const leg = process.env.UATU_E2E_LEG;
  if (leg === undefined || leg === "") return {};
  if (leg === "1") return { testMatch: LEG_ONE_FILES };
  if (leg === "2") return { testIgnore: LEG_ONE_FILES };
  throw new Error(`UATU_E2E_LEG must be 1 or 2, not ${JSON.stringify(leg)}`);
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
  // CI runs the suite in parallel jobs (shards of `e2e`, plus `perf`); each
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
