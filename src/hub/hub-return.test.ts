import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { HUB_STATE_EVENT, hubReturnBar, hubReturnKey, mountHubReturn } from "./hub-return";

const key = hubReturnKey("alice");

async function mountedPage(stored: unknown, workspaces: unknown[]) {
  const { document, window } = parseHTML(`<main>${hubReturnBar}<nav></nav></main>`);
  const values = new Map<string, string>(stored === undefined ? [] : [[key, JSON.stringify(stored)]]);
  Object.assign(window, {
    localStorage: { getItem: (name: string) => values.get(name) ?? null },
    fetch: async () => Response.json({ workspaces }),
  });
  // Resolves once the Hub's state has answered and the control rendered.
  await mountHubReturn(document as unknown as Document, window as unknown as Window, key, HUB_STATE_EVENT);
  const slots = [...document.querySelectorAll("[data-hub-return]")] as unknown as HTMLElement[];
  const announce = (state: unknown) => window.dispatchEvent(new window.CustomEvent(HUB_STATE_EVENT, { detail: state }));
  return { slots, announce };
}

async function mounted(stored: unknown, workspaces: unknown[]) {
  return (await mountedPage(stored, workspaces)).slots;
}

const location = { workspace: "atlas", name: "atlas", label: "atlas · docs/guide.md", href: "/s/atlas/docs/guide.md?view=source#install" };

test("shows the remembered location of a registered workspace, and says when it is stopped", async () => {
  const running = await mounted(location, [{ id: "atlas", running: true }]);
  for (const slot of running) {
    expect(slot.hidden).toBe(false);
    const link = slot.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(location.href);
    expect(link.getAttribute("aria-label")).toBe("Back to atlas · docs/guide.md");
    expect(link.querySelector<HTMLElement>("[data-hub-return-stopped]")!.hidden).toBe(true);
  }
  const stopped = await mounted(location, [{ id: "atlas", running: false }]);
  expect(stopped[0]!.querySelector("a")!.getAttribute("aria-label")).toBe("Back to atlas · docs/guide.md (stopped)");
  expect(stopped[0]!.querySelector<HTMLElement>("[data-hub-return-stopped]")!.hidden).toBe(false);
});

test("stays hidden with nothing remembered, a workspace gone or missing on disk, or a path outside its session", async () => {
  for (const control of await mounted(undefined, [])) expect(control.hidden).toBe(true);
  for (const control of await mounted(location, [{ id: "beacon", running: true }])) expect(control.hidden).toBe(true);
  for (const control of await mounted(location, [{ id: "atlas", running: false, availability: "missing" }])) expect(control.hidden).toBe(true);
  for (const href of ["https://evil.test/s/atlas/", "//evil.test/s/atlas/", "/s/beacon/", "/settings"]) {
    for (const control of await mounted({ ...location, href }, [{ id: "atlas", running: true }])) expect(control.hidden).toBe(true);
  }
});

test("follows the state a Hub page announces: stopped, started again, then removed", async () => {
  const { slots, announce } = await mountedPage(location, [{ id: "atlas", running: true }]);
  const link = () => slots[0]!.querySelector("a")!;
  expect(link().getAttribute("aria-label")).toBe("Back to atlas · docs/guide.md");
  announce({ workspaces: [{ id: "atlas", running: false }] });
  expect(link().getAttribute("aria-label")).toBe("Back to atlas · docs/guide.md (stopped)");
  expect(link().querySelector<HTMLElement>("[data-hub-return-stopped]")!.hidden).toBe(false);
  announce({ workspaces: [{ id: "atlas", running: true }] });
  expect(link().querySelector<HTMLElement>("[data-hub-return-stopped]")!.hidden).toBe(true);
  announce({ workspaces: [] });
  for (const slot of slots) expect(slot.hidden).toBe(true);
});

test("the user scope keys the record per Hub user", () => {
  expect(hubReturnKey("alice")).not.toBe(hubReturnKey("bob"));
  expect(hubReturnKey("alice")).toBe(`uatu.hub.return-v1:${Buffer.from("alice").toString("base64url")}`);
});
