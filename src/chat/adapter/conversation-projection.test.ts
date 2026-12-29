import { describe, expect, test } from "bun:test";

import { ConversationProjection, LruProjectionStore, StreamProvenance } from "./conversation-projection";
import { createClaudeEventMemory, normalizeClaudeMessage, normalizeTranscriptEntries } from "../claude/normalization";
import type { TranscriptEntry } from "../claude/transcript";
import { normalizeProviderEvent } from "../opencode/v1/normalization";
import { OPENCODE_COMPLETION_ALIAS, OPENCODE_TEXT_START_FALLBACK } from "../opencode/normalization-types";
import { createOpenCodeV2Memory, createOpenCodeV2Normalizer, normalizeStoredMessage, prepareStoredMessage, storedExecutionLiveness } from "../opencode/v2/normalization";
import type { NormalizedProviderUpdate } from "../provider";
import { ConversationReplay, decodeReplayCursor } from "../replay";
import { CHAT_REPEAT_CONTINUES, CHAT_STATUS_REPEAT, CHAT_TEXT_SEAL, CHAT_TURN, CHAT_TURN_CONTINUES, executionEvidence, executionLive, isReplyLive, isTextSealed, isVisualTurnLive, provisionalTurn, type ChatStatusLiveness, type ChatTextSeal, type ChatTurnIdentity } from "../turn-liveness";
import type { AssistantMessageItem, BackgroundTaskItem, ChatEvent, ConversationItem, ToolItem } from "../types";
import { compactWorkerEvidence } from "../worker-dismissal-evidence";
import { WORKER_DISMISSAL_ALIAS_LIMIT } from "../worker-dismissal-identity";

const TEXT_ENDED_FACT = { [CHAT_TEXT_SEAL]: "ended" as const };

test("merging a tool row clears costEstimated when a native cost replaces an estimate (#591)", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const base: ToolItem = { id: "tool:sub", type: "tool", createdAt: 1, name: "subagent", status: "running", childConversationId: "child" };
  projection.apply({ kind: "upsert", item: { ...base, usage: { input: 100, costUsd: 0.0036, costEstimated: true } } });
  // A sparse tool part update without cost keeps the estimate provenance.
  projection.apply({ kind: "upsert", item: { ...base, status: "completed", output: "Done" } });
  expect((projection.get("tool:sub") as ToolItem).usage).toEqual({ input: 100, costUsd: 0.0036, costEstimated: true });
  // Restating costUsd with a native cost clears the stale estimate label.
  projection.apply({ kind: "upsert", item: { ...base, status: "completed", usage: { input: 100, costUsd: 0.004 } } });
  expect((projection.get("tool:sub") as ToolItem).usage).toEqual({ input: 100, costUsd: 0.004 });
  expect((projection.get("tool:sub") as ToolItem).usage?.costEstimated).toBeUndefined();
});

test("weak native text-start evidence preserves only the established timestamp, not stale message/model/usage fields", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  projection.seed([{ id: "part:reply:text:0", type: "assistant_message", createdAt: 10, markdown: "Before", model: { providerId: "fixture", modelId: "old" }, usage: { input: 100 } }]);
  const incoming = { id: "part:reply:text:0", type: "assistant_message" as const, createdAt: 25, markdown: "After", model: { providerId: "fixture", modelId: "new" }, usage: { output: 20 }, [OPENCODE_TEXT_START_FALLBACK]: true };
  const event = projection.apply({ kind: "upsert", item: incoming });
  expect(event).toMatchObject({ type: "item.upsert", item: { createdAt: 10, markdown: "After", model: incoming.model, usage: { input: 100, output: 20 } } });
  const authoritative: typeof incoming = { ...incoming, createdAt: 12, [OPENCODE_TEXT_START_FALLBACK]: false };
  projection.apply({ kind: "upsert", item: authoritative });
  expect(projection.get(incoming.id)).toMatchObject({ createdAt: 12, markdown: "After", model: incoming.model }); // Real part-start correction is not suppressed.
});

test.each(["completed", "failed", "interrupted"] as const)("ordered Claude %s seals independent retained history without mutating earlier rows or adding frames", terminal => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const entries: TranscriptEntry[] = ["first", "second"].map((id, index) => ({
    kind: "assistant", uuid: id, timestamp: index + 1, parentUuid: null, isSidechain: false, parentToolUseId: null,
    message: { id: `api-${id}`, content: [{ type: "text", text: `![${id}](${id}.png)` }] },
  }));
  const history = () => normalizeTranscriptEntries(entries).items;
  projection.seed(history());
  const originals = projection.items();
  const turn = (item: ConversationItem) => (item as ConversationItem & ChatTurnIdentity)[CHAT_TURN];
  const originalToken = turn(originals[0]!)!;
  expect(originalToken.completed).toBe(false);
  expect(turn(originals[1]!)).toBe(originalToken);
  const earlierFrame = projection.upsert(originals[0]!)!;
  const earlierFrameJson = JSON.stringify(earlierFrame);
  const memory = createClaudeEventMemory();
  let frame = 0;
  const emit = (record: Record<string, unknown>) => {
    const normalized = normalizeClaudeMessage({ uuid: `frame-${++frame}`, timestamp: frame, ...record }, memory, "live");
    expect(normalized.outcome).not.toBe("unparseable");
    return normalized.updates.flatMap(update => {
      // This is the provider's interruption attribution after native result normalization.
      const applied = terminal === "interrupted" && normalized.eventType === "result" && update.kind === "status"
        ? { ...update, status: "interrupted" as const } : update;
      const event = projection.apply(applied);
      return event ? [event] : [];
    });
  };
  emit({ type: "stream_event", event: { type: "message_start", message: { id: "api-live" } } });
  emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  const prefix = emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "![Live](live.png)" } } });
  const prefixJson = JSON.stringify(prefix);
  emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  emit({ type: "user", message: { content: "Steer, not a new execution" } });
  projection.statusUpdate("failed", "Retryable step", true, { [CHAT_TURN_CONTINUES]: true });
  projection.statusUpdate("retrying");
  projection.statusUpdate("completed", undefined, false); // Synthetic status is not a native boundary.
  expect(turn(projection.get(originals[0]!.id)!)?.completed).toBe(false);
  const before = decodeReplayCursor(projection.replay.latestCursor())!;
  const ended = emit({ type: "result", subtype: "success", is_error: terminal === "failed" });
  expect(ended).toHaveLength(1);
  expect(ended[0]).toMatchObject({ type: "conversation.status", status: terminal, sequence: before.sequence + 1 });
  expect(decodeReplayCursor(projection.replay.latestCursor())!.sequence).toBe(before.sequence + 1);
  const sealed = originals.map(item => projection.get(item.id)!);
  expect(JSON.stringify(sealed)).toBe(JSON.stringify(originals));
  for (let index = 0; index < originals.length; index++) {
    expect(sealed[index]).not.toBe(originals[index]);
    expect(turn(sealed[index]!)?.completed).toBe(true);
    expect(turn(sealed[index]!)).not.toBe(originalToken);
    expect(turn(originals[index]!)?.completed).toBe(false);
  }
  expect(turn(sealed[0]!)).toBe(turn(sealed[1]!));
  expect(Object.isFrozen(turn(sealed[0]!))).toBe(true);
  expect(earlierFrame.type).toBe("item.upsert");
  if (earlierFrame.type !== "item.upsert") throw new Error("expected retained history upsert");
  expect(turn(earlierFrame.item)).toBe(originalToken);
  expect(turn(earlierFrame.item)?.completed).toBe(false);
  expect(JSON.stringify(earlierFrame)).toBe(earlierFrameJson);
  expect(JSON.stringify(prefix)).toBe(prefixJson);
  projection.statusUpdate("running");
  const closedCursor = projection.replay.latestCursor();
  projection.seed(history());
  expect(turn(projection.get(originals[0]!.id)!)?.completed).toBe(true);
  expect(projection.replay.latestCursor()).toBe(closedCursor);
  expect(projection.recover(history().map(item => ({ kind: "upsert" as const, item })))).toBe(true);
  expect(projection.replay.latestCursor()).toBe(closedCursor); // Equal public JSON folds symbols only.
  projection.upsert(history()[0]!);
  expect(turn(projection.get(originals[0]!.id)!)?.completed).toBe(true);
  const first = projection.get(originals[0]!.id)!;
  if (first.type !== "assistant_message") throw new Error("expected assistant");
  projection.upsert({ ...first, model: { providerId: "claude", modelId: "live-only-model" } });
  projection.replace(history());
  expect(turn(projection.get(originals[0]!.id)!)?.completed).toBe(true);
  expect((projection.get(originals[0]!.id) as AssistantMessageItem).model).toBeUndefined();
  expect(originalToken.completed).toBe(false);
});

