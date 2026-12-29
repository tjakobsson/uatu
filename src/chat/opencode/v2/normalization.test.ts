import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ShellExited } from "@opencode/client";

import { normalizeProviderEvent as normalizeV1 } from "../v1/normalization";
import { createOpenCodeV2Memory, createOpenCodeV2Normalizer, formFieldToQuestion, normalizeStoredMessage, prepareStoredMessage, storedAccounting, storedExecutionLiveness, type OpenCodeV2Memory } from "./normalization";
import { ListPrices, priceTable } from "./list-prices";
import { parseConversationItem } from "../../validation";
import { contextReadout } from "../../context-readout";
import type { NormalizedProviderEvent, NormalizedProviderUpdate } from "../../provider";
import type { AssistantMessageItem } from "../../types";
import { compactWorkers } from "../../compact-work";
import { BackgroundControls, BackgroundWorkers, prepareTool } from "./background";
import { visualAdmissionIdentity } from "../../visual-identity";
import { CHAT_TEXT_SEAL, CHAT_TURN_CONTINUES, executionLive, isVisualTurnLive, type ChatStatusLiveness, type ChatTextSeal } from "../../turn-liveness";
import { ConversationProjection } from "../../adapter/conversation-projection";
import { ConversationReplay, decodeReplayCursor } from "../../replay";
import { applyChatEvent, prependSnapshot, projectionFromSnapshot } from "../../projection";
import { livenessChecker, livenessConformance } from "../../../../tests/fixtures/liveness-conformance";

