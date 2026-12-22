import { describe, expect, test } from "bun:test";

import { mayPutBack, scrollInRange } from "./scroll-clamp";

describe("a window scrolled past its document", () => {
  test("goes back to the furthest position the document allows", () => {
    // The simulator after an unfold with the Chat keyboard up: a document as
    // tall as the viewport, scrolled 374 px.
    expect(scrollInRange({ scrollY: 374, scrollHeight: 669, viewportHeight: 669 })).toBe(0);
    // A document shorter than the viewport cannot scroll either.
    expect(scrollInRange({ scrollY: 40, scrollHeight: 600, viewportHeight: 669 })).toBe(0);
    // A long document read past its end.
    expect(scrollInRange({ scrollY: 1500, scrollHeight: 1988, viewportHeight: 669 })).toBe(1319);
  });

  test("is left alone while it is in range", () => {
    expect(scrollInRange({ scrollY: 0, scrollHeight: 669, viewportHeight: 669 })).toBeNull();
    // The keyboard's own scroll: the viewport is 321 tall and the document 678.
    expect(scrollInRange({ scrollY: 357, scrollHeight: 678, viewportHeight: 321 })).toBeNull();
    // Preview, scrolled to its end, and a fraction past it on a scaled page.
    expect(scrollInRange({ scrollY: 1319, scrollHeight: 1988, viewportHeight: 669 })).toBeNull();
    expect(scrollInRange({ scrollY: 1319.6, scrollHeight: 1988, viewportHeight: 669 })).toBeNull();
  });

  test("is judged only when nothing else holds it there", () => {
    const still = { touching: false, textFocused: false, keyboard: 0, zoomed: false };
    expect(mayPutBack(still)).toBe(true);
    // The scroll under a keyboard is the platform's.
    expect(mayPutBack({ ...still, textFocused: true, keyboard: 331 })).toBe(false);
    // After an unfold the field can keep its focus with no keyboard up.
    expect(mayPutBack({ ...still, textFocused: true })).toBe(true);
    // A finger holding the page past its end, and a magnified page.
    expect(mayPutBack({ ...still, touching: true })).toBe(false);
    expect(mayPutBack({ ...still, zoomed: true })).toBe(false);
  });
});
