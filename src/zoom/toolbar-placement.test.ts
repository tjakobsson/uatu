import { describe, expect, test } from "bun:test";

import { betterPlacement, visiblePixels } from "./toolbar-placement";

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

describe("how much of a placed toolbar the reader sees", () => {
  test("covers that overlap are counted once: the union of what covers it, not their sum", () => {
    // A 100×48 toolbar under two overlapping headers, rows 0–20 and 10–30:
    // together they cover rows 0–30, leaving 18 of its 48 rows.
    const toolbar = box(0, 0, 100, 48);
    const view = box(-1000, -1000, 1000, 1000);
    expect(visiblePixels(toolbar, view, [box(0, 0, 100, 20), box(0, 10, 100, 30)])).toBe(100 * 18);
    // Clipped to the visible area first.
    expect(visiblePixels(toolbar, box(0, 0, 50, 1000), [box(0, 0, 100, 20)])).toBe(50 * 28);
    // A cover wholly inside another adds nothing.
    expect(visiblePixels(toolbar, view, [box(0, 0, 100, 30), box(10, 5, 20, 15)])).toBe(100 * 18);
  });

  test("pixels compare exactly up to floating-point rounding: within 1e-6 a tie, past it a win", () => {
    const base = { pixels: 6000, share: 0.6, controlWidthFraction: 1, whole: false };
    const larger = { ...base, share: 0.9 };
    // 5e-7 more pixels is rounding: the larger share decides.
    expect(betterPlacement({ ...base, pixels: 6000 + 5e-7 }, larger)).toBe(false);
    // 2e-6 more is a real difference: the pixels decide.
    expect(betterPlacement({ ...base, pixels: 6000 + 2e-6 }, larger)).toBe(true);
  });

  test("shares and control widths compare exactly up to floating-point rounding too: within 1e-6 a tie, past it a win", () => {
    const base = { pixels: 6000, share: 0.6, controlWidthFraction: 0.8, whole: false };
    // A share 5e-7 larger is rounding: the less squeezed controls decide.
    expect(betterPlacement({ ...base, share: 0.6 + 5e-7 }, { ...base, controlWidthFraction: 0.9 })).toBe(false);
    // 2e-6 larger is a real difference: the share decides.
    expect(betterPlacement({ ...base, share: 0.6 + 2e-6 }, { ...base, controlWidthFraction: 0.9 })).toBe(true);
    // Controls 5e-7 wider are a tie (neither is better); 2e-6 wider win.
    expect(betterPlacement({ ...base, controlWidthFraction: 0.8 + 5e-7 }, base)).toBe(false);
    expect(betterPlacement({ ...base, controlWidthFraction: 0.8 + 2e-6 }, base)).toBe(true);
  });

  test("more visible pixels win over a larger share, a tie going to the share, then to the less squeezed controls", () => {
    // A larger toolbar showing more of itself in pixels, though less of its share.
    const large = { pixels: 6000, share: 0.6, controlWidthFraction: 1, whole: false };
    const small = { pixels: 5000, share: 0.9, controlWidthFraction: 1, whole: false };
    expect(betterPlacement(large, small)).toBe(true);
    expect(betterPlacement(small, large)).toBe(false);
    // As many pixels: the larger share.
    expect(betterPlacement({ ...small, pixels: 6000 }, large)).toBe(true);
    // Pixels and share alike: the controls less squeezed.
    expect(betterPlacement({ ...large, controlWidthFraction: 0.8 }, large)).toBe(false);
    expect(betterPlacement(large, { ...large, controlWidthFraction: 0.8 })).toBe(true);
    // A fraction of a square pixel more is more, whatever the share says.
    expect(betterPlacement({ ...small, pixels: 6000.4 }, { ...large, share: 0.95 })).toBe(true);
    expect(betterPlacement({ ...large, share: 0.95 }, { ...small, pixels: 6000.4 })).toBe(false);
    // A place showing it whole, at full size, beats any other.
    expect(betterPlacement({ pixels: 1, share: 1, controlWidthFraction: 1, whole: true }, large)).toBe(true);
  });
});
