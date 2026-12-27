import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { HUB_PUBLIC_HOST_HEADER } from "../session-contract/headers";
import { htmlViewRefusal } from "../session-contract/html-view-refusal";
import { SESSION_HTML_VIEW_PREFIX } from "../session-contract/paths";
import { createHtmlViewHandler, HTML_VIEW_SEGMENT, htmlViewCsp, mintHtmlViewUrl, type HtmlViewMode } from "./html-view";
import { transformHtmlViewPage } from "./html-view-bridge";
import { createHtmlViewTokenTable, HTML_VIEW_TOKEN_IDLE_MS } from "./html-view-tokens";
import type { WatchEntry } from "./roots";

const BASE = "/s/test/";
let site: string;
let other: string;
let entries: WatchEntry[];

beforeAll(async () => {
  site = await mkdtemp(path.join(os.tmpdir(), "uatu-html-view-"));
  other = await mkdtemp(path.join(os.tmpdir(), "uatu-html-view-other-"));
  await mkdir(path.join(site, "img"));
  await writeFile(path.join(site, "index.html"), "<!doctype html><html><head><link rel=stylesheet href=style.css></head><body><h1>Hi</h1></body></html>");
  await writeFile(path.join(site, "style.css"), "h1 { color: red; }");
  await writeFile(path.join(site, "img", "logo.png"), "png-bytes");
  await writeFile(path.join(site, "secret.txt"), "ignored by the project");
  await mkdir(path.join(site, ".git"));
  await writeFile(path.join(site, ".git", "config"), "[core]");
  await writeFile(path.join(other, "page.html"), "<p>other root</p>");
  await mkdir(path.join(site, "docs"));
  await writeFile(path.join(site, "docs", "guide.md"), "# Guide");
  await writeFile(path.join(site, "docs", "flow chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(path.join(site, "hidden.md"), "# hidden");
  await writeFile(path.join(site, ".uatu.json"), JSON.stringify({ ignore: { exclude: ["secret.txt", "hidden.md"] } }));
  entries = [{ kind: "dir", absolutePath: site }, { kind: "dir", absolutePath: other }];
});

afterAll(async () => {
  await rm(site, { recursive: true, force: true });
  await rm(other, { recursive: true, force: true });
});

function setup() {
  let now = 1_000_000;
  const tokens = createHtmlViewTokenTable({ now: () => now });
  const handler = createHtmlViewHandler({ tokens, getPolicy: () => ({ entries }), basePath: BASE, newNonce: () => "NONCE" });
  const mint = (documentId: string, mode: HtmlViewMode = "w") => mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId, mode })!;
  const get = (pathname: string, init: RequestInit = {}) => handler(new Request(`http://127.0.0.1:4711${pathname}`, init));
  return { tokens, handler, mint, get, advance: (ms: number) => { now += ms; } };
}

const tokenOf = (url: string) => url.split("/")[4]!;

