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

for (const path of ["background", "history", "question tool", "question notification"] as const) {
  test(`${path} skips a never-projected child mirror captured before departure`, async () => {
    const tool = path === "question tool" || path === "question notification";
    const provider = new FakeProvider();
    const parent = fixtureSession("parent");
    const child = { ...fixtureSession("child"), parentId: parent.id };
    provider.sessions = [parent, child];
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const refreshed = Promise.withResolvers<void>();
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({
      provider, workspacePath: process.cwd(),
      taskScheduler: {
        ...settle.scheduler,
        run: (name, work) => settle.scheduler.run(name, work).finally(() => {
          if (name === "questions.refresh:parent") refreshed.resolve();
        }),
      },
    });
    // Keep parentage visible to a delayed lookup: it cannot prove that the
    // request still belongs here. History and tool reads also have local work.
    const owners = path === "background" ? [child.id] : [child.id, parent.id];
    provider.listQuestions = async () => {
      const questions = owners.map(conversationId => ({ conversationId, requestId: conversationId,
        questions: [{ prompt: "Proceed?", header: "", options: [], multiple: false, allowFreeForm: true }] }));
      if (path === "question tool") { entered.resolve(); await release.promise; }
      if (path === "question notification") {
        const getSession = provider.getSession.bind(provider);
        provider.getSession = async id => {
          if (id === parent.id) { entered.resolve(); await release.promise; }
          return getSession(id);
        };
      }
      return questions;
    };
    provider.listPermissions = async () => {
      const permissions = owners.map(conversationId => ({ conversationId, requestId: conversationId, action: "read", resources: ["test.txt"] }));
      if (path === "history") { entered.resolve(); await release.promise; }
      return permissions;
    };
    if (path === "background") Object.assign(provider, { reconcileBackgroundTasks: async () => {
      entered.resolve();
      await release.promise;
      return [];
    } });
    const pump = adapter.startEventPump();
    try {
      if (tool) {
        provider.emit({ conversationId: parent.id, eventType: "tool", outcome: "handled", updates: [
          { kind: "upsert", item: { type: "tool", id: "tool:q", name: "question", status: "running", createdAt: 1 } },
        ] });
      } else if (path === "background") provider.eventQueue.push({ type: "server.connected", data: {} });
      const history = path === "history" ? adapter.history(parent.id) : undefined;
      await entered.promise;
      await settle.eventsApplied(provider);
      expect(adapter.activity().awaiting).toBe(false);
      provider.emit({ conversationId: child.id, eventType: "session.moved", outcome: "handled", updates: [],
        sessionLifecycle: { ...child, kind: "departed" } });
      await settle.eventsApplied(provider);
      release.resolve();
      if (tool) await refreshed.promise;
      await settle.recoveriesSettled();
      await settle.eventsApplied(provider);
      const page = await history;
      const { snapshot, events } = await adapter.subscribe(parent.id);
      events.cancel();
      const expected = path === "background" ? [] : tool ? ["question:parent"] : ["permission:parent", "question:parent"];
      expect(snapshot.items.filter(item => item.type === "question" || item.type === "permission").map(item => item.id).sort()).toEqual(expected);
      if (page) expect(page.items.map(item => item.id).sort()).toEqual(expected);
      expect(adapter.activity().awaiting).toBe(path !== "background");
      expect(adapter.pendingNotifications().some(notification => JSON.parse(notification.sourceId)[0] === child.id)).toBe(false);
      expect(provider.permissionReplies).toEqual([]);
      expect(provider.questionReplies).toEqual([]);
      if (path === "history") {
        // A later workspace-confirmed read can recover the returned child.
        const fresh = await adapter.history(parent.id);
        expect(fresh.items.map(item => item.id).sort()).toEqual(["permission:child", "permission:parent", "question:child", "question:parent"]);
      }
    } finally { release.resolve(); await adapter.dispose(); await pump; }
  });
}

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