test("equal-JSON Claude recovery retains authoritative completion without an extra public frame", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const entries: TranscriptEntry[] = [{ kind: "assistant", uuid: "answer", timestamp: 1, parentUuid: null, isSidechain: false, parentToolUseId: null,
    message: { id: "api", content: [{ type: "text", text: "![Later](later.png)" }] } }];
  const original = normalizeTranscriptEntries(entries).items[0]!;
  projection.seed([original]);
  const terminal = normalizeTranscriptEntries([...entries, { kind: "system", subtype: "turn_duration", uuid: "end", timestamp: 2,
    parentUuid: null, isSidechain: false, parentToolUseId: null, message: {} }]).items[0]!;
  const cursor = projection.replay.latestCursor();
  expect(JSON.stringify(terminal)).toBe(JSON.stringify(original));
  expect(projection.recover([{ kind: "upsert", item: terminal }])).toBe(true);
  expect(projection.replay.latestCursor()).toBe(cursor);
  expect((projection.get(original.id) as ConversationItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
  expect((original as ConversationItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(false);
});

test("an ordered frame cannot reopen a Claude reply the projection already closed, while a new reply opens despite a sealed producer turn", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const turn = (item: ConversationItem | undefined) => (item as (ConversationItem & ChatTurnIdentity) | undefined)?.[CHAT_TURN];
  const memory = createClaudeEventMemory();
  const frame = (uuid: string, record: Record<string, unknown>) => normalizeClaudeMessage({ uuid, timestamp: 1, ...record }, memory, "live").updates;
  const reply = (uuid: string) => frame(uuid, { type: "assistant", message: { id: `api-${uuid}`, content: [{ type: "text", text: "![Later](later.png)" }] } });
  projection.statusUpdate("running");
  const first = reply("first");
  for (const update of first) projection.apply(update);
  for (const update of frame("end", { type: "result", subtype: "success", is_error: false })) projection.apply(update);
  const closed = turn(projection.get("message:first"))!;
  expect(closed.completed).toBe(true);
  // A late restatement of the same native row, normalized into a new producer turn.
  const late = reply("first");
  expect(turn(late[0]!.kind === "upsert" ? late[0]!.item : undefined)?.completed).toBe(false);
  for (const update of late) projection.apply(update);
  expect(turn(projection.get("message:first"))).toBe(closed);
  // The producer may normalize a whole turn before any of it is applied.
  const second = reply("second");
  frame("second-end", { type: "result", subtype: "success", is_error: false });
  expect(turn(second[0]!.kind === "upsert" ? second[0]!.item : undefined)?.completed).toBe(true);
  for (const update of second) projection.apply(update);
  expect(turn(projection.get("message:second"))?.completed).toBe(false);
  expect(Object.isFrozen(turn(projection.get("message:second")))).toBe(true);
});

// Characterization for generalize-chat-agent-seam D1. Stored OpenCode 2.x
// execution evidence is authoritative: unlike a Claude turn, which a stale row
// cannot reopen (see above), the projection adopts it in either direction.
// Authoritative evidence comes only from stored rows (seed, replace, recovery,
// direct upsert). Ordered provider input never carries it, so apply ignores it.
test("stored execution evidence is adopted in both directions by every stored-row entry point, and ignored on ordered apply", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const native = { id: "api", type: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls", content: [{ type: "text", text: "![Later](later.png)" }] };
  const stored = (running?: boolean) => normalizeStoredMessage(native, true, undefined, prepareStoredMessage(native), running)[0]!;
  const id = stored().id;
  const current = () => executionLive(projection.get(id)!);
  expect(executionLive(stored())).toBeUndefined();
  projection.seed([stored(true)]);
  projection.statusUpdate("running");
  projection.statusUpdate("completed");
  expect(current()).toBe(false);
  const cursor = projection.replay.latestCursor();
  for (const evidence of [true, false, true]) {
    expect(projection.recover([{ kind: "upsert", item: stored(evidence) }])).toBe(true);
    expect(current()).toBe(evidence);
  }
  for (const evidence of [false, true]) {
    projection.seed([stored(evidence)]);
    expect(current()).toBe(evidence);
  }
  // A row without evidence keeps what the projection already holds.
  expect(projection.recover([{ kind: "upsert", item: stored() }])).toBe(true);
  projection.seed([stored()]);
  expect(current()).toBe(true);
  expect(projection.replay.latestCursor()).toBe(cursor); // Equal public JSON: no frame for evidence alone.
  for (const evidence of [false, true]) {
    projection.apply({ kind: "upsert", item: stored(evidence) });
    expect(current()).toBe(true); // Ignored: the projection keeps its stored evidence.
  }
  for (const evidence of [false, true]) {
    projection.upsert(stored(evidence));
    expect(current()).toBe(evidence);
  }
  projection.upsert(stored(false));
  projection.apply({ kind: "upsert", item: stored(true) });
  expect(current()).toBe(false); // Ignored in either direction.
  projection.apply({ kind: "upsert", item: { ...stored(true), id: "fresh" } });
  expect(executionLive(projection.get("fresh")!)).toBeUndefined(); // Even on the row it creates.
  projection.upsert(stored(true));
  projection.apply({ kind: "upsert", item: stored() });
  expect(current()).toBe(true);
  for (const evidence of [false, true]) {
    projection.replace([stored(evidence)]);
    expect(current()).toBe(evidence);
  }
  projection.replace([stored()]);
  expect(current()).toBeUndefined(); // Replacement is not a sparse merge.
});

// The liveness contract (D1): a reply carries one token kind for life. These
// pin its rules at every projection entry point.
test.each(["recover", "seed", "replace", "upsert", "apply"] as const)("%s never reopens a closed provisional turn with an open provisional or unannotated row", entry => {
  const row: AssistantMessageItem = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "![Later](later.png)" };
  for (const [weaker, item] of Object.entries({ "open provisional": { ...row, [CHAT_TURN]: provisionalTurn() } as AssistantMessageItem, unannotated: row })) {
    const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
    projection.seed([{ ...row, [CHAT_TURN]: provisionalTurn() } as AssistantMessageItem]);
    projection.statusUpdate("running");
    projection.statusUpdate("completed");
    if (entry === "recover") projection.recover([{ kind: "upsert", item }]);
    else if (entry === "seed") projection.seed([item]);
    else if (entry === "replace") projection.replace([item]);
    else if (entry === "upsert") projection.upsert(item);
    else projection.apply({ kind: "upsert", item });
    expect([weaker, (projection.get(row.id) as ConversationItem & ChatTurnIdentity)[CHAT_TURN]]).toMatchObject([weaker, { completed: true, authority: "provisional" }]);
    expect([weaker, isReplyLive(projection.get(row.id) as AssistantMessageItem, true)]).toEqual([weaker, false]);
  }
});

// A repeat counts only on completed: on any other status the marker is
// ignored and the status is processed normally (a failed or interrupted one
// ends the turn).
test.each(["running", "sending", "retrying", "compacting", "idle", "failed", "interrupted"] as const)("a %s status marked as a repeat is processed as an ordinary status", status => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  projection.statusUpdate("running");
  projection.statusUpdate("completed");
  const frame = projection.apply({ kind: "status", status, [CHAT_STATUS_REPEAT]: true } as NormalizedProviderUpdate)!;
  expect(frame).toMatchObject({ type: "conversation.status", status });
  expect((frame as typeof frame & ChatStatusLiveness)[CHAT_STATUS_REPEAT]).toBeUndefined();
  expect((frame as typeof frame & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBeUndefined();
  expect(projection.status).toBe(status);
  const summary = projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status });
  expect(isVisualTurnLive(frame as Extract<ChatEvent, { type: "conversation.status" }>)).toBe(isVisualTurnLive(summary));
});

