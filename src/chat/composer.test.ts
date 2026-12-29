import { expect, test } from "bun:test";
import { Composer, steersWhileBusy, type ComposerConversation, type ComposerEdit, type ComposerPresentation, type ComposerTransport } from "./composer";
import { ChatTransportError } from "./client";
import { QUOTE_BOUNDARY } from "../preview/quote";
import { ConversationProjection } from "./adapter/conversation-projection";
import { ConversationReplay } from "./replay";
import { IdempotencyReceipts } from "./receipts";
import { applyChatEvent } from "./projection";
import type { ChatProjection } from "./projection";
import { steerRefusedNotice, type ConversationSnapshot, type MessageAttachment, type QueuedMessage, type QueueEdit, type QueueEditResult, type ReversibleHistoryResult } from "./types";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const image = (name = "image.png") => new File(["image"], name, { type: "image/png" });
const acceptance = (extra: Partial<Awaited<ReturnType<ComposerTransport["prompt"]>>> = {}) => ({ messageId: "message-1", pending: false, delivery: "queue" as const, configuration: {}, ...extra });
const entry = (extra: Partial<QueuedMessage> = {}): QueuedMessage => ({ id: "native-original", text: "Pending", queuedAt: 1, delivery: "steer", ...extra });
const terminalEvent = () => ({ type: "conversation.queue" as const, conversationId: "one", generation: "g", sequence: 1, queued: [], change: { kind: "delivered" as const, messageId: "native-original" } });

function fixture(overrides: Partial<ComposerTransport> = {}) {
  let selected = "one", epoch = 0, cancelling = false, count = 0;
  let projection: ChatProjection = { conversationId: "one", generation: "g", sequence: 0, cursor: "", status: "running", items: [], queued: [], acceptedDrafts: [], queueRevision: 0, configurationRevision: 0 };
  const texts = new Map<string, string>();
  const steering = new Map<string, boolean>();
  const kept = new Map<string, string>();
  const edits = new Map<string, ComposerEdit>();
  const released: string[] = [], created: string[] = [], prompts: Parameters<ComposerTransport["prompt"]>[] = [];
  const errors: Array<[string | null, string | undefined]> = [], notes: Array<string | null> = [];
  let refresh: ComposerConversation["refresh"] = async () => true;
  const transport: ComposerTransport = {
    prompt: async (...args) => { prompts.push(args); return acceptance(); },
    uploadAttachment: async () => ({ id: `upload-${++count}`, mimeType: "image/png", sizeBytes: 5 }),
    attachmentUrl: id => `/attachment/${id}`,
    generate: async () => ({ text: "Answer" }), removeQueued: async () => ({ removed: true }),
    editQueued: async (_id, messageId, _request, edit) => edit.action === "begin" ? { messageId, editId: "edit-1", ...(({ text, attachments }) => ({ text, attachments }))(projection.queued.find(queued => queued.id === messageId)!) } : { messageId },
    changeDelivery: async (_id, messageId, _request, delivery) => ({ messageId, delivery }),
    sendNow: async (_id, messageId) => ({ messageId, delivery: "steer" }),
    discardUnconfirmedSteer: async () => ({ discarded: true, outcomeUnconfirmed: true }),
    undo: async () => ({ outcome: "nothing-to-undo", state: { canUndo: false, canRedo: false, staged: false, revertedMessages: [] } }),
    redo: async () => ({ outcome: "nothing-to-redo", state: { canUndo: false, canRedo: false, staged: false, revertedMessages: [] } }),
    revert: async () => { throw new Error("unused"); }, restore: async () => { throw new Error("unused"); },
    ...overrides,
  };
  const context: ComposerConversation = {
    selected: () => selected, read: () => projection, write: value => { projection = value; }, epoch: () => epoch,
    cancelling: () => cancelling, declares: capability => capability !== "immediate-steering" && (capability !== "steering" || (steering.get(selected) ?? true)), commands: () => [], commandsAvailable: () => true,
    reloadCommands: async () => true, agentId: () => "agent", refreshCommands: () => {},
    configuration: () => ({ value: {}, stage: undefined }), consumeConfiguration: () => {},
    imageSupport: () => ({ supported: true }), refresh: (id, pending) => refresh(id, pending), historyEnded: () => {},
  };
  const presentation: ComposerPresentation = {
    changed: () => {}, error: (text, id) => { errors.push([text, id]); }, note: text => { notes.push(text); },
    announce: () => {}, accepted: () => {}, heldByHold: () => {}, intoTranscript: () => {},
  };
  const quotes = new Map<string, readonly string[]>();
  const composer = new Composer(context, transport, {
    read: id => texts.get(id) ?? "", write: (id, text) => { texts.set(id, text); },
    readQuotes: id => quotes.get(id) ?? [], writeQuotes: (id, list) => { quotes.set(id, list); },
    readKept: id => kept.get(id) ?? "", writeKept: (id, text) => { kept.set(id, text); },
    readEdit: id => edits.get(id) ?? null, writeEdit: (id, edit) => { if (edit) edits.set(id, edit); else edits.delete(id); },
  }, presentation, {
    create: () => { const url = `blob:preview-${created.length}`; created.push(url); return url; },
    release: url => { released.push(url); }, id: () => `request-${++count}`,
  });
  return { composer, context, transport, presentation, texts, quotes, kept, edits, prompts, errors, notes, released, created, steering,
    projection: () => projection,
    setProjection: (value: Partial<ChatProjection>) => { projection = { ...projection, ...value }; },
    select: (id: string) => { selected = id; projection = { ...projection, conversationId: id }; },
    reload: () => { epoch++; }, cancel: (value: boolean) => { cancelling = value; },
    refresh: (value: ComposerConversation["refresh"]) => { refresh = value; },
  };
}

test("ordinary send captures once, accepts without consuming newer text and releases previews", async () => {
  const response = deferred<ReturnType<typeof acceptance>>();
  const f = fixture(); f.transport.prompt = async (...args) => { f.prompts.push(args); return response.promise; };
  f.composer.edit("Original"); await f.composer.attach([image()]);
  const sent = f.composer.submit();
  expect(f.texts.get("one")).toBe(""); expect(f.composer.submitting).toBe(true);
  f.composer.edit("Newer"); response.resolve(acceptance()); await sent;
  expect(f.texts.get("one")).toBe("Newer"); expect(f.prompts[0]![2]).toBe("Original");
  expect(f.prompts[0]![6]).toEqual([{ id: "upload-1", name: "image.png", mimeType: "image/png" }]);
  expect(f.released).toEqual(f.created); expect(f.projection().items).toHaveLength(1);
});

test("a cached direct retry after oversized recovery retains its original insertion authority", async () => {
  const f = fixture();
  f.steering.set("one", false);
  const receipts = new IdempotencyReceipts({ maxEntries: 8, maxBytes: 64 * 1024, ttlMs: 60_000 });
  const retryResponse = deferred<void>();
  const replay = new ConversationReplay("g", "one", 1024 * 1024), server = new ConversationProjection(replay);
  const subscription = replay.handoff(() => null).subscription, iterator = subscription[Symbol.asyncIterator]();
  let providerPrompts = 0, acknowledged = 0, consumed = 0, unpaused = 0;
  f.presentation.accepted = () => { acknowledged++; };
  f.context.consumeConfiguration = () => { consumed++; };
  f.transport.sendNow = async () => { unpaused++; return { messageId: "held", delivery: "steer" }; };
  f.transport.prompt = async (...args) => {
    f.prompts.push(args);
    const receipt = await receipts.run(`${args[0]}:prompt:${args[1]}`, async () => {
      const messageId = `message-${++providerPrompts}`;
      server.upsert({ id: `message:${messageId}`, type: "user_message", createdAt: providerPrompts, text: args[2] });
      return acceptance({ messageId, configuration: { mode: "original" } });
    });
    if (f.prompts.length === 1) throw new ChatTransportError("Accepted response was lost", 502);
    if (f.prompts.length === 2) await retryResponse.promise;
    return receipt;
  };
  try {
    f.composer.edit("Original"); await f.composer.attach([image("original.png")]);
    await f.composer.submit();
    expect(providerPrompts).toBe(1);
    expect(f.texts.get("one")).toBe("Original");
    expect(f.composer.pendingAttachments()).toHaveLength(1);
    expect(f.released).toEqual([]);
    const native = (await iterator.next()).value!;
    const applied = applyChatEvent(f.projection(), native, replay.latestCursor());
    f.context.write(applied.projection); f.composer.observe(native, applied.outcome === "applied");
    const workers = Array.from({ length: 225 }, (_, n) => ({ id: `worker:${n}`, type: "background_task" as const, createdAt: n + 2,
      taskId: `worker:${n}`, description: `Worker ${n}`, status: "completed" as const, summary: "x".repeat(4096) }));
    server.recover([{ kind: "remove", itemId: "message:message-1" }, ...workers.map(item => ({ kind: "upsert" as const, item }))]);
    const marker = (await iterator.next()).value!;
    expect(marker).toMatchObject({ type: "resync", reason: "conversation-rewritten" });
    expect((await iterator.next()).done).toBe(true);
    expect(applyChatEvent(f.projection(), marker).outcome).toBe("resync");
    const queued = [entry({ id: "held", delivery: "queue", paused: true })];
    const snapshot: ConversationSnapshot = { conversation: { id: "one", title: "one", createdAt: 1, updatedAt: 1, status: "idle" },
      generation: "g", cursor: replay.latestCursor(), configuration: { mode: "fresh" }, items: server.items(), queued };
    f.context.write(f.composer.acceptSnapshot(snapshot, f.projection().acceptedDrafts)); f.reload();
    expect(f.projection().removedIds ?? []).toEqual([]);
    const retried = f.composer.submit();
    f.composer.edit("Newer private draft"); await f.composer.attach([image("newer.png")]);
    retryResponse.resolve(); await retried;
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]![1]).toBe(f.prompts[0]![1]);
    expect(f.prompts[1]![6]).toEqual(f.prompts[0]![6]);
    expect(providerPrompts).toBe(1);
    expect(receipts.size()).toBe(1);
    expect(f.projection().items).toHaveLength(225);
    expect(f.projection().items.some(item => item.id === "message:message-1")).toBe(false);
    expect(f.projection().acceptedDrafts).toEqual([]);
    expect(f.projection().configuration).toEqual({ mode: "fresh" });
    expect(f.projection().queued).toEqual(queued);
    expect(f.texts.get("one")).toBe("Newer private draft");
    expect(f.composer.pendingAttachments().map(item => item.name)).toEqual(["newer.png"]);
    expect(f.released).toEqual([f.created[0]!]);
    expect(acknowledged).toBe(1); expect(consumed).toBe(1); expect(unpaused).toBe(0);
    // Once the logical retry settles, a genuinely new draft gets a new
    // request and current insertion authority, not the old receipt's fence.
    await f.composer.submit();
    expect(providerPrompts).toBe(2);
    expect(f.prompts).toHaveLength(3);
    expect(f.prompts[2]![1]).not.toBe(f.prompts[0]![1]);
    expect(f.projection().items).toContainEqual(expect.objectContaining({ id: "message:message-2", text: "Newer private draft" }));
    expect(f.projection().items.some(item => item.id === "message:message-1")).toBe(false);
    expect(acknowledged).toBe(2); expect(unpaused).toBe(0);
    expect(f.released).toEqual(f.created);
  } finally { retryResponse.resolve(); subscription.cancel(); f.composer.dispose(); }
});

