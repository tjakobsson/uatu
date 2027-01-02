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
import { OperationOutcomeUnknownError } from "../provider";
import { ConversationNotFoundError } from "../workspace";
import { AdmissionLanes } from "./admission-lanes";

const attachment = { id: "11111111-2222-4333-8444-555555555555", name: "test.png", mimeType: "image/png" };

test("Send now cannot resume a moved conversation through an older session lookup", async () => {
  const provider = new FakeProvider();
  const session = fixtureSession("moving");
  provider.agent.capabilities.push("steering", "send-now");
  provider.sessions = [session];
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler });
  const pump = adapter.startEventPump();
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  try {
    provider.emitStatus(session.id, "running");
    await settle.eventsApplied(provider);
    const steer = await adapter.prompt(session.id, "pending", "wait", undefined, undefined, undefined, [], "steer");
    provider.emitStatus(session.id, "interrupted");
    await settle.eventsApplied(provider);
    provider.getSession = async () => { started.resolve(); await finish.promise; return session; };
    const sending = adapter.sendNow(session.id, steer.messageId, "resume");
    await started.promise;
    provider.emit({ conversationId: session.id, eventType: "session.moved", outcome: "handled", updates: [],
      sessionLifecycle: { ...session, kind: "departed" } });
    await settle.eventsApplied(provider);
    finish.resolve();
    await expect(sending).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(provider.interrupts).toEqual([]);
    expect(adapter.activity().working).toBe(false);
  } finally { finish.resolve(); await adapter.dispose(); await pump; }
});

test("retirement affects the running admission, not another lane or a later checked operation", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const lanes = new AdmissionLanes(undefined, () => {
    if (!lanes.has("moving")) drained.resolve();
  });
  const first = lanes.admit("moving", async () => {
    entered.resolve();
    await release.promise;
    lanes.assertCurrent("moving");
  });
  await entered.promise;
  lanes.retire("moving");
  await lanes.admit("other", async () => lanes.assertCurrent("other"));
  const next = lanes.admit("moving", async () => lanes.assertCurrent("moving"));
  release.resolve();
  await expect(first).rejects.toBeInstanceOf(ConversationNotFoundError);
  await next;
  await drained.promise;
  expect(lanes.has("moving")).toBe(false);
});

for (const route of ["switch", "send-now"] as const) {
  test(`departing during ${route} keeps a lost acknowledgement from resending held input`, async () => {
    const provider = new FakeProvider();
    const session = fixtureSession("moving");
    provider.sessions = [session];
    provider.agent.capabilities.push("steering", "send-now");
    provider.listPendingInbox = async () => provider.pendingInbox;
    const settle = settlingScheduler();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    provider.prompt = async (sessionId, input) => {
      provider.prompts.push({ sessionId, ...input });
      entered.resolve();
      await release.promise;
      throw new OperationOutcomeUnknownError();
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler });
    const pump = adapter.startEventPump();
    try {
      provider.emitStatus(session.id, "running");
      await settle.eventsApplied(provider);
      const held = await adapter.prompt(session.id, "held", "original");
      const convert = () => route === "switch"
        ? adapter.changeDelivery(session.id, held.messageId, "convert", "steer")
        : adapter.sendNow(session.id, held.messageId, "convert");
      const sending = convert();
      await entered.promise;
      provider.sessions = [];
      provider.emit({ conversationId: session.id, eventType: "session.moved", updates: [], outcome: "handled", sessionLifecycle: { ...session, kind: "departed" } });
      await settle.eventsApplied(provider);
      release.resolve();
      await expect(sending).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      provider.sessions = [session];
      await expect(convert()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await adapter.prompt(session.id, "follow", "next");
      await settle.admissionsSettled();
      expect(provider.prompts).toHaveLength(1);
      expect(adapter.activity().working).toBe(false);
      const queued = (await adapter.history(session.id)).queued!;
      expect(queued[0]).toMatchObject({ id: held.messageId, unconfirmed: true, paused: true, admissionUncertaintyId: expect.any(String) });
      provider.pendingInbox = [{ id: provider.prompts[0]!.id, text: "original", delivery: "steer", at: 1 }];
      expect((await adapter.history(session.id)).queued).toMatchObject([
        { delivery: "steer", requestId: "held", submissionId: held.messageId },
        { delivery: "queue", requestId: "follow" },
      ]);
    } finally { release.resolve(); await adapter.dispose(); await pump; }
  });
}

for (const missing of [false, true]) for (const stage of ["validation", "steer", "held delivery"] as const) {
  for (const kind of ["departed", "deleted"] as const) {
    test(`${kind} during ${stage} keeps attached input out of the provider (missing: ${missing})`, async () => {
      const provider = new FakeProvider();
      const session = fixtureSession("moving");
      provider.sessions = [session];
      provider.agent.capabilities.push("steering", "attachments");
      const settle = settlingScheduler();
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let lookups = 0;
      const adapter = new ChatAdapter({
        provider, workspacePath: process.cwd(), taskScheduler: settle.scheduler,
        resolveAttachment: async () => {
          if (++lookups === (stage === "validation" ? 1 : 2)) {
            entered.resolve();
            await release.promise;
            if (missing) return null;
          }
          return { ...attachment, absolutePath: "/fixture/test.png" };
        },
      });
      const pump = adapter.startEventPump();
      try {
        provider.emitStatus(session.id, "running");
        await settle.eventsApplied(provider);
        const held = stage === "held delivery";
        const sending = adapter.prompt(session.id, "request", "inspect", undefined, undefined, undefined, [attachment], held ? "queue" : "steer");
        if (held) {
          expect((await sending).pending).toBe(true);
          provider.emitStatus(session.id, "completed");
        }
        await entered.promise;
        provider.sessions = [];
        provider.emit({ conversationId: session.id, eventType: `session.${kind}`, updates: [], outcome: "handled", sessionLifecycle: { ...session, kind } });
        await settle.eventsApplied(provider);
        release.resolve();
        if (!held) await expect(sending).rejects.toBeInstanceOf(ConversationNotFoundError);
        await settle.admissionsSettled();
        expect(provider.prompts).toEqual([]);
        expect(adapter.activity().working).toBe(false);
        if (held) {
          provider.sessions = [session];
          const { snapshot, events } = await adapter.subscribe(session.id);
          events.cancel();
          expect(snapshot.queued).toMatchObject([{ paused: true, attachments: [attachment] }]);
        }
      } finally {
        release.resolve();
        await adapter.dispose();
        await pump;
      }
    });
  }
}
