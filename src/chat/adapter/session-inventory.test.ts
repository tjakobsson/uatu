import {
  expect,
  test,
} from "bun:test";
import {
  FakeProvider,
  fixtureSession,
} from "../../../tests/chat/fake-provider";
import { settlingScheduler } from "../../../tests/chat/settling-scheduler";
import { ChatAdapter } from "../adapter";

test("a first list captured before departure cannot install the departed session", async () => {
  const provider = new FakeProvider();
  const moving = fixtureSession("moving"), staying = fixtureSession("staying");
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  provider.listSessions = async () => {
    started.resolve();
    await finish.promise;
    return [moving, staying];
  };
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler });
  const pump = adapter.startEventPump();
  try {
    const listing = adapter.listConversations();
    await started.promise;
    provider.emit({ eventType: "session.moved", conversationId: moving.id, outcome: "handled", updates: [],
      sessionLifecycle: { ...moving, kind: "departed", sparse: true } });
    await settle.eventsApplied(provider);
    finish.resolve();
    expect((await listing).map(session => session.id)).toEqual([staying.id]);
  } finally { finish.resolve(); await adapter.dispose(); await pump; }
});

test("the departure of a session evicted from picker bookkeeping invalidates a large list", async () => {
  const provider = new FakeProvider();
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler });
  const pump = adapter.startEventPump();
  try {
    provider.sessions = Array.from({ length: 2049 }, (_, i) => fixtureSession(`session-${i}`));
    expect(await adapter.listConversations()).toHaveLength(2049);
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    const changed = inventory.next();
    const moved = provider.sessions.shift()!;
    provider.emit({ eventType: "session.moved", conversationId: moved.id, outcome: "handled", updates: [],
      sessionLifecycle: { ...moved, kind: "departed", sparse: true } });
    await settle.eventsApplied(provider);
    inventory.cancel();
    expect((await changed).done).toBe(false);
  } finally { await adapter.dispose(); await pump; }
});

test("an active arrival uses the confirmed scoped record without a second lookup in the event pump", async () => {
  const provider = new FakeProvider();
  const session = fixtureSession("arriving");
  provider.sessions = [session];
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler });
  const pump = adapter.startEventPump();
  let lookups = 0;
  provider.getSession = async () => { lookups++; return session; };
  try {
    provider.emit({ eventType: "session.moved", conversationId: session.id, outcome: "handled",
      sessionLifecycle: { ...session, kind: "arrived" }, updates: [{ kind: "status", status: "running" }] });
    await settle.eventsApplied(provider);
    expect(adapter.activity().working).toBe(true);
    expect(lookups).toBe(0);
    provider.emitStatus(session.id, "completed");
    await settle.eventsApplied(provider);
    expect(lookups).toBe(1);
    expect(adapter.activity().working).toBe(false);
  } finally { await adapter.dispose(); await pump; }
});

for (const arrival of ["active", "idle", "history only"] as const) test(`confirmed return restores pending steer controls (${arrival})`, async () => {
  const provider = new FakeProvider();
  const session = fixtureSession("returning");
  provider.agent.capabilities.push("steering", "send-now");
  provider.sessions = [session];
  provider.listPendingInbox = async () => provider.pendingInbox;
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler });
  const pump = adapter.startEventPump();
  try {
    provider.emitStatus(session.id, "running");
    await settle.eventsApplied(provider);
    const { messageId } = await adapter.prompt(session.id, "client", "pending", undefined, undefined, undefined, [], "steer");
    provider.pendingInbox = [{ id: messageId, text: "pending", delivery: "steer", at: 1 }];
    provider.emitStatus(session.id, "interrupted");
    provider.emit({ eventType: "session.moved", conversationId: session.id, outcome: "handled",
      sessionLifecycle: { ...session, kind: "departed" }, updates: [] });
    await settle.eventsApplied(provider);
    if (arrival !== "history only") {
      provider.emit({ eventType: "session.moved", conversationId: session.id, outcome: "handled",
        sessionLifecycle: { ...session, kind: "arrived" }, updates: arrival === "active" ? [{ kind: "status", status: "running" }] : [] });
      await settle.eventsApplied(provider);
    }
    const snapshot = await adapter.history(session.id);
    expect(snapshot.queued?.[0]?.id).toBe(messageId);
    expect(Boolean(snapshot.queued?.[0]?.paused)).toBe(arrival !== "active");
    expect(provider.prompts).toHaveLength(1);
    expect(provider.interrupts).toEqual([]);
  } finally { await adapter.dispose(); await pump; }
});