test.each([
  { entry: "seed", visual: false }, { entry: "seed", visual: true },
  { entry: "recover", visual: false }, { entry: "recover", visual: true },
] as const)("fresh V2 normalization after history $entry preserves an established text start through delta and syntax end (visual=$visual)", ({ entry, visual }) => {
  const initial = visual ? "![shot][ref]\n\n[ref]: result.p" : "Answer", delta = visual ? "ng" : " continued", final = initial + delta;
  const projection = new ConversationProjection(new ConversationReplay("g", "s", 100_000));
  const history = normalizeStoredMessage({ id: "reply", type: "assistant", time: { created: 10 }, content: [{ type: "text", text: initial }] });
  history.push(...normalizeStoredMessage({ id: "steer", type: "user", time: { created: 20 }, text: "Keep going" }));
  if (entry === "seed") projection.seed(history);
  else expect(projection.recover(history.map(item => ({ kind: "upsert" as const, item })))).toBe(true);
  projection.status = "running";
  const snapshot = () => ({ conversation: { id: "s", title: "s", createdAt: 1, updatedAt: 1, status: "running" as const }, configuration: {}, generation: "g", cursor: projection.replay.latestCursor(), items: projection.items() });
  let browser = projectionFromSnapshot(snapshot());
  const normalize = createOpenCodeV2Normalizer("/workspace"), memory = createOpenCodeV2Memory();
  const emit = (type: "session.text.delta" | "session.text.ended", created: number, data: Record<string, unknown>) => normalize({ id: `event-${created}`, type, created, location: { directory: "/workspace" }, data: { sessionID: "s", assistantMessageID: "reply", ordinal: 0, ...data } }, memory).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
  const beforeSequence = decodeReplayCursor(projection.replay.latestCursor())!.sequence;
  const streamed = emit("session.text.delta", 25, { delta });
  expect(streamed).toHaveLength(1);
  expect(streamed[0]).toMatchObject({ type: "item.text_delta", itemId: "part:reply:text:0", delta, sequence: beforeSequence + 1 });
  for (const event of streamed) browser = applyChatEvent(browser, event).projection;
  expect(projection.get("part:reply:text:0")).toMatchObject({ createdAt: 10, markdown: final });
  const ended = emit("session.text.ended", 30, { text: final });
  expect(ended).toHaveLength(1); // Unchanged nonempty text still carries its real syntax boundary.
  expect(ended[0]).toMatchObject({ type: "item.upsert", sequence: beforeSequence + 2, item: { id: "part:reply:text:0", createdAt: 10, markdown: final } });
  expect((projection.get("part:reply:text:0") as AssistantMessageItem & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
  expect(projection.get("part:reply:text:0")).not.toHaveProperty("completedAt");
  for (const event of ended) browser = applyChatEvent(browser, event).projection;
  const order = [["part:reply:text:0", 10], ["message:steer", 20]];
  expect(projection.items().map(item => [item.id, item.createdAt])).toEqual(order);
  expect(browser.items.map(item => [item.id, item.createdAt])).toEqual(order);
  expect(prependSnapshot(browser, snapshot()).items.map(item => [item.id, item.createdAt])).toEqual(order);
});

test.each([
  { history: false, start: undefined, expected: 25 }, { history: true, start: undefined, expected: 10 },
  { history: false, start: 12, expected: 12 }, { history: true, start: 12, expected: 12 },
] as const)("V2 text start uses actual part evidence, not an earlier usage-only step (history=$history, start=$start)", ({ history, start, expected }) => {
  const normalize = createOpenCodeV2Normalizer("/workspace"), memory = createOpenCodeV2Memory();
  const projection = new ConversationProjection(new ConversationReplay("g", "s", 100_000));
  const emit = (type: string, created: number, data: Record<string, unknown>) => {
    const normalized = normalize({ id: `event-${created}`, type, created, location: { directory: "/workspace" }, data: { sessionID: "s", assistantMessageID: "reply", ...data } }, memory);
    for (const update of normalized.updates) projection.apply(update);
  };
  emit("session.step.started", 3, { started: 3, agent: "build", model: { providerID: "fixture", id: "model" } });
  emit("session.step.ended", 4, { finish: "tool-calls", cost: 0, tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } });
  if (history) projection.seed(normalizeStoredMessage({ id: "reply", type: "assistant", time: { created: 10 }, content: [{ type: "text", text: "Answer" }] }));
  if (start !== undefined) emit("session.text.started", start, { ordinal: 0 });
  emit("session.text.delta", 25, { ordinal: 0, delta: history ? " continued" : "Answer" });
  emit("session.text.ended", 30, { ordinal: 0, text: "Answer continued" });
  expect(projection.get("part:reply:text:0")).toMatchObject({ createdAt: expected, markdown: "Answer continued" });
  expect((projection.get("part:reply:text:0") as AssistantMessageItem & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
});

test("native shell exit evidence uses the typed identity and terminal process status", () => {
  const normalize = createOpenCodeV2Normalizer("/ws");
  const event: ShellExited = { id: "shell-exit", created: 30, type: "shell.exited", location: { directory: "/ws" }, data: { id: "shell", status: "exited", exit: 0 } };
  expect(normalize.prepare(event).evidence.shellExit).toMatchObject({ id: "shell", proof: { id: "shell-exit", created: 30 } });
  expect(normalize.prepare({ ...event, data: { ...event.data, status: "running" } }).evidence.shellExit).toBeUndefined();
  expect(normalize.prepare({ ...event, data: { shellID: "shell", status: "exited" } }).evidence.shellExit).toBeUndefined();
});

test("private native shell identity hashes fixed Info fields and keeps its envelope proof stable through compatible enrichment", () => {
  const normalize = createOpenCodeV2Normalizer("/ws");
  const info = { id: "shell", command: "fixture", cwd: "/private/cwd", shell: "/private/interpreter", file: "/private/output", metadata: { sessionID: "parent" }, time: { started: 19 } };
  const envelope = { id: "birth", created: 20, type: "shell.created", location: { directory: "/ws" }, data: { info } };
  const full = normalize.prepare(envelope).evidence.shellBirth!;
  expect(full.identity).toMatchObject({ started: 19, file: expect.stringMatching(/^[a-f0-9]{64}$/), cwd: expect.stringMatching(/^[a-f0-9]{64}$/), shell: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(full)).not.toContain("/private/");
  const enriched = normalize.prepare({ ...envelope, data: { info: { ...info, pid: 123, status: "exited", exit: 0, time: { ...info.time, completed: 30 } } } }).evidence.shellBirth!;
  expect(enriched.proof).toEqual(full.proof);
  expect(enriched.identity).toMatchObject({ ...full.identity, pid: 123 });
  const partial = normalize.prepare({ ...envelope, data: { info: { ...info, file: undefined, time: { started: "19" }, pid: "123" } } }).evidence.shellBirth!;
  expect(partial.identity?.started).toBeUndefined(); expect(partial.identity?.file).toBeUndefined(); expect(partial.identity?.pid).toBeUndefined();
  expect(partial.proof).toEqual(full.proof);
});

test("where OpenCode's settings disable the catalog, a zero step whose start was missed keeps its zero and asks for no reread (#591)", () => {
  const end = { id: "end", type: "session.step.ended", created: 2, data: { sessionID: "s", assistantMessageID: "missed", finish: "stop", tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } };
  const normalize = createOpenCodeV2Normalizer(process.cwd());
  // A catalog that can load could price it once its model is known: the cost is unknown, and history is wanted.
  const wanted = normalize(end, createOpenCodeV2Memory({ prices: new ListPrices(async () => ({ table: priceTable({}) })) }));
  expect(wanted.priceUnknown).toBe(true);
  expect(wanted.assistantUsage!.usage).not.toHaveProperty("costUsd");
  // Nothing can ever price it here, so no history read would change it.
  const disabled = normalize(end, createOpenCodeV2Memory({ prices: new ListPrices(undefined) }));
  expect(disabled.priceUnknown).toBeUndefined();
  expect(disabled.assistantUsage!.usage.costUsd).toBe(0);
});

test("usage OpenCode reports as zero is priced at list prices, live and stored, where the catalog has the exact model (#591)", async () => {
  const table = priceTable({ openai: { id: "openai", models: { listed: { id: "listed", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } });
  const prices = new ListPrices(async () => ({ table }));
  prices.warm();
  await prices.settled();
  const tokens = { input: 1_000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } };
  const listed = (1_000 * 2 + 120 * 10) / 1e6;
  const normalize = createOpenCodeV2Normalizer(process.cwd());
  const memory = createOpenCodeV2Memory({ prices });
  const step = (id: string, model: string, cost: number) => {
    normalize({ id: `start-${id}`, type: "session.step.started", created: 1, data: { sessionID: "child", assistantMessageID: id, started: 1, model: { providerID: "openai", id: model } } }, memory);
    return normalize({ id: `end-${id}`, type: "session.step.ended", created: 2, data: { sessionID: "child", assistantMessageID: id, finish: "stop", tokens, cost } }, memory);
  };
  const carrier = (event: NormalizedProviderEvent) => event.updates.flatMap(update => update.kind === "upsert" && update.item.id.startsWith("usage:") ? [update.item as AssistantMessageItem] : [])[0];
  const live = step("a", "listed", 0);
  expect(carrier(live)?.usage?.costUsd).toBeCloseTo(listed, 12);
  expect(live.assistantUsage?.usage.costUsd).toBeCloseTo(listed, 12);
  expect(carrier(step("b", "listed", 0.5))?.usage?.costUsd).toBe(0.5);
  expect(carrier(step("c", "unlisted", 0))?.usage?.costUsd).toBe(0);
  // Without a price list, OpenCode's figure stands.
  expect(carrier(normalize({ id: "end-d", type: "session.step.ended", created: 2, data: { sessionID: "child", assistantMessageID: "a", finish: "stop", tokens, cost: 0 } }))?.usage?.costUsd).toBe(0);

  const stored = { id: "s", type: "assistant", time: { created: 4 }, model: { providerID: "openai", id: "listed" }, content: [], tokens, cost: 0 };
  expect(storedAccounting(stored, prices)?.usage?.costUsd).toBeCloseTo(listed, 12);
  expect(storedAccounting(stored)?.usage?.costUsd).toBe(0);
  const history = normalizeStoredMessage(stored, true, undefined, undefined, undefined, prices).find(item => item.id === "usage:s") as AssistantMessageItem | undefined;
  expect(history?.usage?.costUsd).toBeCloseTo(listed, 12);
});

test("only assistant execution metadata reports effort, live and stored, not parent/user selection", () => {
  const normalize = createOpenCodeV2Normalizer(process.cwd());
  const event = normalize({ id: "event", type: "session.step.started", created: 5, data: { sessionID: "child", assistantMessageID: "a", started: 4, model: { providerID: "fixture", id: "model", variant: "medium" } } });
  expect(event.assistantModel).toEqual({ messageId: "a", model: "model", createdAt: 4, effort: "medium" });
  expect(storedAccounting({ id: "a", type: "assistant", time: { created: 4 }, model: { id: "model", variant: "none" }, cost: 0 })).toEqual({ messageId: "a", createdAt: 4, model: "model", effort: "none", usage: { costUsd: 0 } });
  expect(storedAccounting({ id: "u", type: "user", model: { id: "model", variant: "high" } })).toBeUndefined();
  expect(storedAccounting({ id: "b", type: "assistant", model: { id: "other" } })).not.toHaveProperty("effort");
  expect(normalize({ id: "cost", type: "session.usage.updated", created: 6, data: { sessionID: "child", cost: 0, tokens: {} } })).toMatchObject({ conversationId: "child", sessionCostUsd: 0, updates: [] });
  expect(normalize({ id: "missing", type: "session.usage.updated", created: 7, data: { sessionID: "child" } })).not.toHaveProperty("sessionCostUsd");
});

// Captured from a real OpenCode 2.0.13 `/api/event` stream (sandboxed home,
// the free public model), workspace directory `/tmp/oc-v2-ws`. The shapes
// are the contract; the values are whatever the model said that day.
const MCP_FIXTURES = JSON.parse(readFileSync(path.join(import.meta.dir, "../../../../tests/fixtures/opencode-v2/real-2.0.18.json"), "utf8")) as {
  mcpPermission: Array<Record<string, unknown>>;
};
const FIXTURES = JSON.parse(readFileSync(path.join(import.meta.dir, "../../../../tests/fixtures/opencode-v2/real-2.0.13.json"), "utf8")) as {
  turnWithPermissionAndTool: Array<Record<string, unknown>>;
  formsShellRenameDelete: Array<Record<string, unknown>>;
  compactionFailedAndAgentSwitch: Array<Record<string, unknown>>;
  interruptedTool: Array<Record<string, unknown>>;
  storedMessages: { data: Array<Record<string, unknown>> };
};
const WORKSPACE = "/tmp/oc-v2-ws";

test("captured API tool/stop completions do not end execution; the stored idle does, immutably", () => {
  const stored = FIXTURES.storedMessages.data;
  const idle = stored.findIndex(message => message.type === "idle");
  expect(idle).toBeGreaterThan(0);
  const prefix = stored.slice(0, idle);
  expect(prefix.some(message => message.type === "assistant" && message.finish === "tool-calls")).toBe(true);
  expect(prefix.some(message => message.type === "assistant" && message.finish === "stop")).toBe(true);
  const normalize = (messages: readonly Record<string, unknown>[]) => {
    const membership = storedExecutionLiveness(messages);
    return messages.flatMap(message => normalizeStoredMessage(message, true, undefined, prepareStoredMessage(message), membership.get(message.id as string)))
      .filter(item => item.type === "assistant_message");
  };
  const running = normalize(prefix);
  expect(running.length).toBeGreaterThan(0);
  expect(running.every(item => executionLive(item) === true)).toBe(true);
  const sealed = normalize(stored);
  expect(sealed.every(item => executionLive(item) === false)).toBe(true);
  expect(JSON.stringify(running)).toBe(JSON.stringify(sealed)); // No new public fields.
  expect(running.every(item => executionLive(item) === true)).toBe(true);
  for (const message of prefix.filter(message => message.type === "assistant")) {
    const unannotated = normalizeStoredMessage(message);
    expect(unannotated.every(item => executionLive(item) === undefined)).toBe(true);
  }
});

test.each(["succeeded", "failed", "interrupted"] as const)("stored %s idle separates executions without mistaking a delivered steer for an end", outcome => {
  const assistant = (id: string, created: number) => ({ id, type: "assistant", time: { created, completed: created + 1 }, finish: "tool-calls", content: [{ type: "text", text: "![Image](later.png)" }] });
  const old = assistant("old", 1), current = assistant("current", 4);
  const history = [old, { id: "end", type: "idle", time: { created: 3 }, outcome }, current,
    { id: "steer", type: "user", time: { created: 6 }, text: "Change the image" }, assistant("next-step", 7)];
  expect([...storedExecutionLiveness(history)]).toEqual([["next-step", true], ["current", true], ["old", false]]);
});

test("text phases, content restatement and stored messages supply the same non-wire native admission identity", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const messageId = "native:api:id";
  const events = ["started", "delta", "ended"].map(phase => normalize({ id: `e-${phase}`, created: 10, type: `session.text.${phase}`, location: { directory: WORKSPACE }, data: { sessionID: "s", assistantMessageID: messageId, ordinal: 1, text: "text", delta: "text" } }));
  events.push(normalize({ id: "restated", created: 10, type: "session.message.content.updated", location: { directory: WORKSPACE }, data: { sessionID: "s", messageID: messageId, content: [{ type: "text", text: "first" }, { type: "text", text: "text" }] } }));
  const live = events.flatMap(event => event.updates.flatMap(update => update.kind === "upsert" ? [update.item] : update.kind === "text" && update.item ? [update.item] : []));
  expect(live).toHaveLength(5);
  const history = normalizeStoredMessage({ id: messageId, type: "assistant", time: { created: 10 }, content: [{ type: "text", text: "first" }, { type: "text", text: "text" }] });
  expect(history).toHaveLength(2);
  for (const item of [...live, ...history]) {
    expect(item.id).toMatch(/^part:native:api:id:text:[01]$/);
    expect(visualAdmissionIdentity({ ...item })).toBe("opencode:message:native:api:id");
    const json = JSON.parse(JSON.stringify(item));
    expect(Object.keys(json).sort()).toEqual(["createdAt", "id", "markdown", "type"]);
    expect(parseConversationItem(json)).toEqual(json);
  }
});

test("stored V2 parent completion seals text syntax independently of execution, not from classic part clocks", () => {
  for (const completed of [undefined, 40]) {
    const [item] = normalizeStoredMessage({ id: "m", type: "assistant", time: { created: 10, ...(completed === undefined ? {} : { completed }) }, content: [{ type: "text", text: "![shot][ref]\n\n[ref]: result.png", time: { start: 11, end: 20 } }] });
    expect(item?.type).toBe("assistant_message");
    expect((item as typeof item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe(completed === undefined ? undefined : "ended");
    if (completed === undefined) expect(item).not.toHaveProperty("completedAt");
    else expect(item).toHaveProperty("completedAt", completed);
    expect(parseConversationItem(JSON.parse(JSON.stringify(item)))).toMatchObject({ id: "part:m:text:0", type: "assistant_message" });
  }
});

test.each([undefined, null, "40", -1, NaN, Infinity, -Infinity, 0, 40])("stored V2 text end uses the existing finite nonnegative completion semantics (%s)", completed => {
  const captured = FIXTURES.storedMessages.data.find(message => message.type === "assistant" && message.finish === "tool-calls")!;
  const native = { ...captured, id: captured.id as string, time: { created: 0, completed }, content: [
    { type: "text", text: "![shot][ref]\n\n[ref]: result.png" },
    { type: "reasoning", text: "Still no independent text clock", time: { created: 0 } },
    { type: "text", text: "Second text part" },
  ] };
  const valid = typeof completed === "number" && Number.isFinite(completed) && completed >= 0;
  const membership = storedExecutionLiveness([native]);
  const items = normalizeStoredMessage(native, true, undefined, prepareStoredMessage(native), membership.get(native.id));
  const texts = items.filter((item): item is AssistantMessageItem => item.type === "assistant_message" && item.markdown !== "");
  expect(texts).toHaveLength(2);
  for (const item of texts) {
    expect((item as typeof item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe(valid ? "ended" : undefined);
    expect(executionLive(item)).toBe(true);
    if (valid) expect(item.completedAt).toBe(completed as number);
    else expect(item.completedAt).toBeUndefined();
    const json = JSON.parse(JSON.stringify(item));
    expect(Object.getOwnPropertySymbols(json)).toEqual([]);
    expect(parseConversationItem(json)).toEqual(json);
  }
  // Message completion is not a synthesized reasoning/tool end, nor does the
  // usage-only carrier need a text-syntax marker.
  for (const item of items.filter(item => !texts.some(text => text === item))) expect((item as typeof item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBeUndefined();
  expect(items.find(item => item.type === "reasoning")).toMatchObject({ status: "running" });
});

function run(events: Array<Record<string, unknown>>, memory: OpenCodeV2Memory = createOpenCodeV2Memory()) {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const normalized = events.map(event => normalize(event, memory));
  const byType = (type: string) => normalized.filter(entry => entry.eventType === type);
  const items = (entry: NormalizedProviderEvent) => entry.updates.flatMap(update => update.kind === "upsert" ? [update.item] : update.kind === "text" && update.item ? [update.item] : []);
  return { normalized, byType, items };
}

function upserts(entry: NormalizedProviderEvent) {
  return entry.updates.filter((update): update is Extract<NormalizedProviderUpdate, { kind: "upsert" }> => update.kind === "upsert").map(update => update.item);
}

for (const [count, characters] of [[69, 30 * 1024], [2100, 1]]) test(`typed user-shell notes ${count}x${characters} preserve later worker-control admission`, () => {
  const controls = new BackgroundControls(), memory = createOpenCodeV2Memory({ controls });
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const birth = FIXTURES.formsShellRenameDelete.find(event => event.type === "shell.created")!;
  const ended = FIXTURES.formsShellRenameDelete.find(event => event.type === "session.shell.ended")!;
  const notice = FIXTURES.formsShellRenameDelete.find(event => event.type === "session.inbox.enqueued" && (event.data as any).item.payload?.metadata?.source === "shell")!;
  const apply = (raw: Record<string, unknown>) => {
    const prepared = normalize.prepare(raw, memory, controls);
    controls.observe(prepared.evidence, true, prepared.notification, prepared.notificationProof);
    memory.workers.enforceBudget();
    const normalized = normalize.prepared(prepared, memory);
    memory.workers.enforceBudget();
    return normalized;
  };
  for (let index = 0; index < count; index++) {
    const created = structuredClone(birth) as any;
    created.id = `birth-${index}`; created.created += index * 2;
    created.data.info.id = `sh-${index}`;
    expect(apply(created).updates).toEqual([]);
    const terminal = structuredClone(ended) as any;
    terminal.id = `end-${index}`; terminal.created += index * 2;
    terminal.data.shell.id = `sh-${index}`;
    terminal.data.output.output = "x".repeat(characters);
    terminal.data.output.size = terminal.data.output.cursor = characters;
    expect(upserts(apply(terminal))).toContainEqual(expect.objectContaining({ type: "command", output: "x".repeat(characters) }));
    const report = structuredClone(notice) as any;
    report.id = `evt-${index}`; report.created += index * 2;
    report.data.inboxID = `msg-${index}`;
    report.data.item.payload.metadata.shellID = terminal.data.shell.id;
    // Deliberately no user-command prose: classification needs the typed event.
    report.data.item.payload.text = "x".repeat(characters);
    expect(apply(report).updates).toEqual([]);
  }
  expect(memory.workers.controlEvidenceAvailable).toBe(true);
  const parent = (notice.data as any).sessionID;
  const workers = new BackgroundWorkers();
  const part = prepareTool({ id: "later", name: "shell", time: { created: 1, completed: 2 }, state: { status: "completed",
    input: { command: "fixture" }, metadata: { shellID: "later-shell", status: "running" } } }, 1, "snapshot", "later-message");
  const update = workers.launchPrepared(parent, part, 1)[0]!;
  if (update.kind !== "upsert" || update.item.type !== "background_task") throw new Error("expected later worker");
  expect(controls.project(update.item, workers.occurrence(update.item.taskId)).stateUncertain).toBe(false);
  expect(controls.proof(update.item.taskId)).toBeDefined();
  expect(controls.usage.bytes).toBeLessThanOrEqual(1024 * 1024);
  expect(controls.usage.entries).toBeLessThanOrEqual(2_048);
});

test("only an ephemeral shell.created envelope supplies native shell birth, not durable user-shell transcript", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const birth = FIXTURES.formsShellRenameDelete.find(event => event.type === "shell.created")!;
  expect(normalize.prepare(birth).evidence.shellBirth).toMatchObject({ id: (birth.data as any).info.id,
    parent: (birth.data as any).info.metadata.sessionID, proof: { id: birth.id, created: birth.created } });
  expect(normalize.prepare({ ...birth, durable: { aggregateID: "parent", seq: 1, version: 1 } }).evidence.shellBirth).toBeUndefined();
  for (const raw of FIXTURES.formsShellRenameDelete.filter(event => /^session\.shell\./.test(String(event.type)))) expect(normalize.prepare(raw).evidence.shellBirth).toBeUndefined();
});

test("native shell birth and canonical launcher bind the exact command without retaining another command body", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const birth = structuredClone(FIXTURES.formsShellRenameDelete.find(event => event.type === "shell.created")!) as any;
  const command = 'printf "quoted\\n😀"';
  birth.data.info.command = command;
  const tool = (input: unknown) => prepareTool({ id: "call", name: "shell", state: { status: "completed", input, metadata: { shellID: birth.data.info.id, status: "running" } } }, 1, "snapshot", "message");
  const native = normalize.prepare(birth).evidence.shellBirth!;
  expect(native.commandFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(native.commandFingerprint).toBe(tool({ command }).fact.commandFingerprint);
  expect(native.commandFingerprint).not.toBe(tool({ command: `${command} ` }).fact.commandFingerprint);
  expect(native).not.toHaveProperty("command");
  for (const missing of [undefined, null, 1, {}]) {
    birth.data.info.command = missing;
    expect(normalize.prepare(birth).evidence.shellBirth?.commandFingerprint).toBeUndefined();
    expect(tool({ command: missing }).fact.commandFingerprint).toBeUndefined();
  }
  expect(tool({}).fact.commandFingerprint).toBeUndefined();
});

test("user-shell classification requires an owned typed command, not prose, metadata absence or a foreign transcript", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE), memory = createOpenCodeV2Memory();
  const notice = FIXTURES.formsShellRenameDelete.find(event => event.type === "session.inbox.enqueued" && (event.data as any).item.payload?.metadata?.source === "shell")!;
  const ended = FIXTURES.formsShellRenameDelete.find(event => event.type === "session.shell.ended")!;
  expect(normalize.prepare(notice, memory).notification?.userShell).toBeUndefined();
  normalize({ ...ended, location: { directory: "/foreign" } }, memory);
  expect(normalize.prepare(notice, memory).notification?.userShell).toBeUndefined();
  normalize(ended, memory);
  expect(normalize.prepare(notice, memory).notification?.userShell).toBe(true);
});

test("native creation evidence retains envelope proof and confinement without inventing payload clocks", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const raw = { id: "birth", created: 3, type: "session.created", location: { directory: WORKSPACE },
    data: { sessionID: "child", parentID: "parent", location: { directory: WORKSPACE } } };
  expect(normalize.prepare(raw).evidence.lifecycle).toMatchObject({ kind: "session.created", id: "child", parent: "parent", directory: WORKSPACE,
    proof: { id: "birth", created: 3 } });
  expect(normalize.prepare({ ...raw, created: undefined, data: { ...raw.data, timestamp: 999 } }).evidence.lifecycle?.proof?.created).toBeUndefined();
  expect(normalize.prepare({ ...raw, id: undefined }).evidence.lifecycle?.proof).toBeUndefined();
});

test("prepared V2 evidence shares accepted envelopes and lifecycle identity with normalization", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  for (const properties of [false, true]) for (const sessionKey of ["sessionID", "sessionId"]) {
    const memory = createOpenCodeV2Memory();
    normalize({ type: "session.tool.input.started", data: { sessionID: "parent", id: "call", name: "subagent" } }, memory);
    const raw = { id: "native", created: 8, type: "session.tool.progress", location: { directory: WORKSPACE },
      [properties ? "properties" : "data"]: { [sessionKey]: "parent", id: "call", metadata: { sessionId: "child" } } };
    const prepared = normalize.prepare(raw, memory);
    expect(prepared.evidence.session).toBe("parent");
    expect(prepared.evidence.launchers[0]).toMatchObject({ call: "call", child: "child" });
    expect(normalize.prepared(prepared, memory)).toEqual(normalize(raw, memory));
    (raw[properties ? "properties" : "data"] as Record<string, unknown>).sessionID = "changed";
    expect(prepared.evidence.session).toBe("parent");
  }
  const lifecycle = normalize.prepare({ type: "session.updated", properties: { info: { id: "child", directory: "/foreign", title: "Moved", parentID: "other" } }, location: { directory: "/foreign" } });
  expect(lifecycle.evidence.lifecycle).toEqual({ kind: "session.updated", id: "child" });
  expect(normalize.prepared(lifecycle).updates).toEqual([]);
});

test("native proof replay requires an established occurrence and matching identity, stamp and semantics", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE), memory = createOpenCodeV2Memory();
  memory.workers.verifyChild("child", "parent");
  normalize({ type: "session.tool.input.started", data: { sessionID: "parent", id: "call", name: "subagent" } }, memory);
  const called = { id: "invocation", created: 10, durable: { aggregateID: "parent", seq: 1, version: 1 }, type: "session.tool.called", data: { sessionID: "parent", id: "call", assistantMessageID: "message", executed: true, input: { prompt: "First" } } };
  normalize(called, memory);
  expect(normalize.prepare(called, memory).evidence.launchers[0]?.historical).not.toBe(true);
  normalize({ type: "session.message.content.updated", created: 20, data: { sessionID: "parent", messageID: "message", content: [{ type: "tool", id: "call", name: "subagent", time: { created: 10, completed: 20 }, state: { status: "completed", input: called.data.input, metadata: { sessionID: "child", status: "running" } } }] } }, memory);
  expect(normalize.prepare(called, memory).evidence.launchers[0]?.historical).toBe(true);
  for (const altered of [
    { ...called, id: "new-invocation", created: 1 },
    { ...called, durable: { ...called.durable, seq: 2 } },
    { ...called, data: { ...called.data, input: { prompt: "Another request" } } },
    { ...called, data: { ...called.data, executed: false } },
  ]) expect(normalize.prepare(altered, memory).evidence.launchers[0]?.historical).not.toBe(true);
  memory.workers.invalidateOwnership("child");
  expect(normalize.prepare(called, memory).evidence.launchers[0]?.historical).toBe(true);
});

test("display fallback clocks never become launcher occurrence evidence", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const prepared = normalize.prepare({ type: "session.tool.success", data: { sessionID: "parent", id: "call", timestamp: 999, metadata: { sessionID: "child", status: "running" } } });
  const fact = prepared.evidence.launchers[0]!;
  expect(fact.created).toBeUndefined(); expect(fact.ran).toBeUndefined(); expect(fact.completed).toBeUndefined();
  expect(fact.reportedCompletion).toBeUndefined(); expect(fact.proof).toBeUndefined();
  const native = normalize.prepare({ type: "session.tool.success", created: 0, data: { sessionID: "parent", id: "call" } }).evidence.launchers[0]!;
  expect(native.reportedCompletion).toBe(0);
});

test("an observed execution restart invalidates the established immutable occurrence before another Stop begins", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE), memory = createOpenCodeV2Memory();
  memory.workers.verifyChild("child", "parent");
  normalize({ type: "session.message.content.updated", created: 20, data: { sessionID: "parent", messageID: "message", content: [{ type: "tool", id: "call", name: "subagent", time: { created: 10, completed: 20 }, state: { status: "completed", metadata: { sessionID: "child", status: "running" } } }] } }, memory);
  const before = memory.workers.occurrence("v2:parent:call");
  normalize({ id: "restart", type: "session.execution.started", created: 30, data: { sessionID: "child" } }, memory);
  expect(before?.uncertain).not.toBe(true);
  expect(memory.workers.occurrence("v2:parent:call")?.uncertain).toBe(true);
});

