import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { buildSnapshot, createRefTable, elementHint, HINT_CLASS_MAX, HINT_ID_MAX, SNAPSHOT_MAX_LINES, STALE_REF_MESSAGE } from "./snapshot";

const PAGE = `<!doctype html><html><body data-uatu-lines="1-30">
<header data-uatu-lines="2-4"><h1 data-uatu-lines="3-3">Pricing</h1><nav aria-label="Site"><a href="index.html">Home</a></nav></header>
<main>
  <article class="card" aria-label="Pro plan" data-uatu-lines="8-12"><p>Pro plan for <b>teams</b></p><button data-uatu-lines="11-11">Buy</button></article>
  <label>Name <input id="name" type="text" value="Ada"></label>
  <label for="pw">Password</label><input id="pw" type="password" value="secret">
  <input type="checkbox" aria-label="Agree" checked>
  <select aria-label="Plan"><option value="a">Alpha</option><option value="b" selected>Beta</option></select>
  <ul><li>one</li><li>two</li></ul>
  <img src="logo.png" alt="Logo"><img src="spacer.png" alt="">
  <div>Loose <span>words</span></div>
  <p hidden>Hidden text</p><div aria-hidden="true"><button>Ghost</button></div>
  <script>var x = 1;</script>
</main></body></html>`;

describe("render snapshot", () => {
  const { document } = parseHTML(PAGE);
  const refs = createRefTable("test");
  const { outline, truncated } = buildSnapshot(document.body, refs);
  const lines = outline.split("\n");

  test("lists headings, landmarks, text, links, buttons, fields and images with refs and source lines", () => {
    expect(truncated).toBe(false);
    expect(lines[0]).toBe("- banner [ref=teste1] (lines 2-4)");
    expect(outline).toContain('  - heading 1 "Pricing" [ref=teste2] (lines 3-3)');
    expect(outline).toContain('  - navigation "Site" [ref=');
    expect(outline).toContain('    - link "Home" → index.html [ref=');
    expect(outline).toMatch(/- main \[ref=test\w+\] \(lines 1-30\)/);
    expect(outline).toMatch(/  - article "Pro plan" <article\.card> \[ref=\w+\] \(lines 8-12\)/);
    expect(outline).toMatch(/    - text "Pro plan for teams" \[ref=\w+\] \(lines 8-12\)/);
    expect(outline).toMatch(/    - button "Buy" \[ref=\w+\] \(lines 11-11\)/);
    expect(outline).toContain('textbox "Name" value="Ada" <input#name> [ref=');
    expect(outline).toContain('textbox "Password" value=(hidden)');
    expect(outline).toContain('checkbox "Agree" checked');
    expect(outline).toContain('combobox "Plan" selected="Beta"');
    expect(outline).toContain('    - listitem "two"');
    expect(outline).toContain('img "Logo"');
    expect(outline).toContain('text "Loose"');
    expect(outline).toContain('text "words"');
  });

  test("skips hidden, aria-hidden, decorative and script content", () => {
    expect(outline).not.toContain("Hidden text");
    expect(outline).not.toContain("Ghost");
    expect(outline).not.toContain("var x");
    expect(outline).not.toContain("spacer");
  });

  test("refs name their element within a load and nothing after it", () => {
    const button = document.querySelector("button")!;
    const ref = /button "Buy" \[ref=(\w+)\]/.exec(outline)![1]!;
    expect(refs.lookup(ref)).toBe(button);
    expect(buildSnapshot(document.body, refs).outline).toContain(`button "Buy" [ref=${ref}]`);
    // A new load draws a new table (and prefix): the old ref names nothing.
    expect(createRefTable("next").lookup(ref)).toBeNull();
    button.remove();
    expect(refs.lookup(ref)).toBeNull();
    expect(STALE_REF_MESSAGE(ref)).toContain("take a fresh render_snapshot");
  });

  test("the outline is bounded and says it was cut", () => {
    const { document: long } = parseHTML(`<html><body>${Array.from({ length: SNAPSHOT_MAX_LINES + 50 }, (_, index) => `<p>Line ${index}</p>`).join("")}</body></html>`);
    const snapshot = buildSnapshot(long.body, createRefTable("long"));
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.outline.split("\n")).toHaveLength(SNAPSHOT_MAX_LINES + 1);
    expect(snapshot.outline.split("\n").at(-1)).toContain("outline truncated");
  });
});

