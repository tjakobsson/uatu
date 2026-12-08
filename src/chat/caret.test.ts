import { describe, expect, test } from "bun:test";
import { caretRevealScrollTop } from "./caret";

describe("caret reveal after the input shrinks", () => {
  test("scrolls only enough to bring the caret line into view", () => {
    // A 12-line draft (20px lines) whose caret is on the last line, after the
    // input shrank to 144px with scrollTop still 0: scroll to show line 12.
    expect(caretRevealScrollTop({ scrollTop: 0, clientHeight: 144, caretTop: 220, caretBottom: 240 })).toBe(96);
    // The caret above the visible box: scroll up to its line.
    expect(caretRevealScrollTop({ scrollTop: 200, clientHeight: 144, caretTop: 60, caretBottom: 80 })).toBe(60);
  });

  test("leaves the scroll alone when the caret line is already visible", () => {
    expect(caretRevealScrollTop({ scrollTop: 40, clientHeight: 144, caretTop: 60, caretBottom: 80 })).toBe(40);
  });
});
