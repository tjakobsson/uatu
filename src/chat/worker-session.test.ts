import { expect, test } from "bun:test";
import { estimatedSteps, workerSessionReport, formatWorkerCost, type WorkerMessageModel } from "./worker-session";

test("only an authoritative aggregate prices a session, preserving zero and rejecting malformed totals", () => {
  const models = new Map([["a", { model: "one", createdAt: 1, effort: "high" }]]);
  expect(workerSessionReport(undefined, models).costUsd).toBeNull();
  expect(workerSessionReport(0, models).costUsd).toBe(0);
  expect(workerSessionReport(0.05, models).costUsd).toBe(0.05);
  for (const value of [null, -1, Infinity, Number.NaN]) expect(workerSessionReport(value, models).costUsd).toBeNull();
});

test("the session cost is OpenCode's total plus the steps Uatu priced at list prices; a reported total is never lowered (#591)", () => {
  const models = new Map([["a", { model: "one", createdAt: 1 }]]);
  const steps = new Map([["a", { input: 10, costUsd: 0.003, costEstimated: true as const }], ["b", { input: 10, costUsd: 0 }], ["c", { input: 10 }], ["d", { input: 10, costUsd: 0.001, costEstimated: true as const }], ["e", { input: 10, costUsd: 0.002 }]]);
  const listed = estimatedSteps(undefined, steps);
  expect(workerSessionReport(0, models, listed).costUsd).toBeCloseTo(0.004, 12);
  // OpenCode's own figure for the priced step is already in its total.
  expect(workerSessionReport(0.05, models, listed).costUsd).toBeCloseTo(0.054, 12);
  expect(workerSessionReport(undefined, models, listed).costUsd).toBeNull();
  expect(workerSessionReport(0, models, estimatedSteps(undefined, new Map([["b", { input: 10, costUsd: 0 }], ["e", { input: 10, costUsd: 0.002 }]]))).costUsd).toBe(0);
});

test("list-priced steps outlive a revert, like OpenCode's own total; visible steps follow their current read (#591)", () => {
  const before = estimatedSteps(undefined, new Map([["a", { input: 10, costUsd: 0.003, costEstimated: true as const }], ["b", { input: 10, costUsd: 0.001, costEstimated: true as const }]]));
  // A revert rebuilds the visible steps without "b"; its spend stays counted.
  const after = estimatedSteps(before, new Map([["a", { input: 10, costUsd: 0.003, costEstimated: true as const }]]));
  expect(workerSessionReport(0, undefined, after).costUsd).toBeCloseTo(0.004, 12);
  // A step later reported with OpenCode's own price is no longer a list price.
  const repriced = estimatedSteps(after, new Map([["a", { input: 10, costUsd: 0.002 }]]));
  expect([...repriced]).toEqual([["b", 0.001]]);
  // A visible step follows its current read, as the receipt does: read again with
  // OpenCode's zero (the catalog unavailable or expired), it is unpriced in both.
  // Only a step that left the visible usage (a revert) keeps its figure.
  expect([...estimatedSteps(after, new Map([["a", { input: 10, costUsd: 0 }]]))]).toEqual([["b", 0.001]]);
  // A catalog with a new rate reprices a visible step in both views.
  expect([...estimatedSteps(after, new Map([["a", { input: 10, costUsd: 0.002, costEstimated: true as const }]]))]).toEqual([["a", 0.002], ["b", 0.001]]);
  expect(before.size).toBe(2);
});

test("a session cost that includes list-priced steps is marked an estimate and reads as one (#591)", () => {
  const models = new Map([["a", { model: "one", createdAt: 1 }]]);
  expect(workerSessionReport(0.0012, models, new Map([["s", 0.0036]]))).toMatchObject({ costUsd: 0.0048, costEstimated: true });
  expect(workerSessionReport(0.0012, models, new Map())).not.toHaveProperty("costEstimated");
  expect(formatWorkerCost(0.0048, true)).toBe("≈ $0.0048");
  expect(formatWorkerCost(0.0048)).toBe("$0.0048");
});

test("a session with no ended step has no cost yet, not an unpriced zero (#591)", () => {
  const models = new Map([["a", { model: "paid-model", createdAt: 1 }]]);
  // Just launched: OpenCode's total is 0 before any step has ended.
  expect(workerSessionReport(0, models, undefined, false).costUsd).toBeNull();
  // Once a step has ended, a zero is OpenCode's own figure.
  expect(workerSessionReport(0, models, undefined, true).costUsd).toBe(0);
  expect(workerSessionReport(0.25, models, undefined, false).costUsd).toBe(0.25);
  // Every step reverted: none is visible, yet the kept estimate still stands.
  expect(workerSessionReport(0, models, new Map([["reverted", 0.0036]]), false)).toMatchObject({ costUsd: 0.0036, costEstimated: true });
});

test("latest execution model and effort travel together; opaque and explicit none/default survive", () => {
  const models = new Map<string, WorkerMessageModel>([["a", { model: "one", createdAt: 1, effort: "high" }], ["b", { model: "one", createdAt: 2, effort: "medium" }]]);
  expect(workerSessionReport(undefined, models)).toMatchObject({ model: "one", effort: "medium" });
  models.set("a", { model: "one", createdAt: 1, effort: "high" }); // old replay is not latest
  expect(workerSessionReport(undefined, models).effort).toBe("medium");
  models.set("c", { model: "two", createdAt: 3 });
  expect(workerSessionReport(undefined, models)).toEqual({ model: "two", effort: null, costUsd: null });
  for (const effort of ["none", "default", "xhigh", "provider-opaque"]) {
    models.set("d", { model: "two", createdAt: 4, effort });
    expect(workerSessionReport(undefined, models).effort).toBe(effort);
  }
});

test("cost formatting distinguishes absent, unpriced zero, sub-cent and tiny nonzero USD", () => {
  expect(formatWorkerCost(null)).toBe("—");
  // OpenCode reports 0 for a model it has no price for: unpriced, not free (#591).
  expect(formatWorkerCost(0)).toBe("—");
  expect(formatWorkerCost(0.0012)).toBe("$0.0012");
  expect(formatWorkerCost(0.000001)).toBe("<$0.0001");
  expect(formatWorkerCost(12.345)).toBe("$12.35");
});
