import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { HUB_STATE_EVENT, hubReturnBar, hubReturnKey, mountHubReturn } from "./hub-return";

const key = hubReturnKey("alice");

async function mounted(stored: unknown, workspaces: unknown[]) {
  const { document, window } = parseHTML(`<main>${hubReturnBar}<nav></nav></main>`);
  const values = new Map<string, string>(stored === undefined ? [] : [[key, JSON.stringify(stored)]]);
  Object.assign(window, {
    localStorage: { getItem: (name: string) => values.get(name) ?? null },
    fetch: async () => Response.json({ workspaces }),
  });
  // Resolves once the Hub's state has answered and the control rendered.
  await mountHubReturn(document as unknown as Document, window as unknown as Window, key, HUB_STATE_EVENT);
  return [...document.querySelectorAll("[data-hub-return]")] as unknown as HTMLElement[];
}

const location = { workspace: "atlas", label: "atlas · docs/guide.md", href: "/s/atlas/docs/guide.md?view=source#install" };

test("shows a path into a present workspace's session; stays hidden with nothing remembered, a workspace gone or missing on disk, or a path outside its session", async () => {
  for (const control of await mounted(location, [{ id: "atlas", running: true }])) expect(control.hidden).toBe(false);
  for (const control of await mounted(undefined, [])) expect(control.hidden).toBe(true);
  for (const control of await mounted(location, [{ id: "beacon", running: true }])) expect(control.hidden).toBe(true);
  for (const control of await mounted(location, [{ id: "atlas", running: false, availability: "missing" }])) expect(control.hidden).toBe(true);
  for (const href of ["https://evil.test/s/atlas/", "//evil.test/s/atlas/", "/s/beacon/", "/settings"]) {
    for (const control of await mounted({ ...location, href }, [{ id: "atlas", running: true }])) expect(control.hidden).toBe(true);
  }
});

test("the user scope keys the record per Hub user", () => {
  expect(hubReturnKey("alice")).not.toBe(hubReturnKey("bob"));
  expect(hubReturnKey("alice")).toBe(`uatu.hub.return-v1:${Buffer.from("alice").toString("base64url")}`);
});