describe("html view route", () => {
  test("the route segment is the one the session contract classifies", () => {
    expect(SESSION_HTML_VIEW_PREFIX).toBe(`/${HTML_VIEW_SEGMENT}/`);
  });

  test("serves a valid file under its token path", async () => {
    const { mint, get } = setup();
    const url = mint(path.join(site, "index.html"));
    expect(url).toMatch(/^\/s\/test\/html-view\/[A-Za-z0-9_-]{43}\/w\/0\/index\.html$/);
    const response = await get(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("<h1>Hi</h1>");
  });

  test("relative assets resolve under the same token path, nested ones included", async () => {
    const { mint, get } = setup();
    const page = mint(path.join(site, "index.html"));
    const css = await get(new URL("style.css", `http://h${page}`).pathname);
    expect(css.status).toBe(200);
    expect(await css.text()).toBe("h1 { color: red; }");
    const logo = await get(new URL("img/logo.png", `http://h${page}`).pathname);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/png");
  });

  test("HEAD answers headers without a body", async () => {
    const { mint, get } = setup();
    const response = await get(mint(path.join(site, "index.html")), { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(await response.text()).toBe("");
  });

  test("an unknown token is refused with no file content", async () => {
    const { get } = setup();
    const response = await get(`${BASE}html-view/${"A".repeat(43)}/w/0/index.html`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("<h1>Hi</h1>");
  });

  test("a token for another root is refused", async () => {
    const { mint, get } = setup();
    const url = mint(path.join(other, "page.html"));
    expect(url).toContain("/w/1/page.html");
    const response = await get(url.replace("/w/1/page.html", "/w/0/index.html"));
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("<h1>Hi</h1>");
  });

  test("an expired token: navigations get the expired page, subresources a plain 404", async () => {
    const { mint, get, advance } = setup();
    const page = mint(path.join(site, "index.html"));
    advance(HTML_VIEW_TOKEN_IDLE_MS);
    const navigation = await get(page, { headers: { "sec-fetch-dest": "document" } });
    expect(navigation.status).toBe(404);
    expect(navigation.headers.get("content-type")).toContain("text/html");
    const body = await navigation.text();
    expect(body).toContain("This link expired");
    expect(body).toContain("Reopen the page from Uatu");
    expect(navigation.headers.get("content-security-policy")).toContain("sandbox");
    // No Fetch Metadata: an HTML Accept marks a navigation.
    expect(await (await get(page, { headers: { accept: "text/html,*/*" } })).text()).toContain("This link expired");
    const asset = await get(page.replace("index.html", "style.css"), { headers: { "sec-fetch-dest": "style" } });
    expect(asset.status).toBe(404);
    expect(await asset.text()).not.toContain("expired");
  });

  test("each accepted request slides the token's expiry", async () => {
    const { mint, get, advance } = setup();
    const page = mint(path.join(site, "index.html"));
    advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect((await get(page)).status).toBe(200);
    advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect((await get(page)).status).toBe(200);
  });

  test("denied and ignored paths stay unavailable", async () => {
    const { mint, get } = setup();
    const page = mint(path.join(site, "index.html"));
    for (const target of ["secret.txt", ".git/config", "%2e%2e/escape.html", "missing.html"]) {
      const response = await get(page.replace("index.html", target));
      expect(response.status, target).toBe(404);
    }
  });

  test("mutating methods are refused without touching the workspace", async () => {
    const { mint, get, tokens } = setup();
    const page = mint(path.join(site, "index.html"));
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await get(page, { method, body: "x" });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
    expect(tokens.size).toBe(1);
  });

  test("malformed paths are 404", async () => {
    const { mint, get } = setup();
    const token = tokenOf(mint(path.join(site, "index.html")));
    for (const pathname of [`${BASE}html-view/${token}/z/0/index.html`, `${BASE}html-view/${token}/w/01/index.html`, `${BASE}html-view/${token}/w/0/`, `${BASE}html-view/${token}/w`]) {
      expect((await get(pathname)).status, pathname).toBe(404);
    }
  });

  test("the headers in all four modes", async () => {
    const { mint, get } = setup();
    for (const mode of ["w", "x", "wn", "xn"] as const) {
      const page = mint(path.join(site, "index.html"), mode);
      const token = tokenOf(page);
      const hostPath = `127.0.0.1:4711${BASE}html-view/${token}/${mode}/`;
      const source = `http://${hostPath} https://${hostPath}`;
      const html = await get(page);
      const css = await get(page.replace("index.html", "style.css"));
      for (const response of [html, css]) {
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        expect(response.headers.get("cache-control")).toBe("no-cache");
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(response.headers.get("access-control-allow-credentials")).toBeNull();
      }
      const workspace = `default-src ${source} 'unsafe-inline' 'unsafe-eval' data: blob:`;
      const external = "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'";
      const network = mode.startsWith("w") ? workspace : external;
      const expected = mode.endsWith("n")
        ? `sandbox allow-scripts; ${network}; script-src 'nonce-NONCE'; frame-src ${source}; child-src ${source}; object-src ${source}; worker-src 'none'`
        : `sandbox allow-scripts; ${network}`;
      expect(html.headers.get("content-security-policy"), mode).toBe(expected);
      expect(css.headers.get("content-security-policy"), mode).toBe(mode.endsWith("n")
        ? `sandbox allow-scripts; ${network}; script-src 'none'; frame-src ${source}; child-src ${source}; object-src ${source}; worker-src 'none'`
        : `sandbox allow-scripts; ${network}`);
    }
  });

  test("the token-path source names the Hub's public host when the Hub forwards one", async () => {
    const { mint, get } = setup();
    const page = mint(path.join(site, "index.html"));
    const response = await get(page, { headers: { [HUB_PUBLIC_HOST_HEADER]: "hub.example:8443" } });
    const hostPath = `hub.example:8443${BASE}html-view/${tokenOf(page)}/w/`;
    expect(response.headers.get("content-security-policy")).toContain(`default-src http://${hostPath} https://${hostPath} `);
    const forged = await get(page, { headers: { [HUB_PUBLIC_HOST_HEADER]: "x; script-src *" } });
    expect(forged.headers.get("content-security-policy")).toContain("default-src http://127.0.0.1:4711/");
  });

  test("a fresh nonce per HTML response, offered to the HTML seam", async () => {
    const tokens = createHtmlViewTokenTable();
    let counter = 0;
    const seen: string[] = [];
    const handler = createHtmlViewHandler({
      tokens, getPolicy: () => ({ entries }), basePath: BASE, newNonce: () => `n${++counter}`,
      transformHtml: (html, context) => { seen.push(`${context.nonce}:${context.mode}:${context.tokenPath}`); return html.replace("<head>", `<head><script nonce="${context.nonce}"></script>`); },
    });
    const page = mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(site, "index.html"), mode: "wn" })!;
    const first = await handler(new Request(`http://127.0.0.1${page}`));
    const second = await handler(new Request(`http://127.0.0.1${page}`));
    expect(first.headers.get("content-security-policy")).toContain("script-src 'nonce-n1'");
    expect(await first.text()).toContain('<script nonce="n1">');
    expect(second.headers.get("content-security-policy")).toContain("script-src 'nonce-n2'");
    expect(Number(second.headers.get("content-length"))).toBe((await second.text()).length);
    expect(seen).toEqual([`n1:wn:${BASE}html-view/${tokenOf(page)}/wn/`, `n2:wn:${BASE}html-view/${tokenOf(page)}/wn/`]);
  });

  test("an HTML page that is not UTF-8 keeps every original byte and its own charset declaration", async () => {
    // Windows-1252 "café" (é is the single byte 0xE9), declared by the page.
    const head = Buffer.from('<!doctype html><html><head><meta charset="windows-1252"></head><body><p>caf', "latin1");
    const legacy = Buffer.concat([head, Buffer.from([0xe9]), Buffer.from("</p></body></html>", "latin1")]);
    await writeFile(path.join(site, "legacy.html"), legacy);
    await writeFile(path.join(site, "modern.html"), '<!doctype html><html><head></head><body><p>café</p></body></html>');
    const tokens = createHtmlViewTokenTable();
    const handler = createHtmlViewHandler({
      tokens, getPolicy: () => ({ entries }), basePath: BASE, newNonce: () => "N",
      transformHtml: (html, context) => html.replace("<head>", `<head><script nonce="${context.nonce}"></script>`),
    });
    const fetchPage = async (name: string) => {
      const page = mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(site, name), mode: "w" })!;
      return handler(new Request(`http://127.0.0.1${page}`));
    };
    const injected = Buffer.from('<script nonce="N"></script>', "latin1");
    const legacyResponse = await fetchPage("legacy.html");
    const legacyBytes = Buffer.from(await legacyResponse.arrayBuffer());
    expect(legacyBytes.equals(Buffer.concat([head.subarray(0, head.indexOf("<head>") + 6), injected, legacy.subarray(head.indexOf("<head>") + 6)]))).toBe(true);
    expect(legacyResponse.headers.get("content-type")).toBe("text/html");
    expect(legacyResponse.headers.get("content-length")).toBe(String(legacyBytes.byteLength));
    // Valid UTF-8 keeps the UTF-8 path.
    const modernResponse = await fetchPage("modern.html");
    expect(modernResponse.headers.get("content-type")).toBe("text/html;charset=utf-8");
    expect(await modernResponse.text()).toContain("<p>café</p>");
  });

  test("authored referrer policies are taken out of served HTML in every mode, UTF-8 or not", async () => {
    // Markup must not lift the route's Referrer-Policy and send the token URL
    // to a third party (x and xn admit external requests).
    const markup = '<!doctype html><html><head><meta name="referrer" content="unsafe-url"></head><body><img src="https://t.example/p.gif" referrerpolicy="unsafe-url"><iframe srcdoc="<meta name=referrer content=unsafe-url><img src=&quot;https://t.example/s.gif&quot; referrerpolicy=unsafe-url>"></iframe><p>caf';
    await writeFile(path.join(site, "referrer.html"), `${markup}é</p></body></html>`);
    const legacy = Buffer.concat([Buffer.from(markup, "latin1"), Buffer.from([0xe9]), Buffer.from("</p></body></html>", "latin1")]);
    await writeFile(path.join(site, "referrer-legacy.html"), legacy);
    const tokens = createHtmlViewTokenTable();
    const handler = createHtmlViewHandler({ tokens, getPolicy: () => ({ entries }), basePath: BASE, newNonce: () => "N", transformHtml: transformHtmlViewPage });
    for (const mode of ["w", "x", "wn", "xn"] as const) {
      for (const name of ["referrer.html", "referrer-legacy.html"]) {
        const page = mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(site, name), mode })!;
        const response = await handler(new Request(`http://127.0.0.1${page}`));
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        const bytes = Buffer.from(await response.arrayBuffer());
        const text = bytes.toString("latin1");
        expect(text).not.toContain("referrerpolicy");
        expect(text).not.toContain("unsafe-url");
        expect(text).toContain('content="no-referrer"');
        // The page's own bytes survive: é stays one 0xE9 byte in the legacy page.
        expect(bytes.includes(name === "referrer.html" ? Buffer.from("café") : Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x3c]))).toBe(true);
      }
    }
  });

  test("the bridge script is served under the token path in every mode, with the route's headers", async () => {
    const tokens = createHtmlViewTokenTable();
    const handler = createHtmlViewHandler({ tokens, getPolicy: () => ({ entries }), basePath: BASE, bridgeScript: "/*bridge*/" });
    for (const mode of ["w", "x", "wn", "xn"] as const) {
      const page = mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(other, "page.html"), mode })!;
      const bridgeUrl = `${BASE}html-view/${tokenOf(page)}/${mode}/__uatu/bridge.js`;
      const response = await handler(new Request(`http://127.0.0.1:4711${bridgeUrl}`));
      expect(response.status, mode).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("content-security-policy")).toBe(htmlViewCsp(`127.0.0.1:4711${BASE}html-view/${tokenOf(page)}/${mode}/`, mode));
      expect(response.headers.get("content-length")).toBe("10");
      expect(await response.text()).toBe("/*bridge*/");
      const head = await handler(new Request(`http://127.0.0.1:4711${bridgeUrl}`, { method: "HEAD" }));
      expect(await head.text()).toBe("");
    }
  });

  test("the bridge script needs a live token and is 404 when the route has none", async () => {
    let now = 0;
    const tokens = createHtmlViewTokenTable({ now: () => now });
    const handler = createHtmlViewHandler({ tokens, getPolicy: () => ({ entries }), basePath: BASE, bridgeScript: "x" });
    const token = tokenOf(mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(site, "index.html") })!);
    const get = (pathname: string) => handler(new Request(`http://127.0.0.1${pathname}`));
    expect((await get(`${BASE}html-view/unknown/w/__uatu/bridge.js`)).status).toBe(404);
    expect((await get(`${BASE}html-view/${token}/z/__uatu/bridge.js`)).status).toBe(404);
    expect((await get(`${BASE}html-view/${token}/w/__uatu/other.js`)).status).toBe(404);
    expect((await get(`${BASE}html-view/${token}/w/__uatu/bridge.js/x`)).status).toBe(404);
    now += HTML_VIEW_TOKEN_IDLE_MS;
    expect((await get(`${BASE}html-view/${token}/w/__uatu/bridge.js`)).status).toBe(404);
    const without = createHtmlViewHandler({ tokens, getPolicy: () => ({ entries }), basePath: BASE });
    const fresh = tokenOf(mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(site, "index.html") })!);
    expect((await without(new Request(`http://127.0.0.1${BASE}html-view/${fresh}/w/__uatu/bridge.js`))).status).toBe(404);
  });

  test("a token serves only the mode it was minted for: pages, the bridge and the render wrapper", async () => {
    const tokens = createHtmlViewTokenTable();
    const handler = createHtmlViewHandler({
      tokens, getPolicy: () => ({ entries }), basePath: BASE, bridgeScript: "/*bridge*/",
      renderWrapper: { css: "", bridgeTag: () => "", render: async () => ({ title: "t", html: "<p>t</p>" }) },
    });
    const get = (pathname: string) => handler(new Request(`http://127.0.0.1${pathname}`));
    for (const minted of ["w", "x", "wn", "xn"] as const) {
      const page = mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(site, "index.html"), mode: minted })!;
      const token = tokenOf(page);
      for (const asked of ["w", "x", "wn", "xn"] as const) {
        const expected = asked === minted ? 200 : 404;
        const label = `${minted} token asked as ${asked}`;
        expect((await get(`${BASE}html-view/${token}/${asked}/0/index.html`)).status, label).toBe(expected);
        expect((await get(`${BASE}html-view/${token}/${asked}/__uatu/bridge.js`)).status, label).toBe(expected);
        const wrapper = await get(`${BASE}html-view/${token}/${asked}/__uatu/render?path=docs%2Fguide.md`);
        expect(wrapper.status, label).toBe(expected);
        if (asked === minted) {
          const policy = wrapper.headers.get("content-security-policy")!;
          expect(policy).toContain(`default-src http://127.0.0.1${BASE}html-view/${token}/${asked}/ `);
          expect(policy).toContain("script-src 'nonce-");
        }
      }
    }
  });

  test("minting refuses a document outside every root", () => {
    const tokens = createHtmlViewTokenTable();
    expect(mintHtmlViewUrl({ tokens, entries, basePath: BASE, documentId: path.join(os.tmpdir(), "nowhere.html") })).toBeNull();
    expect(tokens.size).toBe(0);
  });

  test("a request without a valid token gets the session contract's refusal, malformed paths included", async () => {
    const { get, mint } = setup();
    const forged = mint(path.join(site, "index.html")).replace(/html-view\/[^/]+\//, `html-view/${"A".repeat(43)}/`);
    const snapshot = async (response: Response) => ({ status: response.status, headers: [...response.headers].sort(), body: await response.text() });
    for (const headers of [{ "sec-fetch-dest": "document" }, { "sec-fetch-dest": "image" }, { accept: "text/html" }, {}] as Record<string, string>[]) {
      for (const pathname of [forged, `${BASE}html-view/${"A".repeat(43)}/zz/0/index.html`, `${BASE}html-view/${"A".repeat(43)}/w`]) {
        const init = { headers };
        expect(await snapshot(await get(pathname, init))).toEqual(await snapshot(htmlViewRefusal(new Request(`http://127.0.0.1:4711${pathname}`, init))));
      }
    }
  });

  test("csp builder", () => {
    expect(htmlViewCsp("h/p/", "w")).toBe("sandbox allow-scripts; default-src http://h/p/ https://h/p/ 'unsafe-inline' 'unsafe-eval' data: blob:");
  });

  // A nested document inherits the sandbox's allow-scripts, so in a
  // scripts-off mode it may come only from the token path, whose responses
  // carry the same mode's CSP. External images and styles stay allowed in xn.
  test("scripts-off modes keep nested documents and workers on the token path", () => {
    for (const mode of ["wn", "xn"] as const) {
      const directives = htmlViewCsp("h/p/", mode, "N").split("; ");
      expect(directives).toContain("script-src 'nonce-N'");
      expect(directives).toContain("frame-src http://h/p/ https://h/p/");
      expect(directives).toContain("child-src http://h/p/ https://h/p/");
      expect(directives).toContain("object-src http://h/p/ https://h/p/");
      expect(directives).toContain("worker-src 'none'");
    }
    expect(htmlViewCsp("h/p/", "xn")).toContain("default-src * data: blob:");
    expect(htmlViewCsp("h/p/", "x")).not.toContain("frame-src");
  });

  describe("render wrapper", () => {
    function wrapperSetup(roots = entries) {
      const tokens = createHtmlViewTokenTable();
      const rendered: string[] = [];
      const handler = createHtmlViewHandler({
        tokens,
        getPolicy: () => ({ entries: roots }),
        basePath: BASE,
        newNonce: () => "NONCE",
        renderWrapper: {
          css: ".markdown-body{color:red}</style><script>",
          bridgeTag: context => `<script nonce="${context.nonce}" src="${context.tokenPath}__uatu/bridge.js"></script>`,
          render: async filePath => {
            rendered.push(filePath);
            return { title: "Guide <1>", html: "<h1 data-uatu-lines=\"1-1\">Guide</h1>" };
          },
        },
      });
      // One token per mode: a token serves only the mode it was minted for.
      const minted = new Map<HtmlViewMode, string>();
      const tokenFor = (mode: HtmlViewMode) => minted.get(mode) ?? minted.set(mode, tokens.mint(0, mode)).get(mode)!;
      const token = tokenFor("xn");
      const get = (query: string, mode: HtmlViewMode = "xn") => handler(new Request(`http://127.0.0.1:4711${BASE}html-view/${tokenFor(mode)}/${mode}/__uatu/render?${query}`));
      return { tokens, token, get, rendered };
    }

    test("a symlinked root keeps the watched path for wrapper lookup and relative assets", async () => {
      const alias = path.join(other, "watched");
      await symlink(site, alias, "dir");
      const { get, rendered } = wrapperSetup([{ kind: "dir", absolutePath: alias }]);
      const response = await get("path=docs%2Fguide.md", "wn");
      expect(rendered).toEqual([path.join(alias, "docs", "guide.md")]);
      expect(await response.text()).toMatch(/<base href="\/s\/test\/html-view\/[^/]+\/wn\/0\/docs\/">/);
    });

    test("a linked wrapper keeps the token path but always enforces the workspace-only scripts-off policy", async () => {
      const { token, get, rendered } = wrapperSetup();
      const response = await get("path=docs%2Fguide.md");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("content-security-policy")).toBe(htmlViewCsp(`127.0.0.1:4711${BASE}html-view/${token}/xn/`, "wn", "NONCE"));
      const body = await response.text();
      expect(rendered).toEqual([path.join(site, "docs", "guide.md")]);
      expect(body).toContain(`<script nonce="NONCE" src="${BASE}html-view/${token}/xn/__uatu/bridge.js"></script>`);
      expect(body).toContain(`<base href="${BASE}html-view/${token}/xn/0/docs/">`);
      expect(body).toContain("<title>Guide &lt;1&gt;</title>");
      expect(body).toContain('<article class="markdown-body uatu-render-page"><h1 data-uatu-lines="1-1">Guide</h1></article>');
      // The stylesheet cannot close its own element.
      expect(body).not.toContain("</style><script>");
    });

    test("SVG shows as an <img> beside the file, never inline", async () => {
      const { get, rendered } = wrapperSetup();
      const body = await (await get("path=docs%2Fflow%20chart.svg", "wn")).text();
      expect(body).toContain('<img src="flow%20chart.svg" alt="flow chart.svg">');
      expect(body).not.toContain("<svg");
      expect(rendered).toEqual([]);
    });

    test("paths outside the policy, other kinds and bad tokens are refused", async () => {
      const { get, rendered } = wrapperSetup();
      for (const query of ["path=hidden.md", "path=..%2Foutside.md", "path=index.html", "path=missing.md", "path=.git%2Fconfig.md", ""]) {
        expect((await get(query)).status, query).toBe(404);
      }
      expect(rendered).toEqual([]);
      const handler = createHtmlViewHandler({ tokens: createHtmlViewTokenTable(), getPolicy: () => ({ entries }), basePath: BASE, renderWrapper: { css: "", bridgeTag: () => "", render: async () => null } });
      expect((await handler(new Request(`http://127.0.0.1${BASE}html-view/not-a-token/w/__uatu/render?path=docs%2Fguide.md`, { headers: { "sec-fetch-dest": "iframe" } }))).status).toBe(404);
      const { tokens } = setup();
      const without = createHtmlViewHandler({ tokens, getPolicy: () => ({ entries }), basePath: BASE });
      expect((await without(new Request(`http://127.0.0.1${BASE}html-view/${tokens.mint(0, "w")}/w/__uatu/render?path=docs%2Fguide.md`))).status).toBe(404);
    });
  });
});