describe("render snapshot element hints", () => {
  test("names an element's tag, id and first two classes, and nothing for a bare element", () => {
    const { document } = parseHTML(`<html><body>
      <p id="clicks">Clicks: 0</p>
      <button class="btn primary large" id="buy" data-secret="token" title="Buy now">Buy</button>
      <div class="note">Loose words</div>
      <p>Plain</p>
    </body></html>`);
    const { outline } = buildSnapshot(document.body, createRefTable("hint"));
    expect(outline).toMatch(/^- text "Clicks: 0" <p#clicks> \[ref=hinte\d+\]$/m);
    expect(outline).toMatch(/^- button "Buy" <button#buy\.btn\.primary> \[ref=hinte\d+\]$/m);
    expect(outline).toMatch(/^- text "Loose words" <div\.note> \[ref=hinte\d+\]$/m);
    expect(outline).toMatch(/^- text "Plain" \[ref=hinte\d+\]$/m);
    // Only id and class: no other attribute value reaches the outline.
    expect(outline).not.toContain("token");
    expect(outline).not.toContain("large");
  });

  test("clips long ids and classes, skips unsafe ones, and gives Uatu's own markup none", () => {
    const { document } = parseHTML(`<html><body>
      <p id="${"i".repeat(100)}" class="${"c".repeat(100)}">Long</p>
      <p id="a b<c>" class="ok">Odd id</p>
      <article class="markdown-body uatu-render-page"><p>Wrapped</p></article>
    </body></html>`);
    const [long, odd] = Array.from(document.querySelectorAll("p"));
    expect(elementHint(long!)).toBe(`<p#${"i".repeat(HINT_ID_MAX - 1)}….${"c".repeat(HINT_CLASS_MAX - 1)}…>`);
    expect(elementHint(odd!)).toBe("<p.ok>");
    expect(elementHint(document.querySelector("article")!)).toBe("");
  });

  test("leaves out an id or class holding the hint's own separators", () => {
    const { document } = parseHTML(`<html><body><p id="module-foo.bar" class="w-1.5 c#1 ok">Dotted</p></body></html>`);
    expect(elementHint(document.querySelector("p")!)).toBe("<p.ok>");
  });
});

describe("render snapshot of display:contents", () => {
  test("walks the children of a display:contents element without describing it", () => {
    const { document, window } = parseHTML(`<html><body>
      <div style="display:contents"><button>Inside</button><p>Visible words</p></div>
      <ul style="display:contents"><li>contents item</li></ul>
      <p style="display:contents">Loose paragraph</p>
      <div style="display:none"><button>Gone</button></div>
    </body></html>`);
    // linkedom has no layout: emulate the browser, where checkVisibility is
    // false for a display:contents element (it has no box) and for anything
    // inside display:none.
    const displayOf = (element: Element) => (element as unknown as { style: { display: string } }).style?.display ?? "";
    (window as unknown as { getComputedStyle: (element: Element) => { display: string } }).getComputedStyle = element => ({ display: displayOf(element) });
    const proto = Object.getPrototypeOf(Object.getPrototypeOf(document.body)) as { checkVisibility?: () => boolean };
    let probe: Element | null;
    proto.checkVisibility = function (this: Element) {
      if (displayOf(this) === "contents") return false;
      for (probe = this; probe; probe = probe.parentElement) if (displayOf(probe) === "none") return false;
      return true;
    };
    try {
      const { outline } = buildSnapshot(document.body, createRefTable("dc"));
      expect(outline).toContain('- button "Inside"');
      expect(outline).toContain('- text "Visible words"');
      expect(outline).toContain('- listitem "contents item"');
      expect(outline).not.toContain("- list ");
      expect(outline).toContain('- text "Loose paragraph"');
      expect(outline).not.toContain("Gone");
    } finally {
      delete proto.checkVisibility;
    }
  });
});
