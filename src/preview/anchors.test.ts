import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { buildInPageAnchorUrl, clickedAnchor } from "./anchor-url";

// The full in-page click handler installs at module load on the live #preview
// element and is exercised end-to-end in tests/e2e/asciidoc.e2e.ts (TOC click
// regression). Here we cover the URL-construction helper that decides what
// shape gets pushed onto the history stack — the bit that determines whether
// the back button has the right destination.

describe("buildInPageAnchorUrl", () => {
  test("composes pathname + search + #fragment for a simple id", () => {
    const url = buildInPageAnchorUrl({ pathname: "/asciidoc-cheatsheet.adoc", search: "" }, "section");
    expect(url).toBe("/asciidoc-cheatsheet.adoc#section");
  });

  test("preserves the query string when one is present", () => {
    const url = buildInPageAnchorUrl(
      { pathname: "/guides/setup.md", search: "?repository=root" },
      "installation",
    );
    expect(url).toBe("/guides/setup.md?repository=root#installation");
  });

  test("percent-encodes fragment ids that contain characters needing encoding", () => {
    const url = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "héllo wörld");
    expect(url).toBe("/doc.md#h%C3%A9llo%20w%C3%B6rld");
  });

  test("ASCII-safe ids pass through unencoded", () => {
    // The handler decodes the id via decodeURIComponent before calling us, so
    // the input here is always the *decoded* form. Ids made of unreserved
    // characters round-trip without picking up extra percent-escapes.
    const url = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "user-content-section_a");
    expect(url).toBe("/doc.md#user-content-section_a");
  });
});

describe("in-page anchor push decision", () => {
  // The handler pushes iff `targetUrl !== currentUrl`. These tests verify the
  // contract that drives the de-dup guard.

  test("clicking a different fragment changes the URL", () => {
    const current = "/doc.md";  // no hash
    const target = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "x");
    expect(target).not.toBe(current);
  });

  test("clicking the same fragment twice produces the same URL", () => {
    const target1 = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "x");
    const target2 = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "x");
    expect(target1).toBe(target2);
  });

  test("clicking a different fragment produces a different URL", () => {
    const target1 = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "x");
    const target2 = buildInPageAnchorUrl({ pathname: "/doc.md", search: "" }, "y");
    expect(target1).not.toBe(target2);
  });
});

describe("the link a preview click is for", () => {
  // The element classes the decision reads are the page's: linkedom's here,
  // put back after.
  const GLOBALS = ["HTMLElement", "HTMLImageElement"] as const;
  let saved: (readonly [string, PropertyDescriptor | undefined])[] = [];
  let document: Document;
  beforeEach(() => {
    saved = GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    const page = parseHTML('<a id="link" href="#x"><span id="text">Text</span><img id="plain" src="a.png" alt=""><img id="map" src="map.png" ismap alt=""></a>');
    for (const key of GLOBALS) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (page.window as unknown as Record<string, unknown>)[key] });
    document = page.document as unknown as Document;
    // The reflection of `ismap` a browser gives, which linkedom does not.
    for (const image of Array.from(document.querySelectorAll("img"))) Object.defineProperty(image, "isMap", { value: image.hasAttribute("ismap") });
  });
  afterEach(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  const clickOn = (id: string, handled = false) => {
    const event = new (document.defaultView as unknown as typeof globalThis).Event("click", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: document.getElementById(id) });
    if (handled) event.preventDefault();
    return event as MouseEvent;
  };

  test("is the anchor the click landed in", () => {
    expect(clickedAnchor(clickOn("text"))).toBe(document.getElementById("link") as HTMLAnchorElement);
    expect(clickedAnchor(clickOn("plain"))).toBe(document.getElementById("link") as HTMLAnchorElement);
  });

  test("is none for a click a handler nearer the target already took (a linked image opening the viewer)", () => {
    expect(clickedAnchor(clickOn("text", true))).toBeNull();
  });

  test("is none for a click on a server-side image map: the browser's navigation carries the point clicked", () => {
    expect(clickedAnchor(clickOn("map"))).toBeNull();
  });
});