test("native terminal report clocks retain provider provenance live and stored, including zero but never fallbacks", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  for (const kind of ["subagent", "shell"]) for (const stored of [false, true]) for (const noticeFirst of [false, true]) for (const clock of [40, 0, undefined, -1, NaN, Infinity]) {
    // A shell notice without a known tool launch is indistinguishable from
    // a user-shell note and intentionally cannot mint a background worker.
    if (kind === "shell" && noticeFirst) continue;
    const memory = createOpenCodeV2Memory();
    memory.workers.verifyChild("child", "parent");
    const part = { type: "tool", id: "call", name: kind, time: { created: 0, completed: 1 }, state: { status: "completed", input: { description: "Worker", command: "fixture" }, metadata: { status: "running", ...(kind === "shell" ? { shellID: "child" } : { sessionID: "child" }) } } };
    const payload = { description: "Worker", text: "Result", metadata: { source: kind, state: "completed", ...(kind === "shell" ? { shellID: "child", exit: 0 } : { childID: "child" }) } };
    const launch = () => stored
      ? normalizeStoredMessage({ id: "launch", type: "assistant", time: { created: 0 }, content: [part] }, false, { workers: memory.workers, parent: "parent" })
      : upserts(normalize({ id: "launch", type: "session.message.content.updated", created: 1, data: { sessionID: "parent", messageID: "launch", content: [part] } }, memory));
    const notice = () => stored
      ? normalizeStoredMessage({ id: "result", type: "synthetic", time: { created: clock }, ...payload }, false, { workers: memory.workers, parent: "parent" })
      : upserts(normalize({ id: "result-event", type: "session.inbox.enqueued", created: clock, data: { sessionID: "parent", inboxID: "result", item: { type: "synthetic", payload } } }, memory));
    if (!noticeFirst) launch();
    const reported = notice().find(item => item.type === "background_task");
    expect(reported).toBeDefined();
    const valid = clock !== undefined && Number.isFinite(clock) && clock >= 0;
    if (valid) expect(reported).toHaveProperty("terminalReportedAt", clock);
    else expect(reported).not.toHaveProperty("terminalReportedAt");
    expect(reported).not.toHaveProperty("completedAt");
    expect(reported).not.toHaveProperty("usage");
    if (noticeFirst) {
      const correlated = launch().find(item => item.type === "background_task");
      expect(correlated).toMatchObject({ status: "completed", resultId: "result" });
      if (valid) expect(correlated).toHaveProperty("terminalReportedAt", clock);
      else expect(correlated).not.toHaveProperty("terminalReportedAt");
    }
  }
});