for (const replacement of ["none", "present", "generation", "switch-and-return", "repeated-loss", "new-draft"] as const) test(`idempotent direct retry retains its first attempt's authority: ${replacement}`, async () => {
  const f = fixture(); f.steering.set("one", false);
  const receipts = new IdempotencyReceipts({ maxEntries: 8, maxBytes: 64 * 1024, ttlMs: 60_000 });
  let providerPrompts = 0, acknowledged = 0;
  f.presentation.accepted = () => { acknowledged++; };
  f.transport.prompt = async (...args) => {
    f.prompts.push(args);
    const receipt = await receipts.run(`${args[0]}:prompt:${args[1]}`, async () => acceptance({ messageId: `message-${++providerPrompts}` }));
    if (f.prompts.length === 1 || replacement === "repeated-loss" && f.prompts.length === 2) throw new ChatTransportError("Response lost", 502);
    return receipt;
  };
  f.composer.edit("Original"); await f.composer.submit();
  expect(f.texts.get("one")).toBe("Original");
  if (replacement === "switch-and-return") {
    f.select("two"); f.reload(); f.composer.edit("Other draft"); f.select("one"); f.reload();
  } else if (replacement === "generation") f.setProjection({ generation: "new-generation" });
  else if (replacement !== "none") f.reload();
  if (replacement === "present") f.setProjection({ items: [{ id: "message:message-1", type: "user_message", createdAt: 1, text: "Authoritative native prompt" }] });
  if (replacement === "repeated-loss") { await f.composer.submit(); f.reload(); }
  if (replacement === "new-draft") f.composer.edit("Different request");
  const sent = f.composer.submit(); f.composer.edit("Newer"); await sent;
  expect(acknowledged).toBe(1);
  expect(providerPrompts).toBe(replacement === "new-draft" ? 2 : 1);
  expect(f.texts.get("one")).toBe("Newer");
  expect(f.projection().acceptedDrafts).toEqual([]);
  if (replacement === "new-draft") {
    expect(f.prompts.at(-1)![1]).not.toBe(f.prompts[0]![1]);
    expect(f.projection().items).toContainEqual(expect.objectContaining({ id: "message:message-2", text: "Different request" }));
  } else {
    expect(f.prompts.every(args => args[1] === f.prompts[0]![1])).toBe(true);
    if (replacement === "none" || replacement === "present") expect(f.projection().items).toEqual([expect.objectContaining({ id: "message:message-1",
      text: replacement === "present" ? "Authoritative native prompt" : "Original", requestId: f.prompts[0]![1] })]);
    else expect(f.projection().items).toEqual([]);
  }
  if (replacement === "switch-and-return") expect(f.texts.get("two")).toBe("Other draft");
});

test("an oversized prepared recovery cannot let a delayed direct acknowledgement resurrect its excluded prompt", async () => {
  const response = deferred<ReturnType<typeof acceptance>>();
  const f = fixture();
  f.transport.prompt = async (...args) => { f.prompts.push(args); return response.promise; };
  let receipts = 0, consumed = 0, releasedQueue = 0;
  f.presentation.accepted = () => { receipts++; };
  f.context.consumeConfiguration = () => { consumed++; };
  f.transport.sendNow = async () => { releasedQueue++; return { messageId: "unrelated", delivery: "steer" }; };
  const replay = new ConversationReplay("g", "one", 1024 * 1024);
  const server = new ConversationProjection(replay);
  const subscription = replay.handoff(() => null).subscription;
  const iterator = subscription[Symbol.asyncIterator]();
  const ordinary = new ConversationReplay("g", "one", 1024 * 1024);
  const incremental = ordinary.handoff(() => null).subscription;
  try {
    f.composer.edit("Original");
    await f.composer.attach([image("original.png")]);
    const sent = f.composer.submit();
    // The provider published the accepted prompt before its HTTP receipt
    // returned. A missed external revert then excludes that same message.
    server.upsert({ id: "message:message-1", type: "user_message", createdAt: 1, text: "Original" });
    const native = (await iterator.next()).value!;
    const applied = applyChatEvent(f.projection(), native, replay.latestCursor());
    f.context.write(applied.projection);
    f.composer.observe(native, applied.outcome === "applied");
    const workers = Array.from({ length: 225 }, (_, n) => ({ id: `worker:${n}`, type: "background_task" as const, createdAt: 2 + n,
      taskId: `worker:${n}`, description: `Worker ${n}`, status: "completed" as const, summary: "x".repeat(4096) }));
    // The old incremental queue accommodates this actual publication. The
    // prepared producer's bounded policy instead withholds the whole batch.
    ordinary.publish({ type: "item.remove", itemId: "message:message-1" });
    for (const item of workers) ordinary.publish({ type: "item.upsert", item });
    expect(ordinary.subscriberCount()).toBe(1);
    server.recover([{ kind: "remove", itemId: "message:message-1" }, ...workers.map(item => ({ kind: "upsert" as const, item }))]);
    const marker = (await iterator.next()).value!;
    expect(marker).toMatchObject({ type: "resync", reason: "conversation-rewritten" });
    const invalidated = applyChatEvent(f.projection(), marker, replay.latestCursor());
    expect(invalidated.outcome).toBe("resync");
    f.context.write(invalidated.projection);
    expect((await iterator.next()).done).toBe(true);
    expect(f.projection().removedIds ?? []).toEqual([]);
    const queued = [entry({ id: "unrelated", delivery: "queue", text: "Do not release", paused: true })];
    const snapshot: ConversationSnapshot = { conversation: { id: "one", title: "one", createdAt: 1, updatedAt: 1, status: "idle" },
      generation: "g", cursor: replay.latestCursor(), configuration: { mode: "fresh" }, items: server.items(), queued };
    f.context.write(f.composer.acceptSnapshot(snapshot, f.projection().acceptedDrafts));
    f.reload();
    expect(f.projection().items).toHaveLength(225);
    expect(f.projection().removedIds ?? []).toEqual([]);
    f.composer.edit("Newer private draft");
    await f.composer.attach([image("newer.png")]);
    response.resolve(acceptance({ configuration: { mode: "obsolete" } }));
    await sent;
    expect(f.projection().items.some(item => item.id === "message:message-1")).toBe(false);
    expect(f.projection().items).toHaveLength(225);
    expect(f.projection().acceptedDrafts).toEqual([]);
    expect(f.projection().configuration).toEqual({ mode: "fresh" });
    expect(f.projection().queued).toEqual(queued);
    expect(f.texts.get("one")).toBe("Newer private draft");
    expect(f.composer.pendingAttachments().map(item => item.name)).toEqual(["newer.png"]);
    expect(f.released).toEqual([f.created[0]!]);
    expect(receipts).toBe(1);
    expect(consumed).toBe(1);
    expect(releasedQueue).toBe(0);
    expect(f.prompts).toHaveLength(1);
    expect(f.composer.submitting).toBe(false);
  } finally { subscription.cancel(); incremental.cancel(); f.composer.dispose(); }
});

for (const replacement of ["none", "absent", "present", "generation", "switch-and-return"] as const) test(`direct acknowledgement retains acceptance but inserts only with current presentation authority: ${replacement}`, async () => {
  const response = deferred<ReturnType<typeof acceptance>>();
  const f = fixture();
  f.transport.prompt = async (...args) => { f.prompts.push(args); return response.promise; };
  let receipts = 0;
  f.presentation.accepted = () => { receipts++; };
  f.composer.edit("Original");
  await f.composer.attach([image()]);
  const sent = f.composer.submit();
  f.composer.edit("Newer");
  if (replacement === "switch-and-return") {
    f.select("two"); f.reload(); f.composer.edit("Other conversation draft");
    f.select("one");
  }
  if (replacement !== "none") {
    const snapshot: ConversationSnapshot = { conversation: { id: "one", title: "one", createdAt: 1, updatedAt: 1, status: "idle" },
      generation: replacement === "generation" ? "new-generation" : "g", cursor: "fresh", configuration: {},
      items: replacement === "present" ? [{ id: "message:message-1", type: "user_message", createdAt: 1, text: "Authoritative native prompt" }] : [] };
    f.context.write(f.composer.acceptSnapshot(snapshot, f.projection().acceptedDrafts));
    // Also exercise a changed generation independently of the epoch fence.
    if (replacement !== "generation") f.reload();
  }
  response.resolve(acceptance());
  await sent;
  expect(receipts).toBe(1);
  expect(f.prompts).toHaveLength(1);
  expect(f.texts.get("one")).toBe("Newer");
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.released).toEqual(f.created);
  if (replacement === "none" || replacement === "present") {
    expect(f.projection().items).toHaveLength(1);
    expect(f.projection().items[0]).toMatchObject({ id: "message:message-1", text: replacement === "present" ? "Authoritative native prompt" : "Original",
      requestId: f.prompts[0]![1], attachments: f.prompts[0]![6] });
  } else expect(f.projection().items).toEqual([]);
  if (replacement === "switch-and-return") expect(f.texts.get("two")).toBe("Other conversation draft");
});

for (const delivery of ["queue", "steer"] as const) test(`a pre-replacement pending ${delivery} receipt cannot recreate an absent queue entry`, async () => {
  const response = deferred<ReturnType<typeof acceptance>>();
  const f = fixture({ prompt: () => response.promise });
  let receipts = 0;
  f.presentation.accepted = () => { receipts++; };
  f.composer.edit("Original");
  const sent = f.composer.submit();
  const queued = [entry({ id: "unrelated", delivery: "queue", paused: true })];
  f.setProjection({ queued }); f.reload(); f.composer.edit("Newer");
  response.resolve(acceptance({ pending: true, delivery }));
  await sent;
  expect(receipts).toBe(1);
  expect(f.projection().queued).toEqual(queued);
  expect(f.projection().items).toEqual([]);
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.texts.get("one")).toBe("Newer");
});

