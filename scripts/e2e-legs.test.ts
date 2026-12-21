import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assignLegs, defaultWeight, parseLeg, type Timings } from "./e2e-legs";
import seed from "../tests/e2e-timings.json";

const timings = (seed as Timings).files;
const specs = readdirSync(fileURLToPath(new URL("../tests/e2e", import.meta.url)))
  .filter(file => file.endsWith(".e2e.ts"));
const load = (files: string[], table: Record<string, number>) =>
  files.reduce((sum, file) => sum + (table[file] ?? defaultWeight(table)), 0);

describe("parseLeg", () => {
  test("reads k/N and treats unset or empty as the whole project", () => {
    expect(parseLeg("2/4")).toEqual({ index: 2, count: 4 });
    expect(parseLeg("1/1")).toEqual({ index: 1, count: 1 });
    expect(parseLeg(undefined)).toBeUndefined();
    expect(parseLeg("")).toBeUndefined();
  });

  test("refuses the retired bare form and out-of-range legs", () => {
    for (const value of ["1", "2", "0/4", "5/4", "1/0", "a/4", "1/4 "]) {
      expect(() => parseLeg(value)).toThrow("UATU_E2E_LEG must be k/N");
    }
  });
});

describe("assignLegs", () => {
  test("puts every file in exactly one leg", () => {
    for (const count of [1, 2, 3, 4, 7]) {
      const legs = assignLegs(specs, timings, count);
      expect(legs).toHaveLength(count);
      const all = legs.flat();
      expect(new Set(all).size).toBe(all.length);
      expect(all.sort()).toEqual([...specs].sort());
    }
  });

  test("is deterministic regardless of input order", () => {
    const reversed = [...specs].reverse();
    expect(assignLegs(reversed, timings, 4)).toEqual(assignLegs(specs, timings, 4));
  });

  test("balances the committed timings to within 1% across four legs", () => {
    const loads = assignLegs(specs, timings, 4).map(files => load(files, timings));
    expect(Math.max(...loads) / Math.min(...loads)).toBeLessThan(1.01);
  });

  test("gives a file missing from the timings the median weight and still places it once", () => {
    const table = { "a.e2e.ts": 100, "b.e2e.ts": 30, "c.e2e.ts": 10, "perf-only.e2e.ts": 0 };
    expect(defaultWeight(table)).toBe(30);
    expect(defaultWeight({})).toBe(1);
    const files = ["new.e2e.ts", ...Object.keys(table)];
    // Largest first: a=100 → leg 1, b=30 → leg 2, new=30 (median; after b
    // by name) → leg 3, c=10 → leg 2 (tied with 3, lower wins), perf-only=0 → leg 3.
    const legs = assignLegs(files, table, 3);
    expect(legs).toEqual([["a.e2e.ts"], ["b.e2e.ts", "c.e2e.ts"], ["new.e2e.ts", "perf-only.e2e.ts"]]);
    expect(assignLegs(files, table, 3)).toEqual(legs);
  });
});
