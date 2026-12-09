import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { PageChrome } from "./page-chrome";

// A page whose chrome is every element marked `data-fixed`, with the cache's
// page-wide scans counted (the body's `querySelectorAll("*")`).
function page(html: string, showing: () => boolean) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  const scans = { count: 0 };
  const all = document.body.querySelectorAll.bind(document.body);
  (document.body as any).querySelectorAll = (selector: string) => {
    if (selector === "*") scans.count += 1;
    return all(selector);
  };
  let changes = 0;
  const cache = new PageChrome(document as unknown as Document, {
    isChrome: element => element.hasAttribute("data-fixed"),
    partsOf: chrome => [chrome],
    ignores: () => false,
  }, { showing, changed: () => { changes += 1; } });
  // linkedom delivers mutation records on a microtask.
  const delivered = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  return { document: document as unknown as Document, cache, scans, delivered, changes: () => changes };
}

describe("the page's chrome, kept current", () => {
  test("while a toolbar shows, added content is looked through where it lands, never by a page-wide scan", async () => {
    const { document, cache, scans, delivered, changes } = page('<header data-fixed></header><div id="log"></div>', () => true);
    expect(cache.chrome()).toHaveLength(1);
    expect(scans.count).toBe(1);
    const log = document.getElementById("log")!;
    for (let line = 0; line < 10; line += 1) {
      log.append(document.createElement("p"));
      await delivered();
      cache.chrome();
    }
    const badge = document.createElement("span");
    badge.setAttribute("data-fixed", "");
    log.append(badge);
    await delivered();
    expect(cache.chrome()).toContain(badge);
    expect(scans.count).toBe(1);
    expect(changes()).toBe(11);
    // It leaves with its chrome.
    badge.remove();
    await delivered();
    expect(cache.chrome()).not.toContain(badge);
    expect(scans.count).toBe(1);
  });

  test("an attribute change, or a style sheet's, has the next read scan the page", async () => {
    const { document, cache, scans, delivered } = page('<nav id="menu"></nav><aside id="bar"></aside>', () => true);
    cache.chrome();
    document.getElementById("menu")!.setAttribute("open", "");
    // By the page's CSS, the sibling becomes chrome.
    document.getElementById("bar")!.toggleAttribute("data-fixed", true);
    await delivered();
    expect(cache.chrome().map(element => element.id)).toEqual(["bar"]);
    expect(scans.count).toBe(2);
    document.head.append(document.createElement("style"));
    await delivered();
    cache.chrome();
    expect(scans.count).toBe(3);
  });

  test("a style sheet inside what is added or removed has the next read scan the page too", async () => {
    const { document, cache, scans, delivered } = page('<header data-fixed></header><div id="log"></div>', () => true);
    cache.chrome();
    const holder = document.createElement("div");
    holder.innerHTML = "<section><style>#log { position: fixed }</style></section>";
    document.getElementById("log")!.append(holder);
    await delivered();
    cache.chrome();
    expect(scans.count).toBe(2);
    holder.remove();
    await delivered();
    cache.chrome();
    expect(scans.count).toBe(3);
    // A link that is no style sheet changes no style.
    const icon = document.createElement("div");
    icon.innerHTML = '<link rel="icon" href="a.png">';
    document.getElementById("log")!.append(icon);
    await delivered();
    cache.chrome();
    expect(scans.count).toBe(3);
  });

  test("while no toolbar shows, a change is not noted: the cache is stale, and asks for nothing", async () => {
    let showing = true;
    const { document, cache, scans, delivered, changes } = page('<header data-fixed></header><div id="log"></div>', () => showing);
    cache.chrome();
    showing = false;
    document.getElementById("log")!.append(document.createElement("p"));
    await delivered();
    expect(changes()).toBe(0);
    // Read again (a toolbar shows): one scan of the page.
    cache.chrome();
    expect(scans.count).toBe(2);
  });
});