test("refusal restores capture before newer edits and reuses original request and uploaded refs", async () => {
  const response = deferred<ReturnType<typeof acceptance>>(); const f = fixture();
  f.transport.prompt = async (...args) => { f.prompts.push(args); return response.promise; };
  f.composer.edit("Original"); await f.composer.attach([image()]); const sent = f.composer.submit();
  f.composer.edit("Newer"); response.reject(new ChatTransportError("Refused", 400)); await sent;
  expect(f.texts.get("one")).toBe("Original\nNewer"); expect(f.released).toEqual([]);
  expect(f.composer.pendingAttachments()).toHaveLength(1);
  f.composer.edit("Original"); f.transport.prompt = async (...args) => { f.prompts.push(args); return acceptance(); };
  await f.composer.submit(); expect(f.prompts[1]![1]).toBe(f.prompts[0]![1]); expect(f.released).toEqual(f.created);
});

test("unknown primary retains uncertain input, never restores it as a sendable draft or replays", async () => {
  const f = fixture({ prompt: async () => { throw new ChatTransportError("Unknown", 502); } });
  f.composer.edit("Original"); await f.composer.submit();
  expect(f.texts.get("one")).toBe(""); expect(f.projection().acceptedDrafts[0]?.unconfirmed).toBe(true);
  expect(f.composer.feedback("one").toLowerCase()).toContain("do not repeat");
  expect(f.composer.acceptedDrafts("one")[0]?.text).toBe("Original");
});

test("upload drain includes appended intake but leaves newly typed words for the next draft", async () => {
  const first = deferred<{ id: string; mimeType: string; sizeBytes: number }>(); let uploads = 0;
  const f = fixture({ uploadAttachment: async () => ++uploads === 1 ? first.promise : { id: "second", mimeType: "image/png", sizeBytes: 5 } });
  f.composer.edit("Original"); const intake = f.composer.attach([image("first.png")]); const sent = f.composer.submit();
  f.composer.edit("Newer"); const appended = f.composer.attach([image("second.png")]);
  first.resolve({ id: "first", mimeType: "image/png", sizeBytes: 5 }); await Promise.all([intake, sent, appended]);
  expect(f.prompts[0]![6]?.map(a => a.id)).toEqual(["first", "second"]); expect(f.texts.get("one")).toBe("Newer");
});

test("refusal during drain prevents partial send and preserves successfully uploaded references", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>();
  const f = fixture({ uploadAttachment: () => upload.promise }); f.composer.edit("Original");
  const attached = f.composer.attach([image()]); const sent = f.composer.submit(); f.composer.edit("Newer");
  f.composer.noteAttachmentRefusal("one"); upload.resolve({ id: "first", mimeType: "image/png", sizeBytes: 5 }); await Promise.all([attached, sent]);
  expect(f.prompts).toHaveLength(0); expect(f.texts.get("one")).toBe("Original\nNewer"); expect(f.composer.pendingAttachments()).toHaveLength(1);
});

test("switch during upload restores only the originating draft without sending", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>(); const f = fixture({ uploadAttachment: () => upload.promise });
  f.composer.edit("Original"); const attached = f.composer.attach([image()]); const sent = f.composer.submit();
  f.texts.set("one", "Newer"); f.select("two"); f.composer.edit("Other"); upload.resolve({ id: "first", mimeType: "image/png", sizeBytes: 5 }); await Promise.all([attached, sent]);
  expect(f.prompts).toHaveLength(0); expect(f.texts.get("one")).toBe("Original\nNewer"); expect(f.texts.get("two")).toBe("Other");
  expect(f.composer.pendingAttachments("one")).toHaveLength(1);
});

test("inflight attachment reserve prevents restored draft overflowing the eight-image limit", async () => {
  const response = deferred<ReturnType<typeof acceptance>>(); const f = fixture({ prompt: () => response.promise });
  await f.composer.attach(Array.from({ length: 8 }, () => image())); f.composer.edit("Original"); const sent = f.composer.submit();
  await f.composer.attach([image("ninth.png")]); response.reject(new ChatTransportError("Refused", 400)); await sent;
  expect(f.composer.pendingAttachments()).toHaveLength(8); expect(f.errors.some(([message]) => message?.includes("at most 8"))).toBe(true);
});

test("an invalid image whose name starts with capacity wording does not stop later intake", async () => {
  const uploaded: Blob[] = [], valid = image("valid.png");
  const f = fixture({ uploadAttachment: async (_id, file) => { uploaded.push(file); return { id: "valid", mimeType: "image/png", sizeBytes: 5 }; } });
  await f.composer.attach([new File(["text"], "A message.txt", { type: "text/plain" }), valid]);
  expect(uploaded).toEqual([valid]);
  expect(f.composer.pendingAttachments().map(attachment => attachment.name)).toEqual(["valid.png"]);
  expect(f.errors).toEqual([["A message.txt is not a supported image (PNG, JPEG, GIF, WebP).", "one"]]);
});

test("capacity stops intake once, keeps eight uploaded images and refuses a partial send during drain", async () => {
  const f = fixture(); f.composer.edit("Original");
  const intake = f.composer.attach(Array.from({ length: 10 }, (_, index) => image(`${index}.png`)));
  const sent = f.composer.submit(); f.composer.edit("Newer"); await Promise.all([intake, sent]);
  expect(f.composer.pendingAttachments().map(attachment => attachment.name)).toEqual(["0.png", "1.png", "2.png", "3.png", "4.png", "5.png", "6.png", "7.png"]);
  expect(f.errors.filter(([message]) => message?.includes("at most 8"))).toEqual([["A message can carry at most 8 images.", "one"]]);
  expect(f.prompts).toEqual([]); expect(f.texts.get("one")).toBe("Original\nNewer"); expect(f.released).toEqual([]);
});

test("fresh receipt cannot resurrect a queue entry after the stream or projection reload", async () => {
  for (const reload of [false, true]) {
    const response = deferred<ReturnType<typeof acceptance>>(); const f = fixture({ prompt: () => response.promise }); f.composer.edit("Original"); const sent = f.composer.submit();
    if (reload) f.reload(); else f.setProjection({ queueRevision: 1 });
    response.resolve(acceptance({ pending: true })); await sent;
    expect(f.projection().queued).toEqual([]); expect(f.projection().acceptedDrafts).toEqual([]);
  }
});

test("pending Edit waits for the server's hold, then sets the latest draft aside whole", async () => {
  const begun = deferred<QueueEditResult>(); const f = fixture({ editQueued: () => begun.promise });
  f.setProjection({ queued: [entry({ attachments: [{ id: "stored", name: "old.png", mimeType: "image/png" }] })] });
  f.composer.edit("Draft"); const edited = f.composer.pending("native-original", "edit");
  expect(f.texts.get("one")).toBe("Draft"); f.composer.edit("Newer"); begun.resolve({ messageId: "held", editId: "edit-1", text: "Pending", attachments: [{ id: "stored", name: "old.png", mimeType: "image/png" }] }); await edited;
  expect(f.texts.get("one")).toBe("Pending"); expect(f.kept.get("one")).toBe("Newer"); expect(f.composer.pendingAttachments()[0]?.previewUrl).toBe("/attachment/stored");
  f.composer.removeAttachment(f.composer.pendingAttachments()[0]!); expect(f.released).toEqual([]);
});

test("pending Edit loads available references and unavailable placeholders in their original order without owning stored URLs", async () => {
  const f = fixture(); await f.composer.attach([image("draft.png")]); f.composer.edit("Draft");
  const first = { id: "first", name: "first.png", mimeType: "image/png" };
  const missing: MessageAttachment = { name: "missing.png", mimeType: "image/png" };
  const second = { id: "second", name: "second.png", mimeType: "image/png" };
  f.setProjection({ queued: [entry({ attachments: [first, missing, second] })] }); await f.composer.pending("native-original", "edit");
  expect(f.texts.get("one")).toBe("Pending");
  expect(f.composer.pendingAttachments()).toEqual([{ ...first, previewUrl: "/attachment/first" }, { ...second, previewUrl: "/attachment/second" }]);
  expect(f.composer.unavailableAttachments()).toEqual([missing]); expect(f.released).toEqual([]);
  f.composer.removeAttachment(f.composer.pendingAttachments()[1]!); expect(f.released).toEqual([]);
  f.composer.swapKeptDraft(); expect(f.texts.get("one")).toBe("Pending");
  await f.composer.cancelEdit();
  expect(f.texts.get("one")).toBe("Draft"); expect(f.composer.pendingAttachments().map(item => item.name)).toEqual(["draft.png"]);
  f.composer.dispose(); expect(f.released).toEqual(["blob:preview-0"]);
});

const queueEvent = (queued: QueuedMessage[], kind: "editing" | "edited" | "removed" | "delivered", messageId = "native-original") =>
  ({ type: "conversation.queue" as const, conversationId: "one", generation: "g", sequence: 1, queued, change: { kind, messageId } });

test("a lost answer to a saved steer is settled by the entry it went back to the agent as", async () => {
  const f = fixture({ editQueued: async (_id, messageId, _request, edit) => {
    if (edit.action === "begin") return { messageId, editId: "edit-1", text: "Pending" };
    throw new ChatTransportError("Response lost", 502);
  } });
  f.setProjection({ queued: [entry()] });
  await f.composer.pending("native-original", "edit");
  const frame = (queued: QueuedMessage[], kind: "editing" | "steered") => {
    f.setProjection({ queued });
    f.composer.observe({ type: "conversation.queue", conversationId: "one", generation: "g", sequence: 1, queued, change: { kind, messageId: queued[0]!.id } }, true);
  };
  frame([entry({ delivery: "queue", editId: "edit-1" })], "editing");
  f.composer.edit("Pending please"); await f.composer.submit();
  expect(f.composer.editing()).not.toBeNull();
  frame([entry({ id: "native-second", text: "Pending please" })], "steered");
  expect(f.composer.editing()).toBeNull(); expect(f.texts.get("one")).toBe(""); expect(f.errors.at(-1)![0]).toBeNull();
});

test("only a message that joins the transcript now takes the reader to its end", async () => {
  const held = [entry({ delivery: "queue", paused: true })];
  for (const [status, queued, steering, joins] of [
    ["idle", [], true, 1], ["idle", [], false, 1],
    // Behind a backlog it is held, unless a steer wakes the agent.
    ["idle", held, false, 0], ["idle", held, true, 1],
    ["running", [], true, 0], ["running", [], false, 0],
  ] as const) {
    const f = fixture(); let joined = 0;
    f.presentation.intoTranscript = () => { joined++; };
    f.steering.set("one", steering); f.setProjection({ status, queued: [...queued] });
    f.composer.edit("Text"); await f.composer.submit();
    expect([status, queued.length, steering, joined]).toEqual([status, queued.length, steering, joins]);
  }
});

