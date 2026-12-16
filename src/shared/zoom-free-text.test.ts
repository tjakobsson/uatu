import { describe, expect, test } from "bun:test";

import { keepTextControlsZoomFree } from "./zoom-free-text";

function page(layoutWidth: number, reading: { scale: number; width: number } | null, widths?: { inner: number; css: number }) {
  const properties = new Map<string, string>();
  let writes = 0;
  const viewport = reading ? Object.assign(new EventTarget(), reading) : null;
  const win = Object.assign(new EventTarget(), {
    visualViewport: viewport,
    innerWidth: widths?.inner,
    matchMedia: (query: string) => ({ matches: (widths?.css ?? layoutWidth) >= Number(query.match(/\d+/)?.[0]) }),
  });
  const doc = { documentElement: {
    clientWidth: layoutWidth,
    style: {
      setProperty: (name: string, value: string) => { writes++; properties.set(name, value); },
      removeProperty: (name: string) => { writes++; properties.delete(name); return ""; },
    },
  } };
  keepTextControlsZoomFree(doc, win as never);
  return {
    size: () => properties.get("--zoom-free-text"),
    restScale: () => properties.get("--rest-scale"),
    writes: () => writes,
    report(next: { scale: number; width: number }) { Object.assign(viewport!, next); viewport!.dispatchEvent(new Event("resize")); },
    /** The viewport changes with no viewport event, and the page then finishes loading. */
    settle(next: { scale: number; width: number }) { Object.assign(viewport!, next); win.dispatchEvent(new Event("load")); },
    resizeLayout(width: number) { doc.documentElement.clientWidth = width; win.dispatchEvent(new Event("resize")); },
  };
}

describe("the text size that does not zoom on focus", () => {
  test("a page that rests at scale 1 keeps the stylesheet's 16px", () => {
    expect(page(466, { scale: 1, width: 466 }).size()).toBeUndefined();
    expect(page(1194, null).size()).toBeUndefined();
  });

  test("a scrollbar and overflow give different resting scales at the same visible width", () => {
    const reading = { scale: 1, width: 390 };
    expect(page(390, { ...reading }, { inner: 404, css: 404 }).restScale()).toBeUndefined();
    expect(page(390, { ...reading }, { inner: 404, css: 390 }).restScale()).toBe("0.965");
  });

  test("a page that rests at 0.75 needs 16 points on the glass: 21.34px", () => {
    // An iPhone Duo, installed and unfolded: 892 layout pixels on a 669 point screen.
    expect(page(892, { scale: 0.75, width: 892 }).size()).toBe("21.34px");
  });

  test("the resting scale goes on the root for the inset correction, only below 1", () => {
    expect(page(892, { scale: 0.75, width: 892 }).restScale()).toBe("0.75");
    expect(page(466, { scale: 1, width: 466 }).restScale()).toBeUndefined();
    expect(page(446, { scale: 1.5, width: 446 }).restScale()).toBeUndefined();
    const duo = page(892, { scale: 0.75, width: 892 });
    duo.report({ scale: 1, width: 892 });
    expect(duo.restScale()).toBeUndefined();
  });

  test("the size comes from the scale as reported, rounded up, so it is never under 16 points", () => {
    // 16px at 0.996 would be 15.94 points.
    const near = page(466, { scale: 0.996, width: 466 });
    expect(near.size()).toBe("16.07px");
    expect(near.restScale()).toBeUndefined();
    // Rounded to 0.75 first, 21.34px is 15.996 points here.
    const duo = page(892, { scale: 0.7496, width: 892 });
    expect(duo.size()).toBe("21.35px");
    expect(Number.parseFloat(duo.size()!) * 0.7496).toBeGreaterThanOrEqual(16);
    expect(duo.restScale()).toBe("0.75");
    // 1 less a float's error is 1.
    expect(page(466, { scale: 1 - 1e-12, width: 466 }).size()).toBeUndefined();
  });

  test("a page that rests above 1 keeps 16px", () => {
    expect(page(446, { scale: 1.5, width: 446 }).size()).toBeUndefined();
  });

  test("loaded while zoomed, the resting scale is worked out from the widths", () => {
    // iOS already zoomed to 1.0 for a focused field: 669 of 892 pixels visible.
    expect(page(892, { scale: 1, width: 669 }).size()).toBe("21.34px");
    // A normal page pinched to 2x rests at 1.
    expect(page(466, { scale: 2, width: 233 }).size()).toBeUndefined();
  });

  test("a zoom and the readings in the middle of one do not move the size", () => {
    const duo = page(892, { scale: 0.75, width: 892 });
    const before = duo.writes();
    // The reported scale lags the rectangle while iOS animates.
    duo.report({ scale: 0.87, width: 773 });
    duo.report({ scale: 0.97, width: 687 });
    duo.report({ scale: 1, width: 669 });
    duo.report({ scale: 0.75, width: 892 });
    expect(duo.size()).toBe("21.34px");
    expect(duo.writes()).toBe(before);
  });

  test("a page whose resting scale changes follows it", () => {
    const duo = page(892, { scale: 0.75, width: 892 });
    duo.resizeLayout(669);
    duo.report({ scale: 1, width: 669 });
    expect(duo.size()).toBeUndefined();
  });

  test("a scale that settles after the first script ran is picked up", () => {
    // What an iPhone Duo's Safari reported: 1 while the page's script ran, 0.75 by load.
    const duo = page(509, { scale: 1, width: 509 });
    expect(duo.size()).toBeUndefined();
    duo.settle({ scale: 0.75, width: 509 });
    expect(duo.size()).toBe("21.34px");
  });

  test("its source stands alone, as the Hub's pages embed it", () => {
    const properties = new Map<string, string>();
    const doc = { documentElement: { clientWidth: 621, style: { setProperty: (name: string, value: string) => properties.set(name, value), removeProperty: (name: string) => properties.delete(name) } } };
    const win = Object.assign(new EventTarget(), { visualViewport: Object.assign(new EventTarget(), { scale: 0.75, width: 621 }) });
    new Function("doc", "win", `(${keepTextControlsZoomFree.toString()})(doc, win);`)(doc, win);
    expect(properties.get("--zoom-free-text")).toBe("21.34px");
  });
});
