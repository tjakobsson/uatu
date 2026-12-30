import {
  expect,
  test,
} from "bun:test";
import {
  FakeProvider,
  fixtureSession,
} from "../../../tests/chat/fake-provider";
import { settlingScheduler } from "../../../tests/chat/settling-scheduler";
import { waitFor } from "../../../tests/wait";
import { ChatAdapter } from "../adapter";

test("a departing child cannot resurrect its pending request behind a blocked parent flush", async () => {
  const provider = new FakeProvider();
  const parent = fixtureSession("parent");
  const child = { ...fixtureSession("child"), parentId: parent.id };
  provider.sessions = [parent, child];
  const settle = settlingScheduler();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const adapter = new ChatAdapter({
    provider, workspacePath: process.cwd(),
    taskScheduler: {
      ...settle.scheduler,
      run: (name, work) => settle.scheduler.run(name, async () => {
        if (name === "coalescer.flush:parent") {
          entered.resolve();
          await release.promise;
        }
        return work();
      }),
    },
  });
  const pump = adapter.startEventPump();
  try {
    provider.emitStatus(parent.id, "running");
    await entered.promise;
    provider.emit({
      conversationId: child.id, eventType: "permission.asked", outcome: "handled",
      updates: [{ kind: "upsert", item: {
        id: "permission:child", type: "permission", requestId: "child", createdAt: 1,
        status: "pending", action: "read", resources: ["test.txt"],
      } }],
    });
    await waitFor(() => provider.eventQueue.waiting && adapter.activity().awaiting, "child permission and pending parent mirror");
    provider.sessions = [parent];
    provider.emit({ conversationId: child.id, eventType: "session.moved", outcome: "handled", updates: [],
      sessionLifecycle: { ...child, kind: "departed" } });
    await waitFor(() => provider.eventQueue.waiting && !adapter.activity().awaiting, "child departure");
    release.resolve();
    await settle.eventsApplied(provider);
    expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
    const { snapshot, events } = await adapter.subscribe(parent.id);
    events.cancel();
    expect(snapshot.items.some(item => item.id === "permission:child")).toBe(false);
  } finally { release.resolve(); await adapter.dispose(); await pump; }
});
