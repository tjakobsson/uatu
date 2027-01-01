import { afterEach, describe, expect, test } from "bun:test";
import { resetAppBasePathForTests } from "../shared/app-url";
import type { LiveSubscription, LiveSubscriptionKey } from "../shared/live-protocol";
import type { LiveChannel, LiveTopicConsumer } from "../shell/live-channel";
import { ChatApiClient, ChatConnectionInterruptedError, ChatTransportError } from "./client";
import { OPENCODE_AGENT } from "./opencode/descriptor";
import { CLAUDE_CODE_AGENT } from "./claude/descriptor";

const originalDocument = Reflect.get(globalThis, "document");

afterEach(() => {
  Reflect.set(globalThis, "document", originalDocument);
  resetAppBasePathForTests();
});

describe("chat API client", () => {
  test("only the installed projection supplies the public conversation's write revision", async () => {
    const id = "opencode:c/1";
    const channel = new FakeChannel();
    const bodies: unknown[] = [];
    let revision = 1;
    const summary = () => ({ ...snapshot().conversation, id, agent: CLAUDE_CODE_AGENT, switchRevision: revision });
    const client = new ChatApiClient(async (url, init) => {
      if (init?.body) {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ messageId: "m", configuration: {}, conversation: summary() });
      }
      if (String(url).endsWith("/conversations")) return Response.json({ conversations: [summary()] });
      return Response.json({ ...snapshot(), conversation: summary() });
    }, () => channel);
    const switchTo = { targetAgentId: "claude", switchRevision: 0 };
    await client.prompt(id, "first", "Review", undefined, undefined, undefined, undefined, "queue", switchTo);
    await client.cancel(id, "before-snapshot");
    let installed = await client.snapshot(id);
    client.bindProjections(key => key === id ? installed.conversation : undefined);
    revision = 3;
    await client.conversations();
    client.stream(id, "cursor", { event() {}, resync() {}, error(error) { throw error; } });
    channel.deliver(id, { type: "conversation.updated", conversationId: id, generation: "g", sequence: 1, conversation: summary() }, "next");
    await client.snapshot(id, "older-page");
    await client.prompt(id, "ordinary", "Continue");
    installed = await client.snapshot(id);
    revision = 1;
    await client.snapshot(id);
    await client.cancel(id, "current");
    await client.prompt(id, "stale", "Continue", undefined, undefined, undefined, undefined, undefined, { switchRevision: 0 });
    await client.cancel("claude:c/1", "other");
    await client.prompt(id, "first", "Review", undefined, undefined, undefined, undefined, "queue", switchTo);
    expect(bodies).toEqual([
      { requestId: "first", text: "Review", delivery: "queue", ...switchTo },
      { requestId: "before-snapshot" },
      { requestId: "ordinary", text: "Continue", switchRevision: 1 },
      { requestId: "current", switchRevision: 3 },
      { requestId: "stale", text: "Continue", switchRevision: 0 },
      { requestId: "other" },
      { requestId: "first", text: "Review", delivery: "queue", ...switchTo },
    ]);
  });

  test("each linked JSON write sends its precondition and surfaces a blocker without retry", async () => {
    const id = "c/1";
    const calls: unknown[] = [];
    const client = new ChatApiClient(async (_, init) => {
      if (!init?.body) return Response.json({ ...snapshot(), conversation: { ...snapshot().conversation, switchRevision: 2 } });
      calls.push(JSON.parse(String(init.body)));
      return Response.json({ error: "Refresh this conversation" }, { status: 409 });
    });
    const installed = await client.snapshot(id);
    client.bindProjections(key => key === id ? installed.conversation : undefined);
    const writes = [
      () => client.prompt(id, "r", "Review", undefined, undefined, undefined, undefined, undefined, { targetAgentId: "claude" }),
      () => client.cancel(id, "r"), () => client.renameConversation(id, "r", "Title"),
      () => client.undo(id, "r"), () => client.redo(id, "r"),
      () => client.revert(id, "m", "r"), () => client.restore(id, "m", "r"),
      () => client.removeQueued(id, "m", "r"), () => client.sendNow(id, "m", "r"),
      () => client.discardUnconfirmedSteer(id, "m", "r", "token"), () => client.changeDelivery(id, "m", "r", "queue"),
      () => client.permission(id, "i", "r", "rejected"), () => client.question(id, "i", "r", { kind: "rejected" }),
      () => client.stopTask(id, "t", "r"), () => client.backgroundBlockingWork(id, "r"),
      () => client.generate(id, "r", "Why?"), () => client.cancelWakeup(id, "w", "r"), () => client.release(id, "r"),
    ];
    for (const write of writes) {
      await expect(write()).rejects.toMatchObject({ status: 409, message: "Refresh this conversation" });
    }
    expect(calls).toHaveLength(writes.length);
    for (const body of calls) expect(body).toMatchObject({ requestId: "r", switchRevision: 2 });
    expect(calls[0]).toMatchObject({ targetAgentId: "claude" });
  });

  test("discard posts only the scoped uncertainty token and requires an explicit unknown-outcome acknowledgement", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    const client = new ChatApiClient(async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
      return Response.json({ discarded: true, outcomeUnconfirmed: true });
    });
    expect(await client.discardUnconfirmedSteer("opencode:c/1", "pending/1", "discard-1", "token-1")).toEqual({ discarded: true, outcomeUnconfirmed: true });
    expect(calls).toEqual([{ url: "/s/work/api/chat/conversations/opencode%3Ac%2F1/queue/pending%2F1/discard-unconfirmed", method: "POST", body: { requestId: "discard-1", uncertaintyId: "token-1" } }]);
    for (const body of [null, {}, { removed: true }, { discarded: true }, { discarded: true, outcomeUnconfirmed: false }, { discarded: "true", outcomeUnconfirmed: true }, { discarded: true, outcomeUnconfirmed: true, cancelled: true }]) {
      await expect(new ChatApiClient(async () => Response.json(body)).discardUnconfirmedSteer("c", "m", "r", "u")).rejects.toBeInstanceOf(ChatTransportError);
    }
  });
  test("native side answers use qualified base paths and closed responses without retry", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const calls: Array<{ url: string; body: unknown }> = [];
    const client = new ChatApiClient((async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ text: "Side answer" });
    }) as typeof fetch);
    expect(await client.generate("opencode:c/1", "side", "Why?")).toEqual({ text: "Side answer" });
    expect(calls).toEqual([{ url: "/s/work/api/chat/conversations/opencode%3Ac%2F1/aside", body: { requestId: "side", question: "Why?" } }]);
    for (const body of [{ text: 1 }, { text: "answer", history: true }, {}]) {
      await expect(new ChatApiClient(async () => Response.json(body)).generate("opencode:c", "side", "Why?")).rejects.toBeInstanceOf(ChatTransportError);
    }
  });
  test("automatic background outcomes preserve accepted primary fields on prompt and delivery actions", async () => {
    for (const automaticBackground of ["not-needed", "accepted", "unavailable", "failed", "unknown"] as const) {
      const client = new ChatApiClient(async () => Response.json({ messageId: "message", pending: true, delivery: "steer", configuration: {}, automaticBackground }));
      expect(await client.prompt("opencode:parent", "request", "steer", undefined, undefined, undefined, undefined, "steer"))
        .toEqual({ messageId: "message", pending: true, delivery: "steer", configuration: {}, automaticBackground });
      expect(await client.changeDelivery("opencode:parent", "message", "switch", "steer")).toEqual({ messageId: "message", delivery: "steer", automaticBackground });
      expect(await client.sendNow("opencode:parent", "message", "resume")).toEqual({ messageId: "message", delivery: "steer", automaticBackground });
    }
    const malformed = new ChatApiClient(async () => Response.json({ messageId: "message", delivery: "steer", automaticBackground: "finished-all-workers" }));
    await expect(malformed.sendNow("opencode:parent", "message", "resume")).rejects.toBeInstanceOf(ChatTransportError);
  });
  test("explicit backgrounding uses the qualified base path and never replays an unknown response", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const calls: Array<{ url: string; body: unknown }> = [];
    const client = new ChatApiClient((async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ error: "Outcome unknown", code: "operation_outcome_unknown" }, { status: 409 });
    }) as typeof fetch);
    await expect(client.backgroundBlockingWork("opencode:c/1", "r1")).rejects.toMatchObject({ status: 409, code: "operation_outcome_unknown" });
    expect(calls).toEqual([{ url: "/s/work/api/chat/conversations/opencode%3Ac%2F1/background", body: { requestId: "r1" } }]);
  });
  test("read deadlines release even fetchers and bodies that ignore cancellation", async () => {
    let signal: AbortSignal | null | undefined;
    const hanging = new ChatApiClient(async (_url, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    }, undefined, { ordinaryMs: 10 });
    await expect(hanging.snapshot("opencode:test")).rejects.toThrow("timed out");
    expect(signal?.aborted).toBe(true);
    const body = new ChatApiClient(async () => new Response(new ReadableStream({ start() {} })), undefined, { ordinaryMs: 10 });
    await expect(body.conversations()).rejects.toThrow("timed out");
  });

  test("cold reads honor the server allowance while superseded reads abort", async () => {
    const client = new ChatApiClient(async url => {
      if (String(url).endsWith("status")) return Response.json({ agents: [{ agent: OPENCODE_AGENT, availability: { state: "idle" } }] }, { headers: { "x-uatu-chat-startup-read-ms": "100" } });
      await new Promise(resolve => setTimeout(resolve, 20));
      return Response.json(snapshot());
    }, undefined, { ordinaryMs: 10 });
    await client.status();
    expect((await client.snapshot("opencode:test")).items).toEqual([]);
    const abort = new AbortController();
    const pending = client.snapshot("opencode:test", undefined, abort.signal);
    abort.abort(new Error("Superseded read"));
    await expect(pending).rejects.toThrow("Superseded read");
  });
  test("plan usage reads and refreshes go through appUrl and parse strictly", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const report = { plan: { fiveHour: { utilization: 9 } }, readAt: 5, conversationId: "c1" };
    const client = new ChatApiClient((async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      if (init?.method === "POST") return Response.json({ report: null, reason: "no-live-session" });
      return Response.json({ report });
    }) as typeof fetch);
    expect(await client.usage("claude")).toEqual(report);
    expect(requests[0]!.url).toBe("/s/work/api/chat/usage?agent=claude");
    expect(await client.readUsage("claude", "req-1", "live-only")).toEqual({ report: null, reason: "no-live-session" });
    expect(requests[1]!.url).toBe("/s/work/api/chat/usage/read");
    expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({ agentId: "claude", requestId: "req-1", mode: "live-only" });
    const malformed = new ChatApiClient((async () => Response.json({ report: { plan: {} } })) as unknown as typeof fetch);
    await expect(malformed.usage("claude")).rejects.toThrow(/readAt/);
  });

  test("routes status, models, inventory, snapshots, and mutations through appUrl", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      if (String(url).endsWith("status")) return Response.json({ agents: [{ agent: OPENCODE_AGENT, availability: { state: "ready", version: "test" } }] });
      if (String(url).includes("models")) return Response.json({ models: [{ selection: { providerId: "anthropic", modelId: "claude" }, provider: "Anthropic", name: "Claude" }] });
      if (String(url).includes("commands")) return Response.json({ commands: [{ name: "review", description: "Review", argumentHint: "[focus]", kind: "command" }] });
      if (String(url).endsWith("conversations")) return init?.method === "POST"
        ? Response.json(snapshot(), { status: 201 })
        : Response.json({ conversations: [snapshot().conversation] });
       if (String(url).includes("prompts")) return Response.json({ messageId: "m1", delivery: "queue", configuration: { model: { providerId: "anthropic", modelId: "claude" } } }, { status: 202 });
       if (init?.method === "PATCH") return Response.json({ conversation: { ...snapshot().conversation, title: "Renamed" } });
      return Response.json(snapshot());
    }) as typeof fetch;
    const client = new ChatApiClient(fetcher);
    expect((await client.status())[0]!.agent.id).toBe("opencode");
    expect(await client.models("opencode")).toEqual([expect.objectContaining({ name: "Claude" })]);
    expect(await client.commands("opencode")).toEqual([expect.objectContaining({ name: "review" })]);
    expect(requests[1]!.url).toContain("agent=opencode");
    await client.conversations();
    await client.snapshot("c/1");
    await client.prompt("c/1", "r1", "hello", { providerId: "anthropic", modelId: "claude" });
    await client.renameConversation("c/1", "r2", "Renamed");
    expect(requests.every(request => request.url.startsWith("/s/work/api/chat/"))).toBe(true);
    expect(requests[4]!.url).toContain("c%2F1");
    expect(JSON.parse(requests[5]!.init!.body as string)).toEqual({
      requestId: "r1",
      text: "hello",
      model: { providerId: "anthropic", modelId: "claude" },
    });
    expect(requests[6]!.init?.method).toBe("PATCH");
  });

  test("sends a delivery with a prompt, switches and sends pending messages now, and carries the already-delivered code (opencode-v2-steering)", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const client = new ChatApiClient((async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      if (String(url).endsWith("/prompts")) return Response.json({ messageId: "msg_1", pending: true, delivery: "steer", configuration: {} }, { status: 202 });
      if (String(url).endsWith("/send-now")) return Response.json({ messageId: "msg_2", delivery: "steer" });
      if (String(url).includes("/queue/late")) return Response.json({ error: "the message was already delivered", code: "steer-already-delivered" }, { status: 409 });
      return Response.json({ messageId: "held-9", delivery: "queue" });
    }) as typeof fetch);
    expect(await client.prompt("c/1", "r1", "steer this", undefined, undefined, undefined, undefined, "steer")).toEqual({ messageId: "msg_1", pending: true, delivery: "steer", configuration: {} });
    expect(JSON.parse(requests[0]!.init!.body as string)).toEqual({ requestId: "r1", text: "steer this", delivery: "steer" });
    expect(await client.changeDelivery("c/1", "msg_1", "r2", "queue")).toEqual({ messageId: "held-9", delivery: "queue" });
    expect(requests[1]).toMatchObject({ url: "/s/work/api/chat/conversations/c%2F1/queue/msg_1", init: { method: "PATCH" } });
    expect(JSON.parse(requests[1]!.init!.body as string)).toEqual({ requestId: "r2", delivery: "queue" });
    expect(await client.sendNow("c/1", "held-9", "r3")).toEqual({ messageId: "msg_2", delivery: "steer" });
    expect(requests[2]).toMatchObject({ url: "/s/work/api/chat/conversations/c%2F1/queue/held-9/send-now", init: { method: "POST" } });
    expect(JSON.parse(requests[2]!.init!.body as string)).toEqual({ requestId: "r3" });
    const late = await client.removeQueued("c/1", "late", "r4").catch(error => error as ChatTransportError);
    expect(late).toBeInstanceOf(ChatTransportError);
    expect(late).toMatchObject({ status: 409, code: "steer-already-delivered" });
  });

  test("requires a removal acknowledgement before editing can restore withdrawn input", async () => {
    for (const value of [null, {}, { removed: "true" }, { removed: false }]) {
      const client = new ChatApiClient(async () => Response.json(value));
      const error = await client.removeQueued("one", "native-original", "request").catch(error => error);
      expect(error).toBeInstanceOf(ChatTransportError);
      expect(error.status).toBeUndefined();
      expect(error.message).toContain("invalid removal acknowledgement");
    }
    const client = new ChatApiClient(async () => Response.json({ removed: true }));
    expect(await client.removeQueued("one", "native-original", "request")).toEqual({ removed: true });
  });

  test("posts reversible-history receipts through the base path and validates their results", async () => {
    Reflect.set(globalThis, "document", { querySelector: () => ({ getAttribute: () => "/s/work/" }) });
    resetAppBasePathForTests();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const responses = [
      {
        outcome: "changed",
        state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:first", text: "Try again" }] },
        restoredDraft: { text: "Try again" },
      },
      {
        outcome: "nothing-to-redo",
        state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
      },
      {
        outcome: "changed",
        state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:selected", text: "Selected" }] },
        restoredDraft: { text: "Selected" },
      },
      {
        outcome: "changed",
        state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
      },
    ];
    const client = new ChatApiClient(async (url, init) => {
      requests.push({ url: String(url), init });
      return Response.json(responses.shift());
    });

    expect(await client.undo("c/1", "undo-1")).toEqual(expect.objectContaining({ outcome: "changed" }));
    expect(await client.redo("c/1", "redo-1")).toEqual(expect.objectContaining({ outcome: "nothing-to-redo" }));
    expect(await client.revert("c/1", "message:selected", "revert-1")).toEqual(expect.objectContaining({ outcome: "changed" }));
    expect(await client.restore("c/1", "message:selected", "restore-1")).toEqual(expect.objectContaining({ outcome: "changed" }));
    expect(requests.map(entry => entry.url)).toEqual([
      "/s/work/api/chat/conversations/c%2F1/undo",
      "/s/work/api/chat/conversations/c%2F1/redo",
      "/s/work/api/chat/conversations/c%2F1/revert",
      "/s/work/api/chat/conversations/c%2F1/restore",
    ]);
    expect(requests.map(entry => JSON.parse(entry.init!.body as string))).toEqual([
      { requestId: "undo-1" },
      { requestId: "redo-1" },
      { requestId: "revert-1", messageId: "message:selected" },
      { requestId: "restore-1", messageId: "message:selected" },
    ]);
  });

  test("rejects malformed reversible-history results", async () => {
    const client = new ChatApiClient(async () => Response.json({
      outcome: "changed",
      state: { staged: false, canUndo: true, canRedo: true, revertedMessages: [] },
    }));

    await expect(client.undo("c1", "undo-1")).rejects.toThrow("cannot redo without a staged boundary");
  });

  test("a conversation stream is a subscription on the shared channel from the given cursor", () => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    const events: [number, string][] = [];
    const stream = client.stream("c1", "cursor-1", {
      event: (event, cursor) => events.push([event.sequence, cursor]),
      resync: () => {},
      error: () => {},
    });
    expect(channel.entries.map(entry => [entry.key, entry.cursor])).toEqual([[{ topic: "conversation", key: "c1" }, "cursor-1"]]);
    channel.deliver("c1", { generation: "g", sequence: 2, conversationId: "c1", type: "conversation.status", status: "running" }, "cursor-2");
    expect(events).toEqual([[2, "cursor-2"]]);
    stream.close();
    expect(channel.entries[0]!.closed).toBe(true);
    // Nothing after close reaches the handlers.
    channel.deliver("c1", { generation: "g", sequence: 3, conversationId: "c1", type: "conversation.status", status: "idle" }, "cursor-3");
    expect(events).toHaveLength(1);
  });

  test("a malformed event closes the subscription and asks for a resync", () => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    const errors: string[] = [];
    let resyncs = 0;
    client.stream("c1", "cursor-1", {
      event: () => {},
      resync: () => { resyncs += 1; },
      error: error => errors.push(error.message),
    });

    channel.deliver("c1", { nonsense: true }, "cursor-2");

    expect(errors).toHaveLength(1);
    expect(resyncs).toBe(1);
    expect(channel.entries[0]!.closed).toBe(true);
  });

  test.each(["retention-gap", "conversation-rewritten"] as const)("a %s topic resync detaches the subscription and hands the owner the child's reason", reason => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    const reasons: unknown[] = [];
    client.stream("c1", "cursor-1", {
      event: () => {},
      resync: reason => reasons.push(reason?.reason ?? null),
      error: () => {},
    });
    channel.entries[0]!.consumer.resync?.({ generation: "g", sequence: 0, conversationId: "c1", type: "resync", reason }, 1);
    expect(reasons).toEqual([reason]);
    expect(channel.entries[0]!.closed).toBe(true);

    // A resync with no usable payload still resyncs.
    client.stream("c2", "cursor-1", { event: () => {}, resync: reason => reasons.push(reason ?? null), error: () => {} });
    channel.entries[1]!.consumer.resync?.(undefined, 1);
    expect(reasons).toEqual([reason, null]);
  });

  test("conversation-rewritten recovery reads a snapshot and reattaches from its cursor without a mutation", async () => {
    const channel = new FakeChannel();
    const reads: Array<{ url: string; method: string }> = [];
    const client = new ChatApiClient(async (url, init) => {
      reads.push({ url: String(url), method: init?.method ?? "GET" });
      return Response.json(snapshot());
    }, () => channel);
    let recovery: Promise<void> | undefined;
    let data = 0;
    const handlers = { event: () => { data += 1; }, error: () => {}, resync: () => {
      recovery = client.snapshot("c/1").then(current => { client.stream("c/1", current.cursor, handlers); });
    } };
    client.stream("c/1", "old-cursor", handlers);
    channel.entries[0]!.consumer.resync?.({ generation: "g", sequence: 10, conversationId: "c/1", type: "resync", reason: "conversation-rewritten" }, 1);
    await recovery;
    expect(reads).toEqual([{ url: "/api/chat/conversations/c%2F1?limit=50", method: "GET" }]);
    expect(channel.entries[0]!.closed).toBe(true);
    expect(channel.entries[1]!.cursor).toBe("cursor");
    expect(data).toBe(0);
  });

  test("the first drop is silent, a persisting outage announces, and the topic's ready clears it", () => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    const errors: string[] = [];
    const recoveries: number[] = [];
    client.stream("c1", "cursor-1", {
      event: () => {},
      resync: () => {},
      error: error => errors.push(error.message),
      recovered: () => recoveries.push(1),
    });
    const consumer = channel.entries[0]!.consumer;

    consumer.dropped?.(1);
    expect(errors).toEqual([]);
    consumer.dropped?.(2);
    expect(errors).toEqual(["Chat connection interrupted; reconnecting"]);
    // The replacement stream attaches the topic while the conversation stays
    // idle — no chat event arrives, and the open alone has to be enough.
    consumer.ready?.(2);
    expect(recoveries).toHaveLength(1);

    // The hub losing the child is an interruption too, typed the same way.
    consumer.unavailable?.(2);
    expect(errors).toEqual(["Chat connection interrupted; reconnecting", "Chat connection interrupted; reconnecting"]);
    expect(errors.every(message => message.length > 0)).toBe(true);
  });

  test("interruptions are typed so the surface can own them", () => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    const errors: unknown[] = [];
    client.stream("c1", "cursor-1", { event: () => {}, resync: () => {}, error: error => errors.push(error) });
    channel.entries[0]!.consumer.dropped?.(2);
    expect(errors[0]).toBeInstanceOf(ChatConnectionInterruptedError);
  });

  test("the inventory topic invalidates on data, re-reads and re-attaches on resync, and reports transport like a conversation", () => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    const invalidations: unknown[] = [];
    const errors: string[] = [];
    const recoveries: number[] = [];
    const stream = client.inventoryStream({
      invalidation: event => invalidations.push(event),
      error: error => errors.push(error.message),
      recovered: () => recoveries.push(1),
    });
    expect(channel.entries.map(entry => entry.key)).toEqual([{ topic: "inventory" }]);
    const entry = channel.entries[0]!;

    entry.consumer.data?.({ type: "conversation.inventory" }, "i1", 1);
    expect(invalidations).toEqual([{ type: "conversation.inventory" }]);

    // Malformed frames are reported, never applied.
    entry.consumer.data?.({ type: "conversation.created" }, "i2", 1);
    entry.consumer.data?.("not an object", "i3", 1);
    expect(invalidations).toHaveLength(1);
    expect(errors).toHaveLength(2);

    // A resync is one more reason to re-read; the topic re-attaches from now.
    entry.consumer.resync?.(undefined, 1);
    expect(invalidations).toHaveLength(2);
    expect(entry.resubscribed).toEqual([undefined]);

    entry.consumer.dropped?.(1);
    expect(errors).toHaveLength(2);
    entry.consumer.dropped?.(2);
    expect(errors.at(-1)).toBe("Chat inventory connection interrupted; reconnecting");
    entry.consumer.ready?.(2);
    expect(recoveries).toHaveLength(1);
    entry.consumer.unavailable?.(2);
    expect(errors.at(-1)).toBe("Chat inventory connection interrupted; reconnecting");

    stream.close();
    expect(entry.closed).toBe(true);
    entry.consumer.data?.({ type: "conversation.inventory" }, "i4", 2);
    entry.consumer.ready?.(2);
    expect(invalidations).toHaveLength(2);
    expect(recoveries).toHaveLength(1);
  });

  test("no stream opens a connection of its own", () => {
    const channel = new FakeChannel();
    const client = new ChatApiClient(fetch, () => channel);
    client.inventoryStream({ invalidation: () => {}, error: () => {} });
    client.stream("c1", "cursor", { event: () => {}, resync: () => {}, error: () => {} });
    client.stream("child", "cursor", { event: () => {}, resync: () => {}, error: () => {} });
    expect(channel.connects).toBe(0);
    expect(channel.entries).toHaveLength(3);
  });
});

