import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { preparePreviewHtml, previewImageSource, showsPreviewPlaceholder } from "./svg-images";

const saved = { document: globalThis.document, IntersectionObserver: globalThis.IntersectionObserver };

beforeEach(() => {
  const { document } = parseHTML(`<html><head><base href="http://127.0.0.1:4711/guides/"></head><body></body></html>`);
  (globalThis as any).document = document;
  (globalThis as any).IntersectionObserver = class {};
});

afterEach(() => {
  (globalThis as any).document = saved.document;
  (globalThis as any).IntersectionObserver = saved.IntersectionObserver;
});

// The visibility loader defers only what it always has: a source whose path,
// as written, ends in `.svg`. Zoom reads `figure%2Esvg` as an SVG; loading
// does not change for it.
test("only a source written as an SVG starts on the placeholder", () => {
  const content = preparePreviewHtml('<img src="./plain.svg?revision=1"><img src="./figure%2Esvg">');
  const [plain, encoded] = Array.from(content.querySelectorAll("img"));
  expect(plain!.getAttribute("src")).toStartWith("data:image/svg+xml,");
  expect(previewImageSource(plain!)).toBe("./plain.svg?revision=1");
  expect(encoded!.getAttribute("src")).toBe("./figure%2Esvg");
});

// A `<picture>` can pick a real SVG data URL, encoded as the placeholder is:
// only the loader's own placeholder counts as one.
test("a real percent-encoded SVG data URL on show is not the placeholder", () => {
  const content = preparePreviewHtml('<picture><source srcset="x"><img src="./fallback.svg"></picture>');
  const image = content.querySelector("img")!;
  const placeholder = image.getAttribute("src")!;
  const real = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>')}`;
  Object.defineProperty(image, "currentSrc", { configurable: true, get: () => shown });
  let shown = placeholder;
  expect(showsPreviewPlaceholder(image)).toBe(true);
  shown = real;
  expect(showsPreviewPlaceholder(image)).toBe(false);
});
