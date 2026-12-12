import { describe, expect, test } from "bun:test";

import { sessionBasePath } from "../session-contract/paths";
import { createHubReturnBarRules, hubReturnKey } from "./hub-return";

const { rememberedLocation, returnTarget, isCurrentRead } = createHubReturnBarRules(sessionBasePath);

const location = { workspace: "atlas", path: "/home/me/atlas", label: "atlas · docs/guide.md", href: "/s/atlas/docs/guide.md?view=source#install" };
const stored = (record: unknown) => JSON.stringify(record);
const state = (...workspaces: unknown[]) => ({ workspaces });

test("the user scope keys the record per Hub user", () => {
  expect(hubReturnKey("alice")).not.toBe(hubReturnKey("bob"));
  expect(hubReturnKey("alice")).toBe(`uatu.hub.return-v1:${Buffer.from("alice").toString("base64url")}`);
});

describe("which remembered record the bar trusts", () => {
  test("a path into the workspace's own session, with or without a trailing slash", () => {
    for (const href of [location.href, "/s/atlas", "/s/atlas/", "/s/atlas?commit=abc1234", "/s/atlas#top"]) {
      expect(rememberedLocation(stored({ ...location, href }))).toEqual({ ...location, href });
    }
  });

  test("nothing remembered, unreadable, incomplete, or empty is no record", () => {
    expect(rememberedLocation(null)).toBeNull();
    expect(rememberedLocation("")).toBeNull();
    expect(rememberedLocation("{not json")).toBeNull();
    expect(rememberedLocation(stored(["atlas"]))).toBeNull();
    const { path: _path, ...withoutPath } = location;
    expect(rememberedLocation(stored(withoutPath))).toBeNull();
    expect(rememberedLocation(stored({ ...location, path: "" }))).toBeNull();
    expect(rememberedLocation(stored({ ...location, label: "" }))).toBeNull();
    expect(rememberedLocation(stored({ ...location, href: 7 }))).toBeNull();
  });

  test("a path outside that workspace's session on this origin is no record", () => {
    for (const href of ["https://evil.test/s/atlas/", "//evil.test/s/atlas/", "/s/atlas-2/", "/s/beacon/", "/settings"]) {
      expect(rememberedLocation(stored({ ...location, href }))).toBeNull();
    }
  });

  test("extra fields never travel with the record", () => {
    expect(rememberedLocation(stored({ ...location, extra: "<script>" }))).toEqual(location);
  });
});

describe("what the bar offers against the Hub's state", () => {
  test("a running workspace at the remembered folder: Back, not stopped", () => {
    expect(returnTarget(location, state({ id: "atlas", path: "/home/me/atlas", running: true }))).toEqual({ stopped: false, name: "Back to atlas · docs/guide.md" });
  });

  test("a stopped one: Back, labelled stopped", () => {
    expect(returnTarget(location, state({ id: "atlas", path: "/home/me/atlas", running: false }))).toEqual({ stopped: true, name: "Back to atlas · docs/guide.md (stopped)" });
  });

  test("hidden with no record, no state, the workspace gone, its slug another folder's, or its checkout missing or replaced", () => {
    const present = { id: "atlas", path: "/home/me/atlas", running: true };
    expect(returnTarget(null, state(present))).toBeNull();
    expect(returnTarget(location, null)).toBeNull();
    expect(returnTarget(location, { workspaces: "atlas" })).toBeNull();
    expect(returnTarget(location, state({ id: "beacon", path: "/home/me/beacon", running: true }))).toBeNull();
    // The slug forgotten and minted again for another folder with the same
    // basename: a different registration, so the record is stale.
    expect(returnTarget(location, state({ ...present, path: "/home/me/play/atlas" }))).toBeNull();
    expect(returnTarget(location, state({ ...present, running: false, availability: "missing" }))).toBeNull();
    expect(returnTarget(location, state({ ...present, availability: "replaced" }))).toBeNull();
  });
});

test("the newest read wins: a state read asked for before the one on screen is dropped, whichever reader asked", () => {
  expect(isCurrentRead(0, -Infinity)).toBe(true);
  expect(isCurrentRead(10, 10)).toBe(true);
  expect(isCurrentRead(11, 10)).toBe(true);
  expect(isCurrentRead(9, 10)).toBe(false);
});