test("saving puts the edited text back in its place, never sends a prompt, and returns the draft set aside; a refusal keeps both", async () => {
  const steps: QueueEdit[] = []; let refuse = true;
  const f = fixture({ editQueued: async (_id, messageId, _request, edit) => {
    steps.push(edit);
    if (edit.action === "begin") return { messageId, editId: "edit-1", text: "Pending" };
    if (refuse) throw new ChatTransportError("Too long", 413);
    return { messageId };
  } });
  f.composer.edit("My draft");
  f.setProjection({ queued: [entry({ delivery: "queue" }), entry({ id: "later", text: "Later", delivery: "queue" })] });
  await f.composer.pending("native-original", "edit");
  expect(f.composer.editing()).toEqual({ messageId: "native-original", editId: "edit-1" });
  f.setProjection({ queued: f.projection().queued.map(held => held.id === "native-original" ? { ...held, editId: "edit-1" } : held) });
  f.composer.edit("Pending please");
  await f.composer.submit();
  expect(f.texts.get("one")).toBe("Pending please"); expect(f.composer.editing()).not.toBeNull(); expect(f.composer.hasKeptDraft()).toBe(true);
  expect(f.errors.at(-1)![0]).toContain("not saved yet");
  refuse = false; await f.composer.submit();
  expect(steps.at(-1)).toEqual({ action: "save", editId: "edit-1", text: "Pending please" });
  expect(f.projection().queued.map(held => [held.text, held.editId])).toEqual([["Pending please", undefined], ["Later", undefined]]);
  expect(f.prompts).toEqual([]); expect(f.composer.editing()).toBeNull();
  expect(f.texts.get("one")).toBe("My draft"); expect(f.composer.hasKeptDraft()).toBe(false);
});

test("an edited message's images are judged by the model it goes to, not by the composer's", async () => {
  const seeing = { providerId: "p", modelId: "seeing" }, blind = { providerId: "p", modelId: "blind" };
  const stored = { id: "stored", name: "old.png", mimeType: "image/png" };
  for (const [own, composers, saves] of [[seeing, blind, true], [blind, seeing, false]] as const) {
    const steps: QueueEdit[] = [];
    const f = fixture({ editQueued: async (_id, messageId, _request, edit) => {
      steps.push(edit);
      return edit.action === "begin" ? { messageId, editId: "edit-1", text: "Pending", attachments: [stored], model: own } : { messageId };
    } });
    f.context.imageSupport = edit => (edit ? edit.model : composers) === blind ? { supported: false, modelName: "Blind" } : { supported: true };
    f.setProjection({ queued: [entry({ delivery: "queue", attachments: [stored] })] });
    await f.composer.pending("native-original", "edit");
    await f.composer.attach([image("new.png")]);
    expect(f.composer.pendingAttachments()).toHaveLength(saves ? 2 : 1);
    await f.composer.submit();
    expect(steps.some(step => step.action === "save")).toBe(saves);
    expect(f.composer.editing() === null).toBe(saves);
    // The picker does not change this message, so it is not offered as a way out.
    if (!saves) expect(f.errors.map(([text]) => text)).toEqual(expect.arrayContaining([expect.stringContaining("This message goes to Blind, which cannot see images")]));
  }
});

test("what is added while a save is on its way stays as a draft, images too", async () => {
  const saved = deferred<QueueEditResult>(); const steps: QueueEdit[] = [];
  const f = fixture({ editQueued: async (_id, messageId, _request, edit) => { steps.push(edit); return edit.action === "begin" ? { messageId, editId: "edit-1", text: "Pending" } : saved.promise; } });
  f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  await f.composer.pending("native-original", "edit");
  await f.composer.attach([image("with.png")]);
  const save = f.composer.submit();
  await f.composer.attach([image("after.png")]); f.composer.edit("Newer");
  saved.resolve({ messageId: "native-original" }); await save;
  expect(steps.at(-1)).toMatchObject({ action: "save", attachments: [{ name: "with.png" }] });
  expect(f.composer.editing()).toBeNull(); expect(f.texts.get("one")).toBe("Newer");
  expect(f.composer.pendingAttachments().map(held => held.name)).toEqual(["after.png"]);
  expect(f.released).toEqual([f.created[0]!]);
});

test("a save whose only image does not upload leaves the edit open and the kept draft behind it", async () => {
  const upload = deferred<never>();
  const f = fixture({ uploadAttachment: () => upload.promise });
  f.composer.edit("My draft"); f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  await f.composer.pending("native-original", "edit"); f.composer.edit("");
  const attached = f.composer.attach([image()]), save = f.composer.submit();
  upload.reject(new Error("offline")); await attached; await save;
  expect(f.composer.editing()).not.toBeNull();
  expect(f.texts.get("one")).toBe(""); expect(f.kept.get("one")).toBe("My draft");
});

test("a save whose edit ends while its image uploads is kept as a draft, not sent as a message", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>();
  const f = fixture({ uploadAttachment: () => upload.promise });
  f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  await f.composer.pending("native-original", "edit"); f.composer.edit("Changed");
  const attached = f.composer.attach([image()]), save = f.composer.submit();
  f.setProjection({ queued: [] }); f.composer.observe(queueEvent([], "removed"), true);
  expect(f.composer.editing()).toBeNull();
  upload.resolve({ id: "late", mimeType: "image/png", sizeBytes: 5 }); await attached; await save;
  expect(f.prompts).toEqual([]);
  expect(f.texts.get("one")).toBe("Changed"); expect(f.composer.pendingAttachments()).toHaveLength(1);
});

test("an unanswered save is repeated under one request, and the queue settles one that stays unanswered", async () => {
  const requests: string[] = [];
  const f = fixture({ editQueued: async (_id, messageId, request, edit) => {
    if (edit.action === "begin") return { messageId, editId: "edit-1", text: "Pending" };
    requests.push(request); throw new ChatTransportError("Offline");
  } });
  f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  await f.composer.pending("native-original", "edit"); f.composer.edit("Changed"); await f.composer.submit();
  expect(requests).toHaveLength(2); expect(new Set(requests).size).toBe(1); expect(f.texts.get("one")).toBe("Changed");
  const saved = [entry({ delivery: "queue", text: "Changed" })];
  f.setProjection({ queued: saved }); f.composer.observe(queueEvent(saved, "edited"), true);
  expect(f.composer.editing()).toBeNull(); expect(f.texts.get("one")).toBe("");
});

test("Cancel frees the message unchanged and puts the draft back", async () => {
  const steps: QueueEdit[] = [];
  const f = fixture({ editQueued: async (_id, messageId, _request, edit) => { steps.push(edit); return edit.action === "begin" ? { messageId, editId: "edit-1", text: "Pending" } : { messageId }; } });
  f.composer.edit("My draft"); f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  await f.composer.pending("native-original", "edit"); f.composer.edit("Unwanted"); await f.composer.cancelEdit();
  expect(steps.at(-1)).toEqual({ action: "cancel", editId: "edit-1" });
  expect(f.projection().queued[0]).toMatchObject({ text: "Pending", editId: undefined }); expect(f.texts.get("one")).toBe("My draft");
});

test("an image still uploading when its edit is cancelled joins no other draft", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>();
  const f = fixture({ uploadAttachment: () => upload.promise });
  f.composer.edit("My draft"); f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  await f.composer.pending("native-original", "edit");
  const attached = f.composer.attach([image()]);
  await f.composer.cancelEdit();
  upload.resolve({ id: "late", mimeType: "image/png", sizeBytes: 5 }); await attached;
  expect(f.texts.get("one")).toBe("My draft"); expect(f.composer.pendingAttachments()).toEqual([]);
});

test("the kept draft is not switched to while an image uploads into the other", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>();
  const f = fixture({ uploadAttachment: () => upload.promise });
  f.composer.edit("New"); f.kept.set("one", "Kept");
  const attached = f.composer.attach([image()]);
  f.composer.swapKeptDraft();
  expect(f.texts.get("one")).toBe("New"); expect(f.errors.at(-1)![0]).toContain("Wait for the images");
  upload.resolve({ id: "stored", mimeType: "image/png", sizeBytes: 5 }); await attached;
  f.composer.swapKeptDraft();
  expect(f.texts.get("one")).toBe("Kept"); expect(f.composer.pendingAttachments()).toEqual([]);
});

test("a refused save ends an edit taken over before the queue ever showed it", async () => {
  const f = fixture({ editQueued: async (_id, messageId, _request, edit) => {
    if (edit.action === "begin") return { messageId, editId: "edit-1", text: "Pending" };
    throw new ChatTransportError("The edit has ended", 409);
  } });
  f.setProjection({ queued: [entry({ delivery: "queue" })] });
  await f.composer.pending("native-original", "edit"); f.composer.edit("Half done");
  const taken = [entry({ delivery: "queue", editId: "edit-2" })];
  f.setProjection({ queued: taken }); f.composer.observe(queueEvent(taken, "editing"), true);
  expect(f.composer.editing()).not.toBeNull();
  await f.composer.submit();
  f.composer.observe(queueEvent(taken, "editing"), true);
  expect(f.composer.editing()).toBeNull(); expect(f.texts.get("one")).toBe("Half done");
});

test("text that comes back while a queued message is edited joins the kept draft, not the edit", async () => {
  const response = deferred<ReturnType<typeof acceptance>>();
  const f = fixture({ prompt: async () => response.promise });
  f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  f.composer.edit("On its way"); await f.composer.attach([image()]);
  const sent = f.composer.submit();
  await f.composer.pending("native-original", "edit");
  expect(f.texts.get("one")).toBe("Pending");
  response.reject(new ChatTransportError("Refused", 422)); await sent;
  expect(f.texts.get("one")).toBe("Pending"); expect(f.composer.pendingAttachments()).toEqual([]);
  await f.composer.cancelEdit();
  expect(f.texts.get("one")).toBe("On its way"); expect(f.composer.pendingAttachments()).toHaveLength(1);
});

test("a steer the agent refuses while a queued message is edited waits as the kept draft", async () => {
  const f = fixture({ prompt: async () => acceptance({ awaitingConfirmation: true }) });
  f.setProjection({ queued: [entry({ delivery: "queue", editId: "edit-1" })] });
  f.composer.edit("Steer this"); await f.composer.submit();
  const { requestId } = f.projection().acceptedDrafts[0]!;
  await f.composer.pending("native-original", "edit");
  f.composer.observe(refusalEvent(requestId), true);
  expect(f.texts.get("one")).toBe("Pending"); expect(f.kept.get("one")).toBe("Steer this");
});

test("history and the edit of a queued message do not overlap", async () => {
  const undone = deferred<ReversibleHistoryResult>(), begun = deferred<QueueEditResult>();
  const f = fixture({ undo: () => undone.promise, editQueued: () => begun.promise });
  f.setProjection({ queued: [entry({ delivery: "queue" })] });
  const undo = f.composer.history("undo", "one");
  await f.composer.pending("native-original", "edit");
  expect(f.composer.editing()).toBeNull(); expect(f.errors.at(-1)![0]).toContain("Wait for");
  undone.resolve({ outcome: "nothing-to-undo", state: { canUndo: false, canRedo: false, staged: false, revertedMessages: [] } }); await undo;
  const edit = f.composer.pending("native-original", "edit") as Promise<void>;
  await f.composer.history("undo", "one");
  expect(f.errors.at(-1)![0]).toContain("Save or cancel");
  begun.resolve({ messageId: "native-original", editId: "edit-1", text: "Pending" }); await edit;
  expect(f.texts.get("one")).toBe("Pending");
});