test.each(["shell", "subagent"])("%s recovery uses stored delivery report time, not launcher end or an invented execution end", kind => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const memory = createOpenCodeV2Memory();
  memory.workers.verifyChild("child", "parent");
  const content = [{ type: "tool", id: "call", name: kind, time: { created: 10, completed: 12 }, state: { status: "completed", input: { description: "Worker", command: "fixture" }, metadata: { status: "running", ...(kind === "shell" ? { shellID: "child" } : { sessionID: "child" }) } } }];
  const payload = { text: "Result", metadata: { source: kind, state: "completed", ...(kind === "shell" ? { shellID: "child", exit: 0 } : { childID: "child" }) } };
  const launch = () => normalize({ id: "launch", type: "session.message.content.updated", created: 12, data: { sessionID: "parent", messageID: "launch", content } }, memory);
  const notice = (created?: number) => normalize({ id: "report-event", type: "session.inbox.enqueued", created, data: { sessionID: "parent", inboxID: "result", item: { type: "synthetic", payload } } }, memory);
  launch();
  const live = compactWorkers(upserts(notice(40)))[0];
  expect(live).toMatchObject({ since: 10, settledAt: 40, terminalReportedAt: 40 });
  expect(live?.completedAt).toBeUndefined();

  // A new projection is authoritative history recovery, not reuse of the live
  // receipt clock. V2 stores the report's later delivery time in this record.
  const recovered = createOpenCodeV2Memory();
  recovered.workers.verifyChild("child", "parent");
  const background = { workers: recovered.workers, parent: "parent" };
  normalizeStoredMessage({ id: "launch", type: "assistant", time: { created: 12 }, content }, false, background);
  const stored = normalizeStoredMessage({ id: "result", type: "synthetic", time: { created: 80 }, ...payload }, false, background);
  expect(compactWorkers(stored)[0]).toMatchObject({ since: 10, settledAt: 80, terminalReportedAt: 80 });
  expect(stored[0]).not.toHaveProperty("completedAt");

  const missing = createOpenCodeV2Memory();
  missing.workers.verifyChild("child", "parent");
  normalize({ id: "launch", type: "session.message.content.updated", created: 12, data: { sessionID: "parent", messageID: "launch", content } }, missing);
  const result = normalize({ id: "missing-time", type: "session.inbox.enqueued", data: { sessionID: "parent", inboxID: "result", item: { type: "synthetic", payload } } }, missing);
  const [fallback] = compactWorkers(upserts(result));
  expect(fallback).toMatchObject({ since: 10, settledAt: 10, state: "completed" });
  expect(fallback?.terminalReportedAt).toBeUndefined();
  expect(fallback?.completedAt).toBeUndefined();
});

test("a result-only native notice never presents receipt time as an unknown launch or finish", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  for (const stored of [false, true]) for (const clock of [undefined, 40]) {
    const memory = createOpenCodeV2Memory();
    memory.workers.verifyChild("child", "parent");
    const payload = { text: "Result", metadata: { source: "subagent", childID: "child", state: "completed" } };
    const items = stored
      ? normalizeStoredMessage({ id: "result", type: "synthetic", time: { created: clock }, ...payload }, false, { workers: memory.workers, parent: "parent" })
      : upserts(normalize({ id: "notice", type: "session.inbox.enqueued", created: clock, data: { sessionID: "parent", inboxID: "result", item: { type: "synthetic", payload } } }, memory));
    const [worker] = compactWorkers(items);
    expect(worker).toMatchObject({ since: 0, settledAt: clock ?? 0 });
    expect(worker?.completedAt).toBeUndefined();
    expect(worker?.terminalReportedAt).toBe(clock);
  }
});