// A sparse merge treats an explicitly undefined reply fact as absent, so it
// keeps the projection's value; only a full replacement takes the row as given.
// The completion seal relies on completedAt, so an explicitly undefined
// completedAt is absent in a sparse merge too (no current path writes one).
test.each(["recover", "seed", "upsert", "apply", "replace"] as const)("%s treats an explicitly undefined completedAt as absent, unless it replaces the row", entry => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const row: AssistantMessageItem = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "[shot]: s.png\n\n![shot]", completedAt: 2 };
  projection.seed([{ ...row, [CHAT_TEXT_SEAL]: "completion" } as AssistantMessageItem]);
  projection.statusUpdate("running");
  const incoming = { ...row, completedAt: undefined, [CHAT_TEXT_SEAL]: "completion" } as AssistantMessageItem;
  if (entry === "recover") projection.recover([{ kind: "upsert", item: incoming }]);
  else if (entry === "seed") projection.seed([incoming]);
  else if (entry === "upsert") projection.upsert(incoming);
  else if (entry === "apply") projection.apply({ kind: "upsert", item: incoming });
  else projection.replace([incoming]);
  const kept = projection.get(row.id) as AssistantMessageItem;
  expect(kept.completedAt).toBe(entry === "replace" ? undefined : 2);
  expect(isTextSealed(kept)).toBe(entry !== "replace");
});

test.each(["recover", "seed", "upsert", "apply", "replace"] as const)("%s treats an explicitly undefined token or text seal as absent, unless it replaces the row", entry => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const row: AssistantMessageItem = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "![Later](later.png)", completedAt: 2 };
  projection.seed([{ ...row, ...executionEvidence(true), ...TEXT_ENDED_FACT } as AssistantMessageItem]);
  projection.statusUpdate("running");
  const incoming = { ...row, [CHAT_TURN]: undefined, [CHAT_TEXT_SEAL]: undefined } as AssistantMessageItem;
  if (entry === "recover") projection.recover([{ kind: "upsert", item: incoming }]);
  else if (entry === "seed") projection.seed([incoming]);
  else if (entry === "upsert") projection.upsert(incoming);
  else if (entry === "apply") projection.apply({ kind: "upsert", item: incoming });
  else projection.replace([incoming]);
  const kept = projection.get(row.id) as AssistantMessageItem & ChatTextSeal;
  expect([executionLive(kept), kept[CHAT_TEXT_SEAL]]).toEqual(entry === "replace" ? [undefined, undefined] : [true, "ended"]);
  expect(isReplyLive(kept, true)).toBe(entry !== "replace"); // Erased evidence would fall back to completedAt.
});