test("an edit ended elsewhere keeps the text as a draft; frames older than the edit end nothing", async () => {
  for (const [queued, kind, words] of [[[entry({ delivery: "queue", editId: "edit-2" })], "editing", "somewhere else"], [[], "removed", "no longer in the queue"]] as const) {
    const f = fixture(); f.setProjection({ queued: [entry({ delivery: "queue" })] });
    await f.composer.pending("native-original", "edit"); f.composer.edit("Half done");
    f.composer.observe(queueEvent(f.projection().queued, "edited", "another"), true);
    expect(f.composer.editing()).not.toBeNull();
    const own = [entry({ delivery: "queue", editId: "edit-1" })];
    f.setProjection({ queued: own }); f.composer.observe(queueEvent(own, "editing"), true);
    expect(f.composer.editing()).not.toBeNull();
    f.setProjection({ queued: [...queued] }); f.composer.observe(queueEvent([...queued], kind), true);
    expect(f.composer.editing()).toBeNull(); expect(f.texts.get("one")).toBe("Half done"); expect(f.errors.at(-1)![0]).toContain(words);
  }
});

test("a reload continues the edit with the message's own images", () => {
  const f = fixture(); f.edits.set("one", { messageId: "native-original", editId: "edit-1" }); f.texts.set("one", "Half done");
  const held = entry({ delivery: "queue", editId: "edit-1", attachments: [{ id: "stored", name: "old.png", mimeType: "image/png" }] });
  f.composer.acceptSnapshot({ conversation: { id: "one", title: "One", createdAt: 1, updatedAt: 1, status: "running" }, configuration: {}, generation: "g", cursor: "g:0", items: [], queued: [held] }, []);
  expect(f.composer.editing()).not.toBeNull(); expect(f.texts.get("one")).toBe("Half done");
  expect(f.composer.pendingAttachments().map(item => item.id)).toEqual(["stored"]);
});

test("while editing, neither a second edit, a side question nor a history step runs", async () => {
  const steps: string[] = []; const f = fixture({ editQueued: async (_id, messageId, _request, edit) => { steps.push(`${edit.action} ${messageId}`); return { messageId, editId: "edit-1", text: "Pending" }; }, undo: async () => { throw new Error("unused"); } });
  f.setProjection({ queued: [entry({ delivery: "queue" }), entry({ id: "second", delivery: "queue" })] });
  await f.composer.pending("native-original", "edit");
  expect(f.composer.pending("second", "edit")).toBeUndefined(); expect(f.errors.at(-1)![0]).toContain("Save or cancel");
  f.composer.edit("/btw why?"); await f.composer.submit(); expect(f.errors.at(-1)![0]).toContain("cannot wait in the queue");
  await f.composer.history("undo", "one"); expect(f.errors.at(-1)![0]).toContain("Save or cancel");
  expect(steps).toEqual(["begin native-original"]); expect(f.prompts).toEqual([]);
});

test("a third text is refused before anything leaves the queue", async () => {
  const f = fixture(); f.kept.set("one", "Kept"); f.composer.edit("Another");
  f.setProjection({ queued: [entry()] });
  expect(f.composer.pending("native-original", "edit")).toBeUndefined();
  expect(f.errors.at(-1)![0]).toContain("already kept"); expect(f.texts.get("one")).toBe("Another"); expect(f.composer.editing()).toBeNull();
});

test("explicit terminal evidence before unknown withdrawal prevents recreating uncertain ownership", async () => {
  const removed = deferred<{ removed: boolean }>(); const f = fixture({ removeQueued: () => removed.promise });
  f.setProjection({ queued: [entry()] }); const result = f.composer.pending("native-original", "remove");
  f.composer.observe(terminalEvent(), true); f.setProjection({ queued: [] }); removed.reject(new ChatTransportError("Unknown", 502)); await result;
  expect(f.composer.withdrawalRetries("one")).toBeUndefined(); expect(f.composer.feedback("one")).toBe("");
});

test("withdrawal uncertainty permits cancellation-only retry against the original native ID", async () => {
  const ids: string[] = []; const f = fixture({ editQueued: async (_id, messageId) => { ids.push(messageId); throw new ChatTransportError("Unknown", 502); }, removeQueued: async (_id, messageId) => { ids.push(messageId); return { removed: true }; } });
  f.setProjection({ queued: [entry()] }); f.composer.edit("Private"); await f.composer.pending("native-original", "edit");
  expect(f.composer.pending("native-original", "edit")).toBeUndefined(); expect(f.texts.get("one")).toBe("Private");
  await f.composer.pending("native-original", "remove"); expect(ids).toEqual(["native-original", "native-original"]); expect(f.projection().queued).toEqual([]);
});

test("discard confirmation is single-use, rechecks token and never invokes native removal", async () => {
  let discarded = 0, removed = 0; const f = fixture({ discardUnconfirmedSteer: async () => { discarded++; return { discarded: true, outcomeUnconfirmed: true }; }, removeQueued: async () => { removed++; return { removed: true }; } });
  f.setProjection({ queued: [entry({ unconfirmed: true, admissionUncertaintyId: "token" })] }); f.composer.edit("Private");
  const stale = f.composer.pending("native-original", "discard"); expect(stale && "confirm" in stale).toBe(true);
  f.setProjection({ queued: [entry({ unconfirmed: true, admissionUncertaintyId: "new-token" })] });
  if (stale && "confirm" in stale) await stale.confirm(); expect(discarded).toBe(0);
  const question = f.composer.pending("native-original", "discard");
  if (question && "confirm" in question) { await question.confirm(); await question.confirm(); }
  expect(discarded).toBe(1); expect(removed).toBe(0); expect(f.texts.get("one")).toBe("Private"); expect(f.composer.feedback("one")).toContain("did not cancel or resend");
});

test("confirmation after selection changes cannot mutate the old pending entry", async () => {
  let discarded = 0; const f = fixture({ discardUnconfirmedSteer: async () => { discarded++; return { discarded: true, outcomeUnconfirmed: true }; } });
  f.setProjection({ queued: [entry({ unconfirmed: true, admissionUncertaintyId: "token" })] });
  const question = f.composer.pending("native-original", "discard"); f.select("two");
  if (question && "confirm" in question) await question.confirm(); expect(discarded).toBe(0);
});

test("conversion preserves draft and leaves queue state to committed evidence", async () => {
  let converted = ""; const f = fixture({ changeDelivery: async (_id, messageId, _request, delivery) => { converted = `${messageId}:${delivery}`; return { messageId: "new-handle", delivery }; } });
  f.setProjection({ queued: [entry({ delivery: "queue" })] }); f.composer.edit("Private"); await f.composer.pending("native-original", "steer");
  expect(converted).toBe("native-original:steer"); expect(f.texts.get("one")).toBe("Private"); expect(f.projection().queued[0]?.id).toBe("native-original");
});

for (const action of ["steer", "send-now"] as const) {
  for (const status of [undefined, 502]) {
    test(`${action} keeps initiating steering uncertainty after switching to a nonsteering conversation (${status ?? "no status"})`, async () => {
      const response = deferred<Awaited<ReturnType<ComposerTransport["sendNow"]>>>();
      const mutations: unknown[][] = [], reads: string[] = [];
      const f = fixture({
        changeDelivery: async (...args) => { mutations.push(args); return response.promise; },
        sendNow: async (...args) => { mutations.push(args); return response.promise; },
      });
      f.steering.set("two", false);
      f.refresh(async id => { reads.push(id); return true; });
      f.setProjection({ queued: [entry({ delivery: "queue" })] }); f.composer.edit("Original draft");
      const result = f.composer.pending("native-original", action);
      f.select("two"); f.setProjection({ queued: [] }); f.composer.edit("Other draft");
      const other = f.projection();
      response.reject(new ChatTransportError("Response lost", status)); await result;
      expect(reads).toEqual(["one"]);
      expect(f.composer.feedback("one")).toContain(action === "steer" ? "Queue → Steer" : "Send now");
      expect(f.composer.feedback("one")).toContain("Status checked; acceptance still unconfirmed");
      expect(f.composer.feedback("one")).toContain("Do not repeat");
      expect(f.composer.feedback("two")).toBe("");
      expect(f.texts.get("one")).toBe("Original draft"); expect(f.texts.get("two")).toBe("Other draft");
      expect(f.projection()).toBe(other); expect(f.prompts).toEqual([]);
      expect(mutations).toEqual([["one", "native-original", expect.any(String), ...(action === "steer" ? ["steer"] : [])]]);
      expect(f.composer.pendingActions("one")).toBeUndefined();
    });

    test(`${action} does not manufacture steering uncertainty after leaving a nonsteering conversation (${status ?? "no status"})`, async () => {
      const response = deferred<Awaited<ReturnType<ComposerTransport["sendNow"]>>>();
      let mutations = 0; const reads: string[] = [];
      const f = fixture({
        changeDelivery: async () => { mutations++; return response.promise; },
        sendNow: async () => { mutations++; return response.promise; },
      });
      f.steering.set("one", false); f.refresh(async id => { reads.push(id); return true; });
      f.setProjection({ queued: [entry({ delivery: "queue" })] }); f.composer.edit("Original draft");
      const result = f.composer.pending("native-original", action);
      f.select("two"); f.composer.edit("Other draft");
      response.reject(new ChatTransportError("Refused", status)); await result;
      expect(reads).toEqual([]); expect(mutations).toBe(1);
      expect(f.composer.feedback("one")).toBe(""); expect(f.composer.feedback("two")).toBe("");
      expect(f.texts.get("one")).toBe("Original draft"); expect(f.texts.get("two")).toBe("Other draft");
    });
  }
}

test("paused Send now captures steering eligibility before presentation can switch conversations", async () => {
  const response = deferred<Awaited<ReturnType<ComposerTransport["sendNow"]>>>();
  const f = fixture({ sendNow: () => response.promise }); const reads: string[] = [];
  f.steering.set("two", false); f.refresh(async id => { reads.push(id); return false; });
  f.setProjection({ queued: [entry({ paused: true })] }); f.composer.edit("Original draft");
  f.presentation.changed = change => { if (change === "pending") f.select("two"); };
  const result = f.composer.pending("native-original", "send-now");
  response.reject(new ChatTransportError("Response lost")); await result;
  expect(reads).toEqual(["one"]);
  expect(f.composer.feedback("one")).toContain("Status check unavailable; acceptance unconfirmed");
  expect(f.composer.feedback("two")).toBe(""); expect(f.texts.get("one")).toBe("Original draft");
});

