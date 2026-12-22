// CI runs the `e2e` Playwright project in N legs. `UATU_E2E_LEG=k/N` selects
// leg k (1-based) of N. Files go to legs largest first, each to the leg with
// the least committed time so far (longest-processing-time packing), using
// the per-spec-file worker milliseconds in tests/e2e-timings.json. A file
// missing from the timings weighs the median of the measured files, so a new
// file still lands in exactly one, deterministic leg. A recorded 0 (a file
// whose tests are all `@perf`) is kept as 0. Refresh the timings
// from CI logs with scripts/e2e-timings.ts.

export type Leg = { index: number; count: number };

export type Timings = { version: 1; files: Record<string, number> };

/** Parses `k/N`; empty or unset means no split (the whole project). */
export function parseLeg(value: string | undefined): Leg | undefined {
  if (value === undefined || value === "") return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = match ? Number(match[1]) : NaN;
  const count = match ? Number(match[2]) : NaN;
  if (!(count >= 1 && index >= 1 && index <= count)) {
    throw new Error(`UATU_E2E_LEG must be k/N with 1 <= k <= N (e.g. 2/4), not ${JSON.stringify(value)}`);
  }
  return { index, count };
}

/** The weight of a file missing from the timings: the median positive time, or 1. */
export function defaultWeight(timings: Record<string, number>): number {
  const known = Object.values(timings).filter(ms => ms > 0).sort((a, b) => a - b);
  if (known.length === 0) return 1;
  const middle = Math.floor(known.length / 2);
  return known.length % 2 ? known[middle]! : (known[middle - 1]! + known[middle]!) / 2;
}

/**
 * Assigns every file to exactly one of `count` legs. Pure and deterministic:
 * ties in weight break by file name, ties in leg load by the lower leg.
 */
export function assignLegs(files: readonly string[], timings: Record<string, number>, count: number): string[][] {
  const fallback = defaultWeight(timings);
  const weight = (file: string) => timings[file] ?? fallback;
  const sorted = [...new Set(files)].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  const legs = Array.from({ length: count }, () => ({ files: [] as string[], load: 0 }));
  for (const file of sorted) {
    let target = legs[0]!;
    for (const leg of legs) if (leg.load < target.load) target = leg;
    target.files.push(file);
    target.load += weight(file);
  }
  return legs.map(leg => leg.files);
}