describe("OpenCode 2.0.29 independent background lifecycle", () => {
  const fixture = JSON.parse(readFileSync(path.join(import.meta.dir, "../../../../tests/fixtures/opencode-v2/background-2.0.29.json"), "utf8"));
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  function launch() {
    const memory = createOpenCodeV2Memory();
    normalize({ type: "session.created", created: 10, location: { directory: WORKSPACE }, data: { sessionID: "ses_child", parentID: "ses_parent", title: "Check fixture" } }, memory);
    const event = normalize({ type: "session.message.content.updated", created: 30, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", messageID: "msg_launch", content: fixture.launch.content } }, memory);
    return { memory, event };
  }
  test("exhausted live correlation memory falls back to recovery instead of retaining partial occurrence facts", () => {
    const memory = createOpenCodeV2Memory({ backgroundEntries: 1 });
    normalize({ type: "session.created", created: 10, data: { sessionID: "ses_child", parentID: "ses_parent" } }, memory);
    normalize({ type: "session.message.content.updated", created: 30, data: { sessionID: "ses_parent", messageID: "msg_launch", content: fixture.launch.content } }, memory);
    const result = normalize({ type: "session.inbox.enqueued", created: 41, data: { sessionID: "ses_parent", inboxID: fixture.pending.id, item: fixture.pending } }, memory);
    // The event type still triggers scoped adapter recovery. A partially
    // retained child lifetime must not authorize a speculative settlement.
    expect(result.eventType).toBe("session.inbox.enqueued");
    expect(upserts(result)).toEqual([]);
  });
  test("a successful launcher leaves an independently running worker, not a finished report", () => {
    const { event } = launch();
    expect(upserts(event)).toContainEqual(expect.objectContaining({ id: "tool:call_worker", type: "tool", status: "completed" }));
    expect(upserts(event)).toContainEqual(expect.objectContaining({ type: "background_task", toolUseId: "call_worker", childConversationId: "ses_child", status: "running", description: "Check fixture" }));
    const worker = upserts(event).find(item => item.type === "background_task");
    expect(worker).not.toHaveProperty("summary");
  });
  test("native tool success, without a content restatement, starts the worker", () => {
    const memory = createOpenCodeV2Memory();
    const at = (type: string, data: Record<string, unknown>) => normalize({ type, created: 30, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", ...data } }, memory);
    at("session.created", { sessionID: "ses_child", parentID: "ses_parent" });
    at("session.tool.input.started", { id: "call_worker", name: "subagent" });
    at("session.tool.called", { id: "call_worker", input: fixture.launch.content[0].state.input });
    const result = at("session.tool.success", { id: "call_worker", ...fixture.launch.content[0].state });
    expect(upserts(result)).toContainEqual(expect.objectContaining({ type: "background_task", status: "running", description: "Check fixture" }));
  });
  test("a result arriving before the launcher remains readable and is retired when correlated", () => {
    const memory = createOpenCodeV2Memory();
    normalize({ type: "session.created", created: 10, location: { directory: WORKSPACE }, data: { sessionID: "ses_child", parentID: "ses_parent" } }, memory);
    const first = normalize({ type: "session.inbox.enqueued", created: 41, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", inboxID: fixture.pending.id, item: fixture.pending } }, memory);
    const provisional = upserts(first).find(item => item.type === "background_task");
    expect(provisional).toMatchObject({ status: "completed", summary: "Fixture checked.", childConversationId: "ses_child" });
    const later = normalize({ type: "session.message.content.updated", created: 50, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", messageID: "msg_launch", content: fixture.launch.content } }, memory);
    expect(later.updates).toContainEqual({ kind: "remove", itemId: provisional!.id });
    expect(upserts(later)).toContainEqual(expect.objectContaining({ type: "background_task", toolUseId: "call_worker", status: "completed", summary: "Fixture checked." }));
  });
  test("replayed progress and duplicate notices cannot reopen a settled occurrence or settle its continuation", () => {
    const { memory, event } = launch();
    const notice = { type: "session.inbox.enqueued", created: 41, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", inboxID: fixture.pending.id, item: fixture.pending } };
    normalize(notice, memory);
    const content = (message: typeof fixture.launch) => normalize({ type: "session.message.content.updated", created: 65, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", messageID: message.id, content: message.content } }, memory);
    const next = content(fixture.converted);
    expect(upserts(next)).toContainEqual(expect.objectContaining({ type: "background_task", toolUseId: "call_converted", status: "running" }));
    expect(upserts(normalize(notice, memory))).toEqual([]);
    const old = upserts(content(fixture.launch)).find(item => item.type === "background_task");
    // No stale running update is emitted; the canonical terminal row remains.
    expect(old === undefined || old.status === "completed").toBe(true);
    expect(upserts(event).find(item => item.type === "background_task")?.id).not.toBe(upserts(next).find(item => item.type === "background_task")?.id);
  });
  test("human lookalikes, invalid states and foreign child references never settle a worker", () => {
    const { memory } = launch();
    for (const metadata of [{ source: "subagent", childID: "ses_child", state: "future" }, { source: "subagent", childID: "ses_foreign", state: "completed" }, { source: "other", childID: "ses_child", state: "completed" }]) {
      const item = { type: "synthetic", payload: { text: fixture.pending.payload.text, metadata } };
      const event = normalize({ type: "session.inbox.enqueued", created: 41, data: { sessionID: "ses_parent", inboxID: "msg_bad", item } }, memory);
      expect(upserts(event).some(item => item.type === "background_task")).toBe(false);
    }
    expect(normalizeStoredMessage({ ...fixture.stored, type: "user" })).toEqual([expect.objectContaining({ type: "user_message", text: fixture.stored.text })]);
  });
  test("overlapping launch calls share one running worker without discarding either launcher", () => {
    const { memory } = launch();
    const other = structuredClone(fixture.launch);
    other.content[0].id = "call_join";
    other.content[0].time.created = 25;
    const event = normalize({ type: "session.message.content.updated", created: 35, data: { sessionID: "ses_parent", messageID: "msg_join", content: other.content } }, memory);
    expect(upserts(event)).toContainEqual(expect.objectContaining({ id: "tool:call_join", status: "completed" }));
    expect(upserts(event).filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ taskId: "v2:ses_parent:call_worker" })]);
    expect(upserts(event)).toContainEqual(expect.objectContaining({ toolUseIds: ["call_worker", "call_join"] }));
    normalize({ type: "session.inbox.enqueued", created: 41, data: { sessionID: "ses_parent", inboxID: fixture.pending.id, item: fixture.pending } }, memory);
    const replayed = normalize({ type: "session.message.content.updated", created: 50, data: { sessionID: "ses_parent", messageID: "msg_join", content: other.content } }, memory);
    expect(upserts(replayed)).toContainEqual(expect.objectContaining({ type: "background_task", taskId: "v2:ses_parent:call_worker", status: "completed", resultId: "msg_result" }));
  });
  test("an uncorrelated notification after a child restarted keeps both occurrences uncertain", () => {
    const { memory } = launch();
    normalize(fixture.terminal, memory);
    const next = normalize({ type: "session.message.content.updated", created: 60, data: { sessionID: "ses_parent", messageID: fixture.converted.id, content: fixture.converted.content } }, memory);
    expect(upserts(next)).toContainEqual(expect.objectContaining({ type: "background_task", toolUseId: "call_worker", stateUncertain: true }));
    expect(upserts(next)).toContainEqual(expect.objectContaining({ type: "background_task", toolUseId: "call_converted", status: "running" }));
    // No call/generation identity travels with this notice. Delivery order
    // alone cannot distinguish a delayed first result from the newer run.
    const notice = normalize({ type: "session.inbox.enqueued", created: 70, data: { sessionID: "ses_parent", inboxID: fixture.pending.id, item: fixture.pending } }, memory);
    const workers = upserts(notice).filter(item => item.type === "background_task");
    expect(workers.filter(item => item.status === "running")).toEqual([
      expect.objectContaining({ toolUseId: "call_worker", stateUncertain: true }),
      expect.objectContaining({ toolUseId: "call_converted", stateUncertain: true }),
    ]);
    expect(workers.filter(item => item.status === "completed")).toEqual([expect.objectContaining({ summary: "Fixture checked.", childConversationId: "ses_child" })]);
  });
  test("a converted shell is tracked without input.background and nonzero completion is failed", () => {
    const memory = createOpenCodeV2Memory();
    const event = normalize({ type: "session.message.content.updated", created: 80, data: { sessionID: "ses_parent", messageID: "msg_shell", content: fixture.shell.content } }, memory);
    expect(upserts(event)).toContainEqual(expect.objectContaining({ type: "background_task", taskType: "shell", toolUseId: "call_shell", status: "running" }));
    const result = normalize({ type: "session.inbox.enqueued", created: 90, data: { sessionID: "ses_parent", inboxID: "msg_shell_result", item: { type: "synthetic", payload: { text: '<shell id="sh_fixture" state="completed" command="printf fixture">\nfixture\n\nExited with code 1\n</shell>', metadata: { source: "shell", shellID: "sh_fixture", jobID: "sh_fixture", state: "completed", exit: 1, truncated: false } } } } }, memory);
    expect(upserts(result)).toEqual([expect.objectContaining({ type: "background_task", status: "failed", summary: "fixture\n\nExited with code 1" })]);
  });
  for (const [facts, status] of [[{ exit: 0 }, "completed"], [{ signal: "SIGTERM" }, "failed"], [{ timeout: true }, "failed"], [{ exit: "zero" }, undefined]] as const) {
    test(`shell completion respects exit/signal/timeout facts ${JSON.stringify(facts)}`, () => {
      const memory = createOpenCodeV2Memory();
      normalize({ type: "session.message.content.updated", created: 80, data: { sessionID: "ses_parent", messageID: "msg_shell", content: fixture.shell.content } }, memory);
      const result = normalize({ type: "session.inbox.enqueued", created: 90, data: { sessionID: "ses_parent", inboxID: "shell_result", item: { type: "synthetic", payload: { text: "Shell report", metadata: { source: "shell", shellID: "sh_fixture", state: "completed", ...facts } } } } }, memory);
      expect(upserts(result).filter(item => item.type === "background_task").map(item => item.status)).toEqual(status ? [status] : []);
    });
  }
  test("ordinary user-shell notes never become background tasks", () => {
    const memory = createOpenCodeV2Memory();
    const notice = normalize({ type: "session.inbox.enqueued", created: 90, data: { sessionID: "ses_parent", inboxID: "user_shell_result", item: { type: "synthetic", payload: { text: "User shell output", metadata: { source: "shell", shellID: "sh_unlaunched", state: "completed", exit: 0 } } } } }, memory);
    expect(upserts(notice)).toEqual([]);
  });
  test("malformed child identities cannot establish notification authorship", () => {
    for (const child of ["", "bad\nidentity", "x".repeat(513)]) {
      const memory = createOpenCodeV2Memory();
      normalize({ type: "session.created", created: 10, data: { sessionID: child, parentID: "ses_parent" } }, memory);
      const notice = normalize({ type: "session.inbox.enqueued", created: 41, data: { sessionID: "ses_parent", inboxID: "notice", item: { type: "synthetic", payload: { text: "Untrusted", metadata: { source: "subagent", childID: child, state: "completed" } } } } }, memory);
      expect(upserts(notice).some(item => item.type === "background_task")).toBe(false);
    }
  });
  test("a delayed older result cannot settle a later launch when its original launcher was not streamed", () => {
    const memory = createOpenCodeV2Memory();
    normalize({ type: "session.created", created: 10, data: { sessionID: "ses_child", parentID: "ses_parent" } }, memory);
    normalize({ type: "session.message.content.updated", created: 60, data: { sessionID: "ses_parent", messageID: fixture.converted.id, content: fixture.converted.content } }, memory);
    const notice = normalize({ type: "session.inbox.enqueued", created: 41, data: { sessionID: "ses_parent", inboxID: fixture.pending.id, item: fixture.pending } }, memory);
    expect(upserts(notice).filter(item => item.type === "background_task" && item.status === "completed")).toEqual([expect.objectContaining({ resultId: "msg_result", taskId: "v2:ses_parent:notification:msg_result" })]);
    expect(upserts(notice).some(item => item.type === "background_task" && item.toolUseId === "call_converted" && item.status !== "running")).toBe(false);
  });
  for (const [state, status, report] of [["completed", "completed", "Fixture checked."], ["error", "failed", "Fixture failed."], ["cancelled", "stopped", "Subagent cancelled"]]) {
    test(`a metadata-authenticated ${state} report settles only the worker`, () => {
      const { memory, event } = launch();
      const item = structuredClone(fixture.pending);
      item.payload.metadata.state = state;
      item.payload.text = `<subagent sessionID="ses_child" state="${state}" description="Check fixture">\n${report}\n</subagent>`;
      const result = normalize({ type: "session.inbox.enqueued", created: 41, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", inboxID: item.id, item } }, memory);
      const worker = upserts(event).find(item => item.type === "background_task");
      expect(upserts(result)).toEqual([expect.objectContaining({ id: worker?.id, type: "background_task", status, summary: report })]);
      expect(result.updates.some(update => update.kind === "status" || update.kind === "inbox")).toBe(false);
    });
  }
});

describe("OpenCode 2.x normalization: a real turn", () => {
  const { normalized, byType } = run(FIXTURES.turnWithPermissionAndTool);

  test("nothing in a real 2.x turn is unrecognized", () => {
    expect(normalized.filter(entry => entry.outcome === "unrecognized").map(entry => entry.eventType)).toEqual([]);
    expect(normalized.filter(entry => entry.outcome === "unparseable").map(entry => entry.eventType)).toEqual([]);
  });

  test("the running total and the step stream are ignored, not dropped", () => {
    for (const type of ["session.usage.updated", "session.instructions.updated", "session.step.streamed"]) {
      expect(byType(type).map(entry => entry.outcome)).toEqual(byType(type).map(() => "ignored"));
    }
  });

  test("session creation is a lifecycle event scoped to the workspace", () => {
    const [created] = byType("session.created");
    expect(created?.sessionLifecycle).toEqual({ kind: "created", id: created!.conversationId!, directory: WORKSPACE, title: "capture4" });
  });

  test("an enqueued prompt is pending until delivered, when it is the user's message keyed by its inbox id", () => {
    // Steering (opencode-v2-steering D4): the enqueue carries no timeline
    // row, only the pending delta; the row lands with the delivery.
    const [first] = byType("session.inbox.enqueued");
    expect(upserts(first!)).toEqual([]);
    expect(first?.updates).toEqual([{ kind: "inbox", delta: { kind: "pending", id: expect.stringMatching(/^msg_/), text: "Read the file /etc/hosts using the read tool and reply with its first line only.", delivery: "steer", at: 1790075148437 } }]);
    const [delivered] = byType("session.inbox.delivered");
    const [item] = upserts(delivered!);
    expect(item).toMatchObject({ type: "user_message", text: "Read the file /etc/hosts using the read tool and reply with its first line only.", createdAt: 1790075148446 });
    expect(item?.id).toMatch(/^message:msg_/);
    expect((item as { requestId?: string }).requestId).toBe(item!.id.slice("message:".length));
    expect(delivered?.updates[0]).toEqual({ kind: "inbox", delta: { kind: "settled", id: item!.id.slice("message:".length), outcome: "delivered" } });
  });

  test("a skill turn reads as its mention text, live and from history", () => {
    const skills = [{ id: "openspec-apply-change", name: "openspec-apply-change", text: "# Apply", mention: { start: 0, end: 22, text: "@openspec-apply-change" } }];
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const memory = createOpenCodeV2Memory();
    normalize({ id: "evt_sk", created: 1_789_999_999_000, type: "session.inbox.enqueued", location: { directory: WORKSPACE }, data: { sessionID: "ses_sk", inboxID: "msg_sk", item: { type: "user", payload: { text: "@openspec-apply-change my-change", skills }, delivery: "queue" } } }, memory);
    const live = normalize({ id: "evt_skd", created: 1_789_999_999_001, type: "session.inbox.delivered", location: { directory: WORKSPACE }, data: { sessionID: "ses_sk", inboxID: "msg_sk" } }, memory);
    expect(upserts(live!)[0]).toMatchObject({ id: "message:msg_sk", type: "user_message", text: "@openspec-apply-change my-change" });
    const stored = normalizeStoredMessage({ id: "msg_sk", type: "user", time: { created: 1 }, text: "@openspec-apply-change my-change", skills });
    expect(stored).toEqual([{ id: "message:msg_sk", type: "user_message", createdAt: 1, text: "@openspec-apply-change my-change" }]);
  });

  test("execution lifecycle drives the conversation status", () => {
    expect(byType("session.execution.started")[0]?.updates).toEqual([{ kind: "status", status: "running" }]);
    expect(byType("session.execution.succeeded")[0]?.updates).toEqual([{ kind: "status", status: "completed" }]);
  });

  test("reasoning and text stream under message-and-ordinal identities", () => {
    const [delta] = byType("session.reasoning.delta");
    const update = delta!.updates[0];
    expect(update).toMatchObject({ kind: "text", mode: "incremental" });
    if (update?.kind !== "text") throw new Error("expected a text update");
    expect(update.itemId).toMatch(/^reasoning:msg_[A-Za-z0-9]+:reasoning:0$/);
    expect(update.item).toMatchObject({ type: "reasoning", status: "running" });

    const [ended] = byType("session.reasoning.ended");
    expect(ended!.updates[0]).toMatchObject({ kind: "text", mode: "cumulative", item: { status: "completed" } });

    const [textDelta] = byType("session.text.delta");
    expect(textDelta!.updates[0]).toMatchObject({ kind: "text", mode: "incremental", text: "`##`" });
    if (textDelta!.updates[0]?.kind !== "text") throw new Error("expected a text update");
    expect(textDelta!.updates[0].itemId).toMatch(/^part:msg_[A-Za-z0-9]+:text:0$/);
    // Text and reasoning ordinals are numbered independently, so one message
    // streams a text 0 and a reasoning 0; their reconciler identities must
    // not meet, or the answer accumulates the thinking.
    const identities = (type: string) => byType(type).flatMap(entry => entry.updates.flatMap(update => update.kind === "text" ? [update.identity] : []));
    const reasoning = new Set(identities("session.reasoning.delta"));
    expect(identities("session.text.delta").some(identity => reasoning.has(identity))).toBe(false);
    const [textEnded] = byType("session.text.ended");
    expect(textEnded!.updates[0]).toMatchObject({ kind: "upsert", item: { type: "assistant_message", markdown: "`##`" } });
    const endedUpdate = textEnded!.updates[0]!;
    if (endedUpdate.kind !== "upsert") throw new Error("expected authoritative text-end upsert");
    expect((endedUpdate.item as typeof endedUpdate.item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
    expect(endedUpdate.item).not.toHaveProperty("completedAt");
  });

  test("a tool call is named from its input announcement and settles with its output", () => {
    const [called] = byType("session.tool.called");
    const [tool] = upserts(called!);
    expect(tool).toMatchObject({ type: "tool", name: "read", status: "running", input: JSON.stringify({ path: "/etc/hosts" }) });
    expect(tool?.id).toMatch(/^tool:call_/);
    expect(byType("session.tool.input.started")[0]?.outcome).toBe("ignored");

    const [success] = byType("session.tool.success");
    const [done] = upserts(success!);
    expect(done).toMatchObject({ id: tool!.id, type: "tool", name: "read", status: "completed" });
    expect((done as { output?: string }).output).toContain("localhost");
    expect((done as { completedAt?: number }).completedAt).toBeGreaterThan(0);
  });

  test("a permission round-trip reads as it does on 1.x", () => {
    const [asked] = byType("permission.asked");
    const [request] = upserts(asked!);
    expect(request).toMatchObject({
      type: "permission",
      status: "pending",
      action: "external_directory",
      resources: ["/etc/*"],
      alwaysPatterns: ["/etc/*"],
    });
    expect(request?.id).toMatch(/^permission:per_/);
    const [replied] = byType("permission.replied");
    const [resolved] = upserts(replied!);
    expect(resolved).toMatchObject({ id: request!.id, type: "permission", status: "resolved", outcome: "approved-once" });
  });

  // A tool-raised request names the call it belongs to; the 2.0.13 capture
  // asked for an external directory from a `read` call.
  test("a permission names the tool row of the call it belongs to", () => {
    const [asked] = byType("permission.asked");
    const [called] = byType("session.tool.called");
    const [request] = upserts(asked!);
    const [row] = upserts(called!);
    expect(row?.type).toBe("tool");
    expect(request).toMatchObject({ sourceToolId: row!.id });
  });

  test("a finished zero-token step hides the previous reading live and in history", () => {
    const previous = normalizeStoredMessage({ type: "assistant", id: "a", tokens: { input: 100 }, time: { created: 1, completed: 2 } });
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const live = normalize({ type: "session.step.ended", created: 4, data: { sessionID: "s", assistantMessageID: "b", finish: "stop", cost: 0, tokens } });
    const stored = { type: "assistant", id: "b", time: { created: 3, completed: 4 }, cost: 0 };
    for (const rows of [upserts(live), normalizeStoredMessage({ ...stored, tokens })]) {
      expect(contextReadout([...previous, ...rows], [], undefined, "total")).toBeUndefined();
    }
    expect(contextReadout([...previous, ...normalizeStoredMessage(stored)], [], undefined, "total")?.used).toBe(100);
  });

  test("a step's end carries the message's own usage, model, agent, and prompt", () => {
    const [stepEnded] = byType("session.step.ended");
    const carrier = upserts(stepEnded!).find(item => item.id.startsWith("usage:"));
    expect(carrier).toMatchObject({
      type: "assistant_message",
      markdown: "",
      usage: { input: expect.any(Number), output: expect.any(Number), reasoning: expect.any(Number), cacheRead: expect.any(Number), cacheWrite: 0, costUsd: 0 },
      model: { providerId: "opencode", modelId: "mimo-v2.6-flash-free" },
      agent: "build",
    });
    const messageId = carrier!.id.slice("usage:".length);
    expect(stepEnded?.assistantUsage).toMatchObject({ messageId, usage: expect.any(Object) });
    expect(stepEnded?.assistantUsage?.promptId).toMatch(/^msg_/);
    // The step's start attributed the model to the message before any usage.
    const [stepStarted] = byType("session.step.started");
    expect(stepStarted?.assistantModel).toMatchObject({ messageId, model: "mimo-v2.6-flash-free", promptId: stepEnded?.assistantUsage?.promptId });
  });
});

describe("OpenCode 2.x normalization: the session inbox (steering)", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE);
  const files = [{ mime: "image/png", name: "shot.png", source: { type: "uri", uri: "file:///tmp/uatu/11111111-2222-4333-8444-555555555555.png" } }];
  const enqueued = (inboxID: string, item: Record<string, unknown>, created = 10) => ({ id: `evt_${inboxID}`, created, type: "session.inbox.enqueued", location: { directory: WORKSPACE }, data: { sessionID: "ses_i", inboxID, item } });
  const delivered = (inboxID: string, created = 20) => ({ id: `evt_${inboxID}_d`, created, type: "session.inbox.delivered", location: { directory: WORKSPACE }, data: { sessionID: "ses_i", inboxID } });

  test("an enqueued user entry is a pending delta with its text, attachments, delivery, and time — and no timeline row", () => {
    const event = normalize(enqueued("msg_p", { type: "user", payload: { text: "steer me", files }, delivery: "steer" }, 10), createOpenCodeV2Memory());
    expect(event.outcome).toBe("handled");
    expect(event.conversationId).toBe("ses_i");
    expect(event.updates).toEqual([{ kind: "inbox", delta: {
      kind: "pending", id: "msg_p", text: "steer me", delivery: "steer", at: 10,
      attachments: [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }],
    } }]);
  });

  test("synthetic, compaction, and move entries yield no pending delta; synthetic keeps its notice", () => {
    const memory = createOpenCodeV2Memory();
    const synthetic = normalize(enqueued("msg_s", { type: "synthetic", payload: { text: "a note" }, delivery: "steer" }), memory);
    expect(synthetic.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "notice:msg_s", type: "notice", message: "a note" }) }]);
    const compaction = normalize(enqueued("msg_c", { type: "compaction", payload: {}, delivery: "queue" }), memory);
    expect(compaction.updates).toEqual([]);
    const move = normalize(enqueued("msg_m", { type: "move", payload: { location: { directory: "/elsewhere" } }, delivery: "queue" }), memory);
    expect(move.updates).toEqual([]);
    // Their deliveries settle nothing the dock lists and add no row.
    for (const id of ["msg_s", "msg_c", "msg_m"]) {
      const settled = normalize(delivered(id), memory);
      expect(settled.updates).toEqual([{ kind: "inbox", delta: { kind: "settled", id, outcome: "delivered" } }]);
    }
  });

  test("delivery upserts the remembered message with the same id and requestId, timed at delivery", () => {
    const memory = createOpenCodeV2Memory();
    normalize(enqueued("msg_p", { type: "user", payload: { text: "steer me", files }, delivery: "steer" }, 10), memory);
    const event = normalize(delivered("msg_p", 25), memory);
    expect(event.outcome).toBe("handled");
    expect(event.updates).toEqual([
      { kind: "inbox", delta: { kind: "settled", id: "msg_p", outcome: "delivered" } },
      { kind: "upsert", item: { id: "message:msg_p", type: "user_message", createdAt: 25, text: "steer me", requestId: "msg_p", attachments: [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }] } },
    ]);
    // The memory is consumed: a repeated delivery adds no second row, and
    // the delivered prompt is now the one an assistant message answers.
    expect(normalize(delivered("msg_p", 26), memory).updates).toEqual([{ kind: "inbox", delta: { kind: "settled", id: "msg_p", outcome: "delivered" } }]);
    expect(memory.prompts.get("ses_i")).toBe("msg_p");
  });

  test("a delivery the memory never saw settles without a row; history supplies it", () => {
    const event = normalize(delivered("msg_unknown"), createOpenCodeV2Memory());
    expect(event.updates).toEqual([{ kind: "inbox", delta: { kind: "settled", id: "msg_unknown", outcome: "delivered" } }]);
  });

  test("a cancellation settles as cancelled with no timeline item", () => {
    const memory = createOpenCodeV2Memory();
    normalize(enqueued("msg_x", { type: "user", payload: { text: "never mind" }, delivery: "steer" }), memory);
    const event = normalize({ id: "evt_x_c", created: 30, type: "session.inbox.cancelled", location: { directory: WORKSPACE }, data: { sessionID: "ses_i", inboxID: "msg_x" } }, memory);
    expect(event.outcome).toBe("handled");
    expect(event.updates).toEqual([{ kind: "inbox", delta: { kind: "settled", id: "msg_x", outcome: "cancelled" } }]);
    // Forgotten: a later delivery of the same id has nothing to show.
    expect(normalize(delivered("msg_x"), memory).updates).toEqual([{ kind: "inbox", delta: { kind: "settled", id: "msg_x", outcome: "delivered" } }]);
  });

  test("a delivery change is a delivery delta", () => {
    const event = normalize({ id: "evt_dc", created: 30, type: "session.inbox.delivery.changed", location: { directory: WORKSPACE }, data: { sessionID: "ses_i", inboxID: "msg_x", delivery: "queue" } }, createOpenCodeV2Memory());
    expect(event.outcome).toBe("handled");
    expect(event.updates).toEqual([{ kind: "inbox", delta: { kind: "delivery", id: "msg_x", delivery: "queue" } }]);
  });

  test("another directory's inbox yields nothing", () => {
    const foreign = normalize({ ...enqueued("msg_f", { type: "user", payload: { text: "x" }, delivery: "steer" }), location: { directory: "/elsewhere" } }, createOpenCodeV2Memory());
    expect(foreign.updates).toEqual([]);
    expect(foreign.outcome).toBe("ignored");
  });
});

describe("OpenCode 2.x normalization: forms, shell, lifecycle", () => {
  const { byType } = run(FIXTURES.formsShellRenameDelete);

  test("a rename is a sparse lifecycle update: the workspace directory and the title, no claim on parentage", () => {
    const [renamed] = byType("session.renamed");
    expect(renamed?.outcome).toBe("handled");
    expect(renamed?.sessionLifecycle).toEqual({ kind: "updated", id: renamed!.conversationId!, directory: WORKSPACE, title: "captured", sparse: true });
  });

  test("a synthetic note is a notice; a shell transcript's note is not repeated", () => {
    const [note, shellNote] = byType("session.inbox.enqueued");
    expect(upserts(note!)).toEqual([expect.objectContaining({ type: "notice", level: "info", message: "a synthetic note" })]);
    expect(shellNote?.updates).toEqual([]);
    expect(shellNote?.outcome).toBe("ignored");
  });

  test("a user-run shell command is a command item from start to exit", () => {
    const [started] = byType("session.shell.started");
    expect(upserts(started!)).toEqual([expect.objectContaining({ id: expect.stringMatching(/^command:sh_/), type: "command", command: "echo hello-from-shell", status: "running" })]);
    const [ended] = byType("session.shell.ended");
    const [item] = upserts(ended!);
    expect(item).toMatchObject({ type: "command", command: "echo hello-from-shell", status: "completed", output: "hello-from-shell\n", exitCode: 0 });
    expect((item as { completedAt?: number }).completedAt).toBeGreaterThan(0);
  });

  test("a form is one structured question per field, answered once, in field order", () => {
    const [created, cancelled] = byType("form.created");
    const [question] = upserts(created!);
    expect(question).toMatchObject({
      type: "question",
      status: "pending",
      intro: "Pick one",
      questions: [
        { prompt: "Which?", options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiple: false, allowFreeForm: true },
        { prompt: "Several", options: [{ label: "X", description: "" }, { label: "Y", description: "" }], multiple: true, allowFreeForm: false },
        { prompt: "Say more", options: [], multiple: false, allowFreeForm: true },
      ],
    });
    expect(question?.id).toMatch(/^question:frm_/);
    const [replied] = byType("form.replied");
    expect(upserts(replied!)).toEqual([expect.objectContaining({ id: question!.id, type: "question", status: "resolved", outcome: { kind: "answered", answers: [["a"], ["x", "y"], ["hi"]] } })]);

    const [boolean] = upserts(cancelled!);
    expect((boolean as { questions: unknown[] }).questions).toEqual([
      { prompt: "Yes?", header: "", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiple: false, allowFreeForm: false, optional: true },
    ]);
    const [rejected] = byType("form.cancelled");
    expect(upserts(rejected!)).toEqual([expect.objectContaining({ id: boolean!.id, status: "resolved", outcome: { kind: "rejected" } })]);
  });

  test("a Stop is an aborted step with no failure to show; the interrupted execution ends the turn", () => {
    const [failed] = byType("session.step.failed");
    expect(failed?.updates).toEqual([]);
    expect(byType("session.execution.interrupted")[0]?.updates).toEqual([{ kind: "status", status: "interrupted" }]);
  });

  test("a deletion is a lifecycle event", () => {
    const [deleted] = byType("session.deleted");
    expect(deleted?.sessionLifecycle).toEqual({ kind: "deleted", id: deleted!.conversationId!, directory: WORKSPACE, title: "", sparse: true });
  });
});

describe("OpenCode 2.x normalization: compaction, switches, interrupted tools", () => {
  test("compaction is marked in place, and its failure is a warning", () => {
    const { byType } = run(FIXTURES.compactionFailedAndAgentSwitch);
    const [started] = upserts(byType("session.compaction.started")[0]!);
    const [failed] = upserts(byType("session.compaction.failed")[0]!);
    expect(started).toEqual(expect.objectContaining({ type: "notice", message: "Compacting conversation context…" }));
    expect(failed).toEqual(expect.objectContaining({ type: "notice", level: "warning", message: expect.stringContaining("Compaction failed") }));
    // One row: the failure replaces the marker instead of standing beside it.
    expect(failed!.id).toBe(started!.id);
    expect(started!.id).toMatch(/^notice:compaction:msg_/);
    expect(byType("session.agent.selected")[0]?.configuration).toEqual({ mode: "plan" });
  });

  test("a compaction that finishes summarizes in place", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const started = normalize({ id: "evt_b", created: 1_789_999_999_000, type: "session.compaction.started", location: { directory: WORKSPACE }, data: { sessionID: "ses_c", reason: "manual", recent: "", inputID: "msg_in" } });
    const ended = normalize({ id: "evt_c", created: 1_790_000_000_000, type: "session.compaction.ended", location: { directory: WORKSPACE }, data: { sessionID: "ses_c", reason: "manual", text: "Earlier turns, summarized.", recent: "msg_x", inputID: "msg_in" } });
    expect(upserts(ended)[0]?.id).toBe(upserts(started)[0]?.id);
    expect(upserts(ended)).toEqual([expect.objectContaining({ type: "notice", code: "context-compacted", message: "Earlier turns, summarized." })]);
    for (const status of ["running", "failed", "completed"]) {
      const [notice] = normalizeStoredMessage({ type: "compaction", id: "msg_in", time: { created: 1 }, status });
      expect(notice?.type === "notice" && notice.code === "context-compacted").toBe(status === "completed");
    }
  });

  test("a model switch replaces the model and carries its variant", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const selected = normalize({ id: "evt_m", created: 1, type: "session.model.selected", location: { directory: WORKSPACE }, data: { sessionID: "ses_m", model: { id: "mimo-v2.6-flash-free", providerID: "opencode", variant: "high" } } });
    expect(selected.configuration).toEqual({ model: { providerId: "opencode", modelId: "mimo-v2.6-flash-free" }, variant: "high" });
    expect(selected.replaceModel).toBe(true);
  });

  test("a tool interrupted before its name was seen still settles as failed", () => {
    const { byType } = run(FIXTURES.interruptedTool);
    const [failed] = byType("session.tool.failed");
    expect(upserts(failed!)).toEqual([expect.objectContaining({ id: expect.stringMatching(/^tool:call_/), type: "tool", status: "failed", error: "Tool execution interrupted" })]);
  });

  test("the revert lifecycle is carried as such", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const base = { created: 1, location: { directory: WORKSPACE } };
    expect(normalize({ ...base, id: "e1", type: "session.revert.staged", data: { sessionID: "ses_r", revert: { messageID: "msg_1" } } }).revertLifecycle).toBe("staged");
    expect(normalize({ ...base, id: "e2", type: "session.revert.committed", data: { sessionID: "ses_r", to: "msg_1" } }).revertLifecycle).toBe("committed");
    expect(normalize({ ...base, id: "e3", type: "session.revert.cleared", data: { sessionID: "ses_r" } }).revertLifecycle).toBe("cleared");
  });
});

describe("OpenCode 2.x normalization: scoping and restatement", () => {
  test("another directory's activity yields nothing and is not counted as unrecognized", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const foreign = normalize({ id: "evt_f", created: 1, type: "session.text.delta", location: { directory: "/somewhere/else" }, data: { sessionID: "ses_f", assistantMessageID: "msg_f", ordinal: 0, delta: "not ours" } });
    expect(foreign).toEqual({ conversationId: undefined, updates: [], outcome: "ignored", eventType: "session.text.delta" });
  });

  test("an unknown type is counted as unrecognized", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    expect(normalize({ id: "evt_u", created: 1, type: "session.future.thing", data: { sessionID: "ses_u" } })).toMatchObject({ conversationId: "ses_u", updates: [], outcome: "unrecognized", eventType: "session.future.thing" });
  });

  test("a form's external, conditional, and hidden fields are not asked, and answers fold on the rest", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const memory = createOpenCodeV2Memory();
    const base = { created: 5, location: { directory: WORKSPACE } };
    const created = normalize({ ...base, id: "e1", type: "form.created", data: { form: { id: "frm_f", sessionID: "ses_f", title: "Setup", fields: [
      { key: "login", type: "external", url: "https://example.test/login", title: "Sign in" },
      { key: "region", type: "string", title: "Region", options: [{ value: "eu", label: "EU" }] },
      { key: "zone", type: "string", title: "Zone", when: [{ key: "region", op: "eq", value: "eu" }] },
      { key: "token", type: "string", hidden: true, default: "abc" },
    ] } } }, memory);
    const [question] = upserts(created);
    expect(question).toMatchObject({ type: "question", questions: [{ prompt: "Region" }] });
    const replied = normalize({ ...base, id: "e2", type: "form.replied", data: { id: "frm_f", sessionID: "ses_f", answer: { login: "done", region: "eu", zone: "z1", token: "abc" } } }, memory);
    expect(upserts(replied)[0]).toMatchObject({ status: "resolved", outcome: { kind: "answered", answers: [["eu"]] } });
  });

  test("a form with no supported field is still a card: one cancel option, the external URL as its link, and valid on the wire", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const created = normalize({ created: 5, location: { directory: WORKSPACE }, id: "e1", type: "form.created", data: { form: { id: "frm_x", sessionID: "ses_x", title: "Sign in", fields: [
      { key: "login", type: "external", url: "https://example.test/login", title: "Sign in" },
    ] } } });
    const [card] = upserts(created);
    expect(card).toMatchObject({ type: "question", status: "pending", intro: "Sign in", link: "https://example.test/login", questions: [{ prompt: "This form can't be completed here", options: [{ label: "Cancel this form" }], allowFreeForm: false }] });
    // The exact failure this guards: an empty question list fails the whole conversation load.
    expect(() => parseConversationItem(card)).not.toThrow();
  });

  test("a failed step and the turn's own failure make one red row, not two", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const memory = createOpenCodeV2Memory();
    const base = { created: 5, location: { directory: WORKSPACE } };
    const at = (type: string, data: Record<string, unknown>) => normalize({ ...base, id: `e_${type}`, type, data: { sessionID: "ses_f", ...data } }, memory);
    at("session.execution.started", {});
    const step = at("session.step.failed", { assistantMessageID: "msg_f", error: { type: "unknown", message: "boom" } });
    expect(upserts(step)).toEqual([expect.objectContaining({ type: "notice", level: "error", message: "boom" })]);
    const turn = at("session.execution.failed", { error: { type: "unknown", message: "boom" } });
    expect(turn.updates).toEqual([{ kind: "status", status: "failed", message: "boom" }]);
    // A turn that fails on its own, or with a different message, still says so.
    at("session.execution.started", {});
    expect(upserts(at("session.execution.failed", { error: { type: "provider.no-route", message: "Model unavailable" } })))
      .toEqual([expect.objectContaining({ type: "notice", level: "error", message: "Model unavailable" })]);
  });

  test("a scheduled retry puts a failed step's turn back among the live ones", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const memory = createOpenCodeV2Memory();
    const base = { created: 5, location: { directory: WORKSPACE } };
    const at = (type: string, data: Record<string, unknown>) => normalize({ ...base, id: `e_${type}`, type, data: { sessionID: "ses_r", ...data } }, memory);
    at("session.execution.started", {});
    const failed = at("session.step.failed", { assistantMessageID: "msg_r", error: { type: "rate-limit", message: "Rate limited" } });
    const expectedFailedStatus: Extract<NormalizedProviderUpdate, { kind: "status" }> & ChatStatusLiveness = {
      kind: "status", status: "failed", message: "Rate limited", [CHAT_TURN_CONTINUES]: true,
    };
    expect(failed.updates).toContainEqual(expectedFailedStatus);
    const failedStatus = failed.updates.find(update => update.kind === "status");
    if (failedStatus?.kind !== "status") throw new Error("expected failed step status");
    expect(isVisualTurnLive(failedStatus as typeof failedStatus & ChatStatusLiveness)).toBe(true);
    const retry = at("session.retry.scheduled", { message: "Retrying in 3s" });
    expect(retry.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ type: "notice", level: "warning", message: "Retrying in 3s" }) },
      { kind: "status", status: "retrying" },
    ]);
    const terminal = at("session.execution.failed", { error: { message: "Rate limited" } }).updates.find(update => update.kind === "status");
    if (terminal?.kind !== "status") throw new Error("expected execution failure");
    expect(terminal).toEqual({ kind: "status", status: "failed", message: "Rate limited" });
    expect(isVisualTurnLive(terminal)).toBe(false);
    expect((failedStatus as typeof failedStatus & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBe(true);
  });

  test("a stored assistant record ended by a Stop carries no failure notice; a real error still does", () => {
    const stored = (error: Record<string, unknown>) => normalizeStoredMessage({ id: "msg_st", type: "assistant", time: { created: 1 }, content: [], error });
    expect(stored({ type: "aborted", message: "Step interrupted" }).filter(item => item.type === "notice")).toEqual([]);
    expect(stored({ type: "unknown", message: "boom" }).filter(item => item.type === "notice")).toEqual([expect.objectContaining({ level: "error", message: "boom" })]);
  });

  test("a stored system record is silent", () => {
    expect(normalizeStoredMessage({ id: "msg_sys", type: "system", time: { created: 1 }, text: "You are a careful agent." })).toEqual([]);
  });

  test("a content restatement lands on the streamed identities", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const memory = createOpenCodeV2Memory();
    const base = { created: 5, location: { directory: WORKSPACE } };
    const streamed = normalize({ ...base, id: "e1", type: "session.text.delta", data: { sessionID: "ses_s", assistantMessageID: "msg_s", ordinal: 0, delta: "hel" } }, memory);
    const restated = normalize({ ...base, id: "e2", type: "session.message.content.updated", data: { sessionID: "ses_s", messageID: "msg_s", content: [
      { type: "reasoning", text: "thinking", time: { created: 1, completed: 3 } },
      { type: "text", text: "hello" },
      { type: "tool", id: "call_1", name: "shell", state: { status: "completed", input: { command: "echo hi" }, content: [{ type: "text", text: "hi\n" }], metadata: { exit: 0 } }, time: { completed: 4 } },
    ] } }, memory);
    const streamedText = streamed.updates[0];
    if (streamedText?.kind !== "text") throw new Error("expected a text update");
    expect(restated.updates).toEqual([
      expect.objectContaining({ kind: "text", itemId: "reasoning:msg_s:reasoning:0", identity: "msg_s:reasoning:0", mode: "cumulative", text: "thinking", item: expect.objectContaining({ type: "reasoning", status: "completed", durationMs: 2 }) }),
      expect.objectContaining({ kind: "text", itemId: streamedText.itemId, identity: streamedText.identity, mode: "cumulative", text: "hello" }),
      { kind: "upsert", item: expect.objectContaining({ id: "tool:call_1", type: "command", command: "echo hi", status: "completed", output: "hi\n", exitCode: 0, completedAt: 4 }) },
    ]);
  });
});