// A status is a repeat or a continuation, never both: a repeat preserves the
// turn's current liveness but never restores it.
test("a repeat carrying a continuation after a genuine end leaves the turn finished", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const reply = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "", ...executionEvidence(true) } as AssistantMessageItem;
  projection.seed([reply]);
  projection.statusUpdate("running");
  projection.statusUpdate("completed");
  const summary = () => projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: projection.status });
  const repeat = projection.apply({ kind: "status", status: "completed", [CHAT_STATUS_REPEAT]: true, [CHAT_TURN_CONTINUES]: true } as NormalizedProviderUpdate)!;
  expect((repeat as typeof repeat & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBeUndefined(); // Ignored on a repeat.
  expect((repeat as typeof repeat & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBeUndefined();
  expect(isVisualTurnLive(repeat as Extract<ChatEvent, { type: "conversation.status" }>)).toBe(false);
  expect(isVisualTurnLive(summary())).toBe(false); // What a reloading client reads.
  expect(executionLive(projection.get(reply.id)!)).toBe(false);
});

test("a failed status whose turn continues seals no reply, and a repeat after it continues the turn", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const provisional = { id: "provisional", type: "assistant_message", createdAt: 1, markdown: "", [CHAT_TURN]: provisionalTurn() } as AssistantMessageItem;
  const authoritative = { id: "authoritative", type: "assistant_message", createdAt: 2, markdown: "", ...executionEvidence(true) } as AssistantMessageItem;
  projection.seed([provisional, authoritative]);
  projection.statusUpdate("running");
  const open = () => [provisional.id, authoritative.id].map(id => executionLive(projection.get(id)!));
  const summary = () => projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: projection.status });
  // A stub agent's normalizer: a retryable failed step.
  const phase = projection.apply({ kind: "status", status: "failed", [CHAT_TURN_CONTINUES]: true } as NormalizedProviderUpdate)!;
  expect((phase as typeof phase & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBe(true);
  expect(isVisualTurnLive(phase as Extract<ChatEvent, { type: "conversation.status" }>)).toBe(true);
  expect(isVisualTurnLive(summary())).toBe(true);
  expect(open()).toEqual([true, true]);
  const repeat = projection.apply(normalizeProviderEvent({ id: "alias", type: "session.idle", data: { sessionID: "c" }, [OPENCODE_COMPLETION_ALIAS]: true }).updates[0]!)!;
  expect((repeat as typeof repeat & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBe(true);
  expect(isVisualTurnLive(summary())).toBe(true);
  expect(open()).toEqual([true, true]);
  const end = projection.statusUpdate("failed");
  expect(isVisualTurnLive(end as Extract<ChatEvent, { type: "conversation.status" }>)).toBe(false);
  expect(isVisualTurnLive(summary())).toBe(false);
  expect(open()).toEqual([false, false]);
});

// "Turn continues" means something only on a failed status that is not a
// repeat; on completed or interrupted it is ignored and the status ends the turn.
test.each(["completed", "interrupted"] as const)("a %s status carrying the turn-continues flag ends the turn as usual", terminal => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const provisional = { id: "provisional", type: "assistant_message", createdAt: 1, markdown: "", [CHAT_TURN]: provisionalTurn() } as AssistantMessageItem;
  const authoritative = { id: "authoritative", type: "assistant_message", createdAt: 2, markdown: "", ...executionEvidence(true) } as AssistantMessageItem;
  projection.seed([provisional, authoritative]);
  projection.statusUpdate("running");
  const frame = projection.apply({ kind: "status", status: terminal, [CHAT_TURN_CONTINUES]: true } as NormalizedProviderUpdate)!;
  expect((frame as typeof frame & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBeUndefined();
  expect(isVisualTurnLive(frame as Extract<ChatEvent, { type: "conversation.status" }>)).toBe(false);
  expect(isVisualTurnLive(projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: terminal }))).toBe(false);
  expect([provisional.id, authoritative.id].map(id => executionLive(projection.get(id)!))).toEqual([false, false]);
});

// Flag precedence on a status carrying both (out of contract; the conformance
// helper reports it as "both"): on failed the invalid repeat flag is dropped
// first, then the continues flag is evaluated; on completed the continues flag
// is ignored and the repeat applies.
test("a failed status carrying both flags keeps its continuation: the repeat flag is dropped first", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const reply = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "", ...executionEvidence(true) } as AssistantMessageItem;
  projection.seed([reply]);
  projection.statusUpdate("running");
  const frame = projection.apply({ kind: "status", status: "failed", [CHAT_STATUS_REPEAT]: true, [CHAT_TURN_CONTINUES]: true } as NormalizedProviderUpdate)!;
  expect((frame as typeof frame & ChatStatusLiveness)[CHAT_STATUS_REPEAT]).toBeUndefined();
  expect((frame as typeof frame & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBe(true);
  expect(isVisualTurnLive(frame as Extract<ChatEvent, { type: "conversation.status" }>)).toBe(true);
  expect(isVisualTurnLive(projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: "failed" }))).toBe(true); // Reload.
  expect(executionLive(projection.get(reply.id)!)).toBe(true);
});

test("a repeated retryable failure ends the turn: the repeat marker counts only on completed", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const reply = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "", ...executionEvidence(true) } as AssistantMessageItem;
  projection.seed([reply]);
  projection.statusUpdate("running");
  const summary = () => projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: projection.status });
  const live = (event: ChatEvent) => isVisualTurnLive(event as Extract<ChatEvent, { type: "conversation.status" }>);
  // A stub agent's normalizer: a retryable failed step, then a restatement of it.
  expect(live(projection.apply({ kind: "status", status: "failed", [CHAT_TURN_CONTINUES]: true } as NormalizedProviderUpdate)!)).toBe(true);
  const repeat = projection.apply({ kind: "status", status: "failed", [CHAT_STATUS_REPEAT]: true } as NormalizedProviderUpdate)!;
  expect((repeat as typeof repeat & ChatStatusLiveness)[CHAT_STATUS_REPEAT]).toBeUndefined();
  expect((repeat as typeof repeat & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBeUndefined();
  expect(live(repeat)).toBe(false);
  expect(isVisualTurnLive(summary())).toBe(false); // What a reloading client reads.
  expect(executionLive(projection.get(reply.id)!)).toBe(false);
});

