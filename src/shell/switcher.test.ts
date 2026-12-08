import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { initSwitcher, openSwitcher, registerSwitcherHub, resetSwitcherForTests, type SwitcherHub, type SwitcherHubFacts } from "./switcher";

// The switcher outside the Hub's part (hub-nav.test.ts covers Checkouts):
// whether it is offered, its faces, and the status card. What the e2e suites
// drive end to end is theirs alone: the rows, search, the keyboard and the
// touch and landscape layouts (workspace-switcher.e2e.ts, hub-switcher.e2e.ts).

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

const runningFacts: SwitcherHubFacts = { repository: "uatu", name: "feat/switcher", branchLike: true, running: true, dotClass: "indicator-dot is-live", badge: null, badgeLabel: "", start: null };

async function mount(options: { hub?: Partial<SwitcherHub> } = {}) {
  const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
  const { document, window } = parseHTML(html);
  setGlobal("document", document);
  setGlobal("window", window);
  setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
  initSwitcher();
  const started: string[] = [];
  if (options.hub) {
    registerSwitcherHub({
      facts: () => runningFacts,
      renderCheckouts: () => {},
      newControl: () => null,
      startCurrent: () => { started.push("current"); },
      footerLinks: () => [{ label: "Hub dashboard", href: "/" }, { label: "Settings", href: "/settings" }],
      refresh: () => {},
      ...options.hub,
    });
  }
  const menu = document.querySelector<HTMLElement>("#hub-menu")!;
  const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }));
  const key = (target: EventTarget, name: string) => target.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true }), { key: name }));
  return { document, menu, click, key, started };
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

  test("in a Hub the chip and the touch button name where you work, with the badge in words", async () => {
    const page = await mount({ hub: { facts: () => ({ ...runningFacts, badge: { kind: "awaiting", count: 1 }, badgeLabel: "1 workspace awaiting your reply" }) } });
    const button = page.document.querySelector<HTMLElement>("#switcher-button")!;
    expect(button.hidden).toBe(false);
    expect(page.document.querySelector<HTMLElement>("#hub-control")!.hidden).toBe(false);
    expect(button.querySelector(".touch-switcher-name")!.textContent).toBe("feat/switcher");
    expect(button.getAttribute("aria-label")).toBe("Switch. Working in uatu, feat/switcher. 1 workspace awaiting your reply.");
    expect(page.document.querySelector("#hub-toggle")!.getAttribute("aria-label")).toBe(button.getAttribute("aria-label"));
    const badge = button.querySelector<HTMLElement>(".hub-activity-badge")!;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("1");
  });
});

describe("the dialog", () => {
  test("the status card says where you work; the footer holds the Hub's pages and no Sign out; Escape closes", async () => {
    const page = await mount({ hub: {} });
    openSwitcher();
    expect(page.menu.hidden).toBe(false);
    expect(page.menu.querySelector("#switcher-status")!.textContent!.replace(/\s+/g, " ")).toContain("Working in uatu·feat/switcher");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();
    expect([...page.menu.querySelectorAll("#switcher-footer a")].map(link => link.textContent)).toEqual(["Hub dashboard", "Settings"]);
    expect(page.menu.textContent).not.toContain("Sign out");
    page.key(page.document, "Escape");
    expect(page.menu.hidden).toBe(true);
  });

  test("a stopped session: the status card says so and offers Start in place", async () => {
    const page = await mount({ hub: { facts: () => ({ ...runningFacts, running: false, dotClass: "indicator-dot" }) } });
    openSwitcher();
    expect(page.menu.querySelector("#switcher-status")!.textContent).toContain("Stopped");
    page.click(page.menu.querySelector("[data-switcher-start]")!);
    expect(page.started).toEqual(["current"]);
    expect(page.menu.hidden).toBe(false);
  });
});
