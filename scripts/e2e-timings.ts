#!/usr/bin/env bun
// Refreshes tests/e2e-timings.json, the per-spec-file worker milliseconds
// that balance the CI e2e legs (scripts/e2e-legs.ts), from CI job logs.
// CI's progress reporter prints a `[ci-test]` end line per attempt
// (scripts/ci-progress-reporter.ts). Each test's time is the median of its
// end lines across the given logs, so several runs smooth out runner speed;
// a file's time is the sum over its tests. Only the `e2e` project counts; a
// file with only `perf` tests is kept at 0 so it does not take the default.
// Files are keyed by the spec file Playwright matched (the first title
// element), so tests defined in a shared helper count toward each spec that
// imports it.
//
//   gh run view <run-id> --log > /tmp/run-1.log    # one or more green runs
//   bun run scripts/e2e-timings.ts /tmp/run-*.log

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Timings } from "./e2e-legs";

type EndEvent = { event: string; id: string; project?: string; title: string[]; durationMs?: number };

const MARKER = "[ci-test] ";

export function computeTimings(lines: Iterable<string>): Timings {
  const tests = new Map<string, { file: string; durations: number[] }>();
  const sums = new Map<string, number>();
  for (const line of lines) {
    const at = line.indexOf(MARKER);
    if (at < 0) continue;
    let entry: EndEvent;
    try { entry = JSON.parse(line.slice(at + MARKER.length)); } catch { continue; }
    if (entry.event !== "end" || typeof entry.durationMs !== "number") continue;
    if (entry.project !== "e2e") {
      if (!sums.has(entry.title[0]!)) sums.set(entry.title[0]!, 0);
      continue;
    }
    const test = tests.get(entry.id) ?? { file: entry.title[0]!, durations: [] };
    test.durations.push(entry.durationMs);
    tests.set(entry.id, test);
  }
  for (const { file, durations } of tests.values()) {
    durations.sort((a, b) => a - b);
    const middle = Math.floor(durations.length / 2);
    const median = durations.length % 2 ? durations[middle]! : (durations[middle - 1]! + durations[middle]!) / 2;
    sums.set(file, (sums.get(file) ?? 0) + median);
  }
  const files = Object.fromEntries(
    [...sums].map(([file, ms]) => [file, Math.round(ms)] as const)
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)),
  );
  return { version: 1, files };
}

if (import.meta.main) {
  const logs = process.argv.slice(2);
  if (logs.length === 0) {
    console.error("usage: bun run scripts/e2e-timings.ts <ci-log>...");
    process.exit(2);
  }
  const timings = computeTimings(logs.flatMap(path => readFileSync(path, "utf8").split("\n")));
  const count = Object.keys(timings.files).length;
  if (!Object.values(timings.files).some(ms => ms > 0)) {
    console.error("No [ci-test] end lines for the e2e project in the given logs.");
    process.exit(1);
  }
  const target = fileURLToPath(new URL("../tests/e2e-timings.json", import.meta.url));
  writeFileSync(target, `${JSON.stringify(timings, null, 2)}\n`);
  console.error(`Wrote ${count} files to tests/e2e-timings.json`);
}