// Reply facts travel with whole items: a text update to an existing row never
// changes them (base behaviour; facts are read from a text update only when it
// creates the row).
test("a later text update's reply facts are ignored, in either seal form and for either token kind", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const markdown = "[shot]: shot.png\n\n![shot]";
  const text = (id: string, item: object, value = markdown): NormalizedProviderUpdate => ({ kind: "text", itemId: id, identity: id, mode: "cumulative", text: value,
    item: { id, type: "assistant_message", createdAt: 1, markdown: "", ...item } as AssistantMessageItem });
  const row = (id: string) => projection.get(id) as AssistantMessageItem & ChatTextSeal & ChatTurnIdentity;
  projection.statusUpdate("running");
  // One token kind per reply: a live reply offered provisional tokens, a stored one authoritative.
  for (const [id, token] of [["live", { [CHAT_TURN]: provisionalTurn() }], ["stored", executionEvidence(false)]] as const) {
    expect(projection.apply(text(id, {}))).toMatchObject({ type: "item.upsert", item: { markdown } });
    for (const facts of [TEXT_ENDED_FACT, { [CHAT_TEXT_SEAL]: "completion", completedAt: 5 }, token]) {
      expect(projection.apply(text(id, facts))).toBeUndefined(); // Unchanged text: nothing to publish.
      expect(row(id)[CHAT_TEXT_SEAL]).toBeUndefined();
      expect(row(id)[CHAT_TURN]).toBeUndefined();
      expect(row(id).completedAt).toBeUndefined();
    }
    expect(projection.apply(text(id, TEXT_ENDED_FACT, `${markdown} more`))).toMatchObject({ type: "item.text_delta", delta: " more" });
    expect(row(id)[CHAT_TEXT_SEAL]).toBeUndefined();
  }
  // The item that creates a row does carry its facts.
  expect(projection.apply({ kind: "text", itemId: "other", identity: "other", mode: "cumulative", text: markdown, item: { id: "other", type: "assistant_message", createdAt: 2, markdown: "", ...TEXT_ENDED_FACT } as AssistantMessageItem }))
    .toMatchObject({ type: "item.upsert" });
  expect((projection.get("other") as AssistantMessageItem & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
});

// Inherited: a native turn footer (Claude's turn_duration, which emits no
// updates) closes only the producer's token, so snapshot and transcript
// evidence. The live projection holds its own frozen copy, and only an
// ordered terminal status closes it.
test("a turn footer closes the producer's token, while only the ordered terminal status closes the live projection", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const memory = createClaudeEventMemory();
  const frame = (record: Record<string, unknown>) => normalizeClaudeMessage({ uuid: `f-${Math.random()}`, timestamp: 1, ...record }, memory, "live").updates;
  const turn = (item: ConversationItem | undefined) => (item as (ConversationItem & ChatTurnIdentity) | undefined)?.[CHAT_TURN];
  projection.statusUpdate("running");
  const reply = frame({ type: "assistant", message: { id: "api", content: [{ type: "text", text: "![Later](later.png)" }] } });
  const produced = reply.find(update => update.kind === "upsert" && update.item.type === "assistant_message");
  if (produced?.kind !== "upsert") throw new Error("expected the reply");
  for (const update of reply) projection.apply(update);
  expect(frame({ type: "system", subtype: "turn_duration", durationMs: 5 })).toEqual([]); // The footer emits nothing.
  expect(turn(produced.item)?.completed).toBe(true); // Producer, snapshot and transcript evidence.
  expect(turn(projection.get(produced.item.id))?.completed).toBe(false); // The live projection is still open.
  projection.statusUpdate("completed");
  expect(turn(projection.get(produced.item.id))?.completed).toBe(true);
});

test("only the projection freezes authoritative evidence: producers hand it fresh tokens", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const produced = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "", ...executionEvidence(true) } as AssistantMessageItem;
  const token = (item: ConversationItem | undefined) => (item as (ConversationItem & ChatTurnIdentity) | undefined)?.[CHAT_TURN];
  expect(Object.isFrozen(token(produced))).toBe(false);
  projection.seed([produced]);
  expect(Object.isFrozen(token(projection.get("reply")))).toBe(true);
  expect(token(projection.get("reply"))).not.toBe(token(produced));
  expect(token(projection.get("reply"))).toEqual({ completed: false, authority: "authoritative" });
  expect(Object.isFrozen(token(produced))).toBe(false);
});

// Characterization for generalize-chat-agent-seam D1: which ordered status
// sequences keep a turn capture-live, and which seal its retained replies.
test.each([
  { steps: ["running"], frame: true, snapshot: true, reply: true },
  { steps: ["running", "repeat"], frame: true, snapshot: true, reply: true },
  { steps: ["running", "repeat", "repeat"], frame: true, snapshot: true, reply: true },
  { steps: ["repeat"], frame: false, snapshot: false, reply: true }, // Nothing live to continue; a repeat still never seals.
  { steps: ["running", "completed", "repeat"], frame: false, snapshot: false, reply: false },
  { steps: ["running", "repeat", "running", "completed"], frame: false, snapshot: false, reply: false },
  { steps: ["running", "retryable failure"], frame: true, snapshot: true, reply: true },
  { steps: ["running", "retryable failure", "repeat"], frame: true, snapshot: true, reply: true },
  { steps: ["running", "retryable failure", "retrying"], frame: true, snapshot: true, reply: true },
  { steps: ["running", "retryable failure", "failed"], frame: false, snapshot: false, reply: false },
  { steps: ["running", "failed"], frame: false, snapshot: false, reply: false },
  { steps: ["running", "interrupted"], frame: false, snapshot: false, reply: false },
  { steps: ["running", "synthetic completed"], frame: false, snapshot: false, reply: true }, // Not a native boundary.
] as const)("ordered statuses $steps: capture-live frame=$frame snapshot=$snapshot, reply still live=$reply", ({ steps, frame, snapshot, reply }) => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const native = { id: "api", type: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls", content: [{ type: "text", text: "![Later](later.png)" }] };
  const stored = normalizeStoredMessage(native, true, undefined, prepareStoredMessage(native), true)[0]!;
  projection.seed([stored]);
  const normalizeV2 = createOpenCodeV2Normalizer("/workspace"), memory = createOpenCodeV2Memory();
  let last: ChatEvent | undefined, sequence = 0;
  const status = (updates: NormalizedProviderUpdate[]) => projection.apply(updates.find(update => update.kind === "status")!)!;
  for (const step of steps) {
    if (step === "repeat") last = status(normalizeProviderEvent({ id: `repeat-${++sequence}`, type: "session.idle", data: { sessionID: "c" }, [OPENCODE_COMPLETION_ALIAS]: true }).updates);
    else if (step === "retryable failure") last = status(normalizeV2({ id: `step-${++sequence}`, created: sequence, type: "session.step.failed", location: { directory: "/workspace" }, data: { sessionID: "c", assistantMessageID: "api", error: { message: "Rate limited" } } }, memory).updates);
    else if (step === "synthetic completed") last = projection.statusUpdate("completed", undefined, false);
    else last = projection.statusUpdate(step);
  }
  if (last?.type !== "conversation.status") throw new Error("expected a status frame");
  expect(isVisualTurnLive(last)).toBe(frame);
  expect(isVisualTurnLive(projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: projection.status }))).toBe(snapshot);
  expect(executionLive(projection.get(stored.id)!)).toBe(reply);
  expect(executionLive(stored)).toBe(true); // Earlier frames keep their evidence.
});

