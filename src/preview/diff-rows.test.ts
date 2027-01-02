import { expect, test } from "bun:test";

import { relatedLines, spokenDiffRow } from "./diff-rows";

test("a row says its change and its line number before its code", () => {
  expect(spokenDiffRow({ type: "change-addition", line: "4", otherLine: null })).toBe("Added, line 4: ");
  expect(spokenDiffRow({ type: "change-deletion", line: "3", otherLine: null })).toBe("Removed, old line 3: ");
});

test("an unchanged row says its old number only when it differs", () => {
  expect(spokenDiffRow({ type: "context", line: "1", otherLine: "1" })).toBe("Line 1: ");
  expect(spokenDiffRow({ type: "context", line: "10", otherLine: "6" })).toBe("Line 10, old line 6: ");
  expect(spokenDiffRow({ type: "context", line: "10", otherLine: null })).toBe("Line 10: ");
});

test("two lines are versions of each other when about half of their text is shared", () => {
  expect(relatedLines({ characters: 26, marked: 1 }, { characters: 26, marked: 1 })).toBe(true);
  expect(relatedLines({ characters: 20, marked: 20 }, { characters: 30, marked: 26 })).toBe(false);
  // A line replaced by an empty one.
  expect(relatedLines({ characters: 20, marked: 14 }, { characters: 0, marked: 0 })).toBe(false);
  expect(relatedLines({ characters: 0, marked: 0 }, { characters: 0, marked: 0 })).toBe(false);
});
