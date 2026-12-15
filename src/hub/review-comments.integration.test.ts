import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubSessionStore, hubCookieName } from "./auth";
import { PersonalWorkspaceStateStore } from "./personal-state";
import { WorkspaceRegistry } from "./registry";
import { ReviewCommentStore } from "./review-comments";
import { SessionManager } from "./sessions";
import { EMPTY_CREDENTIAL_CONTEXT_RESOLVER } from "./credential-context";
import { startHubServer } from "./server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(live?: unknown) {
  const root = await mkdtemp(path.join(os.tmpdir(), "uatu-review-comments-api-"));
  const folder = path.join(root, "ws");
  await Bun.write(path.join(folder, ".keep"), "");
  const registry = new WorkspaceRegistry(path.join(root, "registry.json"));
  const personalState = new PersonalWorkspaceStateStore(path.join(root, "personal.json"));
  const sessionStore = new HubSessionStore(path.join(root, "sessions.json"));
  const reviewComments = new ReviewCommentStore(path.join(root, "review-comments.json"));
  await Promise.all([registry.load(), personalState.load(), sessionStore.load(), reviewComments.load()]);
  const workspace = await registry.register(folder);
  const sessions = new SessionManager(registry, { local: { start: async () => { throw new Error("review comments must not start children"); } } }, EMPTY_CREDENTIAL_CONTEXT_RESOLVER);
  const server = startHubServer({
    config: { host: "127.0.0.1", port: 0, tls: null, users: ["alice", "bob"].map(name => ({ name, passwordHash: "unused" })) },
    registry, personalState, sessionStore, sessions, reviewComments,
    ...(live ? { live: live as never } : {}),
  });
  cleanups.push(async () => { await server.stop(true); await rm(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${server.port}`;
  const alice = await sessionStore.issue("alice", "device A");
  const bob = await sessionStore.issue("bob", "device B");
  const cookie = (id: string) => `${hubCookieName(new URL(origin))}=${id}`;
  return { root, registry, origin, alice, bob, cookie, url: `${origin}/api/hub/review-comments?workspace=${workspace.id}&path=${encodeURIComponent(workspace.path)}`, base: `${origin}/api/hub/review-comments`, reviewComments, workspaceId: workspace.id, storePath: path.join(root, "review-comments.json") };
}

const body = (expectedRevision: number, ids: string[]) => JSON.stringify({
  expectedRevision, comments: ids.map(id => ({ id, path: "a.md", quote: "q", note: "n" })),
});

test("the review comment routes need a session and isolate users", async () => {
  const f = await fixture();
  expect((await fetch(f.url)).status).toBe(401);
  const get = (id: string) => fetch(f.url, { headers: { authorization: `Bearer ${id}` } });
  const first = await get(f.alice.id);
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(await first.json()).toEqual({ revision: 0, comments: [] });
  const put = (expected: number, ids: string[]) => fetch(f.url, {
    method: "PUT", headers: { cookie: f.cookie(f.alice.id), origin: f.origin, "content-type": "application/json" }, body: body(expected, ids),
  });
  const saved = await put(0, ["c1"]);
  expect(saved.status).toBe(200);
  expect(await (await get(f.alice.id)).json()).toMatchObject({ revision: 1, comments: [{ id: "c1" }] });
  expect(await (await get(f.bob.id)).json()).toEqual({ revision: 0, comments: [] });
  const stale = await put(0, ["c2"]);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "conflict", current: { revision: 1 } });
});

test("the review comment routes refuse cross-origin writes, bad selectors, unknown workspaces and caps", async () => {
  const f = await fixture();
  const headers = { cookie: f.cookie(f.alice.id), origin: f.origin, "content-type": "application/json" };
  const put = (expected: number, ids: string[], origin = f.origin) => fetch(f.url, { method: "PUT", headers: { ...headers, origin }, body: body(expected, ids) });
  expect((await put(0, ["c1"], "https://attacker.example")).status).toBe(403);
  expect((await fetch(f.base, { headers })).status).toBe(400);
  expect((await fetch(`${f.url}&user=bob`, { headers })).status).toBe(400);
  expect((await fetch(`${f.base}?workspace=nope&path=%2Fnope`, { headers })).status).toBe(404);
  // The served folder is part of the selector.
  expect((await fetch(`${f.base}?workspace=${f.workspaceId}`, { headers })).status).toBe(400);
  expect((await fetch(f.url, { method: "PUT", headers, body: "{" })).status).toBe(400);
  expect((await fetch(f.url, { method: "PUT", headers, body: JSON.stringify({ expectedRevision: 0, comments: [{ id: "x" }] }) })).status).toBe(400);
  const method = await fetch(f.url, { method: "POST", headers });
  expect(method.status).toBe(405);
  expect(method.headers.get("allow")).toBe("GET, PUT");
  const tooMany = await put(0, Array.from({ length: 201 }, (_, index) => `c${index}`));
  expect(tooMany.status).toBe(413);
  expect(await tooMany.json()).toMatchObject({ code: "too-many-comments", error: expect.stringContaining("200") });
  expect(f.reviewComments.get("alice", f.workspaceId).revision).toBe(0);
});

test("a committed write invalidates the writing user's personal topic for that workspace", async () => {
  const calls: string[][] = [];
  const f = await fixture({ invalidatePersonal: (...args: string[]) => { calls.push(args); }, endAll: () => undefined });
  const headers = { cookie: f.cookie(f.alice.id), origin: f.origin, "content-type": "application/json" };
  await fetch(f.url, { method: "PUT", headers, body: body(0, ["c1"]) });
  await fetch(f.url, { method: "PUT", headers, body: body(0, ["c2"]) });
  expect(calls).toEqual([["alice", f.workspaceId]]);
});

test("a write whose body arrives after the workspace is forgotten is refused and stores nothing", async () => {
  const f = await fixture();
  const headers = { cookie: f.cookie(f.alice.id), origin: f.origin, "content-type": "application/json" };
  // Learn when the route has admitted the PUT (its registration check), so
  // the forget lands while the body is still in flight.
  let admitted!: () => void;
  const admission = new Promise<void>(resolve => { admitted = resolve; });
  const byId = f.registry.byId.bind(f.registry);
  let watching = true;
  f.registry.byId = (id: string) => {
    const entry = byId(id);
    if (watching && id === f.workspaceId) { watching = false; admitted(); }
    return entry;
  };
  let finish!: () => void;
  const text = body(0, ["c1"]);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text.slice(0, 5)));
      finish = () => { controller.enqueue(new TextEncoder().encode(text.slice(5))); controller.close(); };
    },
  });
  const pending = fetch(f.url, { method: "PUT", headers, body: stream, duplex: "half" } as RequestInit);
  await admission;
  const forgot = await fetch(`${f.origin}/api/hub/workspaces/${f.workspaceId}/forget`, { method: "POST", headers: { cookie: f.cookie(f.alice.id), origin: f.origin } });
  expect(forgot.status).toBe(200);
  finish();
  const response = await pending;
  expect(response.status).toBe(404);
  // Nothing recreated the forgotten workspace's record, in memory or on disk.
  expect(f.reviewComments.get("alice", f.workspaceId)).toEqual({ revision: 0, comments: [] });
  const reloaded = new ReviewCommentStore(f.storePath);
  await reloaded.load();
  expect(reloaded.get("alice", f.workspaceId)).toEqual({ revision: 0, comments: [] });
});

test("a tab served for a forgotten workspace cannot read or write the list of a new folder that took its slug", async () => {
  const f = await fixture();
  const headers = { cookie: f.cookie(f.alice.id), origin: f.origin, "content-type": "application/json" };
  const forgot = await fetch(`${f.origin}/api/hub/workspaces/${f.workspaceId}/forget`, { method: "POST", headers: { cookie: f.cookie(f.alice.id), origin: f.origin } });
  expect(forgot.status).toBe(200);
  // Another folder with the same name takes the slug.
  const folder = path.join(f.root, "elsewhere", "ws");
  await Bun.write(path.join(folder, ".keep"), "");
  const replacement = await f.registry.register(folder);
  expect(replacement.id).toBe(f.workspaceId);
  // The old tab still sends the folder it was served with, at revision 0.
  const stale = await fetch(f.url, { method: "PUT", headers, body: body(0, ["old-tab"]) });
  expect(stale.status).toBe(404);
  expect(await stale.json()).toMatchObject({ code: "workspace-replaced" });
  const staleRead = await fetch(f.url, { headers });
  expect(staleRead.status).toBe(404);
  expect(await staleRead.json()).toMatchObject({ code: "workspace-replaced" });
  expect(f.reviewComments.get("alice", f.workspaceId)).toEqual({ revision: 0, comments: [] });
  // A tab served for the new folder works.
  const fresh = `${f.base}?workspace=${replacement.id}&path=${encodeURIComponent(replacement.path)}`;
  expect((await fetch(fresh, { method: "PUT", headers, body: body(0, ["new-tab"]) })).status).toBe(200);
});