test.each(["succeeded", "failed", "interrupted"] as const)("ordered native execution %s seals retained membership by replacement, with no extra frames", terminal => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const normalize = createOpenCodeV2Normalizer("/workspace");
  const memory = createOpenCodeV2Memory();
  let frame = 0;
  const emit = (type: string, data: Record<string, unknown> = {}) => normalize({ id: `e-${++frame}`, created: frame, type, location: { directory: "/workspace" }, data: { sessionID: "c", ...data } }, memory).updates
    .flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
  emit("session.execution.started");
  const native = { id: "api", type: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls", content: [{ type: "text", text: "![Later](later.png)" }] };
  const membership = storedExecutionLiveness([native]);
  projection.seed(normalizeStoredMessage(native, true, undefined, prepareStoredMessage(native), membership.get(native.id)));
  const original = projection.items()[0]!;
  const live = (item: object) => executionLive(item);
  const failed = emit("session.step.failed", { assistantMessageID: "api", error: { type: "rate-limit", message: "Retry" } });
  expect(failed.some(event => event.type === "conversation.status" && event.status === "failed")).toBe(true);
  expect(live(projection.get(original.id)!)).toBe(true);
  emit("session.retry.scheduled", { message: "Retrying" });
  expect(live(projection.get(original.id)!)).toBe(true);
  const before = decodeReplayCursor(projection.replay.latestCursor())!;
  const ended = emit(`session.execution.${terminal}`, terminal === "failed" ? { error: { type: "unknown", message: "Retry" } } : {});
  expect(ended).toHaveLength(1); // Failure notice was already delivered at the step.
  expect(ended[0]!.sequence).toBe(before.sequence + 1);
  const sealed = projection.get(original.id)!;
  expect(JSON.stringify(sealed)).toBe(JSON.stringify(original));
  expect(sealed).not.toBe(original);
  expect(live(sealed)).toBe(false);
  expect(live(original)).toBe(true); // Earlier handoff/upsert is frame-immutable.
  emit("session.execution.started");
  expect(live(projection.get(original.id)!)).toBe(false); // No history refresh required.
});

