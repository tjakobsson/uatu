import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { bridgeRect, describeElement, elementPath, linesFor } from "./selection";
import { createViolationFilter, summarizeViolation } from "./violations";

const { document } = parseHTML(`<!doctype html><html><body data-uatu-lines="1-40">
  <main data-uatu-lines="2-30"><section class="pricing wide extra" data-uatu-lines="5-12"><h2 data-uatu-lines="6-6">Plans</h2><span>new</span></section>
  <div id="app"><p class="a"><em>deep</em></p></div><p data-uatu-lines="0-3">bad</p></main></body></html>`);

describe("element path", () => {
  test("starts below <body> with at most two classes per segment", () => {
    expect(elementPath(document.querySelector("h2")!)).toBe("main > section.pricing.wide > h2");
  });

  test("stops at the nearest id", () => {
    expect(elementPath(document.querySelector("em")!)).toBe("div#app > p.a > em");
  });

  test("starts below a given root (the preview's rendered pane)", () => {
    expect(elementPath(document.querySelector("h2")!, document.querySelector("main"))).toBe("section.pricing.wide > h2");
  });
});

describe("picked elements", () => {
  test("report their text, path and nearest lines", () => {
    expect(describeElement(document.querySelector("h2")!)).toEqual({
      text: "Plans", truncated: false, elementPath: "main > section.pricing.wide > h2", lines: { start: 6, end: 6 },
    });
  });

  test("rectangles are whole pixels within the protocol bounds", () => {
    expect(bridgeRect({ left: -3.4, top: 10.6, width: 20.2, height: -1 })).toEqual({ x: -3, y: 11, width: 20, height: 0 });
    expect(bridgeRect({ left: 1e9, top: Number.NaN, width: 1, height: 1 })).toEqual({ x: 1_000_000, y: 0, width: 1, height: 1 });
  });
});

describe("source lines", () => {
  test("come from the element or its nearest traced ancestor", () => {
    expect(linesFor(document.querySelector("h2"))).toEqual({ start: 6, end: 6 });
    expect(linesFor(document.querySelector("span"))).toEqual({ start: 5, end: 12 });
    expect(linesFor(document.querySelector("em"))).toEqual({ start: 2, end: 30 });
    expect(linesFor(null)).toBeNull();
  });

  test("an invalid attribute gives no lines", () => {
    expect(linesFor(document.querySelector("p[data-uatu-lines]"))).toBeNull();
  });
});

describe("violation reports", () => {
  test("summarize the effective directive and blocked URL", () => {
    expect(summarizeViolation({ effectiveDirective: "img-src", blockedURI: "https://cdn.example/a.png" }))
      .toEqual({ directive: "img-src", blockedUrl: "https://cdn.example/a.png" });
    expect(summarizeViolation({ violatedDirective: "script-src 'nonce-x'", blockedURI: "inline" }))
      .toEqual({ directive: "script-src", blockedUrl: "inline" });
    expect(summarizeViolation({ effectiveDirective: "img-src", blockedURI: "x".repeat(5000) }).blockedUrl).toHaveLength(2048);
  });

  test("pass each distinct report once, up to the cap", () => {
    const pass = createViolationFilter(2);
    const a = { directive: "img-src", blockedUrl: "a" };
    expect(pass(a)).toBe(true);
    expect(pass({ ...a })).toBe(false);
    expect(pass({ directive: "img-src", blockedUrl: "b" })).toBe(true);
    expect(pass({ directive: "img-src", blockedUrl: "c" })).toBe(false);
  });
});
