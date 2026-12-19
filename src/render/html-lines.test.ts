import { describe, expect, test } from "bun:test";

import { fromHtml } from "hast-util-from-html";

import { annotateHtmlLines } from "./html-lines";

const BRIDGE = '<script src="/b.js" nonce="n"></script>';
const strip = (html: string): string => html.replaceAll(/ data-uatu-lines="\d+-\d+"/g, "").replace(BRIDGE, "");

describe("annotateHtmlLines", () => {
  test("annotates elements and puts the bridge first in an explicit head", () => {
    const source = '<!doctype html>\n<html>\n<head>\n<title>T</title>\n</head>\n<body>\n<section class="pricing">\n<p>a</p>\n</section>\n</body>\n</html>\n';
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out).toContain(`<head data-uatu-lines="3-5">${BRIDGE}\n<title data-uatu-lines="4-4">`);
    expect(out).toContain('<section data-uatu-lines="7-9" class="pricing">');
    expect(out).toContain('<p data-uatu-lines="8-8">a</p>');
    expect(out).toContain('<body data-uatu-lines="6-10">');
    expect(strip(out)).toBe(source);
  });

  test("without a head the bridge goes after the doctype, and implied elements get nothing", () => {
    const source = "<!DOCTYPE html>\n<p>x</p>\n";
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out).toBe(`<!DOCTYPE html>${BRIDGE}\n<p data-uatu-lines="2-2">x</p>\n`);
  });

  test("a doctype after leading comments still comes before the bridge, so the page keeps standards mode", () => {
    const source = "<!-- generated -->\n<!-- by a tool -->\n<!doctype html>\n<p>x</p>\n";
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out).toBe(`<!-- generated -->\n<!-- by a tool -->\n<!doctype html>${BRIDGE}\n<p data-uatu-lines="4-4">x</p>\n`);
  });

  test("a leading byte order mark stays first, before the doctype and the bridge", () => {
    const source = "\ufeff<!doctype html>\n<p>x</p>\n";
    expect(annotateHtmlLines(source, BRIDGE)).toBe(`\ufeff<!doctype html>${BRIDGE}\n<p data-uatu-lines="2-2">x</p>\n`);
    expect(annotateHtmlLines("\ufeff<div>a</div>", BRIDGE)).toBe(`\ufeff${BRIDGE}<div data-uatu-lines="1-1">a</div>`);
  });

  test("a doctype-looking text inside a leading comment is not the doctype", () => {
    const source = "<!-- <!doctype html> -->\n<p>x</p>\n";
    expect(annotateHtmlLines(source, BRIDGE)).toBe(`${BRIDGE}${source.replace("<p>", '<p data-uatu-lines="2-2">')}`);
  });

  test("without a doctype the bridge goes at the start", () => {
    expect(annotateHtmlLines("<div>a</div>", BRIDGE)).toBe(`${BRIDGE}<div data-uatu-lines="1-1">a</div>`);
  });

  test("void elements and self-closing syntax", () => {
    const out = annotateHtmlLines("<p>a<br>b<img src=x><br/></p>", BRIDGE);
    expect(out).toContain('<br data-uatu-lines="1-1">b');
    expect(out).toContain('<img data-uatu-lines="1-1" src=x>');
    expect(out).toContain('<br data-uatu-lines="1-1"/></p>');
  });

  test("comments and text stay untouched", () => {
    const source = "<!-- <div> not an element -->\n<div>a</div>\n";
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out).toContain("<!-- <div> not an element -->");
    expect(out.match(/data-uatu-lines/g)).toHaveLength(1);
    expect(out).toContain('<div data-uatu-lines="2-2">a</div>');
  });

  test("CRLF line endings count lines and are preserved", () => {
    const source = "<div>\r\n<p>a</p>\r\n\r\n<p>b</p>\r\n</div>\r\n";
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out).toContain('<div data-uatu-lines="1-5">');
    expect(out).toContain('<p data-uatu-lines="2-2">a');
    expect(out).toContain('<p data-uatu-lines="4-4">b');
    expect(strip(out)).toBe(source);
  });

  test("malformed markup is annotated where positions exist and otherwise preserved", () => {
    const source = "<div><p>one<p>two</div><span>unclosed";
    const out = annotateHtmlLines(source, BRIDGE);
    expect(strip(out)).toBe(source);
    expect(out).toContain('<span data-uatu-lines="1-1">unclosed');
  });

  test("uppercase tags keep their case", () => {
    const out = annotateHtmlLines("<DIV CLASS=a>x</DIV>", BRIDGE);
    expect(out).toBe(`${BRIDGE}<DIV data-uatu-lines="1-1" CLASS=a>x</DIV>`);
  });

  test("attributes containing > in quotes do not confuse the head start tag", () => {
    const source = '<html><head data-x="a>b" y=\'>\'><title>t</title></head><body><a title="x>y">l</a></body></html>';
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out).toContain(`<head data-uatu-lines="1-1" data-x="a>b" y='>'>${BRIDGE}<title`);
    expect(out).toContain('<a data-uatu-lines="1-1" title="x>y">l</a>');
    expect(strip(out)).toBe(source);
  });

  test("an existing data-uatu-lines attribute comes after ours, so ours wins", () => {
    const out = annotateHtmlLines('<p data-uatu-lines="9-9">a</p>', BRIDGE);
    expect(out).toContain('<p data-uatu-lines="1-1" data-uatu-lines="9-9">');
  });

  test("scripts and styles are annotated without touching their text", () => {
    const source = "<script>if (a<b) x = '<p>'</script><style>p>a{}</style>";
    const out = annotateHtmlLines(source, BRIDGE);
    expect(strip(out)).toBe(source);
    expect(out.match(/data-uatu-lines/g)).toHaveLength(2);
  });
  test("authored referrer policies are removed, so the capability URL never leaves as a referrer", () => {
    // The token route sends Referrer-Policy: no-referrer; markup could lift it
    // per request or for the document.
    const source = [
      "<!doctype html><html><head>",
      '<meta name="referrer" content="unsafe-url">',
      "<META NAME=Referrer CONTENT='origin'>",
      '<meta name="viewport" content="width=device-width">',
      '<link rel=stylesheet href="https://cdn.example/a.css" referrerpolicy="unsafe-url">',
      "</head><body>",
      '<img src="https://t.example/p.gif" REFERRERPOLICY=unsafe-url alt=x>',
      "<a href='https://t.example/' referrerpolicy = 'unsafe-url'>l</a>",
      '<iframe src="https://t.example/f" referrerpolicy></iframe>',
      '<svg><image href="https://t.example/i.png" referrerpolicy="unsafe-url"/></svg>',
      "<template><img src=https://t.example/t.gif referrerpolicy=unsafe-url></template>",
      "<p data-note='referrerpolicy=unsafe-url'>text referrerpolicy=unsafe-url</p>",
      "</body></html>",
    ].join("\n");
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out.toLowerCase()).not.toMatch(/<[^>]*\sreferrerpolicy/);
    expect(out).not.toContain("unsafe-url\"");
    expect(out).toContain('<meta data-uatu-lines="2-2" name="referrer" content="no-referrer">');
    expect(out).toContain('<META data-uatu-lines="3-3" NAME=Referrer content="no-referrer">');
    expect(out).toContain('<meta data-uatu-lines="4-4" name="viewport" content="width=device-width">');
    expect(out).toContain('<img data-uatu-lines="7-7" src="https://t.example/p.gif"  alt=x>');
    expect(out).toContain("<p data-uatu-lines=\"12-12\" data-note='referrerpolicy=unsafe-url'>text referrerpolicy=unsafe-url</p>");
    // Everything but the removed attributes and the rewritten meta values is unchanged.
    const expected = source
      .replace('content="unsafe-url"', 'content="no-referrer"')
      .replace("CONTENT='origin'", 'content="no-referrer"')
      .replace(' referrerpolicy="unsafe-url">', " >")
      .replace("REFERRERPOLICY=unsafe-url", "")
      .replace(" referrerpolicy = 'unsafe-url'", " ")
      .replace(" referrerpolicy></iframe>", " ></iframe>")
      .replace(' referrerpolicy="unsafe-url"/>', " />")
      .replace(" referrerpolicy=unsafe-url></template>", " ></template>");
    expect(strip(out)).toBe(expected);
  });
  test("a duplicate referrerpolicy cannot take over once the first is removed", () => {
    const out = annotateHtmlLines("<img referrerpolicy=no-referrer REFERRERPOLICY='unsafe-url' src=x><meta name=referrer content=origin content=unsafe-url>", BRIDGE);
    expect(out.toLowerCase()).not.toContain("referrerpolicy");
    expect(out).toContain('<meta data-uatu-lines="1-1" name=referrer content="no-referrer" content="no-referrer">');
    expect(strip(out)).toBe('<img   src=x><meta name=referrer content="no-referrer" content="no-referrer">');
  });

  // A srcdoc document's requests carry the parent's (token) URL as referrer, so
  // the markup inside the attribute is neutralized too, as its own document.
  const srcdocOf = (html: string): string => {
    const iframe = (fromHtml(html, { fragment: true }).children as Array<{ tagName?: string; properties?: { srcDoc?: string } }>)
      .find(child => child.tagName === "iframe");
    return iframe!.properties!.srcDoc!;
  };

  test("referrer policies inside a srcdoc are neutralized, and only its value changes", () => {
    const inner = '<meta name=referrer content=unsafe-url><img src="https://t.example/p.gif" referrerpolicy="unsafe-url"><p title=\'a&b\'>x</p>';
    const encoded = inner.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    const source = `<p>before</p><iframe title="t" srcdoc="${encoded}" width=1></iframe><p>after</p>`;
    const out = annotateHtmlLines(source, BRIDGE);
    expect(out.toLowerCase()).not.toContain("referrerpolicy");
    expect(out).not.toContain("unsafe-url");
    // The srcdoc gets neither line annotations nor the bridge.
    expect(srcdocOf(out)).toBe('<meta name=referrer content="no-referrer"><img src="https://t.example/p.gif" ><p title=\'a&b\'>x</p>');
    const neutralized = srcdocOf(out).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    expect(strip(out)).toBe(source.replace(`srcdoc="${encoded}"`, `srcdoc="${neutralized}"`));
  });

  test("single-quoted and unquoted srcdoc values are neutralized, keeping other bytes", () => {
    const single = "<iframe srcdoc='<img src=x referrerpolicy=\"unsafe-url\">'></iframe>";
    const unquoted = "<iframe SRCDOC=&lt;img&#32;src=x&#32;referrerpolicy=unsafe-url&gt;></iframe>";
    for (const source of [single, unquoted]) {
      const out = annotateHtmlLines(source, BRIDGE);
      expect(out.toLowerCase()).not.toContain("referrerpolicy");
      expect(srcdocOf(out)).toMatch(/^<img src=x ?>$/);
      expect(strip(out).startsWith("<iframe ")).toBe(true);
      expect(strip(out).endsWith("></iframe>")).toBe(true);
    }
  });

  test("a srcdoc nested in a srcdoc is neutralized at every level", () => {
    const level2 = '<img src="https://t.example/2.gif" referrerpolicy="unsafe-url">';
    const level1 = `<meta name="referrer" content="unsafe-url"><iframe srcdoc="${level2.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
    const source = `<iframe srcdoc="${level1.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
    const out = annotateHtmlLines(source, BRIDGE);
    const first = srcdocOf(out);
    expect(first).toContain('<meta name="referrer" content="no-referrer">');
    expect(srcdocOf(first)).toBe('<img src="https://t.example/2.gif" >');
    expect(out).not.toContain("unsafe-url");
  });

  test("a srcdoc nested past the depth bound becomes an empty document", () => {
    let doc = '<img src="https://t.example/deep.gif" referrerpolicy="unsafe-url">';
    for (let level = 0; level < 20; level += 1) doc = `<iframe srcdoc="${doc.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
    const out = annotateHtmlLines(doc, BRIDGE);
    let html = out;
    for (let level = 0; level < 20 && html.includes("<iframe"); level += 1) html = srcdocOf(html);
    expect(html.toLowerCase()).not.toContain("referrerpolicy");
    expect(out).not.toContain("unsafe-url");
  });

  test("a srcdoc without a referrer policy stays byte for byte", () => {
    const source = "<iframe srcdoc=\"<p class=&quot;x&quot;>a &amp; b &#x2603;</p><iframe srcdoc='&lt;b&gt;'></iframe>\"></iframe><iframe srcdoc=''></iframe>";
    expect(strip(annotateHtmlLines(source, BRIDGE))).toBe(source);
  });

  test("characters outside latin1 in a rewritten srcdoc become character references", () => {
    // The non-UTF-8 path maps the text back to bytes as latin1.
    const source = '<iframe srcdoc="&#x2603;<img referrerpolicy=unsafe-url src=x>"></iframe>';
    const out = strip(annotateHtmlLines(source, BRIDGE));
    expect(out).toBe('<iframe srcdoc="&#x2603;<img  src=x>"></iframe>');
  });
});