// The channel as the client sees it: subscriptions with their consumers,
// driven by hand.
class FakeChannel implements LiveChannel {
  suspend(): void {}
  readonly entries: Array<{
    key: LiveSubscriptionKey;
    cursor: string | undefined;
    consumer: LiveTopicConsumer;
    closed: boolean;
    resubscribed: Array<string | undefined>;
  }> = [];
  connects = 0;
  connect() { this.connects += 1; }
  subscribe(key: LiveSubscriptionKey, consumer: LiveTopicConsumer, options: { cursor?: string } = {}) {
    const entry = { key, cursor: options.cursor, consumer, closed: false, resubscribed: [] as Array<string | undefined> };
    this.entries.push(entry);
    return {
      resubscribe(cursor?: string) { entry.resubscribed.push(cursor); },
      close() { entry.closed = true; },
    };
  }
  deliver(conversationId: string, value: unknown, cursor: string) {
    for (const entry of this.entries) {
      if (entry.key.topic === "conversation" && entry.key.key === conversationId && !entry.closed) entry.consumer.data?.(value, cursor, 1);
    }
  }
  onActivity() { return () => {}; }
  onStreamOpened() { return () => {}; }
  onStatus() { return () => {}; }
  confirm() {}
  invalidate() {}
  isCurrent() { return true; }
  currentGeneration() { return 1; }
  isRecovering() { return false; }
  subscriptions(): LiveSubscription[] {
    return this.entries.filter(entry => !entry.closed).map(entry => ({ ...entry.key, ...(entry.cursor ? { cursor: entry.cursor } : {}) }));
  }
  dispose() {}
}

function snapshot() {
  return {
    conversation: { id: "c/1", title: "Chat", createdAt: 1, updatedAt: 1, status: "idle", agent: OPENCODE_AGENT },
    configuration: {},
    generation: "g",
    cursor: "cursor",
    items: [],
  };
}
