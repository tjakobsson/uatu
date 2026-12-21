import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { buildTextIndex, locateSpan, standInHolding, type TextIndex } from "./text-index";

function rootOf(html: string): HTMLElement {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return document.body as unknown as HTMLElement;
}

// Resolve a span the way the find bar does, then read the characters back out
// of the DOM nodes. If the mapping is right this reproduces the matched text
// exactly, which is the property that actually matters.
function textOfSpan(index: TextIndex, start: number, end: number): string | null {
  const located = locateSpan(index, { start, end });
  if (!located) {
    return null;
  }
  if (located.startNode === located.endNode) {
    return located.startNode.data.slice(located.startOffset, located.endOffset);
  }
  let out = located.startNode.data.slice(located.startOffset);
  let collecting = false;
  for (const entry of index.entries) {
    if (entry.node === located.startNode) {
      collecting = true;
      continue;
    }
    if (entry.node === located.endNode) {
      out += located.endNode.data.slice(0, located.endOffset);
      break;
    }
    if (collecting) {
      out += entry.node.data;
    }
  }
  return out;
}

describe("buildTextIndex", () => {
  test("flattens to the text a reader sees, in document order", () => {
    const index = buildTextIndex(rootOf(`<p>Hello <em>brave</em> world</p>`));
    expect(index.text).toBe("Hello brave world");
  });

  test("entries tile the string without gaps or overlap", () => {
    const index = buildTextIndex(rootOf(`<p>ab<b>cd</b>ef</p>`));
    expect(index.entries.map(e => [e.start, e.end])).toEqual([
      [0, 2],
      [2, 4],
      [4, 6],
    ]);
    expect(index.text).toBe("abcdef");
  });

  test("chrome marked data-find-skip is not a find target", () => {
    const index = buildTextIndex(
      rootOf(`<div class="chat-day-separator" data-find-skip><time>Today</time></div><p>today we shipped</p>`),
    );
    expect(index.text.trim()).toBe("today we shipped");
    expect(index.entries.every(entry => entry.node.data !== "Today")).toBe(true);
  });

  test("script, style, and template text is not reader-visible content", () => {
    const index = buildTextIndex(
      rootOf(`<p>before</p><script>secret</script><style>.x{}</style><p>after</p>`),
    );
    // Paragraphs are separate blocks, so the two survivors are not contiguous.
    expect(index.text).toBe("before\nafter");
    expect(index.text).not.toContain("secret");
  });

  test("hidden subtrees are excluded", () => {
    const index = buildTextIndex(rootOf(`<p>shown</p><div hidden><p>concealed</p></div>`));
    expect(index.text).toBe("shown");
  });

  test("SVG text is excluded — highlights cannot paint it", () => {
    // A rendered mermaid diagram. Counting matches we could never reveal
    // would be worse than not finding them.
    const index = buildTextIndex(
      rootOf(`<p>caption</p><svg><g><text>nodeLabel</text></g></svg>`),
    );
    expect(index.text).toBe("caption");
  });

  test("attribute values are never part of the text", () => {
    const index = buildTextIndex(
      rootOf(`<a href="https://example.com/secret" class="link">docs</a>`),
    );
    expect(index.text).toBe("docs");
    expect(index.text).not.toContain("example.com");
    expect(index.text).not.toContain("link");
  });
});

describe("locateSpan", () => {
  test("resolves a match inside a single text node", () => {
    const index = buildTextIndex(rootOf(`<p>Hello world</p>`));
    const start = index.text.indexOf("world");
    expect(textOfSpan(index, start, start + 5)).toBe("world");
  });

  test("resolves a match spanning element boundaries", () => {
    // Exactly the syntax-highlighted case: `const foo` split across spans.
    const index = buildTextIndex(
      rootOf(`<pre><code><span class="hljs-keyword">const</span><span> foo</span></code></pre>`),
    );
    const start = index.text.indexOf("const foo");
    const located = locateSpan(index, { start, end: start + "const foo".length });
    expect(located).not.toBeNull();
    expect(located!.startNode).not.toBe(located!.endNode);
    expect(textOfSpan(index, start, start + "const foo".length)).toBe("const foo");
  });

  test("a match spanning three nodes reassembles correctly", () => {
    const index = buildTextIndex(rootOf(`<p>ab<b>cd</b>ef</p>`));
    expect(textOfSpan(index, 1, 5)).toBe("bcde");
  });

  test("a match ending on a node boundary closes in that node", () => {
    const index = buildTextIndex(rootOf(`<p>ab<b>cd</b></p>`));
    const located = locateSpan(index, { start: 0, end: 2 });
    expect(located).not.toBeNull();
    // Not offset 0 of the following node, which would render zero-width.
    expect(located!.endNode.data).toBe("ab");
    expect(located!.endOffset).toBe(2);
  });

  test("a match starting on a node boundary opens in that node", () => {
    const index = buildTextIndex(rootOf(`<p>ab<b>cd</b></p>`));
    const located = locateSpan(index, { start: 2, end: 4 });
    expect(located!.startNode.data).toBe("cd");
    expect(located!.startOffset).toBe(0);
  });

  test("every offset round-trips through the mapping", () => {
    const index = buildTextIndex(rootOf(`<p>ab<b>cd</b>ef<i>gh</i></p>`));
    for (let start = 0; start < index.text.length; start += 1) {
      for (let end = start + 1; end <= index.text.length; end += 1) {
        expect(textOfSpan(index, start, end)).toBe(index.text.slice(start, end));
      }
    }
  });

  test("empty and out-of-bounds spans resolve to nothing", () => {
    const index = buildTextIndex(rootOf(`<p>abc</p>`));
    expect(locateSpan(index, { start: 1, end: 1 })).toBeNull();
    expect(locateSpan(index, { start: 2, end: 1 })).toBeNull();
    expect(locateSpan(index, { start: 3, end: 9 })).toBeNull();
  });

  test("an empty index resolves nothing", () => {
    const index = buildTextIndex(rootOf(``));
    expect(index.text).toBe("");
    expect(locateSpan(index, { start: 0, end: 1 })).toBeNull();
  });
});