test("side question failure preserves newer text and never enters ordinary admission", async () => {
  const answer = deferred<{ text: string }>(); const f = fixture({ generate: () => answer.promise });
  f.composer.edit("/btw Why?"); const asking = f.composer.submit(); f.composer.edit("Newer"); answer.reject(new Error("Unavailable")); await asking;
  expect(f.texts.get("one")).toBe("Newer"); expect(f.composer.sideAnswer("one")?.failed).toBe(true); expect(f.prompts).toHaveLength(0);
});

for (const [operation, label, instruction, preserved] of [
  ["undo", "Undo", "Submit /undo again", "command and attachments"],
  ["redo", "Redo", "Submit /redo again", "command and attachments"],
  ["revert", "Revert", "Choose Revert message again", "composer and attachments"],
  ["restore", "Restore", "Choose Restore message again", "composer and attachments"],
] as const) {
  test(`${operation} completed refresh failure keeps input and retries only the read`, async () => {
    const f = fixture();
    const mutations: unknown[][] = [], reads: string[] = [];
    f.transport[operation] = async (...args: unknown[]) => {
      mutations.push(args);
      return { outcome: "changed", state: { canUndo: true, canRedo: true, staged: true, revertedMessages: [] }, restoredDraft: { text: "Restored" } };
    };
    await f.composer.attach([image()]);
    const attachments = [...f.composer.pendingAttachments("one")];
    const draft = operation === "undo" || operation === "redo" ? `/${operation}` : "Original draft";
    f.composer.edit(draft);
    const messageId = operation === "revert" || operation === "restore" ? "target" : undefined;
    const run = () => messageId ? f.composer.history(operation, "one", messageId) : f.composer.submit();
    f.refresh(async id => { reads.push(id); return false; });
    await run();
    const message = `${label} completed, but the conversation could not be refreshed. ${instruction} to reconnect; the ${preserved} were kept.`;
    expect(f.errors.at(-1)).toEqual([message, "one"]);
    expect(f.notes.at(-1)).toBe(message);
    expect(f.texts.get("one")).toBe(draft);
    expect(f.composer.pendingAttachments("one")).toEqual(attachments);
    expect(f.released).toEqual([]);
    expect(f.composer.needsHistoryRefresh("one")).toBe(true);
    await run();
    expect(mutations).toEqual([["one", ...(messageId ? [messageId] : []), expect.any(String)]]);
    expect(reads).toEqual(["one", "one"]);
    expect(f.texts.get("one")).toBe(draft);
    expect(f.composer.pendingAttachments("one")).toEqual(attachments);
    f.refresh(async id => { reads.push(id); return true; });
    await run();
    expect(mutations).toHaveLength(1);
    expect(reads).toEqual(["one", "one", "one"]);
    expect(f.texts.get("one")).toBe("Restored");
    expect(f.released).toEqual(f.created);
  });

  test(`${operation} refuses a new mutation when the required history refresh fails`, async () => {
    const f = fixture();
    // A different completed operation establishes the reconnect requirement.
    const seed = operation === "undo" ? "redo" : "undo";
    f.transport[seed] = async () => ({ outcome: "changed", state: { canUndo: true, canRedo: true, staged: true, revertedMessages: [] } });
    f.refresh(async () => false);
    await f.composer.history(seed, "one");
    let mutations = 0;
    f.transport[operation] = async () => { mutations++; throw new Error("Must not mutate before refresh"); };
    await f.composer.attach([image()]);
    const attachments = [...f.composer.pendingAttachments("one")];
    const draft = operation === "undo" || operation === "redo" ? `/${operation}` : "Original draft";
    f.composer.edit(draft);
    if (operation === "undo" || operation === "redo") await f.composer.submit();
    else await f.composer.history(operation, "one", "target");
    const message = `The conversation could not be refreshed. ${instruction} to retry; the ${preserved} were kept.`;
    expect(f.errors.at(-1)).toEqual([message, "one"]);
    expect(f.notes.at(-1)).toBe(message);
    expect(mutations).toBe(0);
    expect(f.texts.get("one")).toBe(draft);
    expect(f.composer.pendingAttachments("one")).toEqual(attachments);
    expect(f.released).toEqual([]);
    expect(f.prompts).toEqual([]);
  });
}

test("history result survives failed refresh; retry refreshes without another mutation and replaces newer draft", async () => {
  let mutations = 0; const result: ReversibleHistoryResult = { outcome: "changed", state: { canUndo: false, canRedo: true, staged: true, revertedMessages: [] }, restoredDraft: { text: "Restored", attachments: [{ id: "stored", name: "restored.png", mimeType: "image/png" }] } };
  const f = fixture({ undo: async () => { mutations++; return result; } }); await f.composer.attach([image()]); f.composer.edit("/undo");
  f.refresh(async () => false); await f.composer.submit(); expect(f.texts.get("one")).toBe("/undo"); expect(f.released).toEqual([]);
  f.composer.edit("Newer"); f.refresh(async () => true); await f.composer.history("undo", "one");
  expect(mutations).toBe(1); expect(f.texts.get("one")).toBe("Restored"); expect(f.released).toEqual(f.created); expect(f.composer.pendingAttachments()[0]?.id).toBe("stored");
});

test("history replaces available references and unavailable placeholders while releasing only replaced owned previews", async () => {
  const f = fixture();
  f.setProjection({ queued: [entry({ attachments: [{ id: "old", name: "old.png", mimeType: "image/png" }, { name: "old-missing.png", mimeType: "image/png" }] })] });
  await f.composer.pending("native-original", "edit"); await f.composer.attach([image("draft.png")]);
  f.edits.clear(); // The edit ended elsewhere; its content stayed as a draft.
  const first = { id: "first", name: "first.png", mimeType: "image/png" };
  const missing: MessageAttachment = { name: "missing.png", mimeType: "image/png" };
  const second = { id: "second", name: "second.png", mimeType: "image/png" };
  f.transport.undo = async () => ({ outcome: "changed", state: { canUndo: false, canRedo: true, staged: true, revertedMessages: [] }, restoredDraft: { text: "Restored", attachments: [first, missing, second] } });
  await f.composer.history("undo", "one");
  expect(f.texts.get("one")).toBe("Restored");
  expect(f.composer.pendingAttachments()).toEqual([{ ...first, previewUrl: "/attachment/first" }, { ...second, previewUrl: "/attachment/second" }]);
  expect(f.composer.unavailableAttachments()).toEqual([missing]); expect(f.released).toEqual(["blob:preview-0"]);
  f.composer.dispose(); expect(f.released).toEqual(["blob:preview-0"]);
});

test("history invalidates late uploads and preserves another conversation's draft", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>(), history = deferred<ReversibleHistoryResult>();
  const f = fixture({ uploadAttachment: () => upload.promise, undo: () => history.promise }); const attaching = f.composer.attach([image()]);
  f.composer.edit("/undo"); const undoing = f.composer.submit(); f.select("two"); f.composer.edit("Other");
  history.resolve({ outcome: "changed", state: { canUndo: false, canRedo: true, staged: true, revertedMessages: [] }, restoredDraft: { text: "Restored" } }); await undoing;
  upload.resolve({ id: "late", mimeType: "image/png", sizeBytes: 5 }); await attaching;
  expect(f.texts.get("one")).toBe("Restored"); expect(f.texts.get("two")).toBe("Other"); expect(f.created).toEqual([]);
});

test("dispose releases inflight previews exactly once without cancelling or replaying input", async () => {
  const response = deferred<ReturnType<typeof acceptance>>(); const f = fixture({ prompt: () => response.promise }); await f.composer.attach([image()]);
  f.composer.edit("Original"); const sent = f.composer.submit(); f.composer.dispose(); response.resolve(acceptance()); await sent;
  expect(f.released).toEqual(f.created); expect(f.released).toHaveLength(1);
});

test("accepted primary remains accepted when automatic backgrounding failed", async () => {
  const f = fixture({ prompt: async () => acceptance({ automaticBackground: "failed", delivery: "steer", pending: true }) }); f.composer.edit("Original"); await f.composer.submit();
  expect(f.texts.get("one")).toBe(""); expect(f.projection().queued).toHaveLength(1); expect(f.composer.feedback("one")).toContain("steer was not repeated");
});

test("cancel lock refuses submission without leaking explicit queue intent", async () => {
  const f = fixture(); f.composer.edit("Original"); f.cancel(true); await f.composer.submit({ delivery: "queue" });
  expect(f.texts.get("one")).toBe("Original"); f.cancel(false); await f.composer.submit(); expect(f.prompts[0]![7]).toBe("steer");
});

test("configuration is captured after drain, newer streamed configuration wins, and original stage is consumed by identity", async () => {
  const response = deferred<ReturnType<typeof acceptance>>(); const f = fixture({ prompt: async (...args) => { f.prompts.push(args); return response.promise; } });
  const firstStage = { mode: "first" }, newerStage = { mode: "newer" };
  let stage = firstStage;
  f.context.configuration = () => ({ value: stage, stage });
  const consumed: string[] = [];
  f.context.consumeConfiguration = (id, captured) => { if (captured === stage) consumed.push(id); };
  f.composer.edit("Original"); const sent = f.composer.submit({ delivery: "queue" });
  stage = newerStage; f.setProjection({ configurationRevision: 1, configuration: { mode: "streamed" } });
  response.resolve(acceptance({ configuration: firstStage })); await sent;
  expect(f.prompts[0]![4]).toBe("first"); expect(f.projection().configuration?.mode).toBe("streamed"); expect(consumed).toEqual([]);
});

test("uncertain attachment-bearing replacement retains original refs but releases only its preview", async () => {
  const response = deferred<ReturnType<typeof acceptance>>(); const f = fixture({ prompt: () => response.promise });
  f.setProjection({ reversibleHistory: { canUndo: false, canRedo: true, staged: true, revertedMessages: [] } });
  await f.composer.attach([image()]); f.composer.edit("Original"); const sent = f.composer.submit(); f.composer.edit("Newer");
  await f.composer.attach([image("newer.png")]); response.reject(new ChatTransportError("Unknown", undefined, "operation_outcome_unknown")); await sent;
  expect(f.texts.get("one")).toBe("Newer"); expect(f.released).toEqual([f.created[0]!]);
  expect(f.composer.acceptedDrafts("one")[0]?.attachments?.[0]?.id).toBe("upload-1");
  expect(f.composer.pendingAttachments()[0]?.name).toBe("newer.png");
});

