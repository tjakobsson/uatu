import {
  expect,
  test,
} from "bun:test";
import type { SessionMoved } from "@opencode/client";
import {
  injectableEvents,
  withProvider,
} from "../../../../tests/e2e/opencode-v2-provider-harness";
import type { OpenCodeV2Fake } from "../../../../tests/e2e/opencode-v2-fake";
import { waitFor } from "../../../../tests/wait";
import { ChatAdapter } from "../../adapter";
import { createOpenCodeV2Normalizer } from "./normalization";

const here = process.cwd();
const other = `${here}-other`;
const move = (sessionID: string, directory: string): SessionMoved["data"] => ({
  sessionID, location: { directory }, projectID: "global",
});

// Keep the real client, V2 provider and adapter on the same stream. A frame
// has been applied once the adapter asks the generator for its successor.
async function exercise(run: (ctx: {
  adapter: ChatAdapter;
  fake: OpenCodeV2Fake;
  id: string;
  second: string;
  send(type: string, data: unknown, envelope?: string): Promise<void>;
}) => Promise<void>, { active = false, failActiveRead = false }: { active?: boolean; failActiveRead?: boolean } = {}) {
  const events = injectableEvents();
  const transport = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (failActiveRead && new URL(request.url).pathname === "/api/session/active") return new Response(null, { status: 503 });
    return events.fetch(request);
  }) as typeof globalThis.fetch;
  await withProvider(async ({ provider, fake }) => {
    const id = (await provider.createSession("first")).id;
    const second = (await provider.createSession("second")).id;
    if (active) {
      await provider.prompt(id, { id: "original", text: "work", delivery: "queue" });
      fake.relocateSession(id, other);
    }
    const stream = provider.events.bind(provider);
    let acknowledge: ((type: string) => void) | undefined;
    provider.events = async function* (signal) {
      for await (const event of stream(signal)) {
        yield event;
        acknowledge?.(event.eventType);
      }
    };
    const adapter = new ChatAdapter({ provider, workspacePath: here });
    const pump = adapter.startEventPump();
    try {
      await provider.waitForEventStream!(AbortSignal.timeout(2_000));
      await run({ adapter, fake, id, second, send: (type, data, envelope = here) => new Promise<void>(resolve => {
        acknowledge = seen => { if (seen === type) { acknowledge = undefined; resolve(); } };
        events.frame(type, data, envelope);
      }) });
    } finally { await adapter.dispose(); await pump; }
  }, transport);
}

for (const envelope of [here, other]) test(`V2 move out clears only the departing conversation (${envelope === here ? "source" : "destination"} envelope)`, () =>
  exercise(async ({ adapter, fake, id, second, send }) => {
    await adapter.listConversations();
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    const changed = inventory.next();
    await send("session.execution.started", { sessionID: id });
    await send("session.execution.started", { sessionID: second });
    expect(adapter.activity().working).toBe(true);
    fake.relocateSession(id, other);
    await send("session.moved", move(id, other), envelope);
    expect(adapter.activity().working).toBe(true);
    await send("session.execution.succeeded", { sessionID: second });
    expect(adapter.activity().working).toBe(false);
    inventory.cancel();
    expect((await changed).done).toBe(false);
    expect((await adapter.listConversations()).map(session => session.id)).toEqual([second]);
    await expect(adapter.getConversation(id)).rejects.toThrow("conversation not found");
  }));

test("a move into the workspace discovers a running conversation without another start event", () =>
  exercise(async ({ adapter, fake, id, send }) => {
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    expect(adapter.activity().working).toBe(false);
    fake.relocateSession(id, here);
    await send("session.moved", move(id, here), other);
    expect(adapter.activity().working).toBe(true);
    expect((await adapter.getConversation(id)).status).toBe("running");
    await send("session.execution.succeeded", { sessionID: id });
    expect(adapter.activity().working).toBe(false);
    await inventory.next();
    inventory.cancel();
  }, { active: true }));

test("a stale move in cannot import foreign work, and unrelated moves do not invalidate the picker", () =>
  exercise(async ({ adapter, id, send }) => {
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    const changed = inventory.next();
    await send("session.moved", move(id, here));
    await send("session.moved", move("unrelated", other), other);
    expect(adapter.activity().working).toBe(false);
    inventory.cancel();
    expect((await changed).done).toBe(true);
  }, { active: true }));

test("moving a parent retires background work even across a stream gap, without stopping the worker", () =>
  exercise(async ({ adapter, fake, id, send }) => {
    const { shellId } = fake.launchShell(id, true);
    await waitFor(() => adapter.activity().working, "background shell");
    fake.relocateSession(id, other);
    await send("session.moved", move(id, other));
    expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
    await adapter.stopEventPump();
    expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
    expect(fake.state().shells[shellId]?.removed).toBe(false);
  }));

test("a move with no absolute destination cannot change membership", () => {
  const normalize = createOpenCodeV2Normalizer(here);
  for (const directory of [undefined, "", "../other"]) {
    const event = normalize({ type: "session.moved", data: { sessionID: "session", location: { directory } } });
    expect(event.sessionLifecycle).toBeUndefined();
    expect(event.updates).toEqual([]);
  }
});

test("a move without an envelope still withdraws the session and no foreign path crosses the seam", () => {
  const event = createOpenCodeV2Normalizer(here)({ type: "session.moved", data: move("session", other) });
  expect(event.sessionLifecycle).toMatchObject({ kind: "departed", id: "session" });
  expect(JSON.stringify(event)).not.toContain(other);
});

test("an unavailable activity read does not hide the arrival or manufacture a start", () =>
  exercise(async ({ adapter, fake, id, send }) => {
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    fake.relocateSession(id, here);
    await send("session.moved", move(id, here), other);
    await inventory.next();
    expect(adapter.activity().working).toBe(false);
    const duplicate = inventory.next();
    await send("session.moved", move(id, here), other);
    inventory.cancel();
    expect((await duplicate).done).toBe(true);
    await send("session.execution.started", { sessionID: id });
    expect(adapter.activity().working).toBe(true);
  }, { active: true, failActiveRead: true }));

for (const kind of ["permission", "question"] as const) test(`a departing child takes its mirrored ${kind} with it, without changing picker membership`, () =>
  exercise(async ({ adapter, fake, id, send }) => {
    const { childId } = fake.launchRequestWorker(id);
    const { requestId } = fake.workerRequest(childId, kind);
    const itemId = `${kind}:${requestId}`;
    await waitFor(() => adapter.activity().awaiting, `worker ${kind}`);
    await send("server.heartbeat", {});
    await adapter.listConversations();
    const snapshot = async () => {
      const { snapshot, events } = await adapter.subscribe(id);
      events.cancel();
      return snapshot.items.some(item => item.id === itemId);
    };
    expect(await snapshot()).toBe(true);
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    const changed = inventory.next();
    fake.relocateSession(childId, other);
    await send("session.moved", move(childId, other));
    expect(adapter.activity().awaiting).toBe(false);
    expect(await snapshot()).toBe(false);
    expect((await adapter.history(id)).items.some(item => item.id === itemId)).toBe(false);
    fake.relocateSession(childId, here);
    await send("session.moved", move(childId, here), other);
    inventory.cancel();
    expect((await changed).done).toBe(true);
    expect((await adapter.listConversations()).some(item => item.id === childId)).toBe(false);
  }));