describe("OpenCode normalization reports parts it skips", () => {
  test("2.x: a content restatement reports an unread part type and still renders the rest", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const restated = normalize({ created: 5, location: { directory: WORKSPACE }, id: "e1", type: "session.message.content.updated", data: { sessionID: "ses_s", messageID: "msg_s", content: [
      { type: "snapshot", snapshot: "private-tree-hash" },
      { type: "text", text: "hello" },
    ] } }, createOpenCodeV2Memory());
    expect(restated.outcome).toBe("handled");
    expect(restated.skippedBlocks).toEqual(["snapshot"]);
    expect(restated.updates).toEqual([expect.objectContaining({ kind: "text", text: "hello" })]);
    expect(JSON.stringify(restated)).not.toContain("private-tree-hash");
  });

  test("1.x: a live part of an unread type is reported, not silently dropped", () => {
    const normalized = normalizeV1({ type: "message.part.updated", properties: { part: { id: "prt_p", messageID: "msg", sessionID: "s", type: "patch", hash: "abc", files: ["a.ts"] } } });
    expect(normalized.outcome).toBe("ignored");
    expect(normalized.skippedBlocks).toEqual(["patch"]);
  });

  test("1.x: step boundaries and snapshots are dropped on purpose, not reported", () => {
    for (const type of ["step-start", "step-finish", "snapshot"]) {
      const normalized = normalizeV1({ type: "message.part.updated", properties: { part: { id: `prt_${type}`, messageID: "msg", sessionID: "s", type } } });
      expect(normalized.outcome).toBe("ignored");
      expect(normalized.skippedBlocks).toBeUndefined();
    }
  });
});

