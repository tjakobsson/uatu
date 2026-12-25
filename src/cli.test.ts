import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

test("the session passes its metrics registry to the media boundary (a source check)", () => {
  // The session child cannot be assembled in-process; the Hub's wiring is
  // exercised for real in src/hub/media-boundary-regressions.integration.test.ts.
  const source = readFileSync(path.resolve(import.meta.dir, "cli.ts"), "utf8");
  const call = /startMediaHttpBoundary\(\{([\s\S]*?)\}\);/.exec(source);
  expect(call).not.toBeNull();
  // Shorthand `metrics`, the registry runWatch creates, not `metrics: …`.
  expect(call![1]).toMatch(/(^|[\s,{])metrics\s*(,|$)/);
  const runWatch = source.slice(source.indexOf("async function runWatch("), call!.index);
  expect(runWatch).toMatch(/\n  const metrics = new MetricsRegistry\(\);\n/);
  expect(runWatch.match(/\b(const|let|var) metrics\b/g)).toHaveLength(1);
});
