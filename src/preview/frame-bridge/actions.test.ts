import { describe, expect, test } from "bun:test";

import { classifyLink, parseKey, tokenPathOf } from "./actions";
import { dataUrlBytes, fitScale, SCREENSHOT_MAX_BYTES, SCREENSHOT_MAX_EDGE, shrinkFactor } from "./screenshot";

const PAGE = "https://hub.example/s/ws/html-view/TOKEN/wn/0/site/index.html";

describe("contained navigation", () => {
  test("the token path is read from the page URL", () => {
    expect(tokenPathOf(PAGE)).toBe("/s/ws/html-view/TOKEN/wn/");
    expect(tokenPathOf("https://hub.example/s/ws/api/state")).toBeNull();
  });

  test("workspace pages load in the render page; Markdown, AsciiDoc and SVG through the wrapper", () => {
    expect(classifyLink("other.html", PAGE)).toEqual({ kind: "page", url: "https://hub.example/s/ws/html-view/TOKEN/wn/0/site/other.html" });
    expect(classifyLink("../docs/guide.md#usage", PAGE)).toEqual({ kind: "page", url: "https://hub.example/s/ws/html-view/TOKEN/wn/__uatu/render?path=docs%2Fguide.md#usage" });
    expect(classifyLink("flow.svg", PAGE)).toEqual({ kind: "page", url: "https://hub.example/s/ws/html-view/TOKEN/wn/__uatu/render?path=site%2Fflow.svg" });
    expect(classifyLink("#pricing", PAGE)).toEqual({ kind: "hash", url: `${PAGE}#pricing` });
  });

  test("anything outside the view's token path is not followed", () => {
    for (const href of ["https://example.com/", "/s/ws/api/state", "/s/ws/html-view/OTHER/wn/0/x.html", "//evil.example/x", "javascript:alert(1)", "mailto:a@b.c"]) {
      expect(classifyLink(href, PAGE).kind, href).toBe("external-blocked");
    }
  });
});

describe("key names", () => {
  test("parse a key with optional modifiers", () => {
    expect(parseKey("Enter")).toEqual({ key: "Enter", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
    expect(parseKey("Shift+Tab")).toMatchObject({ key: "Tab", shiftKey: true });
    expect(parseKey("Control+a")).toMatchObject({ key: "a", ctrlKey: true });
    expect(parseKey("Control++")).toMatchObject({ key: "+", ctrlKey: true });
  });

  test("refuse unknown modifiers and malformed names", () => {
    for (const spec of ["Hyper+a", "enter key", "", "Shift+", "ctrl+a"]) expect(parseKey(spec), spec).toBeNull();
  });
});

describe("screenshot bounds", () => {
  test("the long edge fits the bound and small captures keep their size", () => {
    expect(fitScale(1280, 800)).toBe(1);
    expect(fitScale(1280, 6000) * 6000).toBeCloseTo(SCREENSHOT_MAX_EDGE);
    expect(fitScale(4000, 1000) * 4000).toBeCloseTo(SCREENSHOT_MAX_EDGE);
  });

  test("an oversized PNG is shrunk with margin until it fits", () => {
    expect(dataUrlBytes("data:image/png;base64,iVBORw0KGgo=")).toBe(8);
    const factor = shrinkFactor(SCREENSHOT_MAX_BYTES * 4);
    expect(factor).toBeLessThan(0.5);
    expect(shrinkFactor(SCREENSHOT_MAX_BYTES + 1)).toBeLessThanOrEqual(0.9);
  });
});