test.each(["completed", "failed", "interrupted"] as const)("source-witnessed V1 aliases preserve current execution membership until genuine %s without mutating earlier frames", terminal => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const old: AssistantMessageItem & ChatTurnIdentity = { id: "part:old", type: "assistant_message", createdAt: 1, markdown: "![Old](old.png)", ...executionEvidence(false) };
  const current: AssistantMessageItem & ChatTurnIdentity = { id: "part:current", type: "assistant_message", createdAt: 2, markdown: "![Current](current.png)", ...executionEvidence(true) };
  projection.seed([old, current]); projection.statusUpdate("running");
  // Seeding freezes the producers' evidence into the projection's own rows.
  const [retainedOld, retainedCurrent] = [projection.get(old.id)!, projection.get(current.id)!];
  expect([executionLive(retainedOld), executionLive(retainedCurrent)]).toEqual([false, true]);
  projection.statusUpdate("failed", "Retryable step", true, { [CHAT_TURN_CONTINUES]: true });
  const update = normalizeProviderEvent({ id: "old-idle-alias", type: "session.idle", data: { sessionID: "c" }, [OPENCODE_COMPLETION_ALIAS]: true }).updates[0]!;
  const alias = projection.apply(update)!;
  expect(JSON.parse(JSON.stringify(alias))).toMatchObject({ type: "conversation.status", status: "completed" });
  expect((alias as typeof alias & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBe(true);
  expect(projection.get(current.id)).toBe(retainedCurrent); // The alias must not seal a newer retained row.
  const snapshot = projection.withVisualStatus({ id: "c", title: "c", createdAt: 1, updatedAt: 1, status: "completed" });
  expect(isVisualTurnLive(snapshot)).toBe(true);
  projection.statusUpdate("running");
  const ended = projection.statusUpdate(terminal);
  expect((ended as typeof ended & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBeUndefined();
  expect(executionLive(projection.get(current.id)!)).toBe(false);
  expect(projection.get(old.id)).toBe(retainedOld);
  expect(executionLive(current)).toBe(true); // Earlier row/frame references remain immutable.
  expect(executionLive(retainedCurrent)).toBe(true);
  expect((alias as typeof alias & ChatStatusLiveness)[CHAT_REPEAT_CONTINUES]).toBe(true);
  expect(isVisualTurnLive(snapshot)).toBe(true); // No queued mutation of an older boundary.
  expect(isVisualTurnLive(projection.withVisualStatus(snapshot))).toBe(false);
});

test("bulk recovery refreshes private worker proof without republishing equal activity and preserves native terminal order", async () => {
  const replay = new ConversationReplay("g", "parent", 256 * 1024);
  const proof = new WeakMap<object, string>();
  const projection = new ConversationProjection(replay, undefined, undefined, (item, _current, incoming) => {
    const source = incoming && proof.get(incoming); if (source) proof.set(item, source);
  });
  const worker: BackgroundTaskItem = { type: "background_task", id: "task:worker", taskId: "worker", createdAt: 1, description: "Worker",
    status: "running", stateUncertain: true, activity: { kind: "working", executionId: "execution", generation: 1, observedAt: 10 },
    control: { available: false, reason: "No retained Stop proof" } };
  projection.recover([{ kind: "upsert", item: worker }]);
  const before = replay.latestCursor();
  const client = replay.handoff(cursor => cursor);
  const refreshed = { ...worker }; proof.set(refreshed, "current owned proof");
  projection.recover([{ kind: "upsert", item: refreshed }]);
  expect(replay.latestCursor()).toBe(before);
  expect(proof.get(projection.get(worker.id)!)).toBe("current owned proof");
  expect(projection.get(worker.id)).toEqual(worker);
  projection.apply({ kind: "upsert", item: { ...worker, activity: { kind: "working", executionId: "execution", generation: 1, observedAt: 20 } } });
  projection.apply({ kind: "upsert", item: { ...worker, status: "completed", activity: { kind: "ended", executionId: "execution", generation: 1, observedAt: 30 }, summary: "Done" } });
  client.subscription.cancel();
  const delivered: ChatEvent[] = []; for await (const event of client.subscription) delivered.push(event);
  expect(delivered).toMatchObject([
    { type: "item.upsert", sequence: 2, item: { status: "running", activity: { kind: "working", observedAt: 20 }, control: { available: false } } },
    { type: "item.upsert", sequence: 3, item: { status: "completed", activity: { kind: "ended", observedAt: 30 }, summary: "Done" } },
  ]);
});

for (const saturates of [false, true]) test(`a vetoed execution's remembered aliases are bounded and fail closed at saturation (saturates: ${saturates})`, () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const withheld: BackgroundTaskItem = { id: "task:v2:parent:fixture", taskId: "v2:parent:fixture", type: "background_task",
    childConversationId: "child", taskType: "agent", createdAt: 1, description: "Fixture", status: "running", stateUncertain: true,
    outcomeWithheld: true, control: { available: false }, activity: { kind: "unavailable", generation: 1, executionId: "execution:0" } };
  const { outcomeWithheld: _withheld, ...row } = withheld;
  const restate = (executionId: string, executionAliases?: string[]) => {
    projection.apply({ kind: "upsert", item: { ...row, activity: { kind: "unavailable", generation: 1, executionId,
      ...(executionAliases ? { executionAliases } : {}) } } });
    const item = projection.get(row.id) as BackgroundTaskItem;
    const evidence = compactWorkerEvidence([item]);
    expect(evidence.map(entry => entry.executionId)).toContain(executionId);
    expect(evidence.every(entry => entry.dismissible === (item.outcomeWithheld !== true))).toBe(true);
    return item.outcomeWithheld === true;
  };
  projection.apply({ kind: "upsert", item: withheld });
  // Two overlapping cohorts prove LIMIT aliases, or one past it.
  const first = Array.from({ length: saturates ? WORKER_DISMISSAL_ALIAS_LIMIT : WORKER_DISMISSAL_ALIAS_LIMIT - 1 }, (_, i) => `execution:${i}`);
  expect(restate("execution:0", first)).toBe(true);
  expect(restate("unrecorded", ["execution:0", "unrecorded"])).toBe(true);
  // Partial restatements of either cohort stay vetoed: remembered, or unprovably disjoint at saturation.
  expect(restate("unrecorded")).toBe(true);
  expect(restate("execution:1")).toBe(true);
  // Below the bound a disjoint execution is proven different; at saturation it is not.
  expect(restate("different-execution")).toBe(saturates);
  // Fresh terminal evidence still discharges a saturated veto.
  projection.apply({ kind: "upsert", item: { ...row, status: "stopped", stateUncertain: false, resultId: "native-result", summary: "Stopped",
    activity: { kind: "ended", generation: 1, executionId: "different-execution", endedAt: 2 } } });
  expect(projection.get(row.id)).not.toHaveProperty("outcomeWithheld");
});

for (const saturates of [false, true]) test(`a fresh denial overlapping a remembered execution keeps the proven alias union (saturates: ${saturates})`, () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  // Bound to [A, B], or to a cohort which the fresh alias pushes past the bound.
  const first = Array.from({ length: saturates ? WORKER_DISMISSAL_ALIAS_LIMIT : 2 }, (_, i) => `execution:${i}`);
  const withheld: BackgroundTaskItem = { id: "task:v2:parent:fixture", taskId: "v2:parent:fixture", type: "background_task",
    childConversationId: "child", taskType: "agent", createdAt: 1, description: "Fixture", status: "running", stateUncertain: true,
    outcomeWithheld: true, control: { available: false }, activity: { kind: "unavailable", generation: 1, executionId: "execution:0", executionAliases: first } };
  const { outcomeWithheld: _withheld, ...row } = withheld;
  const restate = (executionId: string, childConversationId = "child") => {
    projection.apply({ kind: "upsert", item: { ...row, childConversationId, activity: { kind: "unavailable", generation: 1, executionId } } });
    return (projection.get(row.id) as BackgroundTaskItem).outcomeWithheld === true;
  };
  projection.apply({ kind: "upsert", item: withheld });
  // A later recovery withholds the same execution afresh, exposing [B, C].
  projection.apply({ kind: "upsert", item: { ...withheld, activity: { kind: "unavailable", generation: 1, executionId: "fresh", executionAliases: ["execution:1", "fresh"] } } });
  expect(restate("execution:0")).toBe(true);
  expect(restate("fresh")).toBe(true);
  expect(restate("different-execution")).toBe(saturates);
  if (saturates) return;
  // A fresh denial never adopts a disjoint or different-scope binding.
  projection.apply({ kind: "upsert", item: withheld });
  projection.apply({ kind: "upsert", item: { ...withheld, activity: { kind: "unavailable", generation: 1, executionId: "disjoint", executionAliases: ["disjoint", "other"] } } });
  expect(restate("execution:0")).toBe(false);
  projection.apply({ kind: "upsert", item: withheld });
  projection.apply({ kind: "upsert", item: { ...withheld, childConversationId: "other-child", activity: { kind: "unavailable", generation: 1, executionId: "fresh", executionAliases: ["execution:1", "fresh"] } } });
  expect(restate("execution:0", "other-child")).toBe(false);
});

test("a fresh same-scope denial keeps a saturated veto even when it exposes only an alias that never fit", () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const first = Array.from({ length: WORKER_DISMISSAL_ALIAS_LIMIT }, (_, i) => `execution:${i}`);
  const withheld: BackgroundTaskItem = { id: "task:v2:parent:fixture", taskId: "v2:parent:fixture", type: "background_task",
    childConversationId: "child", taskType: "agent", createdAt: 1, description: "Fixture", status: "running", stateUncertain: true,
    outcomeWithheld: true, control: { available: false }, activity: { kind: "unavailable", generation: 1, executionId: "execution:0", executionAliases: first } };
  const { outcomeWithheld: _withheld, ...row } = withheld;
  const restate = (executionId: string, childConversationId = "child") => {
    projection.apply({ kind: "upsert", item: { ...row, childConversationId, activity: { kind: "unavailable", generation: 1, executionId } } });
    return (projection.get(row.id) as BackgroundTaskItem).outcomeWithheld === true;
  };
  const deny = (executionId: string, childConversationId = "child") => projection.apply({ kind: "upsert",
    item: { ...withheld, childConversationId, activity: { kind: "unavailable", generation: 1, executionId } } });
  projection.apply({ kind: "upsert", item: withheld });
  // One alias past the bound saturates the veto; "unrecorded" never fits.
  projection.apply({ kind: "upsert", item: { ...row, activity: { kind: "unavailable", generation: 1, executionId: "unrecorded", executionAliases: ["execution:0", "unrecorded"] } } });
  expect((projection.get(row.id) as BackgroundTaskItem).outcomeWithheld).toBe(true);
  // The next source withholds the same execution afresh, exposing only that alias.
  deny("unrecorded");
  expect(restate("execution:1")).toBe(true);
  expect(restate("execution:0")).toBe(true);
  expect(restate("different-execution")).toBe(true);
  // A different-scope denial still builds its own binding.
  deny("unrecorded", "other-child");
  expect(restate("unrecorded", "other-child")).toBe(true);
  expect(restate("execution:0", "other-child")).toBe(false);
});