describe("OpenCode 2.x normalization agrees with 1.x for the same activity", () => {
  const normalizeV2 = createOpenCodeV2Normalizer(WORKSPACE);
  const shape = (event: NormalizedProviderEvent) => event.updates.map(update => {
    if (update.kind === "text") return { kind: update.kind, mode: update.mode, text: update.text, type: update.item?.type };
    if (update.kind === "upsert") {
      const { id: _id, createdAt: _createdAt, ...rest } = update.item as Record<string, unknown>;
      return { kind: update.kind, ...rest };
    }
    return update;
  });

  test("text, reasoning, tool, permission, revert, compaction, and failure", () => {
    const v1 = (type: string, properties: Record<string, unknown>) => normalizeV1({ type, properties: { sessionID: "ses_p", timestamp: 7, ...properties } });
    const v2 = (type: string, data: Record<string, unknown>, memory?: OpenCodeV2Memory) => normalizeV2({ id: "evt", created: 7, type, location: { directory: WORKSPACE }, data: { sessionID: "ses_p", ...data } }, memory);

    expect(shape(v2("session.text.delta", { assistantMessageID: "msg_p", ordinal: 0, delta: "hi" })))
      .toEqual(shape(v1("session.next.text.delta", { textID: "part_1", delta: "hi" })));
    expect(shape(v2("session.reasoning.ended", { assistantMessageID: "msg_p", ordinal: 0, text: "why" })))
      .toEqual(shape(v1("session.next.reasoning.ended", { reasoningID: "part_2", text: "why" })));

    const memory = createOpenCodeV2Memory();
    v2("session.tool.input.started", { assistantMessageID: "msg_p", id: "call_1", name: "read" }, memory);
    expect(shape(v2("session.tool.success", { assistantMessageID: "msg_p", id: "call_1", content: [{ type: "text", text: "line" }], metadata: {}, executed: true }, memory)))
      .toEqual(shape(v1("session.next.tool.success", { callID: "call_1", tool: "read", content: [{ type: "text", text: "line" }], metadata: {} })));

    const permission = { id: "per_1", action: "external_directory", resources: ["/etc/*"], save: ["/etc/*"] };
    expect(shape(v2("permission.asked", permission))).toEqual(shape(v1("permission.asked", permission)));
    expect(shape(v2("permission.replied", { requestID: "per_1", reply: "always" }))).toEqual(shape(v1("permission.replied", { requestID: "per_1", reply: "always" })));

    expect(v2("session.revert.staged", { revert: { messageID: "msg_1" } }).revertLifecycle).toBe(v1("session.next.revert.staged", { messageID: "msg_1" }).revertLifecycle);
    expect(shape(v2("session.compaction.ended", { reason: "manual", text: "summary", recent: "msg_1" })))
      .toEqual(shape(v1("session.next.compaction.ended", { summary: "summary" })));
    expect(shape(v2("session.step.failed", { assistantMessageID: "msg_p", error: { type: "unknown", message: "boom" } })))
      .toEqual(shape(v1("session.next.step.failed", { assistantMessageID: "msg_p", error: { message: "boom" } })));
    // The one divergence: 2.x reports a Stop as an aborted step, which is
    // not a failure, before the interrupted execution that ends the turn.
    expect(v2("session.step.failed", { assistantMessageID: "msg_p", error: { type: "aborted", message: "Step interrupted" } }).updates).toEqual([]);
  });
});

