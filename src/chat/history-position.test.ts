import { expect, test } from "bun:test";
import { HistoryChangedError, TimelinePositions } from "./history-position";

test("a cursor survives appends to the timeline", () => {
  const positions = TimelinePositions.of(["a", "b", "c", "d"]);
  const cursor = positions.cursor(2);
  positions.push("e");
  positions.push("f");
  expect(positions.resolve(cursor)).toBe(2);
  expect(positions.resolve(undefined)).toBe(6);
});

test("a cursor resolves against an equal rebuilt timeline", () => {
  const cursor = TimelinePositions.of(["a", "b", "c"]).cursor(2);
  expect(TimelinePositions.of(["a", "b", "c", "x"]).resolve(cursor)).toBe(2);
});

test("rewritten or shortened history refuses the cursor", () => {
  const cursor = TimelinePositions.of(["a", "b", "c", "d"]).cursor(3);
  expect(() => TimelinePositions.of(["a", "x", "c", "d"]).resolve(cursor)).toThrow(HistoryChangedError);
  expect(() => TimelinePositions.of(["b", "a", "c", "d"]).resolve(cursor)).toThrow("history changed");
  expect(() => TimelinePositions.of(["a", "b"]).resolve(cursor)).toThrow("history changed");
});

test("ids are delimited, not concatenated", () => {
  const cursor = TimelinePositions.of(["ab", "c"]).cursor(2);
  expect(() => TimelinePositions.of(["a", "bc"]).resolve(cursor)).toThrow("history changed");
});

test("malformed cursors refuse as changed history", () => {
  const positions = TimelinePositions.of(["a", "b"]);
  for (const cursor of ["10", "", Buffer.from("{\"end\":0,\"at\":1}").toString("base64url"), Buffer.from("[]").toString("base64url")]) {
    expect(() => positions.resolve(cursor)).toThrow("history changed");
  }
});

test("the beginning has no cursor", () => {
  expect(TimelinePositions.of(["a"]).cursor(0)).toBeUndefined();
});