test("terminal fence rejects stale recovery rows but an incomplete snapshot is not settlement evidence", async () => {
  const removed = deferred<{ removed: boolean }>(); const read = deferred<boolean>(); const f = fixture({ removeQueued: () => removed.promise });
  f.setProjection({ queued: [entry({ delivery: "queue" })] });
  let pending: Parameters<ComposerConversation["refresh"]>[1];
  f.refresh(async (_id, action) => { pending = action; return read.promise; });
  const result = f.composer.pending("native-original", "remove"); removed.reject(new ChatTransportError("Conflict", 409));
  await Promise.resolve(); await Promise.resolve();
  expect(pending).toBeDefined(); f.composer.observe(terminalEvent(), true);
  const snapshot = { conversation: { id: "one" }, queued: [entry()] } as ConversationSnapshot;
  expect(f.composer.checkedSnapshot("one", snapshot, pending).queued).toEqual([]);
  expect(() => f.composer.checkedSnapshot("one", { conversation: { id: "one" } } as ConversationSnapshot, pending)).toThrow("did not include");
  read.resolve(true); await result;
});

test("side answer completion remains page-local to its originating conversation", async () => {
  const answer = deferred<{ text: string }>(); const f = fixture({ generate: () => answer.promise });
  f.composer.edit("/btw Why?"); const asking = f.composer.submit(); f.select("two"); f.composer.edit("Other draft");
  answer.resolve({ text: "Because" }); await asking;
  expect(f.composer.sideAnswer("one")?.text).toBe("Because"); expect(f.composer.sideAnswer("two")).toBeUndefined(); expect(f.texts.get("two")).toBe("Other draft");
});

test("history no-op keeps command and attachments, redo replacement owns new resources", async () => {
  const f = fixture(); await f.composer.attach([image()]); f.composer.edit("/undo"); await f.composer.submit();
  expect(f.texts.get("one")).toBe("/undo"); expect(f.composer.pendingAttachments()).toHaveLength(1); expect(f.released).toEqual([]);
  f.transport.redo = async () => ({ outcome: "changed", state: { canUndo: true, canRedo: false, staged: false, revertedMessages: [] }, restoredDraft: { text: "Restored", attachments: [{ name: "unavailable.png", mimeType: "image/png" }] } });
  f.composer.edit("/redo"); await f.composer.submit();
  expect(f.texts.get("one")).toBe("Restored"); expect(f.composer.unavailableAttachments()).toHaveLength(1); expect(f.released).toEqual(f.created);
});

test("dispose invalidates uploading intake without manufacturing previews or sending", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>(); const f = fixture({ uploadAttachment: () => upload.promise });
  const attaching = f.composer.attach([image()]); f.composer.edit("Original"); const sent = f.composer.submit();
  f.composer.dispose(); upload.resolve({ id: "late", mimeType: "image/png", sizeBytes: 5 }); await Promise.all([attaching, sent]);
  expect(f.created).toEqual([]); expect(f.prompts).toEqual([]);
});

// add-antigravity-chat D9: an agent declaring `immediate-steering` (and not
// `steering`) gets the same busy deliveries; only the outcome handling of a
// lost response differs, because an immediate steer is one only while the
// turn runs.
function immediateFixture(overrides: Partial<ComposerTransport> = {}) {
  const f = fixture(overrides);
  f.context.declares = capability => capability !== "steering";
  return f;
}

test("immediate steering: busy ordinary text steers, Alt+Enter and attachments queue", async () => {
  const f = immediateFixture();
  expect(steersWhileBusy(f.context.declares)).toBe(true);
  f.composer.edit("Steer this"); await f.composer.submit();
  f.composer.edit("Hold this"); await f.composer.submit({ delivery: "queue" });
  f.composer.edit("With an image"); await f.composer.attach([image()]); await f.composer.submit();
  expect(f.prompts.map(args => [args[2], args[7]])).toEqual([["Steer this", "steer"], ["Hold this", "queue"], ["With an image", "queue"]]);
});

test("immediate steering: an accepted steer settles its draft into one timeline row, not a dock entry", async () => {
  const f = immediateFixture({ prompt: async (...args) => acceptance({ messageId: "steered", delivery: "steer", pending: false }) });
  let consumed = 0; f.context.consumeConfiguration = () => { consumed++; };
  f.composer.edit("Steer once"); await f.composer.submit();
  expect(f.projection().queued).toEqual([]);
  expect(f.projection().items).toEqual([expect.objectContaining({ id: "message:steered", type: "user_message", text: "Steer once" })]);
  expect(consumed).toBe(0);
});

test("immediate steering: a refused steer restores its text", async () => {
  const f = immediateFixture({ prompt: async () => { throw new ChatTransportError("agy refused it", 409); } });
  f.composer.edit("Refused steer"); await f.composer.submit();
  expect(f.texts.get("one")).toBe("Refused steer");
  expect(f.projection().items).toEqual([]);
  expect(f.projection().acceptedDrafts).toEqual([]);
});

test("immediate steering: a lost response is unconfirmed while running and restored while idle", async () => {
  const running = immediateFixture({ prompt: async () => { throw new ChatTransportError("Unknown", 502); } });
  running.composer.edit("Maybe delivered"); await running.composer.submit();
  expect(running.texts.get("one")).toBe("");
  expect(running.projection().acceptedDrafts[0]).toEqual(expect.objectContaining({ text: "Maybe delivered", unconfirmed: true }));
  const idle = immediateFixture({ prompt: async () => { throw new ChatTransportError("Unavailable", 502); } });
  idle.setProjection({ status: "idle" });
  idle.composer.edit("Not a steer"); await idle.composer.submit();
  expect(idle.texts.get("one")).toBe("Not a steer");
  expect(idle.projection().acceptedDrafts).toEqual([]);
});

const refusalEvent = (requestId: string, sequence = 1, conversationId = "one") => ({ type: "item.upsert" as const, conversationId, generation: "g", sequence, item: steerRefusedNotice(requestId, "agy did not take it", sequence) });

test("immediate steering: a refusal that arrives before the steer's receipt still restores the draft", async () => {
  const receipt = deferred<ReturnType<typeof acceptance>>();
  const f = immediateFixture({ prompt: async (...args) => { f.prompts.push(args); return receipt.promise; } });
  f.composer.edit("Refused early"); const sent = f.composer.submit();
  const refusal = refusalEvent(f.prompts[0]![1]);
  const refused = applyChatEvent(f.projection(), refusal);
  f.context.write(refused.projection); f.composer.observe(refusal, refused.outcome === "applied");
  receipt.resolve(acceptance({ messageId: "sent", delivery: "steer", pending: false, awaitingConfirmation: true }));
  await sent;
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.composer.acceptedDrafts("one")).toEqual([]);
  expect(f.texts.get("one")).toBe("Refused early");
  expect(f.errors.at(-1)).toEqual(["agy did not take it. Draft restored.", "one"]);
});

test("immediate steering: a refusal that came while another conversation was open restores the draft when it reopens", async () => {
  const f = immediateFixture({ prompt: async (...args) => { f.prompts.push(args); return acceptance({ messageId: "sent", delivery: "steer", pending: false, awaitingConfirmation: true }); } });
  f.composer.edit("Refused elsewhere"); await f.composer.submit();
  const requestId = f.prompts[0]![1];
  f.select("two");
  // Back to the first conversation: its history now holds the refusal.
  const snapshot: ConversationSnapshot = { conversation: { id: "one", title: "one", createdAt: 1, updatedAt: 1, status: "running" },
    generation: "g", cursor: "", configuration: {}, items: [steerRefusedNotice(requestId, "agy did not take it", 3)], queued: [] };
  f.select("one");
  f.context.write(f.composer.acceptSnapshot(snapshot, f.composer.acceptedDrafts("one")));
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.composer.acceptedDrafts("one")).toEqual([]);
  expect(f.texts.get("one")).toBe("Refused elsewhere");
  expect(f.errors.at(-1)).toEqual(["agy did not take it. Draft restored.", "one"]);
});

const confirmingRow = (requestId: string, sequence = 1) => ({ type: "item.upsert" as const, conversationId: "one", generation: "g", sequence, item: { id: "message:native-steer", type: "user_message" as const, createdAt: 1, text: "Confirmed", requestId } });

for (const order of ["after the receipt", "before the receipt"] as const) test(`immediate steering: a steer's row settles it for good, arriving ${order}, even when a reopen's newest page lacks the row`, async () => {
  const receipt = deferred<ReturnType<typeof acceptance>>();
  const f = immediateFixture({ prompt: async (...args) => { f.prompts.push(args); return receipt.promise; } });
  f.composer.edit("Confirmed"); const sent = f.composer.submit();
  const observeRow = () => {
    const row = confirmingRow(f.prompts[0]![1]);
    const applied = applyChatEvent(f.projection(), row);
    f.context.write(applied.projection); f.composer.observe(row, applied.outcome === "applied");
  };
  if (order === "before the receipt") observeRow();
  receipt.resolve(acceptance({ messageId: "provisional", delivery: "steer", pending: false, awaitingConfirmation: true }));
  await sent;
  if (order === "after the receipt") observeRow();
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.composer.acceptedDrafts("one")).toEqual([]);
  // Reopened, with the confirming row only on an older page: nothing awaits confirmation.
  const snapshot: ConversationSnapshot = { conversation: { id: "one", title: "one", createdAt: 1, updatedAt: 1, status: "running" },
    generation: "g", cursor: "", configuration: {}, items: [{ id: "message:later", type: "assistant_message", createdAt: 5, markdown: "Later reply" }], queued: [] };
  f.context.write(f.composer.acceptSnapshot(snapshot, f.composer.acceptedDrafts("one")));
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.texts.get("one")).toBe("");
});

test("immediate steering: a steer awaiting confirmation is kept unconfirmed, settles on its row, and returns on a refusal", async () => {
  const f = immediateFixture({ prompt: async (...args) => { f.prompts.push(args); return acceptance({ messageId: `sent-${args[1]}`, delivery: "steer", pending: false, awaitingConfirmation: true }); } });
  f.composer.edit("Confirmed later"); await f.composer.submit();
  f.composer.edit("Refused later"); await f.composer.submit();
  expect(f.texts.get("one")).toBe("");
  expect(f.projection().acceptedDrafts.map(draft => [draft.text, draft.unconfirmed, draft.awaiting])).toEqual([["Confirmed later", true, true], ["Refused later", true, true]]);
  const [first, second] = f.prompts.map(args => args[1]);
  // The agent's row for the first settles its draft.
  const row = { type: "item.upsert" as const, conversationId: "one", generation: "g", sequence: 1, item: { id: "message:native-1", type: "user_message" as const, createdAt: 1, text: "Confirmed later", requestId: first } };
  const applied = applyChatEvent(f.projection(), row);
  f.context.write(applied.projection); f.composer.observe(row, applied.outcome === "applied");
  expect(f.projection().acceptedDrafts.map(draft => draft.text)).toEqual(["Refused later"]);
  // A refusal naming the second returns it to the composer with the reason.
  const refusal = { type: "item.upsert" as const, conversationId: "one", generation: "g", sequence: 2, item: { id: `notice:steer-refused:${second}`, type: "notice" as const, createdAt: 2, level: "warning" as const, code: "steer-refused", message: "agy did not take it" } };
  const refused = applyChatEvent(f.projection(), refusal);
  f.context.write(refused.projection); f.composer.observe(refusal, refused.outcome === "applied");
  expect(f.projection().acceptedDrafts).toEqual([]);
  expect(f.texts.get("one")).toBe("Refused later");
  expect(f.errors.at(-1)).toEqual(["agy did not take it. Draft restored.", "one"]);
});

