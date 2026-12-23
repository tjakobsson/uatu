import { expect, test } from "bun:test";
import { computeTimings } from "./e2e-timings";

const end = (id: string, title: string[], durationMs: number, project = "e2e") =>
  `e2e (leg 1 of 4)\tRun tests\t2026-12-15T09:00:00Z [ci-test] ${JSON.stringify({
    event: "end", id, project, file: title[0], title, retry: 0, status: "passed", durationMs,
  })}`;

test("sums each spec file's per-test medians across logs, keyed by the matched spec", () => {
  const lines = [
    "unrelated output",
    `[ci-test] ${JSON.stringify({ event: "begin", id: "x", project: "e2e", title: ["a.e2e.ts", "t"] })}`,
    end("a1", ["a.e2e.ts", "one"], 100),
    end("a1", ["a.e2e.ts", "one"], 300),
    end("a1", ["a.e2e.ts", "one"], 200),
    end("a2", ["a.e2e.ts", "two"], 50),
    // A test defined in a shared helper is credited to the spec that imports it.
    end("h1", ["helper-user.e2e.ts", "shared"], 40),
    end("h1", ["helper-user.e2e.ts", "shared"], 61),
    // A perf-only file is recorded at 0 rather than left to the default weight.
    end("p1", ["perf-only.e2e.ts", "budget @perf"], 9_000, "perf"),
    end("p2", ["a.e2e.ts", "budget @perf"], 9_000, "perf"),
  ];
  expect(computeTimings(lines)).toEqual({
    version: 1,
    files: { "a.e2e.ts": 250, "helper-user.e2e.ts": 51, "perf-only.e2e.ts": 0 },
  });
});