for (const explicitFalse of [false, true])
test(`authoritative terminal publication discharges a withheld marker by omission, not false (${explicitFalse})`, () => {
  const projection = new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const row: BackgroundTaskItem = { id: "task:fixture", type: "background_task", taskId: "fixture", taskType: "agent",
    createdAt: 10, description: "Fixture", status: "running", stateUncertain: true, outcomeWithheld: true };
  projection.apply({ kind: "upsert", item: row });
  const { outcomeWithheld: _, ...sparse } = row;
  projection.apply({ kind: "upsert", item: sparse });
  expect(projection.get(row.id)).toHaveProperty("outcomeWithheld", true);
  projection.apply({ kind: "upsert", item: { ...sparse, outcomeWithheld: false } });
  expect(projection.get(row.id)).toHaveProperty("outcomeWithheld", true);
  const authoritative = { ...sparse, status: "completed" as const, stateUncertain: false, resultId: "native-result", summary: "Done" };
  const incoming = { ...authoritative, ...(explicitFalse ? { outcomeWithheld: false } : {}) };
  const event = projection.apply({ kind: "upsert", item: incoming });
  expect(event).toMatchObject({ type: "item.upsert", item: authoritative });
  expect(projection.get(row.id)).not.toHaveProperty("outcomeWithheld");
  if (event?.type === "item.upsert") expect(event.item).not.toHaveProperty("outcomeWithheld");
  expect(row.outcomeWithheld).toBe(true); // Earlier publications are immutable.
});

test("the default projection store evicts the least recently opened idle projection and reports it", () => {
  const store = new LruProjectionStore(2), created: string[] = [], evicted: string[] = [];
  expect(() => store.open("a")).toThrow("not attached");
  store.attach({ create: id => { created.push(id); return new ConversationProjection(new ConversationReplay("g", id, 100_000)); }, evicted: id => evicted.push(id) });
  expect(() => store.attach({ create: () => { throw new Error("unused"); }, evicted: () => {} })).toThrow("already attached");
  const a = store.open("a"), b = store.open("b");
  expect(store.open("a")).toBe(a); // Reopening records recency without creating.
  expect(created).toEqual(["a", "b"]);
  store.open("c");
  expect(evicted).toEqual(["b"]);
  expect(store.get("b")).toBeUndefined();
  expect([...store.entries()].map(([id]) => id)).toEqual(["a", "c"]);
  const { subscription } = a.replay.handoff(() => undefined);
  store.open("d"); // "a" is least recent but subscribed, so "c" goes instead.
  expect(evicted).toEqual(["b", "c"]);
  expect(store.get("a")).toBe(a);
  subscription.cancel();
  expect(store.open("b")).not.toBe(b);
  expect(evicted).toEqual(["b", "c", "a"]);
});

describe("stream provenance", () => {
  const projection = () => new ConversationProjection(new ConversationReplay("g", "c", 100_000));
  const delivered: NormalizedProviderUpdate = { kind: "inbox", delta: { kind: "settled", id: "result-1", outcome: "delivered" } };
  const status: NormalizedProviderUpdate = { kind: "status", status: "running" };

  test("only a delivered settlement whose stored-result origin rides the event joins the timeline", () => {
    const provenance = new StreamProvenance();
    const otherDelivery: NormalizedProviderUpdate = { kind: "inbox", delta: { kind: "settled", id: "steer-2", outcome: "delivered" } };
    const switched: NormalizedProviderUpdate = { kind: "inbox", delta: { kind: "delivery", id: "result-1", delivery: "queue" } };
    expect(provenance.timelineUpdates({ updates: [delivered, otherDelivery, switched, status], workerOriginUpdates: [{ messageId: "result-1" }] })).toEqual([delivered, status]);
    expect(provenance.timelineUpdates({ updates: [delivered, status] })).toEqual([status]);
    // A launcher origin names a call, not a stored result: it confirms no delivery.
    expect(provenance.timelineUpdates({ updates: [delivered], workerOriginUpdates: [{ messageId: "result-1", toolUseId: "call" }] })).toEqual([]);
  });

  test("a flush of delivery notices alone marks a held projection's fallback as stored", () => {
    const provenance = new StreamProvenance();
    const target = projection();
    const notice = { id: "notice:result-1", type: "notice" as const, createdAt: 1, level: "info" as const, message: "Worker finished" };
    target.rememberWorkerFallbacks([notice], [{ resultId: "result-1", childConversationId: "child", fallback: notice }]);
    expect(target.workerFallbackOriginAbsent(notice, [])).toBe(false);

    provenance.observe({ workerOriginUpdates: [{ messageId: "result-1" }] }, [delivered], () => target);
    expect(provenance.onlyDeliveryNotices([delivered])).toBe(true);
    expect(provenance.onlyDeliveryNotices([delivered, status])).toBe(false);
    provenance.rememberDeliveryNotices(undefined, [delivered]); // an evicted projection is not recreated
    provenance.rememberDeliveryNotices(target, [delivered]);
    expect(target.workerFallbackOriginAbsent(notice, [])).toBe(true);
  });

  test("the fold carries a buffered worker's launcher origin onto the merged row, and applying it settles the origin", () => {
    const origin = { messageId: "launch", toolUseId: "call-1", childConversationId: "child", taskType: "agent" as const };
    const running: BackgroundTaskItem = { id: "task:t", type: "background_task", createdAt: 1, taskId: "t", description: "Explore", taskType: "agent", toolUseId: "call-1", childConversationId: "child", status: "running" };
    const settled: BackgroundTaskItem = { ...running, status: "completed", summary: "Done" };
    const provenance = new StreamProvenance();
    const target = projection();
    provenance.observe({ workerOriginUpdates: [origin] }, [{ kind: "upsert", item: running }], () => target);
    const merged = provenance.fold(running, settled);
    expect(merged).toMatchObject({ status: "completed", summary: "Done" });

    const update: NormalizedProviderUpdate = { kind: "upsert", item: merged };
    target.apply(update);
    expect(target.workerLaunchOriginPresent(target.get("task:t") as BackgroundTaskItem, [origin])).toBe(false);
    provenance.applied(target, update);
    expect(target.workerLaunchOriginPresent(target.get("task:t") as BackgroundTaskItem, [origin])).toBe(true);

    // A row folded without provenance carries none.
    const bare = new StreamProvenance();
    const untouched = projection();
    const plain: NormalizedProviderUpdate = { kind: "upsert", item: bare.fold(running, settled) };
    untouched.apply(plain);
    bare.applied(untouched, plain);
    expect(untouched.workerLaunchOriginPresent(untouched.get("task:t") as BackgroundTaskItem, [origin])).toBe(false);
  });
});