const B = QUOTE_BOUNDARY;
const QUOTE_A = "In `docs/page.html` line 8 (`p#lede`):\n> Plans for every team.";
const QUOTE_B = "In `docs/page.html`, 2 elements:\n\nElement `h2`, line 7:\n> Choose\n\nElement `ul`, lines 9–12:\n> One";

test("quotes: the prompt is the typed text, then each quote in the order added; the draft and its quotes clear", async () => {
  const f = fixture(); f.steering.set("one", false);
  f.composer.edit("Please fix these:");
  f.composer.attachQuotes("one", [QUOTE_A]); f.composer.attachQuotes("one", [`${QUOTE_B}\n\n`]);
  expect(f.composer.pendingQuotes()).toEqual([QUOTE_A, QUOTE_B]);
  await f.composer.submit();
  expect(f.prompts[0]![2]).toBe(`Please fix these:\n\n${B}\n${QUOTE_A}\n\n${B}\n${QUOTE_B}`);
  expect(f.texts.get("one")).toBe(""); expect(f.composer.pendingQuotes()).toEqual([]);
});

test("quotes: a message with only quotes is sent; removing one leaves the others", async () => {
  const f = fixture(); f.steering.set("one", false);
  f.composer.attachQuotes("one", [QUOTE_A, QUOTE_B, "In `a.md`:\n> c"]);
  f.composer.removeQuote(1);
  await f.composer.submit();
  expect(f.prompts[0]![2]).toBe(`${B}\n${QUOTE_A}\n\n${B}\nIn \`a.md\`:\n> c`);
});

test("quotes: a refused send returns the typed text and the quotes as attachments, ahead of newer ones", async () => {
  const response = deferred<ReturnType<typeof acceptance>>();
  const f = fixture(); f.steering.set("one", false);
  f.transport.prompt = async (...args) => { f.prompts.push(args); return response.promise; };
  f.composer.edit("Typed"); f.composer.attachQuotes("one", [QUOTE_A]);
  const sent = f.composer.submit();
  f.composer.attachQuotes("one", [QUOTE_B]);
  response.reject(new ChatTransportError("Refused", 400)); await sent;
  expect(f.texts.get("one")).toBe("Typed");
  expect(f.composer.pendingQuotes()).toEqual([QUOTE_A, QUOTE_B]);
});

test("quotes: a prompt over the byte limit is not sent and nothing is cleared", async () => {
  const f = fixture(); f.steering.set("one", false);
  const big = `In \`a.md\`:\n> ${"x".repeat(40 * 1024)}`;
  f.composer.edit("Typed"); f.composer.attachQuotes("one", [big, big]);
  await f.composer.submit();
  expect(f.prompts).toHaveLength(0);
  expect(f.texts.get("one")).toBe("Typed"); expect(f.composer.pendingQuotes()).toHaveLength(2);
  expect(f.errors.at(-1)).toEqual(["This message is too large to send: 81 KiB with its quotes, and the limit is 64 KiB. Remove a quote or shorten the text, then send again.", "one"]);
});

test("quotes: a kept draft has its own quotes, and trades them with the draft being written", () => {
  const f = fixture();
  f.kept.set("one", `Kept\n\n${B}\n${QUOTE_A}`);
  f.composer.edit("New"); f.composer.attachQuotes("one", [QUOTE_B]);
  f.composer.swapKeptDraft();
  expect(f.texts.get("one")).toBe("Kept"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
  f.composer.swapKeptDraft();
  expect(f.texts.get("one")).toBe("New"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_B]);
});

test("quotes: history restoring a quoted message puts its quotes back as attachments", async () => {
  const f = fixture();
  f.transport.undo = async () => ({ outcome: "changed", state: { canUndo: false, canRedo: true, staged: true, revertedMessages: [] }, restoredDraft: { text: `Fix:\n\n${B}\n${QUOTE_A}` } });
  f.composer.attachQuotes("one", [QUOTE_B]);
  f.composer.edit("/undo"); await f.composer.submit();
  expect(f.texts.get("one")).toBe("Fix:"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
});

test("quotes: a send stopped by a failed upload returns its quotes and tells the attachment view after they are back", async () => {
  const upload = deferred<{ id: string; mimeType: string; sizeBytes: number }>();
  const f = fixture({ uploadAttachment: () => upload.promise }); f.steering.set("one", false);
  const redraws: Array<readonly string[]> = [];
  f.presentation.changed = (change, id) => {
    if (change === "attachments" || change === "submit" || ((change === "edit" || change === "history" || change === "restored") && id === "one")) redraws.push(f.composer.pendingQuotes());
  };
  f.composer.edit("Typed"); f.composer.attachQuotes("one", [QUOTE_A]);
  const attached = f.composer.attach([image()]); const sent = f.composer.submit();
  expect(f.composer.pendingQuotes()).toEqual([]);
  upload.reject(new Error("Upload failed")); await Promise.all([attached, sent]);
  expect(f.prompts).toHaveLength(0);
  expect(f.texts.get("one")).toBe("Typed"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
  // The strip was cleared on submit; its last redraw shows the quote again.
  expect(redraws.at(-1)).toEqual([QUOTE_A]);
});

test("quotes: /btw with a quote staged is refused, keeping the question and the quote", async () => {
  const f = fixture();
  f.composer.attachQuotes("one", [QUOTE_A]); f.composer.edit("/btw Why?");
  await f.composer.submit();
  expect(f.composer.sideAnswer("one")).toBeUndefined(); expect(f.prompts).toHaveLength(0);
  expect(f.texts.get("one")).toBe("/btw Why?"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
  expect(f.errors.at(-1)?.[0]).toContain("/btw uses existing conversation context only");
});

test("quotes: a slash command with a quote staged is refused, keeping the command and the quote", async () => {
  const f = fixture(); f.steering.set("one", false);
  f.context.commands = () => [{ name: "reload", description: "Reload", argumentHint: "", kind: "command" }];
  f.composer.attachQuotes("one", [QUOTE_A]); f.composer.edit("/reload");
  await f.composer.submit();
  expect(f.prompts).toHaveLength(0);
  expect(f.texts.get("one")).toBe("/reload"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
  expect(f.errors.at(-1)).toEqual(["/reload is a command and cannot carry quotes. Nothing was sent. Remove the quotes to run it, or send them in a message without the command.", "one"]);
});

test("quotes: a path that starts with a slash is prose and is sent with its quotes", async () => {
  const f = fixture(); f.steering.set("one", false);
  f.context.commands = () => [{ name: "reload", description: "Reload", argumentHint: "", kind: "command" }];
  f.composer.attachQuotes("one", [QUOTE_A]); f.composer.edit("/docs/page.html is wrong");
  await f.composer.submit();
  expect(f.prompts[0]![2]).toBe(`/docs/page.html is wrong\n\n${B}\n${QUOTE_A}`);
});

test("quotes: a slash command with a quote staged waits for the command list before deciding", async () => {
  const f = fixture(); f.steering.set("one", false);
  let available = false;
  f.context.commandsAvailable = () => available;
  f.context.commands = () => available ? [{ name: "reload", description: "Reload", argumentHint: "", kind: "command" }] : [];
  f.context.reloadCommands = async () => { available = true; return true; };
  f.composer.attachQuotes("one", [QUOTE_A]); f.composer.edit("/reload");
  await f.composer.submit();
  expect(f.prompts).toHaveLength(0); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
  expect(f.errors.at(-1)?.[0]).toContain("/reload is a command and cannot carry quotes");
});

test("quotes: a draft edited while the command list loads is not sent, and the newer draft is kept", async () => {
  const f = fixture(); f.steering.set("one", false);
  let available = false;
  const reload = deferred<boolean>();
  f.context.commandsAvailable = () => available;
  f.context.reloadCommands = async () => { const loaded = await reload.promise; available = true; return loaded; };
  f.composer.attachQuotes("one", [QUOTE_A, QUOTE_B]); f.composer.edit("/docs is wrong");
  const sent = f.composer.submit();
  f.composer.edit("/docs is wrong, and also this"); f.composer.removeQuote(1);
  reload.resolve(true); await sent;
  expect(f.prompts).toHaveLength(0);
  expect(f.texts.get("one")).toBe("/docs is wrong, and also this"); expect(f.composer.pendingQuotes()).toEqual([QUOTE_A]);
  expect(f.notes.at(-1)).toContain("changed while");
});

test("quotes: a draft left unchanged while the command list loads is sent", async () => {
  const f = fixture(); f.steering.set("one", false);
  let available = false;
  f.context.commandsAvailable = () => available;
  f.context.reloadCommands = async () => { available = true; return true; };
  f.composer.attachQuotes("one", [QUOTE_A]); f.composer.edit("/docs is wrong");
  await f.composer.submit();
  expect(f.prompts[0]![2]).toBe(`/docs is wrong\n\n${B}\n${QUOTE_A}`);
});

// The views disable Send and the configuration trigger while a submission is
// busy and re-enable them when told of a change: every refusal after the
// command list loads must tell them once busy is cleared.
for (const [name, text, quotes] of [
  ["a command refusal", "/reload", [QUOTE_A]],
  ["a byte-limit refusal", "/docs is wrong", [`In \`a.md\`:\n> ${"x".repeat(40 * 1024)}`, `In \`a.md\`:\n> ${"x".repeat(40 * 1024)}`]],
] as const) {
  test(`quotes: ${name} after the command list loads leaves the controls enabled`, async () => {
    const f = fixture(); f.steering.set("one", false);
    let available = false;
    f.context.commandsAvailable = () => available;
    f.context.commands = () => available ? [{ name: "reload", description: "Reload", argumentHint: "", kind: "command" }] : [];
    f.context.reloadCommands = async () => { available = true; return true; };
    const busyAtChange: boolean[] = [];
    f.presentation.changed = () => { busyAtChange.push(f.composer.submitting); };
    f.composer.attachQuotes("one", [...quotes]); f.composer.edit(text);
    busyAtChange.length = 0;
    await f.composer.submit();
    expect(f.prompts).toHaveLength(0); expect(f.errors.at(-1)?.[0]).toBeTruthy();
    expect(f.composer.submitting).toBe(false);
    // The views last heard of the composer while it was idle.
    expect(busyAtChange).toContain(true);
    expect(busyAtChange.at(-1)).toBe(false);
  });
}
