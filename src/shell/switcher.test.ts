import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { initSwitcher, openSwitcher, resetSwitcherForTests } from "./switcher";

// The switcher outside the Hub's part (hub-nav.test.ts covers Checkouts):
// that it is not offered without a Hub. What the e2e suites drive end to end
// is theirs alone: its faces, the status card, the rows, search, the
// keyboard and the touch and landscape layouts (workspace-switcher.e2e.ts,
// hub-switcher.e2e.ts).

const savedGlobals = new Map<string, unknown>();
const setGlobal = (key: string, value: unknown) => {
  if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
  Reflect.set(globalThis, key, value);
};

afterEach(() => {
  resetSwitcherForTests();
  for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
  savedGlobals.clear();
});

async function mount() {
  const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
  const { document, window } = parseHTML(html);
  setGlobal("document", document);
  setGlobal("window", window);
  setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
  initSwitcher();
  return { document, menu: document.querySelector<HTMLElement>("#hub-menu")! };
}

describe("the switcher's faces", () => {
  test("without a Hub the switcher is not offered", async () => {
    const page = await mount();
    expect(page.document.querySelector<HTMLElement>("#switcher-button")!.hidden).toBe(true);
    expect(page.document.querySelector<HTMLElement>("#hub-control")!.hidden).toBe(true);
    expect(page.document.documentElement.hasAttribute("data-switcher")).toBe(false);
    openSwitcher();
    expect(page.menu.hidden).toBe(true);
  });
});
