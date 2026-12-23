import { describe, expect, test } from "bun:test";
import type { ChatEvent, ConversationSnapshot } from "./types";
import { ConversationProjection } from "./adapter/conversation-projection";
import { addAcceptedDraft, applyChatEvent, catchUpLoadedRange, ChatEventLog, confirmAcceptedDraft, dropQueuedMessage, noteQueuedMessage, prependSnapshot, projectionFromSnapshot, refreshFromSnapshot, markDraftUnconfirmed, snapshotOfProjection } from "./projection";
import { ConversationReplay } from "./replay";
import { contextReadout } from "./context-readout";

const snapshot = (items: ConversationSnapshot["items"] = []): ConversationSnapshot => ({
  conversation: { id: "c1", title: "Chat", createdAt: 1, updatedAt: 1, status: "running" },
  configuration: {},
  generation: "g1",
  cursor: Buffer.from(JSON.stringify({ v: 1, g: "g1", s: 4 })).toString("base64url"),
  items,
  olderCursor: "older",
});

describe("chat projection", () => {
  test("unconfirmed input stays read-only through refresh until native identity/request evidence reconciles it", () => {
    const draft = { requestId: "request", messageId: "pending:request", text: "keep text", attachments: [{ id: "attachment", name: "image.png", mimeType: "image/png" }] };
    const initial = addAcceptedDraft(projectionFromSnapshot(snapshot()), draft);
    const unknown = markDraftUnconfirmed(initial, "request");
    expect(unknown.acceptedDrafts).toEqual([{ ...draft, unconfirmed: true }]);
    const refreshed = projectionFromSnapshot(snapshot(), unknown.acceptedDrafts);
    expect(refreshed.acceptedDrafts).toEqual(unknown.acceptedDrafts);
    expect(projectionFromSnapshot({ ...snapshot(), queued: [{ id: "native", requestId: "request", text: "keep text", delivery: "steer", queuedAt: 1 }] }, refreshed.acceptedDrafts).acceptedDrafts).toEqual([]);
  });
  test("a window correction survives replay duplicates and snapshot recovery without replacing usage", () => {
    const usage = { id: "usage", type: "assistant_message" as const, markdown: "", createdAt: 2, usage: { input: 250_000 }, model: { providerId: "anthropic", modelId: "opus" }, contextKey: "q1" };
    const initial = projectionFromSnapshot(snapshot([usage]));
    const event: ChatEvent = { generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert", item: { id: "window", type: "context_window", createdAt: 1, model: usage.model, contextKey: "q1", limit: 1_000_000, window: { source: "session", freshness: "current", observedAt: 3 } } };
    const applied = applyChatEvent(initial, event).projection;
    const duplicate = applyChatEvent(applied, event);
    expect(duplicate.outcome).toBe("duplicate");
    const recovered = projectionFromSnapshot(snapshot(applied.items));
    expect(contextReadout(recovered.items, [], undefined)).toMatchObject({ used: 250_000, limit: 1_000_000, fraction: 0.25 });
    expect(recovered.items.filter(item => item.type === "context_window")).toHaveLength(1);
  });
  test("upserts by identity, ignores duplicates, and rejects sequence gaps", () => {
    const initial = projectionFromSnapshot(snapshot());
    const event: ChatEvent & { type: "item.upsert" } = { generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert", item: { id: "a1", type: "assistant_message", createdAt: 2, markdown: "one" } };
    const applied = applyChatEvent(initial, event);
    expect(applied.outcome).toBe("applied");
    expect(applyChatEvent(applied.projection, event).outcome).toBe("duplicate");
    expect(applyChatEvent(applied.projection, { ...event, sequence: 7 }).outcome).toBe("gap");
    const updated = applyChatEvent(applied.projection, { generation: "g1", sequence: 6, conversationId: "c1", type: "item.upsert", item: { id: "a1", type: "assistant_message", createdAt: 2, markdown: "two" } });
    expect(updated.projection.items).toHaveLength(1);
    expect(updated.projection.items[0]).toMatchObject({ markdown: "two" });
  });

  test("retains accepted drafts until the matching user identity appears", () => {
    let state = addAcceptedDraft(projectionFromSnapshot(snapshot()), { requestId: "request", messageId: "message", text: "hello" });
    expect(state.acceptedDrafts).toHaveLength(1);
    const result = applyChatEvent(state, { generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert", item: { id: "message", type: "user_message", createdAt: 2, text: "hello", requestId: "request" } });
    expect(result.projection.acceptedDrafts).toEqual([]);
  });

  test("confirming a draft keeps the text of a row the stream already delivered", () => {
    // A 2.x skill: typed `/skill args`, sent and streamed as `@skill args`.
    const streamed = projectionFromSnapshot(snapshot([
      { id: "message:msg_skill", type: "user_message", createdAt: 2, text: "@openspec-apply-change my-change", requestId: "request" },
    ]));
    const confirmed = confirmAcceptedDraft(streamed, { requestId: "request", messageId: "msg_skill", text: "/openspec-apply-change my-change" });
    expect(confirmed.items).toHaveLength(1);
    expect(confirmed.items[0]).toMatchObject({ id: "message:msg_skill", text: "@openspec-apply-change my-change", requestId: "request" });
    // A sparse streamed row (no text yet) takes the draft's.
    const sparse = projectionFromSnapshot(snapshot([{ id: "message:msg_s", type: "user_message", createdAt: 2, text: "" }]));
    expect(confirmAcceptedDraft(sparse, { requestId: "r", messageId: "msg_s", text: "hello" }).items[0]).toMatchObject({ text: "hello", requestId: "r" });
  });

  test("an acceptance answering after the stream retired its row does not recreate it", () => {
    // `/reload`: its row is removed with the outcome, which can beat the POST response.
    let state = addAcceptedDraft(projectionFromSnapshot(snapshot()), { requestId: "request", messageId: "pending:request", text: "/reload" });
    state = applyChatEvent(state, { generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert", item: { id: "message:msg_reload", type: "user_message", createdAt: 2, text: "/reload", requestId: "request" }, conversation: { ...snapshot().conversation, status: "running" } } as ChatEvent).projection;
    state = applyChatEvent(state, { generation: "g1", sequence: 6, conversationId: "c1", type: "item.remove", itemId: "message:msg_reload" } as ChatEvent).projection;
    const confirmed = confirmAcceptedDraft(state, { requestId: "request", messageId: "msg_reload", text: "/reload" });
    expect(confirmed.items.filter(item => item.type === "user_message")).toEqual([]);
    expect(confirmed.acceptedDrafts).toEqual([]);
    // A row the stream restores later is no longer treated as retired.
    const restored = applyChatEvent(state, { generation: "g1", sequence: 7, conversationId: "c1", type: "item.upsert", item: { id: "message:msg_reload", type: "user_message", createdAt: 2, text: "/reload" }, conversation: { ...snapshot().conversation, status: "idle" } } as ChatEvent).projection;
    expect(restored.removedIds ?? []).not.toContain("message:msg_reload");
  });

  test("a reload's acceptance never creates its row, even if the removal was never observed", () => {
    // Switched back after the outcome: the snapshot omits the row and no removal was seen.
    const state = addAcceptedDraft(projectionFromSnapshot(snapshot()), { requestId: "request", messageId: "pending:request", text: "/reload" });
    const confirmed = confirmAcceptedDraft(state, { requestId: "request", messageId: "msg_reload", text: "/reload" }, { insert: false });
    expect(confirmed.items).toEqual([]);
    expect(confirmed.acceptedDrafts).toEqual([]);
    // A row the stream already shows is still confirmed in place.
    const shown = projectionFromSnapshot(snapshot([{ id: "message:msg_reload", type: "user_message", createdAt: 2, text: "/reload" }]));
    expect(confirmAcceptedDraft(shown, { requestId: "request", messageId: "msg_reload", text: "/reload" }, { insert: false }).items[0]).toMatchObject({ id: "message:msg_reload", requestId: "request" });
  });

  test("does not add an accepted marker after the matching message arrived first", () => {
    const state = projectionFromSnapshot(snapshot([
      { id: "message:msg_provider", type: "user_message", createdAt: 2, text: "hello" },
    ]));
    expect(addAcceptedDraft(state, { requestId: "request", messageId: "msg_provider", text: "hello" }).acceptedDrafts).toEqual([]);
  });

  test("tracks the held queue from the snapshot and queue events", () => {
    const initial = projectionFromSnapshot({ ...snapshot(), queued: [{ id: "held-1", text: "waiting", queuedAt: 2, delivery: "queue" }] });
    expect(initial.queued).toEqual([{ id: "held-1", text: "waiting", queuedAt: 2, delivery: "queue" }]);
    // Every queue event restates the whole queue; a removal converges to it.
    const removed = applyChatEvent(initial, {
      generation: "g1", sequence: 5, conversationId: "c1", type: "conversation.queue",
      queued: [], change: { kind: "removed", messageId: "held-1" },
    });
    expect(removed.outcome).toBe("applied");
    expect(removed.projection.queued).toEqual([]);
  });

  test("a held echo stands down once the stream has spoken since the submission", () => {
    const base = projectionFromSnapshot(snapshot());
    // A delivery event outruns the acceptance: the queue event lands first
    // (advancing the revision) and the delivered item is already a timeline
    // entry when the response resolves. The echo must not resurrect it.
    const withDrafts = addAcceptedDraft(base, { requestId: "r1", messageId: "pending:r1", text: "fast" });
    const revisionAtSubmit = withDrafts.queueRevision;
    const heldEvent = applyChatEvent(withDrafts, {
      generation: "g1", sequence: 5, conversationId: "c1", type: "conversation.queue",
      queued: [{ id: "held-1", text: "fast", queuedAt: 2, delivery: "queue", requestId: "r1" }], change: { kind: "held", messageId: "held-1" },
    });
    const deliveredItem = applyChatEvent(heldEvent.projection, {
      generation: "g1", sequence: 6, conversationId: "c1", type: "item.upsert",
      item: { id: "message:m1", type: "user_message", createdAt: 3, text: "fast", requestId: "r1" },
    });
    const deliveredEvent = applyChatEvent(deliveredItem.projection, {
      generation: "g1", sequence: 7, conversationId: "c1", type: "conversation.queue",
      queued: [], change: { kind: "delivered", messageId: "held-1" },
    });
    expect(deliveredEvent.projection.queueRevision).toBe(revisionAtSubmit + 2);
    const echoed = noteQueuedMessage(deliveredEvent.projection, { id: "held-1", text: "fast", queuedAt: 2, delivery: "queue", requestId: "r1" }, revisionAtSubmit);
    expect(echoed.queued).toEqual([]);
    expect(echoed.acceptedDrafts).toEqual([]);

    // A retried acceptance answered after delivery (fresh projection, no
    // queue event seen) is caught by the delivered timeline item instead.
    const reloaded = projectionFromSnapshot(snapshot([
      { id: "message:m1", type: "user_message", createdAt: 3, text: "fast", requestId: "r1" },
    ]));
    const retried = noteQueuedMessage(reloaded, { id: "held-1", text: "fast", queuedAt: 2, delivery: "queue", requestId: "r1" });
    expect(retried.queued).toEqual([]);
  });

  test("a refused removal drops the stale local entry and is a no-op otherwise", () => {
    const state = projectionFromSnapshot({ ...snapshot(), queued: [{ id: "held-1", text: "waiting", queuedAt: 2, delivery: "queue" }] });
    const dropped = dropQueuedMessage(state, "held-1");
    expect(dropped.queued).toEqual([]);
    // Unknown ids leave the projection untouched — same object, no render.
    expect(dropQueuedMessage(dropped, "held-1")).toBe(dropped);
  });

  test("a draft the server now holds is represented once, by its queued entry", () => {
    // The held acceptance mirrors locally before any stream event arrives.
    let state = addAcceptedDraft(projectionFromSnapshot(snapshot()), { requestId: "r1", messageId: "pending:r1", text: "hello" });
    state = noteQueuedMessage(state, { id: "held-1", text: "hello", queuedAt: 2, delivery: "queue", requestId: "r1" });
    expect(state.queued.map(held => held.id)).toEqual(["held-1"]);
    expect(state.acceptedDrafts).toEqual([]);

    // The same handoff works when the queue event beats the acceptance.
    let raced = addAcceptedDraft(projectionFromSnapshot(snapshot()), { requestId: "r2", messageId: "pending:r2", text: "again" });
    const applied = applyChatEvent(raced, {
      generation: "g1", sequence: 5, conversationId: "c1", type: "conversation.queue",
      queued: [{ id: "held-2", text: "again", queuedAt: 3, delivery: "queue", requestId: "r2" }], change: { kind: "held", messageId: "held-2" },
    });
    expect(applied.projection.queued).toHaveLength(1);
    expect(applied.projection.acceptedDrafts).toEqual([]);
  });

  test("a late upsert for an earlier moment takes its snapshot position", () => {
    const initial = projectionFromSnapshot(snapshot([
      { id: "message:u1", type: "user_message", createdAt: 10, text: "ask" },
      { id: "part:a1", type: "assistant_message", createdAt: 20, markdown: "answer" },
    ]));
    // A recovered request created between the two items must not render at
    // the end of the timeline just because it arrived last.
    const recovered = applyChatEvent(initial, {
      generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert",
      item: { id: "permission:p1", type: "permission", createdAt: 15, requestId: "p1", action: "edit", resources: ["file.ts"], status: "pending" },
    });
    expect(recovered.projection.items.map(item => item.id)).toEqual(["message:u1", "permission:p1", "part:a1"]);
    // Equal timestamps keep arrival order — which matches the provider's
    // part order only when parts arrive in order; a snapshot reload restores
    // the exact order otherwise.
    const tied = applyChatEvent(recovered.projection, {
      generation: "g1", sequence: 6, conversationId: "c1", type: "item.upsert",
      item: { id: "part:a2", type: "assistant_message", createdAt: 20, markdown: "more" },
    });
    expect(tied.projection.items.map(item => item.id)).toEqual(["message:u1", "permission:p1", "part:a1", "part:a2"]);
  });

  test("prepends older pages without duplicate identities", () => {
    const current = projectionFromSnapshot(snapshot([{ id: "new", type: "user_message", createdAt: 2, text: "new" }]));
    const page = snapshot([{ id: "old", type: "user_message", createdAt: 1, text: "old" }, { id: "new", type: "user_message", createdAt: 2, text: "new" }]);
    expect(prependSnapshot(current, page).items.map(item => item.id)).toEqual(["old", "new"]);
  });

  test("an older page merges around rows the first page carried from before its span", () => {
    // The first page backfills a subagent launcher from older history (for
    // the cost fold); the older page's rows must land around it by time,
    // not wholesale ahead of it.
    const item = (id: string, createdAt: number) => ({ id, type: "user_message" as const, createdAt, text: id });
    const current = projectionFromSnapshot(snapshot([item("launcher", 2), item("new", 101)]));
    const page = snapshot([item("first", 1), item("mid", 50), item("launcher", 2)]);
    expect(prependSnapshot(current, page).items.map(entry => entry.id)).toEqual(["first", "launcher", "mid", "new"]);
    // Parts of one message share its timestamp; the older page holds the
    // whole message, so its order wins over the backfilled copy's position.
    const part = (id: string, createdAt: number) => ({ id, type: "assistant_message" as const, createdAt, markdown: id });
    const tool = (id: string, createdAt: number) => ({ id, type: "tool" as const, createdAt, name: "task", status: "completed" as const, childConversationId: "child" });
    const held = projectionFromSnapshot(snapshot([tool("tool:launch", 5), item("new", 9)]));
    const older = snapshot([part("part:a1", 5), tool("tool:launch", 5), part("part:a2", 5)]);
    expect(prependSnapshot(held, older).items.map(entry => entry.id)).toEqual(["part:a1", "tool:launch", "part:a2", "new"]);
  });

  test("authoritative replacement removes a suffix and resets text reconciliation", () => {
    const server = new ConversationProjection(new ConversationReplay("g1", "c1", 10_000));
    server.seed([
      { id: "part:answer", type: "assistant_message", createdAt: 1, markdown: "kept discarded" },
      { id: "message:discarded", type: "user_message", createdAt: 2, text: "discarded turn" },
    ]);

    const event = server.replace([
      { id: "part:answer", type: "assistant_message", createdAt: 1, markdown: "kept" },
    ]);
    server.apply({ kind: "text", itemId: "part:answer", identity: "answer", mode: "incremental", text: " fresh" });

    expect(event).toEqual(expect.objectContaining({ type: "resync", reason: "conversation-rewritten" }));
    expect(server.items()).toEqual([
      expect.objectContaining({ id: "part:answer", markdown: "kept fresh" }),
    ]);
  });

  test("removing a streamed item forgets its reconciled text", () => {
    const server = new ConversationProjection(new ConversationReplay("g1", "c1", 10_000));
    const id = "message:stream:m1:0";
    const item = { id, type: "assistant_message" as const, createdAt: 1, markdown: "" };
    server.apply({ kind: "text", itemId: id, identity: id, mode: "incremental", text: "Hello", item });
    server.apply({ kind: "remove", itemId: id });
    // The same identity later is a fresh stream, not a continuation.
    server.apply({ kind: "text", itemId: id, identity: id, mode: "incremental", text: "Again", item });
    expect(server.items()).toEqual([expect.objectContaining({ id, markdown: "Again" })]);
  });

  test("projects configuration and conversation updates in sequence", () => {
    const initial = projectionFromSnapshot({
      ...snapshot(),
      configuration: { model: { providerId: "anthropic", modelId: "claude" }, mode: "plan" },
    });
    const configured = applyChatEvent(initial, {
      generation: "g1", sequence: 5, conversationId: "c1", type: "conversation.configuration",
      configuration: { model: { providerId: "openai", modelId: "gpt" }, mode: "build" },
    });
    expect(configured.projection.configuration).toEqual({ model: { providerId: "openai", modelId: "gpt" }, mode: "build" });
    // Configuration events count, like queue events, so an acceptance's
    // committed configuration can tell whether the stream outran it.
    expect(initial.configurationRevision).toBe(0);
    expect(configured.projection.configurationRevision).toBe(1);
    const renamed = applyChatEvent(configured.projection, {
      generation: "g1", sequence: 6, conversationId: "c1", type: "conversation.updated",
      conversation: { ...snapshot().conversation, title: "Renamed" },
    });
    expect(renamed.projection.conversation?.title).toBe("Renamed");
    expect(renamed.projection.configurationRevision).toBe(1);
  });
});

describe("sparse user-message updates preserve attachments", () => {
  test("an upsert that omits attachments keeps the existing references", () => {
    const attachments = [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }];
    const initial = projectionFromSnapshot(snapshot([
      { id: "message:m1", type: "user_message", createdAt: 2, text: "look", requestId: "r1", attachments },
    ]));
    const sparse = applyChatEvent(initial, {
      generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert",
      item: { id: "message:m1", type: "user_message", createdAt: 2, text: "look" },
    });
    expect(sparse.projection.items[0]).toMatchObject({ text: "look", requestId: "r1", attachments });

    const replaced = [{ id: "22222222-2222-4333-8444-555555555555", name: "other.png", mimeType: "image/webp" }];
    const authoritative = applyChatEvent(sparse.projection, {
      generation: "g1", sequence: 6, conversationId: "c1", type: "item.upsert",
      item: { id: "message:m1", type: "user_message", createdAt: 2, text: "look", attachments: replaced },
    });
    expect(authoritative.projection.items[0]).toMatchObject({ attachments: replaced });
  });
});

describe("a subagent row's nested lines", () => {
  const row = { id: "tool:c", type: "tool" as const, createdAt: 1, name: "task", status: "completed" as const, childConversationId: "child", usage: { input: 10, costUsd: 0.5 } };
  const line = (id: string, parentId: string, costUsd?: number) => ({ id, parentId, description: id, conversationId: `ses_${id}`, ...(costUsd === undefined ? {} : { usage: { costUsd } }) });

  test("the workspace keeps them through the tool's own updates and replaces them when they change", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "c1", 10_000));
    projection.apply({ kind: "upsert", item: { ...row, descendants: [line("g", "tool:c", 0.25), line("gg", "g", 0.1)] } });
    // The tool part's own later update knows nothing about attribution.
    projection.apply({ kind: "upsert", item: { id: "tool:c", type: "tool", createdAt: 1, name: "task", status: "completed", output: "done" } });
    const kept = projection.items()[0];
    expect(kept).toEqual(expect.objectContaining({ output: "done", usage: { input: 10, costUsd: 0.5 }, descendants: [line("g", "tool:c", 0.25), line("gg", "g", 0.1)] }));
    // A list that shrank is the new list, not merged into the old one.
    projection.apply({ kind: "upsert", item: { ...row, descendants: [line("g", "tool:c", 0.3)] } });
    expect(projection.items()[0]).toEqual(expect.objectContaining({ descendants: [line("g", "tool:c", 0.3)] }));
  });

  test("the client takes the published row as it is", () => {
    const initial = projectionFromSnapshot(snapshot([{ ...row, descendants: [line("g", "tool:c", 0.25), line("gg", "g", 0.1)] }]));
    const shrunk = applyChatEvent(initial, { generation: "g1", sequence: 5, conversationId: "c1", type: "item.upsert", item: { ...row, descendants: [line("g", "tool:c", 0.25)] } });
    expect(shrunk.outcome).toBe("applied");
    expect(shrunk.projection.items[0]).toEqual(expect.objectContaining({ descendants: [line("g", "tool:c", 0.25)] }));
    // Withdrawn outright: the workspace publishes the row without them.
    const bare = applyChatEvent(shrunk.projection, { generation: "g1", sequence: 6, conversationId: "c1", type: "item.upsert", item: row });
    expect(bare.projection.items[0]).not.toHaveProperty("descendants");
  });
});

// Design D14: a silent run's drill-down re-reads its snapshot and folds it in
// the way live events land — never a reload of the view.
describe("refreshing a held conversation from a fresh first page", () => {
  const at = (sequence: number) => Buffer.from(JSON.stringify({ v: 1, g: "g1", s: sequence })).toString("base64url");
  const page = (items: ConversationSnapshot["items"], sequence = 4, status: "running" | "completed" = "running"): ConversationSnapshot => ({
    ...snapshot(items), cursor: at(sequence), conversation: { ...snapshot().conversation, status },
  });
  const message = (id: string, createdAt: number, markdown = id) => ({ id, type: "assistant_message" as const, createdAt, markdown });

  test("new records arrive in order, and an identical read changes nothing", () => {
    const held = projectionFromSnapshot(page([message("a", 1)]));
    const refreshed = refreshFromSnapshot(held, page([message("a", 1), message("b", 2)]))!;
    expect(refreshed.changed).toBe(true);
    expect(refreshed.projection.items.map(item => item.id)).toEqual(["a", "b"]);
    expect(refreshFromSnapshot(refreshed.projection, page([message("a", 1), message("b", 2)]))!.changed).toBe(false);
  });

  test("a settled status is adopted, and the stream resumes from the page's cursor", () => {
    const held = projectionFromSnapshot(page([message("a", 1)]));
    const refreshed = refreshFromSnapshot(held, page([message("a", 1)], 6, "completed"))!;
    expect(refreshed.changed).toBe(true);
    expect(refreshed.projection.status).toBe("completed");
    expect(refreshed.projection.sequence).toBe(6);
    const next = applyChatEvent(refreshed.projection, { generation: "g1", sequence: 7, conversationId: "c1", type: "item.upsert", item: message("c", 3) });
    expect(next.outcome).toBe("applied");
  });

  test("an older page the reader paged in is kept, with its paging cursor", () => {
    const held = { ...projectionFromSnapshot(page([message("old", 0), message("a", 1)])), olderCursor: "further" };
    const refreshed = refreshFromSnapshot(held, page([message("a", 1), message("b", 2)]))!;
    expect(refreshed.projection.items.map(item => item.id)).toEqual(["old", "a", "b"]);
    expect(refreshed.projection.olderCursor).toBe("further");
  });

  test("a page behind the live stream, or from another conversation or generation, is not folded", () => {
    const held = projectionFromSnapshot(page([message("a", 1)], 8));
    expect(refreshFromSnapshot(held, page([message("a", 1)], 7))).toBeNull();
    expect(refreshFromSnapshot(held, { ...page([], 9), conversation: { ...snapshot().conversation, id: "c2" } })).toBeNull();
    expect(refreshFromSnapshot(held, { ...page([], 9), generation: "g2" })).toBeNull();
  });
});

describe("render page", () => {
  test("comes from the snapshot and follows render.page events", () => {
    const initial = projectionFromSnapshot({ ...snapshot(), renderPage: "site/index.html" });
    expect(initial.renderPage).toBe("site/index.html");
    expect(projectionFromSnapshot(snapshot()).renderPage).toBeNull();
    const cleared = applyChatEvent(initial, { generation: "g1", sequence: 5, conversationId: "c1", type: "render.page", path: null });
    expect(cleared.outcome).toBe("applied");
    expect(cleared.projection.renderPage).toBeNull();
    const reopened = applyChatEvent(cleared.projection, { generation: "g1", sequence: 6, conversationId: "c1", type: "render.page", path: "b.md" });
    expect(reopened.projection.renderPage).toBe("b.md");
    // Unrelated events keep it.
    const kept = applyChatEvent(reopened.projection, { generation: "g1", sequence: 7, conversationId: "c1", type: "conversation.status", status: "idle" });
    expect(kept.projection.renderPage).toBe("b.md");
  });

  test("a caught-up loaded range installs the page the events left, not the template's", () => {
    const cursorAt = (s: number) => Buffer.from(JSON.stringify({ v: 1, g: "g1", s })).toString("base64url");
    const range = { ...snapshot(), cursor: cursorAt(4), renderPage: "old.html" };
    const closed = catchUpLoadedRange(range, new Map(), [{ event: { generation: "g1", sequence: 5, conversationId: "c1", type: "render.page", path: null }, cursor: cursorAt(5) }])!;
    expect(snapshotOfProjection(closed, range).renderPage).toBeUndefined();
    const opened = catchUpLoadedRange(range, new Map(), [{ event: { generation: "g1", sequence: 5, conversationId: "c1", type: "render.page", path: "new.html" }, cursor: cursorAt(5) }])!;
    expect(projectionFromSnapshot(snapshotOfProjection(opened, range)).renderPage).toBe("new.html");
  });
});

describe("loaded-range catch-up from the stream", () => {
  const cursorAt = (s: number) => Buffer.from(JSON.stringify({ v: 1, g: "g1", s })).toString("base64url");
  const message = (id: string, markdown: string, createdAt: number) => ({ id, type: "assistant_message" as const, createdAt, markdown });
  const event = (sequence: number, body: Record<string, unknown>) => ({ event: { generation: "g1", sequence, conversationId: "c1", ...body } as ChatEvent, cursor: cursorAt(sequence) });

  test("events after each row's own read are replayed; events a read already holds are skipped", () => {
    // Head read at 4 holds the newest row; an older page read at 6 already
    // holds the edit made by event 5.
    const assembled = { ...snapshot([message("old", "edited at 5", 1), message("new", "streaming", 2)]), cursor: cursorAt(4) };
    const origins = new Map([["new", 4], ["old", 6]]);
    const log = [
      event(5, { type: "item.text_delta", itemId: "old", delta: " (must not repeat)" }),
      event(6, { type: "item.text_delta", itemId: "new", delta: " more" }),
      event(7, { type: "item.upsert", item: message("newest", "arrived", 3) }),
      event(8, { type: "conversation.status", status: "idle" }),
    ];
    const caught = catchUpLoadedRange(assembled, origins, log)!;
    expect(caught.sequence).toBe(8);
    expect(caught.cursor).toBe(cursorAt(8));
    expect(caught.items.map(item => item.type === "assistant_message" ? item.markdown : "")).toEqual(["edited at 5", "streaming more", "arrived"]);
    expect(caught.status).toBe("idle");
  });

  test("a text delta its row's read may already hold refuses rather than appending it twice", () => {
    // A legacy read answers at the cursor taken before the provider read (4)
    // and finished at 5: its row may already hold event 5's delta.
    const assembled = { ...snapshot([message("new", "AB", 2)]), cursor: cursorAt(4) };
    const log = [event(5, { type: "item.text_delta", itemId: "new", delta: "B" })];
    expect(catchUpLoadedRange(assembled, new Map([["new", 4]]), log, new Map([["new", 5]]))).toBeNull();
    // A delta after where the read finished is new to the row.
    const later = [...log, event(6, { type: "item.text_delta", itemId: "new", delta: "C" })];
    const exact = { ...snapshot([message("new", "AB", 2)]), cursor: cursorAt(5) };
    expect((catchUpLoadedRange(exact, new Map([["new", 5]]), later, new Map([["new", 5]]))!.items[0] as { markdown: string }).markdown).toBe("ABC");
  });

  test("a hole in the received events refuses rather than installing a partial range", () => {
    const assembled = { ...snapshot([message("new", "a", 2)]), cursor: cursorAt(4) };
    expect(catchUpLoadedRange(assembled, new Map([["new", 4]]), [event(6, { type: "item.text_delta", itemId: "new", delta: "b" })])).toBeNull();
    expect(catchUpLoadedRange(assembled, new Map([["new", 4]]), [])!.sequence).toBe(4);
  });

  test("the event log keeps a bounded, ordered, duplicate-free record per conversation", async () => {
    const log = new ChatEventLog(3, 2);
    for (const sequence of [5, 6, 6, 7, 8]) log.record(event(sequence, { type: "item.text_delta", itemId: "x", delta: "." }).event, cursorAt(sequence));
    expect(log.since("c1", "g1", 6)!.map(entry => entry.event.sequence)).toEqual([7, 8]);
    // Event 5 is no longer retained: a read from 4 cannot be covered.
    expect(log.since("c1", "g1", 5)!.map(entry => entry.event.sequence)).toEqual([6, 7, 8]);
    expect(log.since("c1", "g1", 4)).toBeNull();
    expect(log.since("c1", "other-generation", 6)).toBeNull();
    const waiting = log.waitFor("c1", "g1", 9, 1_000);
    log.record(event(9, { type: "conversation.status", status: "idle" }).event, cursorAt(9));
    expect(await waiting).toBe(true);
    expect(await log.waitFor("c1", "g1", 10, 10)).toBe(false);
  });

  test("a late event from a generation the log already left does not reset it", () => {
    const log = new ChatEventLog();
    const at = (generation: string, sequence: number) => ({ generation, sequence, conversationId: "c1", type: "conversation.status", status: "running" } as ChatEvent);
    for (const sequence of [1, 2, 3]) log.record(at("g1", sequence), cursorAt(sequence));
    // The conversation rotates to g2; a g1 event delivered late changes nothing.
    log.record(at("g2", 1), cursorAt(1));
    log.record(at("g2", 2), cursorAt(2));
    log.record(at("g1", 4), cursorAt(4));
    log.record(at("g2", 3), cursorAt(3));
    expect(log.since("c1", "g2", 0)!.map(entry => entry.event.sequence)).toEqual([1, 2, 3]);
    expect(log.latest("c1", "g2")).toBe(3);
    expect(log.since("c1", "g1", 0)).toBeNull();
  });

  test("the event log evicts oldest entries beyond its byte budget without creating holes", () => {
    const log = new ChatEventLog(1_024, 4, 4_000);
    // Four ~1,200-byte upserts exceed the 4,000-byte budget well below the count cap.
    for (const sequence of [1, 2, 3, 4]) {
      log.record(event(sequence, { type: "item.upsert", item: message("m", "x".repeat(500), sequence) }).event, cursorAt(sequence));
    }
    expect(log.since("c1", "g1", 0)).toBeNull();
    expect(log.since("c1", "g1", 1)!.map(entry => entry.event.sequence)).toEqual([2, 3, 4]);
    // A single event larger than the budget evicts every older event but is
    // itself kept: the log still knows the newest position and replays it.
    log.record(event(5, { type: "item.upsert", item: message("m", "y".repeat(5_000), 5) }).event, cursorAt(5));
    expect(log.latest("c1", "g1")).toBe(5);
    expect(log.since("c1", "g1", 3)).toBeNull();
    expect(log.since("c1", "g1", 4)!.map(entry => entry.event.sequence)).toEqual([5]);
    log.record(event(6, { type: "item.text_delta", itemId: "m", delta: "!" }).event, cursorAt(6));
    expect(log.since("c1", "g1", 4)).toBeNull();
    expect(log.since("c1", "g1", 5)!.map(entry => entry.event.sequence)).toEqual([6]);
  });
});
