import { describe, expect, test } from "bun:test";
import { activeCaretOffset, caretRevealScrollTop, revealsAfterRefit } from "./caret";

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

describe("the active caret of a selection", () => {
  test("is the start of a backward selection and the end otherwise", () => {
    expect(activeCaretOffset({ selectionStart: 2, selectionEnd: 40, selectionDirection: "backward", value: "x".repeat(50) })).toBe(2);
    expect(activeCaretOffset({ selectionStart: 2, selectionEnd: 40, selectionDirection: "forward", value: "x".repeat(50) })).toBe(40);
    expect(activeCaretOffset({ selectionStart: 7, selectionEnd: 7, selectionDirection: "none", value: "x".repeat(50) })).toBe(7);
  });
});

describe("when a refit reveals the caret", () => {
  test("a focused input that shrank or changed width; never an unfocused one", () => {
    expect(revealsAfterRefit({ focused: true, shrank: false, widthChanged: true })).toBe(true);
    expect(revealsAfterRefit({ focused: true, shrank: true, widthChanged: false })).toBe(true);
    expect(revealsAfterRefit({ focused: true, shrank: false, widthChanged: false })).toBe(false);
    expect(revealsAfterRefit({ focused: false, shrank: true, widthChanged: true })).toBe(false);
  });
});
