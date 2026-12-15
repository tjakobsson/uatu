import { describe, expect, test } from "bun:test";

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
});
