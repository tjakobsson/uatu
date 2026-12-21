import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

type ListedSuite = {
  specs?: { id: string; tests: { projectName: string }[] }[];
  suites?: ListedSuite[];
};

function list(project?: string, leg?: string): Map<string, string[]> {
  const env = { ...process.env, CI: "true" };
  delete env.UATU_E2E_LEG;
  // Bun's parallel test workers set this compatibility marker. The child is
  // Playwright's own CLI, not a Jest worker importing Playwright test files.
  delete env.JEST_WORKER_ID;
  if (leg) env.UATU_E2E_LEG = leg;
  const result = Bun.spawnSync([
    process.execPath, "run", "test:e2e", "--list", "--reporter=json",
    ...(project ? [`--project=${project}`] : []),
  ], { cwd: fileURLToPath(new URL("..", import.meta.url)), env });
  const report = JSON.parse(result.stdout.toString()) as { suites: ListedSuite[]; errors: { message: string }[] };
  if (result.exitCode !== 0) {
    throw new Error([result.stderr.toString(), ...report.errors.slice(0, 3).map(error => error.message)].join("\n"));
  }
  expect(report.errors).toEqual([]);
  const projects = new Map<string, string[]>();
  function visit(suite: ListedSuite) {
    for (const spec of suite.specs ?? []) for (const entry of spec.tests) {
      const ids = projects.get(entry.projectName) ?? [];
      ids.push(spec.id);
      projects.set(entry.projectName, ids);
    }
    for (const child of suite.suites ?? []) visit(child);
  }
  for (const suite of report.suites) visit(suite);
  return projects;
}

// CI's leg count (.github/workflows/ci.yml). Balance by measured time is
// covered by scripts/e2e-legs.test.ts; this checks Playwright's own listing.
const LEGS = 4;

test("CI legs preserve every functional test once; perf stays separate", () => {
  const full = list();
  expect([...full.keys()].sort()).toEqual(["e2e", "perf"]);
  const legs = Array.from({ length: LEGS }, (_, i) => list("e2e", `${i + 1}/${LEGS}`).get("e2e") ?? []);
  for (const leg of legs) expect(leg.length).toBeGreaterThan(0);
  const functional = legs.flat();
  expect(new Set(functional).size).toBe(functional.length);
  expect(functional.sort()).toEqual(full.get("e2e")!.sort());
  expect(list("perf", `1/${LEGS}`).get("perf")!.sort()).toEqual(full.get("perf")!.sort());
}, 60_000);
