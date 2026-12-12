import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { sessionBasePath } from "../session-contract/paths";
import { hubReturnLocation } from "../shared/hub-return";
import { HUB_STATE_EVENT, hubReturnBar, hubReturnKey, mountHubReturn, recordStoppedHubReturn } from "./hub-return";

const key = hubReturnKey("alice");

async function mounted(stored: unknown, workspaces: unknown[]) {
  const { document, window } = parseHTML(`<main>${hubReturnBar}<nav></nav></main>`);
  const values = new Map<string, string>(stored === undefined ? [] : [[key, JSON.stringify(stored)]]);
  Object.assign(window, {
    localStorage: { getItem: (name: string) => values.get(name) ?? null },
    fetch: async () => Response.json({ workspaces }),
  });
  // Resolves once the Hub's state has answered and the control rendered.
  await mountHubReturn(document as unknown as Document, window as unknown as Window, key, HUB_STATE_EVENT, sessionBasePath);
  return [...document.querySelectorAll("[data-hub-return]")] as unknown as HTMLElement[];
}

const location = { workspace: "atlas", path: "/home/me/atlas", label: "atlas · docs/guide.md", href: "/s/atlas/docs/guide.md?view=source#install" };

test("shows a path into a present workspace's session (with or without trailing slash); stays hidden with nothing remembered, a workspace gone, its slug now another folder's, or missing on disk, or a path outside its session", async () => {
  for (const href of [location.href, "/s/atlas", "/s/atlas?commit=abc1234", "/s/atlas#top"]) {
    for (const control of await mounted({ ...location, href }, [{ id: "atlas", path: "/home/me/atlas", running: true }])) {
      expect(control.hidden).toBe(false);
      expect(control.dataset.hubReturnReady).toBe("true");
    }
  }
  for (const control of await mounted(undefined, [])) {
    expect(control.hidden).toBe(true);
    expect(control.dataset.hubReturnReady).toBe("true");
  }
  for (const control of await mounted(location, [{ id: "beacon", running: true }])) expect(control.hidden).toBe(true);
  for (const control of await mounted(location, [{ id: "atlas", path: "/home/me/atlas", running: false, availability: "missing" }])) expect(control.hidden).toBe(true);
  // The slug forgotten and minted again for another folder with the same
  // basename: a different registration, so the record is stale. A record
  // naming no folder is stale too.
  for (const control of await mounted(location, [{ id: "atlas", path: "/home/me/play/atlas", running: true }])) expect(control.hidden).toBe(true);
  const { path: _path, ...withoutPath } = location;
  for (const control of await mounted(withoutPath, [{ id: "atlas", path: "/home/me/atlas", running: true }])) expect(control.hidden).toBe(true);
  for (const href of ["https://evil.test/s/atlas/", "//evil.test/s/atlas/", "/s/atlas-2/", "/s/beacon/", "/settings"]) {
    for (const control of await mounted({ ...location, href }, [{ id: "atlas", path: "/home/me/atlas", running: true }])) expect(control.hidden).toBe(true);
  }
});

test("the user scope keys the record per Hub user", () => {
  expect(hubReturnKey("alice")).not.toBe(hubReturnKey("bob"));
  expect(hubReturnKey("alice")).toBe(`uatu.hub.return-v1:${Buffer.from("alice").toString("base64url")}`);
});

test("recordStoppedHubReturn writes the stopped session's location when visible, strips credentials, and skips hidden documents", () => {
  const run = (href: string, visibilityState: "visible" | "hidden" = "visible") => {
    const { document, window } = parseHTML("<html><body></body></html>");
    const values = new Map<string, string>();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: visibilityState });
    Object.assign(window, {
      location: { href },
      localStorage: { setItem: (name: string, val: string) => values.set(name, val) },
    });
    recordStoppedHubReturn(document as unknown as Document, window as unknown as Window, key, "atlas", "/home/me/atlas", "Atlas", "/s/atlas/", hubReturnLocation);
    const raw = values.get(key);
    return raw ? JSON.parse(raw) : null;
  };
  expect(run("https://hub.test/s/atlas/docs/guide.md?t=secret&view=source#top")).toEqual({
    workspace: "atlas",
    path: "/home/me/atlas",
    label: "Atlas · docs/guide.md",
    href: "/s/atlas/docs/guide.md?view=source#top",
  });
  expect(run("https://hub.test/s/atlas?commit=abcdef1234567")).toEqual({
    workspace: "atlas",
    path: "/home/me/atlas",
    label: "Atlas · commit abcdef1",
    href: "/s/atlas?commit=abcdef1234567",
  });
  expect(run("https://hub.test/s/atlas/")).toEqual({
    workspace: "atlas",
    path: "/home/me/atlas",
    label: "Atlas",
    href: "/s/atlas/",
  });
  expect(run("https://hub.test/s/atlas/docs/guide.md", "hidden")).toBeNull();
});

test("the newest read wins: a state read before the one on screen is dropped, whichever reader asked", async () => {
  const { document, window } = parseHTML(`<main>${hubReturnBar}</main>`);
  Object.assign(window, {
    localStorage: { getItem: (name: string) => name === key ? JSON.stringify(location) : null },
    fetch: async () => Response.json({ workspaces: [{ id: "atlas", path: "/home/me/atlas", running: true }] }),
  });
  const before = performance.now();
  await mountHubReturn(document as unknown as Document, window as unknown as Window, key, HUB_STATE_EVENT, sessionBasePath);
  const stopped = () => !(document.querySelector("[data-hub-return-stopped]") as unknown as HTMLElement).hidden;
  const announce = (requestedAt: number, running: boolean) => window.dispatchEvent(new window.CustomEvent(HUB_STATE_EVENT, {
    detail: { requestedAt, state: { workspaces: [{ id: "atlas", path: "/home/me/atlas", running }] } },
  }));
  expect(stopped()).toBe(false);
  // The dashboard's read, asked before the bar's own: older, so dropped.
  announce(before - 1, false);
  expect(stopped()).toBe(false);
  // A newer one shows; an older one answering after it does not undo it.
  const newer = performance.now() + 1;
  announce(newer + 1, false);
  expect(stopped()).toBe(true);
  announce(newer, true);
  expect(stopped()).toBe(true);
});
