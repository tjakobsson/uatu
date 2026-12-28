import { describe, expect, test } from "bun:test";

import { isRenderWrapperPath, pageResourcePath, renderPagePath, renderWrapperUrl } from "./render-wrapper-url";

describe("render wrapper URLs", () => {
  test("a page URL maps to its wrapper URL in the same token path", () => {
    expect(renderWrapperUrl("/s/w/html-view/TOK/xn/0/docs/a%20b.md")).toBe("/s/w/html-view/TOK/xn/__uatu/render?path=docs%2Fa%20b.md");
    expect(renderWrapperUrl("https://h/html-view/TOK/wn/12/flow.svg")).toBe("https://h/html-view/TOK/wn/__uatu/render?path=flow.svg");
    expect(renderWrapperUrl("/s/w/api/state")).toBeNull();
    expect(renderWrapperUrl("/html-view/TOK/zz/0/a.md")).toBeNull();
  });

  test("the path a view URL shows, for the wrapper and for pages", () => {
    expect(renderPagePath("https://h/s/w/html-view/TOK/xn/__uatu/render?path=docs%2Fguide.md")).toBe("docs/guide.md");
    expect(renderPagePath("https://h/s/w/html-view/TOK/w/0/site/other%20page.html")).toBe("site/other page.html");
    expect(renderPagePath("https://h/s/w/elsewhere")).toBeNull();
  });

  test("a page's resource maps to its path only within the page's token path and root", () => {
    const page = "https://h/s/w/html-view/TOK/w/0/site/index.html";
    expect(pageResourcePath(page, "https://h/s/w/html-view/TOK/w/0/site/style.css?v=2")).toBe("site/style.css");
    expect(pageResourcePath(page, "https://h/s/w/html-view/TOK/w/0/img/a%20b.png")).toBe("img/a b.png");
    expect(pageResourcePath(page, "https://h/s/w/html-view/TOK/w/1/site/style.css")).toBeNull();
    expect(pageResourcePath(page, "https://h/s/w/html-view/OTHER/w/0/site/style.css")).toBeNull();
    expect(pageResourcePath(page, "https://h/s/w/html-view/TOK/w/__uatu/bridge.js")).toBeNull();
    expect(pageResourcePath(page, "https://cdn.example/s/w/html-view/TOK/w/0/site/style.css")).toBeNull();
    expect(pageResourcePath("https://h/s/w/html-view/TOK/xn/__uatu/render?path=a.md", "https://h/s/w/html-view/TOK/xn/0/a.png")).toBeNull();
  });

  test("only Markdown, AsciiDoc and SVG go through the wrapper", () => {
    for (const name of ["a.md", "a.MARKDOWN", "a.adoc", "a.asciidoc", "a.svg"]) expect(isRenderWrapperPath(name), name).toBe(true);
    for (const name of ["a.html", "a.png", "a.asc", "md"]) expect(isRenderWrapperPath(name), name).toBe(false);
  });
});