describe("shadow trees", () => {
  // The Diff view renders into a `<diffs-container>` shadow root. Refusing to
  // descend left `#preview` with nothing but toolbar text, which made the
  // entire view unsearchable.
  function withShadow(): { root: HTMLElement; shadow: ShadowRoot } {
    const { document } = parseHTML(
      `<!doctype html><html><body><div id="preview"><div class="toolbar">UnifiedSplit</div><diffs-container></diffs-container></div></body></html>`,
    );
    const host = document.querySelector("diffs-container") as unknown as HTMLElement;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<div class="line">Added review-time edit.</div>`;
    return {
      root: document.querySelector("#preview") as unknown as HTMLElement,
      shadow: shadow as unknown as ShadowRoot,
    };
  }

  test("text inside a shadow root is indexed", () => {
    const { root } = withShadow();
    const index = buildTextIndex(root);
    expect(index.text).toContain("Added review-time edit.");
  });

  test("the shadow root is reported so its highlight styles can be installed", () => {
    const { root, shadow } = withShadow();
    const index = buildTextIndex(root);
    expect(index.shadowRoots).toContain(shadow);
  });

  test("a match inside the shadow tree resolves to its text node", () => {
    const { root } = withShadow();
    const index = buildTextIndex(root);
    const start = index.text.indexOf("review-time");
    expect(textOfSpan(index, start, start + "review-time".length)).toBe("review-time");
  });

  test("a document with no shadow trees reports none", () => {
    const index = buildTextIndex(rootOf(`<p>plain</p>`));
    expect(index.shadowRoots).toEqual([]);
  });
});

describe("block boundaries", () => {
  // Concatenating every text node makes visually separate blocks look like one
  // phrase. A reader seeing two paragraphs would be shown a "match" spanning
  // both, highlighted across a gap that is not there.
  test("a match cannot span two paragraphs", () => {
    const index = buildTextIndex(rootOf(`<p>foo</p><p>bar</p>`));
    expect(index.text).toBe("foo\nbar");
    expect(index.text).not.toContain("foobar");
  });

  test("inline elements stay contiguous — that is what makes highlighted code findable", () => {
    const index = buildTextIndex(
      rootOf(`<p><span class="hljs-keyword">const</span><span> foo</span></p>`),
    );
    expect(index.text).toBe("const foo");
  });

  test("list items are separate blocks", () => {
    const index = buildTextIndex(rootOf(`<ul><li>one</li><li>two</li></ul>`));
    expect(index.text.includes("onetwo")).toBe(false);
  });

  test("a line break separates text", () => {
    const index = buildTextIndex(rootOf(`<p>foo<br>bar</p>`));
    expect(index.text).toBe("foo\nbar");
  });

  test("a span that would cross a boundary resolves to nothing", () => {
    const index = buildTextIndex(rootOf(`<p>foo</p><p>bar</p>`));
    const start = index.text.indexOf("foo");
    // "foo\nbar" — a span covering the newline has no backing text node there.
    expect(locateSpan(index, { start, end: start + 7 })).toBeNull();
  });

  test("headings do not run into the paragraph after them", () => {
    const index = buildTextIndex(rootOf(`<h2>Title</h2><p>Body</p>`));
    expect(index.text).toBe("Title\nBody");
  });

  test("text after a block does not run into it", () => {
    // The boundary holds on the way out of a block too — `<div>foo</div>bar`
    // is two visual lines, not the phrase `foobar`.
    const index = buildTextIndex(rootOf(`<div>foo</div>bar`));
    expect(index.text).toBe("foo\nbar");
  });
});

describe("collapsed disclosures", () => {
  // A closed <details> shows only its summary; indexing the hidden body would
  // report matches the reader cannot see and let a project-search reveal
  // "succeed" while highlighting nothing visible.
  test("a closed details indexes only its summary", () => {
    const index = buildTextIndex(
      rootOf(`<details><summary>Metadata</summary><p>hidden token</p></details>`),
    );
    expect(index.text).toContain("Metadata");
    expect(index.text).not.toContain("hidden token");
  });

  test("an open details indexes its whole body", () => {
    const index = buildTextIndex(
      rootOf(`<details open><summary>Metadata</summary><p>hidden token</p></details>`),
    );
    expect(index.text).toContain("hidden token");
  });

  test("content after a closed details is still indexed", () => {
    const index = buildTextIndex(
      rootOf(`<details><summary>S</summary><p>secret</p></details><p>after</p>`),
    );
    expect(index.text).not.toContain("secret");
    expect(index.text).toContain("after");
  });
});

describe("stand-ins for content not rendered yet", () => {
  // Files changed stands in for a diff it has not drawn yet with the text
  // the diff will show; the index reads it in place of the placeholder.
  const standIn = (element: Element) => (element.hasAttribute("data-lines") ? element.getAttribute("data-lines")!.replaceAll("|", "\n") : null);

  test("a stand-in's text is read in order, in place of the element's children", () => {
    const index = buildTextIndex(
      rootOf(`<p>before</p><div data-lines="one|two"><p>Load diff</p></div><p>after</p>`),
      { standIn },
    );
    expect(index.text).toBe("before\none\ntwo\nafter");
    expect(index.standIns).toHaveLength(1);
    const [segment] = index.standIns;
    expect(index.text.slice(segment!.start, segment!.end)).toBe("one\ntwo");
  });

  test("its text has no node behind it: a match in it is held by the stand-in, never located", () => {
    const index = buildTextIndex(rootOf(`<p>two</p><div data-lines="one|two"></div>`), { standIn });
    const inStandIn = { start: index.text.lastIndexOf("two"), end: index.text.lastIndexOf("two") + 3 };
    expect(locateSpan(index, inStandIn)).toBeNull();
    expect(standInHolding(index, inStandIn)?.element.getAttribute("data-lines")).toBe("one|two");
    // The rendered occurrence is a node's, not the stand-in's.
    expect(standInHolding(index, { start: 0, end: 3 })).toBeNull();
    expect(locateSpan(index, { start: 0, end: 3 })).not.toBeNull();
  });

  test("a span reaching out of a stand-in belongs to none", () => {
    const index = buildTextIndex(rootOf(`<div data-lines="one"></div><p>after</p>`), { standIn });
    expect(standInHolding(index, { start: 1, end: 6 })).toBeNull();
  });

  test("the stand-in reads the same as the rendered rows it stands in for", () => {
    const rendered = buildTextIndex(rootOf(`<p>head</p><div><div>one</div><div>two</div></div><p>tail</p>`));
    const standing = buildTextIndex(rootOf(`<p>head</p><div data-lines="one|two|"></div><p>tail</p>`), { standIn });
    expect(standing.text).toBe(rendered.text);
  });

  test("a span across one of its line breaks belongs to none, as it would rendered", () => {
    const html = `<div data-lines="foo|bar|"></div>`;
    const standing = buildTextIndex(rootOf(html), { standIn });
    const rendered = buildTextIndex(rootOf(`<div><div>foo</div><div>bar</div></div>`));
    const across = { start: 0, end: "foo\nbar".length };
    expect(standInHolding(standing, across)).toBeNull();
    expect(locateSpan(rendered, across)).toBeNull();
    // Ending at the line break, not past it: still one line.
    expect(standInHolding(standing, { start: 0, end: 3 })?.element.getAttribute("data-lines")).toBe("foo|bar|");
    expect(standInHolding(standing, { start: 4, end: 7 })).not.toBeNull();
    // Starting on it: the newline is no line's text.
    expect(standInHolding(standing, { start: 3, end: 7 })).toBeNull();
  });

  test("an anchor element's content starts at the same offset standing in and rendered", () => {
    const standing = buildTextIndex(rootOf(`<p>head</p><div data-lines="one|two|"></div>`), { standIn, anchor: null });
    expect(standing.anchorStart).toBeNull();
    const standingRoot = rootOf(`<p>head</p><div data-lines="one|two|"></div>`);
    const standingAnchor = buildTextIndex(standingRoot, { standIn, anchor: standingRoot.querySelector("[data-lines]") });
    const renderedRoot = rootOf(`<p>head</p><div id="diff"><div>one</div><div>two</div></div>`);
    const rendered = buildTextIndex(renderedRoot, { standIn, anchor: renderedRoot.querySelector("#diff") });
    expect(standingAnchor.anchorStart).toBe("head\n".length);
    expect(rendered.anchorStart).toBe(standingAnchor.anchorStart);
    // An anchor the walk never reaches (hidden, or gone) has no start.
    const hiddenRoot = rootOf(`<p>head</p><div hidden><p id="gone">x</p></div>`);
    expect(buildTextIndex(hiddenRoot, { anchor: hiddenRoot.querySelector("#gone") }).anchorStart).toBeNull();
  });

  test("without a stand-in hook the children are read as before", () => {
    const index = buildTextIndex(rootOf(`<div data-lines="one"><p>Load diff</p></div>`));
    expect(index.text).toBe("Load diff");
    expect(index.standIns).toEqual([]);
  });
});
