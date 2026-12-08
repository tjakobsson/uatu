import { describe, expect, test } from "bun:test";
import { activeCaretOffset, caretProbe, caretRevealScrollTop, mirrorWrapWidth, revealsAfterRefit } from "./caret";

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

describe("the mirror wraps where the textarea does", () => {
  test("at the client width less padding, which excludes a scrollbar gutter", () => {
    // 370px wide, a 10px classic scrollbar leaves clientWidth 360.
    expect(mirrorWrapWidth(360, 4.8, 4.8)).toBeCloseTo(350.4, 5);
    expect(mirrorWrapWidth(370, 4.8, 4.8)).toBeCloseTo(360.4, 5);
    expect(mirrorWrapWidth(4, 4.8, 4.8)).toBe(0);
  });
});

describe("the character that tells the caret's line", () => {
  test("is the one after the caret, even at the start of a word that wraps", () => {
    expect(caretProbe("aaaa bbbb", 5)).toEqual({ from: 5, to: 6, nextLine: false });
    expect(caretProbe("aaaa bbbb", 2)).toEqual({ from: 2, to: 3, nextLine: false });
  });

  test("is the one before at the end of the text or a line, starting the next line after a newline", () => {
    expect(caretProbe("aaaa", 4)).toEqual({ from: 3, to: 4, nextLine: false });
    expect(caretProbe("aaaa\nbb", 4)).toEqual({ from: 3, to: 4, nextLine: false });
    expect(caretProbe("aaaa\n", 5)).toEqual({ from: 4, to: 5, nextLine: true });
    expect(caretProbe("aaaa\n\nbb", 5)).toEqual({ from: 4, to: 5, nextLine: true });
    expect(caretProbe("", 0)).toBeNull();
  });
});
