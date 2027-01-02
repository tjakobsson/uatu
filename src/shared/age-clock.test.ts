import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { AGE_TICK_MS, ageNow, onAgeTick } from "./age-clock";

const START = Date.parse("2026-01-01T00:00:00Z");
beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(START); });
afterEach(() => { jest.useRealTimers(); });

test("every reader gets the time of the last tick, and all are told of the next", () => {
  const told: string[] = [];
  const stops = ["tree", "header"].map(name => onAgeTick(() => told.push(`${name} ${ageNow() - START}`)));
  jest.advanceTimersByTime(AGE_TICK_MS - 1);
  expect(ageNow()).toBe(START);
  expect(told).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(told).toEqual([`tree ${AGE_TICK_MS}`, `header ${AGE_TICK_MS}`]);
  for (const stop of stops) stop();
  jest.advanceTimersByTime(3 * AGE_TICK_MS);
  expect(told).toHaveLength(2);
  expect(ageNow()).toBe(Date.now());
});

test("without ticks for longer than an interval, the time is now", () => {
  const stop = onAgeTick(() => {});
  jest.setSystemTime(START + 10 * AGE_TICK_MS);
  expect(ageNow()).toBe(START + 10 * AGE_TICK_MS);
  stop();
});