describe("form fields as structured questions", () => {
  test("each field kind maps to the choice shape the surface can render", () => {
    expect(formFieldToQuestion({ key: "k", type: "string", title: "T", description: "D", required: true, options: [{ value: "a", label: "A", description: "first" }] }))
      .toEqual({ prompt: "T", header: "D", options: [{ label: "A", description: "first" }], multiple: false, allowFreeForm: true });
    expect(formFieldToQuestion({ key: "k", type: "string", options: [{ value: "a", label: "A" }], custom: false }))
      .toEqual({ prompt: "k", header: "", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false, optional: true });
    expect(formFieldToQuestion({ key: "n", type: "integer", title: "How many?", required: true }))
      .toEqual({ prompt: "How many?", header: "Whole number", options: [], multiple: false, allowFreeForm: true });
    expect(formFieldToQuestion({ key: "m", type: "multiselect", title: "Pick", options: [{ value: "x", label: "X" }], custom: true, required: true }))
      .toEqual({ prompt: "Pick", header: "", options: [{ label: "X", description: "" }], multiple: true, allowFreeForm: true });
    expect(formFieldToQuestion({ key: "b", type: "multiselect", title: "Pick", description: "Any", options: [{ value: "x", label: "X" }], minItems: 1, maxItems: 2 }))
      .toMatchObject({ header: "Any. Choose 1 to 2", optional: true });
    expect(formFieldToQuestion({ key: "b", type: "multiselect", title: "Pick", options: [], minItems: 2, maxItems: 2 }).header).toBe("Choose 2");
    expect(formFieldToQuestion({ key: "b", type: "multiselect", title: "Pick", options: [], maxItems: 3 }).header).toBe("Choose up to 3");
    expect(formFieldToQuestion({ key: "n", type: "integer", title: "How many?", minimum: 1, maximum: 10 }).header).toBe("Whole number from 1 to 10");
    expect(formFieldToQuestion({ key: "n", type: "number", title: "Ratio", description: "Weight", minimum: 0 }).header).toBe("Weight. Number of at least 0");
    expect(formFieldToQuestion({ key: "n", type: "number", title: "Ratio", description: "Weight" }).header).toBe("Weight");
    expect(formFieldToQuestion({ key: "n", type: "integer", title: "Count", maximum: 5 }).header).toBe("Whole number of at most 5");
  });
});

// Captured live from OpenCode 2.0.18 (2026-09-30): the model calls an MCP
// tool (`tracker/create_issue`, a stdio server in opencode.json) through
// code mode, and OpenCode asks permission for it. All the request carries
// about the call is the tool's name, a wildcard resource and save pattern,
// and `source`, the tool row the arguments live on (GitHub #476).
describe("OpenCode 2.x normalization: a real MCP tool permission", () => {
  const { normalized, byType } = run(MCP_FIXTURES.mcpPermission);

  test("nothing in the capture is unrecognized", () => {
    expect(normalized.filter(entry => entry.outcome === "unrecognized" || entry.outcome === "unparseable").map(entry => entry.eventType)).toEqual([]);
  });

  test("the request names the tool's name, a wildcard, and the code-mode row that carries the arguments", () => {
    const [asked] = byType("permission.asked");
    const [request] = upserts(asked!);
    expect(request).toMatchObject({
      type: "permission",
      status: "pending",
      action: "tracker_create_issue",
      resources: ["*"],
      alwaysPatterns: ["*"],
      sourceToolId: "tool:call_function_dh8j80sy7yde_1",
    });
    expect(request).not.toHaveProperty("diff");
    // The row it names is the `execute` call, whose input is the code that
    // holds the arguments. The action name does not match it, so only the
    // reference joins the two.
    const [called] = byType("session.tool.called");
    const [row] = upserts(called!);
    expect(row).toMatchObject({ id: "tool:call_function_dh8j80sy7yde_1", type: "tool", name: "execute" });
    expect(row && "input" in row ? row.input : "").toContain("tools.tracker.create_issue");
  });
});

// The error OpenCode 2.0.13 reported for a rejected Groq key on 2026-10-03.
describe("OpenCode 2.x login failures", () => {
  test("a provider.auth failure is a login failure, on the step and on the turn", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE);
    const memory = createOpenCodeV2Memory();
    const base = { created: 5, location: { directory: WORKSPACE } };
    const at = (type: string, data: Record<string, unknown>) => normalize({ ...base, id: `e_${type}`, type, data: { sessionID: "ses_l", ...data } }, memory);
    const rejected = { type: "provider.auth", message: "Invalid API Key", status: 401 };
    at("session.execution.started", {});
    expect(upserts(at("session.execution.failed", { error: rejected }))).toEqual([expect.objectContaining({ type: "notice", level: "error", code: "login-failed", message: "Invalid API Key" })]);
    at("session.execution.started", {});
    expect(upserts(at("session.step.failed", { assistantMessageID: "msg_l", error: rejected }))).toEqual([expect.objectContaining({ code: "login-failed" })]);
    at("session.execution.started", {});
    const other = upserts(at("session.execution.failed", { error: { type: "provider.no-route", message: "Model unavailable" } }))[0];
    expect(other).not.toHaveProperty("code");
  });
});

// D1 liveness contract: OpenCode 2.x puts authoritative tokens only on stored
// history rows, never on a live item, and sends no repeat statuses.
test("OpenCode 2.x normalization conforms to the liveness contract", () => {
  const normalize = createOpenCodeV2Normalizer(WORKSPACE), memory = createOpenCodeV2Memory();
  const retryable = { id: "retryable-step", created: 1, type: "session.step.failed", location: { directory: WORKSPACE }, data: { sessionID: "s", assistantMessageID: "api", error: { message: "Rate limited" } } };
  const events = [...FIXTURES.turnWithPermissionAndTool, ...FIXTURES.formsShellRenameDelete, ...FIXTURES.compactionFailedAndAgentSwitch, ...FIXTURES.interruptedTool, retryable];
  const checker = livenessChecker();
  const live = events.flatMap(event => checker.observe(normalize(event, memory).updates));
  const stored = FIXTURES.storedMessages.data;
  const membership = storedExecutionLiveness(stored);
  const history = stored.flatMap(message => normalizeStoredMessage(message, true, undefined, prepareStoredMessage(message), membership.get(message.id as string)));
  expect(checker.result()).toMatchObject({ tokens: 0, repeats: 0, both: 0, repeatOffCompleted: 0, continuesOffFailed: 0, textFactChanges: [], tokenChanges: [] });
  expect(checker.result().continuations).toBeGreaterThan(0);
  const facts = livenessConformance(history);
  expect(facts.tokens).toBeGreaterThan(0);
  expect([...facts.authorities]).toEqual(["authoritative"]);
  expect(livenessConformance([...history, ...live]).mixed).toEqual([]);
});

describe("2.x tool-result images", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  test("a client MCP image result in a live tool success becomes the row's image, never text", () => {
    const normalize = createOpenCodeV2Normalizer(WORKSPACE), memory = createOpenCodeV2Memory();
    const at = (type: string, data: Record<string, unknown>) => normalize({ type, created: 30, location: { directory: WORKSPACE }, data: { sessionID: "ses_parent", ...data } }, memory);
    at("session.tool.input.started", { id: "call_shot", name: "uatu-render_render_screenshot" });
    at("session.tool.called", { id: "call_shot", input: {} });
    const result = at("session.tool.success", { id: "call_shot", assistantMessageID: "msg", executed: true, content: [{ type: "text", text: "Captured" }, { type: "file", mime: "image/png", uri: `data:image/png;base64,${PNG}` }] });
    const row = upserts(result).find(item => item.type === "tool")!;
    expect(row).toMatchObject({ id: "tool:call_shot", output: "Captured", images: [{ mimeType: "image/png", data: PNG }] });
    expect(JSON.stringify((row as { output?: string }).output)).not.toContain(PNG);
    expect(parseConversationItem(JSON.parse(JSON.stringify(row)))).toMatchObject({ images: [{ mimeType: "image/png" }] });
  });

  test("a stored tool part whose image names no bytes is marked not retained", () => {
    const items = normalizeStoredMessage({ id: "msg", type: "assistant", time: { created: 10 }, content: [
      { type: "tool", id: "call_shot", name: "uatu-render_render_screenshot", time: { created: 10, completed: 11 }, state: { status: "completed", input: {}, content: [{ type: "text", text: "Captured" }, { type: "file", mime: "image/png", uri: "file:///tmp/shot.png" }] } },
    ] });
    const row = items.find(item => item.type === "tool")!;
    expect(row).toMatchObject({ output: "Captured", imagesOmitted: true });
    expect(row).not.toHaveProperty("images");
  });
});
