// Runs once per Playwright run, before any worker starts. `config.workers` is
// the count Playwright resolved (UATU_TEST_WORKERS, --workers, --debug), and
// each worker slot takes ports from tests/e2e/ports.ts, so a layout that
// can't hold that many slots stops the run here. Known limit: Playwright's
// experimental watch mode (PWTEST_WATCH) reports a failing global setup but
// keeps running.

import type { FullConfig } from "@playwright/test";
import { checkPortLayout } from "./ports";

export default function globalSetup(config: Pick<FullConfig, "workers">): void {
  checkPortLayout(config.workers);
}
