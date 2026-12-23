import { describe, expect, test } from "bun:test";

import { createProviderEventMemory, normalizeProviderEvent, normalizeProviderMessage, storedMessageUsage, storedPromptId } from "./normalization";
import { ConversationReplay } from "../../replay";
import { ProviderTextReconciler } from "../../text-reconciler";
import { ConversationProjection } from "../../adapter/conversation-projection";
import { contextReadout } from "../../context-readout";
import { parseConversationItem } from "../../validation";
import { visualAdmissionIdentity } from "../../visual-identity";
import { CHAT_STATUS_REPEAT, CHAT_TEXT_SEAL, CHAT_TURN_CONTINUES, isVisualTurnLive, type ChatStatusLiveness, type ChatTextSeal } from "../../turn-liveness";
import { OPENCODE_COMPLETION_ALIAS, type OpenCodeCompletionAlias } from "../normalization-types";
import { applyChatEvent, prependSnapshot, projectionFromSnapshot } from "../../projection";
import { livenessChecker, livenessConformance } from "../../../../tests/fixtures/liveness-conformance";

test("native and classic text events plus both history shapes retain the parent admission identity outside JSON", () => {
  const messageId = "native:api:id";
  const partId = "opaque-independent-part";
  const native = ["started", "delta", "ended"].map(phase => normalizeProviderEvent({
    type: `session.next.text.${phase}`, properties: { timestamp: 10, sessionID: "s", assistantMessageID: messageId, textID: partId, delta: "text", text: "text" },
  }));
  const classic = [
    normalizeProviderEvent({ type: "message.part.delta", properties: { timestamp: 10, sessionID: "s", messageID: messageId, partID: partId, field: "text", delta: "text" } }),
    normalizeProviderEvent({ type: "message.part.updated", properties: { timestamp: 10, sessionID: "s", part: { id: partId, messageID: messageId, type: "text", text: "text" } } }),
  ];
  const live = [...native, ...classic].flatMap(event => event.updates.flatMap(update => update.kind === "upsert" ? [update.item] : update.kind === "text" && update.item ? [update.item] : []));
  expect(live).toHaveLength(5);
  const part = { id: partId, type: "text", text: "text" };
  const history = [
    ...normalizeProviderMessage({ info: { id: messageId, role: "assistant", time: { created: 10 } }, parts: [part] }),
    ...normalizeProviderMessage({ id: messageId, type: "assistant", time: { created: 10 }, content: [part] }),
  ];
  expect(history).toHaveLength(2);
  for (const item of [...live, ...history]) {
    expect(item.id).toBe(`part:${partId}`);
    expect(visualAdmissionIdentity({ ...item })).toBe("opencode:message:native:api:id");
    const json = JSON.parse(JSON.stringify(item));
    expect(Object.keys(json).sort()).toEqual(["createdAt", "id", "markdown", "type"]);
    expect(parseConversationItem(json)).toEqual(json);
  }
});

describe("OpenCode provider completion timestamps", () => {
  test("source-local alias proof survives normalization/spreads but never enters public status JSON", () => {
    const raw = { id: "alias", type: "session.idle" as const, properties: { sessionID: "s" } };
    const ordinary = normalizeProviderEvent(raw).updates[0]!;
    const witnessed = normalizeProviderEvent({ ...raw, [OPENCODE_COMPLETION_ALIAS]: true }).updates[0]!;
    expect(JSON.stringify(witnessed)).toBe(JSON.stringify(ordinary));
    expect(({ ...witnessed } as typeof witnessed & ChatStatusLiveness)[CHAT_STATUS_REPEAT]).toBe(true);
    expect((ordinary as typeof ordinary & ChatStatusLiveness)[CHAT_STATUS_REPEAT]).toBeUndefined();
    expect((raw as typeof raw & OpenCodeCompletionAlias)[OPENCODE_COMPLETION_ALIAS]).toBeUndefined();
  });
  test("native step failure stays live for capture, but classic session.error and idle remain terminal", () => {
    const status = (type: string) => {
      const normalized = normalizeProviderEvent({ type, properties: { sessionID: "s", timestamp: 1, assistantMessageID: "m", error: { message: "Rate limited" } } });
      const update = normalized.updates.find(update => update.kind === "status");
      if (update?.kind !== "status") throw new Error("expected native status");
      return update as typeof update & ChatStatusLiveness;
    };
    const step = status("session.next.step.failed");
    expect(JSON.parse(JSON.stringify(step))).toEqual({ kind: "status", status: "failed", message: "Rate limited" });
    expect(step[CHAT_TURN_CONTINUES]).toBe(true);
    expect(isVisualTurnLive(step)).toBe(true);
    const error = status("session.error");
    expect(error).toEqual({ kind: "status", status: "failed", message: "Rate limited" });
    expect(isVisualTurnLive(error)).toBe(false);
    expect(isVisualTurnLive(status("session.idle"))).toBe(false);
    expect(step[CHAT_TURN_CONTINUES]).toBe(true); // Later ends never mutate the earlier frame.
  });
  test.each([
    { name: "ordinary reply", initial: "Answer", final: "Answer completed" },
    { name: "visual reply", initial: "![shot][ref]\n\n[ref]: result.p", final: "![shot][ref]\n\n[ref]: result.png" },
  ])("classic $name completion preserves its original start before a later steer in server and browser history", ({ initial, final }) => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const emit = (timestamp: number, value: string, ended = false) => normalizeProviderEvent({ type: "message.part.updated", properties: { sessionID: "s", timestamp, part: { id: "p", messageID: "m", type: "text", text: value, ...(ended ? { time: { end: timestamp } } : {}) } } }, memory).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
    const snapshot = () => ({ conversation: { id: "s", title: "s", createdAt: 1, updatedAt: 1, status: "running" as const }, configuration: {}, generation: "g", cursor: projection.replay.latestCursor(), items: projection.items() });
    emit(10, initial);
    expect(emit(15, initial)).toEqual([]); // Repeated cumulative frames do not advance the start or replay.
    projection.upsert({ id: "message:steer", type: "user_message", createdAt: 20, text: "Keep going" });
    const before = snapshot();
    const completed = emit(30, final, true);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ type: "item.upsert", generation: "g", conversationId: "s", sequence: 3, item: { id: "part:p", createdAt: 10, markdown: final } });
    const item = projection.items()[0]!;
    expect(item).not.toHaveProperty("completedAt");
    expect((item as typeof item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
    expect(visualAdmissionIdentity(item)).toBe("opencode:message:m");
    expect(projection.items().map(item => [item.id, item.createdAt])).toEqual([["part:p", 10], ["message:steer", 20]]);
    const applied = applyChatEvent(projectionFromSnapshot(before), completed[0]!);
    expect(applied.outcome).toBe("applied");
    expect(applied.projection.items[0]).toMatchObject({ id: "part:p", createdAt: 10, markdown: final });
    const merged = prependSnapshot(applied.projection, snapshot());
    expect(merged.items.map(item => [item.id, item.createdAt])).toEqual([["part:p", 10], ["message:steer", 20]]);
  });
  test.each([
    { name: "numeric message creation", message: { time: 10 }, time: { end: 30 }, expected: 10 },
    { name: "structured message creation", message: { time: { created: 10 } }, time: { end: 30 }, expected: 10 },
    { name: "native part start without initial streaming", message: undefined, time: { start: 10, end: 30 }, expected: 10 },
    { name: "only the first observed frame when creation is unknown", message: undefined, time: { end: 30 }, expected: 30 },
  ])("first-seen classic completion uses $name rather than inventing a start", ({ message, time, expected }) => {
    const memory = createProviderEventMemory();
    normalizeProviderEvent({ type: "message.updated", properties: { sessionID: "s", timestamp: 3, info: { id: "m", sessionID: "s", role: "assistant", time: { created: 3 }, tokens: { input: 100 } } } }, memory);
    const normalized = normalizeProviderEvent({ type: "message.part.updated", properties: { sessionID: "s", timestamp: 30, ...(message ? { message } : {}), part: { id: "p", messageID: "m", type: "text", text: "Final", time } } }, memory);
    const update = normalized.updates[0]!;
    expect(update).toMatchObject({ kind: "upsert", item: { id: "part:p", createdAt: expected, markdown: "Final" } });
    if (update.kind !== "upsert") throw new Error("expected native completion upsert");
    expect((update.item as typeof update.item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
    expect(update.item).not.toHaveProperty("completedAt");
  });
  test("a history-loaded row uses creation explicitly attached to its first part frame without requiring an initial text stream", () => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const info = { id: "m", role: "assistant", sessionID: "s", time: { created: 10 } };
    projection.seed(normalizeProviderMessage({ info, parts: [{ id: "p", type: "text", text: "Initial" }] }));
    projection.upsert({ id: "message:steer", type: "user_message", createdAt: 20, text: "Keep going" });
    // A separate parent message update does not establish a part's start.
    // Explicit creation on the part frame can recover it after history load.
    expect(normalizeProviderEvent({ type: "message.updated", properties: { sessionID: "s", timestamp: 25, info } }, memory).updates).toEqual([]);
    const normalized = normalizeProviderEvent({ type: "message.part.updated", properties: { sessionID: "s", timestamp: 30, message: { time: info.time }, part: { id: "p", messageID: "m", type: "text", text: "Final", time: { end: 30 } } } }, memory);
    const emitted = normalized.updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: "item.upsert", sequence: 2, item: { createdAt: 10, markdown: "Final" } });
    expect(projection.items().map(item => item.id)).toEqual(["part:p", "message:steer"]);
  });
  test("classic completion reuses the native stream's start and explicit message creation outranks frame-time fallbacks", () => {
    const memory = createProviderEventMemory();
    normalizeProviderEvent({ type: "session.next.text.started", properties: { sessionID: "s", timestamp: 10, textID: "p", assistantMessageID: "m" } }, memory);
    const classic = (partId: string, timestamp: number, time: unknown, message?: Record<string, unknown>) => normalizeProviderEvent({ type: "message.part.updated", properties: { sessionID: "s", timestamp, ...(message ? { message } : {}), part: { id: partId, messageID: "m", type: "text", text: "Final", time } } }, memory).updates[0]!;
    expect(classic("p", 30, { end: 30 })).toMatchObject({ kind: "upsert", item: { createdAt: 10 } });
    classic("other", 15, undefined);
    expect(classic("other", 30, { end: 30 }, { time: { created: 10 } })).toMatchObject({ kind: "upsert", item: { createdAt: 10 } });
  });
  test("validated classic text-part ends flush unchanged text without sealing the parent", () => {
    for (const end of [0, 30]) {
      const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
      const memory = createProviderEventMemory();
      const part = { id: "p", messageID: "m", sessionID: "s", type: "text", text: "![shot][ref]\n\n[ref]: result.png" };
      const emit = (time: Record<string, unknown>) => normalizeProviderEvent({ type: "message.part.updated", properties: { sessionID: "s", timestamp: 10, part: { ...part, time } } }, memory).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
      emit({ start: 10 });
      const ended = emit({ end });
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ type: "item.upsert", item: { id: "part:p", createdAt: 10, markdown: part.text } });
      const item = projection.items()[0]!;
      expect((item as typeof item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
      expect(item).not.toHaveProperty("completedAt");
      expect(visualAdmissionIdentity(item)).toBe("opencode:message:m");
      const json = JSON.parse(JSON.stringify(item));
      expect(Object.keys(json).sort()).toEqual(["createdAt", "id", "markdown", "type"]);
      expect(parseConversationItem(json)).toEqual(json);
      for (const completed of [undefined, 40]) {
        const [stored] = normalizeProviderMessage({ info: { id: "m", role: "assistant", time: { created: 10, ...(completed === undefined ? {} : { completed }) } }, parts: [{ ...part, time: { end } }] });
        expect(stored?.type).toBe("assistant_message");
        expect((stored as typeof stored & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
        if (completed === undefined) expect(stored).not.toHaveProperty("completedAt");
        else expect(stored).toHaveProperty("completedAt", completed);
      }
    }
  });
  test("invalid classic text-part end values are not authoritative syntax boundaries", () => {
    for (const end of [undefined, null, -1, NaN, Infinity, -Infinity, "30", {}]) {
      const normalized = normalizeProviderEvent({ type: "message.part.updated", properties: { sessionID: "s", timestamp: 10, part: { id: "p", messageID: "m", type: "text", text: "reference", time: { end } } } });
      expect(normalized.updates).toHaveLength(1);
      const update = normalized.updates[0]!;
      expect(update).toMatchObject({ kind: "text", mode: "cumulative", text: "reference" });
      if (update.kind !== "text" || !update.item) throw new Error("expected provisional cumulative text");
      expect((update.item as typeof update.item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBeUndefined();
      expect(update.item).not.toHaveProperty("completedAt");
    }
  });
  test("an unchanged native text end publishes one syntax-boundary upsert without parent completion or a moved start time", () => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const emit = (phase: string, timestamp: number, content: Record<string, unknown>) => normalizeProviderEvent({ type: `session.next.text.${phase}`, properties: { sessionID: "s", textID: "p", assistantMessageID: "m", timestamp, ...content } }, memory).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
    emit("started", 1, { text: "" });
    emit("delta", 2, { delta: "[shot]: old.png\n\n![shot]" });
    const ended = emit("ended", 3, { text: "[shot]: old.png\n\n![shot]" });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ type: "item.upsert", item: { id: "part:p", createdAt: 1, markdown: "[shot]: old.png\n\n![shot]" } });
    const item = projection.items()[0]!;
    expect(item).not.toHaveProperty("completedAt");
    expect((item as typeof item & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
    expect(JSON.parse(JSON.stringify(item))).toEqual({ id: "part:p", type: "assistant_message", createdAt: 1, markdown: "[shot]: old.png\n\n![shot]" }); // The text seal stays off the wire.
    expect(emit("delta", 4, { delta: "![shot]" })).toEqual([]); // Covered trailing delta remains deduplicated.
  });
  test("classic live parts and history preserve each tool's terminal time, not the message completion", () => {
    for (const tool of ["bash", "read"]) for (const status of ["completed", "error"]) {
      const part = { id: "p", type: "tool", tool, state: { status, input: { command: "pwd" }, time: { start: 20, end: 40 } } };
      const [stored] = normalizeProviderMessage({ info: { id: "m", role: "assistant", time: { created: 10, completed: 90 } }, parts: [part] });
      const live = normalizeProviderEvent({ type: "message.part.updated", properties: { part } }).updates[0];
      expect(stored).toMatchObject({ type: tool === "bash" ? "command" : "tool", completedAt: 40, status: status === "error" ? "failed" : "completed" });
      expect(live).toMatchObject({ kind: "upsert", item: { completedAt: 40 } });
      expect(parseConversationItem(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    }
  });

  test("v2 stored tools use part.time.completed and shell messages use their own completion", () => {
    for (const name of ["bash", "read"]) for (const status of ["completed", "error"]) {
      const [item] = normalizeProviderMessage({ id: "m", type: "assistant", time: { created: 10, completed: 90 }, content: [
        { id: "p", type: "tool", name, time: { created: 20, ran: 25, completed: 40 }, state: { status, input: { command: "pwd" } } },
      ] });
      expect(item).toMatchObject({ completedAt: 40, createdAt: 10 });
    }
    for (const time of [{ created: 10, completed: 40 }, { created: 10, end: 40 }]) {
      expect(normalizeProviderMessage({ id: "m", type: "shell", callID: "c", command: "pwd", time })[0])
        .toMatchObject({ type: "command", completedAt: 40, status: "completed" });
    }
  });

  test("live shell and tool terminal events use data.timestamp, including failures", () => {
    for (const type of ["session.next.shell.ended", "session.next.tool.success", "session.next.tool.failed"]) {
      for (const tool of ["bash", "read"]) {
        const event = normalizeProviderEvent({ type, data: { sessionID: "s", callID: "c", tool, timestamp: 40, command: "pwd", input: { command: "pwd" } } });
        expect(event.updates[0]).toMatchObject({ kind: "upsert", item: { completedAt: 40, status: type.endsWith("failed") ? "failed" : "completed" } });
      }
    }
  });

  test("unknown or malformed terminal times and stale running times stay absent", () => {
    for (const end of [undefined, null, -1, NaN, Infinity, "40"]) {
      const [shell] = normalizeProviderMessage({ id: "m", type: "shell", callID: "c", time: { created: 10, completed: end } });
      expect(shell).not.toHaveProperty("completedAt");
      expect(shell).toMatchObject({ status: "running" });
      const event = normalizeProviderEvent({ type: "session.next.tool.success", data: { callID: "c", timestamp: end, timeCreated: 10 } });
      expect(event.updates[0]).toMatchObject({ kind: "upsert", item: { status: "completed" } });
      if (event.updates[0]?.kind === "upsert") expect(event.updates[0].item).not.toHaveProperty("completedAt");
    }
    for (const name of ["bash", "read"]) for (const status of ["pending", "running", "completed"]) {
      const [item] = normalizeProviderMessage({ id: "m", type: "assistant", time: { created: 10, completed: 90 }, content: [
        { id: "p", type: "tool", name, time: { created: 20, ...(status === "completed" ? {} : { completed: 40 }) }, state: { status, time: { start: 20, ...(status === "completed" ? {} : { end: 40 }) } } },
      ] });
      expect(item).not.toHaveProperty("completedAt");
      expect(item).toMatchObject({ status });
    }
    for (const type of ["session.next.shell.started", "session.next.tool.called", "session.next.tool.progress"]) {
      const update = normalizeProviderEvent({ type, data: { callID: "c", timestamp: 40 } }).updates[0];
      expect(update).toMatchObject({ kind: "upsert", item: { status: "running" } });
      if (update?.kind === "upsert") expect(update.item).not.toHaveProperty("completedAt");
    }
  });
});

describe("OpenCode classic message store", () => {
  test("normalizes { info, parts } messages that the v2 store returns empty", () => {
    const user = normalizeProviderMessage({
      info: { id: "msg_u", sessionID: "s1", role: "user", time: { created: 5 } },
      parts: [{ id: "prt_1", type: "text", text: "Fix the timeline" }],
    });
    expect(user).toEqual([{ id: "message:msg_u", type: "user_message", createdAt: 5, text: "Fix the timeline" }]);

    const assistant = normalizeProviderMessage({
      info: { id: "msg_a", sessionID: "s1", role: "assistant", time: { created: 6 }, snapshot: { files: ["src/chat/ui.ts"] } },
      parts: [
        { id: "prt_start", type: "step-start" },
        { id: "prt_text", type: "text", text: "Rendering **incrementally**." },
        { id: "prt_tool", type: "tool", tool: "glob", callID: "call_1", state: { status: "completed", input: { pattern: "src/chat/*" }, output: "one\ntwo" } },
        { id: "prt_finish", type: "step-finish" },
      ],
    });
    expect(assistant).toEqual([
      expect.objectContaining({ id: "part:prt_text", type: "assistant_message", markdown: "Rendering **incrementally**." }),
      expect.objectContaining({ id: "tool:prt_tool", type: "tool", name: "glob", status: "completed", input: JSON.stringify({ pattern: "src/chat/*" }), output: "one\ntwo" }),
      expect.objectContaining({ type: "file_change", path: "src/chat/ui.ts" }),
    ]);
  });

  test("treats classic time.end as completion so replayed history is not stuck running", () => {
    const [reasoning] = normalizeProviderMessage({
      info: { id: "msg_r", role: "assistant", time: { created: 1 } },
      parts: [{ id: "prt_r", type: "reasoning", text: "considered", time: { start: 1, end: 2 } }],
    });
    expect(reasoning).toEqual(expect.objectContaining({ type: "reasoning", status: "completed" }));

    const [live] = normalizeProviderMessage({
      info: { id: "msg_l", role: "assistant", time: { created: 1 } },
      parts: [{ id: "prt_l", type: "reasoning", text: "thinking", time: { start: 1 } }],
    });
    expect(live).toEqual(expect.objectContaining({ type: "reasoning", status: "running" }));
  });


  test("reasoning parts take the message timestamp so replay keeps part order", () => {
    // A part-level timestamp would sort reasoning past the text and tool
    // parts it ran between when history is ordered by createdAt.
    const [reasoning] = normalizeProviderMessage({
      info: { id: "msg_o", role: "assistant", time: { created: 100 } },
      parts: [{ id: "prt_o", type: "reasoning", text: "why", time: { start: 900, end: 950 } }],
    });
    expect(reasoning).toEqual(expect.objectContaining({ type: "reasoning", createdAt: 100 }));
  });

  test("a task tool part carries its child session id", () => {
    const [task] = normalizeProviderMessage({
      info: { id: "msg_t", role: "assistant", time: { created: 1 } },
      parts: [{ id: "prt_t", type: "tool", tool: "task", state: {
        status: "completed",
        input: { description: "Review", subagent_type: "explore", prompt: "go" },
        metadata: { sessionId: "ses_child", parentSessionId: "ses_parent" },
      } }],
    });
    expect(task).toEqual(expect.objectContaining({ type: "tool", name: "task", childConversationId: "ses_child" }));
  });

  test("ignores messages with an unknown role rather than throwing", () => {
    expect(normalizeProviderMessage({ info: { id: "msg_x", role: "tool", time: { created: 1 } }, parts: [] })).toEqual([]);
  });
});

describe("OpenCode v2 normalization", () => {
  test("enables custom question answers unless OpenCode explicitly disables them", () => {
    const allowFreeForm = (custom?: boolean) => {
      const update = normalizeProviderEvent({
        id: `question-${String(custom)}`,
        type: "question.v2.asked",
        data: {
          id: `q-${String(custom)}`,
          sessionID: "s1",
          questions: [{ question: "Choose", header: "Choice", options: [{ label: "A", description: "" }], ...(custom === undefined ? {} : { custom }) }],
        },
      }).updates[0];
      if (update?.kind !== "upsert" || update.item.type !== "question") throw new Error("expected normalized question");
      return update.item.questions[0]?.allowFreeForm;
    };

    expect(allowFreeForm()).toBe(true);
    expect(allowFreeForm(true)).toBe(true);
    expect(allowFreeForm(false)).toBe(false);
  });

  test("normalizes recorded projected message shapes without exposing provider objects", () => {
    const messages = [
      { id: "u1", type: "user", time: { created: 1 }, text: "Implement chat", metadata: { private: true } },
      {
        id: "a1",
        type: "assistant",
        time: { created: 2, completed: 9 },
        error: { type: "unknown", message: "late warning" },
        snapshot: { files: ["src/chat/adapter.ts"] },
        content: [
          { id: "p1", type: "text", text: "Implemented **chat**." },
          { id: "r1", type: "reasoning", text: "Verify boundaries", time: { created: 3, completed: 4 } },
          { id: "t1", type: "tool", name: "read", time: { created: 4 }, state: { status: "completed", input: { path: "src/app.ts" }, content: [{ type: "text", text: "source" }], structured: {} } },
          { id: "t2", type: "tool", name: "bash", time: { created: 5 }, state: { status: "error", input: { command: "bun test" }, content: [{ type: "text", text: "failed" }], structured: {}, error: { type: "unknown", message: "exit 1" } } },
        ],
      },
      { id: "s1", type: "shell", callID: "c1", command: "bun test", output: "ok", time: { created: 10, completed: 11 } },
      { id: "n1", type: "system", text: "Context updated", time: { created: 12 } },
    ];

    const items = messages.flatMap(message => normalizeProviderMessage(message));
    expect(items.map(item => item.type)).toEqual([
      "user_message", "assistant_message", "reasoning", "tool", "command", "notice", "file_change", "command", "notice",
    ]);
    expect(items.find(item => item.type === "assistant_message")).toEqual(expect.objectContaining({ markdown: "Implemented **chat**." }));
    expect(items.find(item => item.type === "tool")).toEqual(expect.objectContaining({ status: "completed", output: "source" }));
    expect(items.filter(item => item.type === "command")).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "bun test", status: "failed" }),
      expect.objectContaining({ command: "bun test", status: "completed" }),
    ]));
    expect(JSON.stringify(items)).not.toContain("private");
  });

  test("normalizes recorded native events for files, interactions, status, warnings, and errors", () => {
    const fixtures = [
      { id: "file-event", type: "session.next.step.ended", data: { sessionID: "s1", timestamp: 1, assistantMessageID: "m1", files: ["a.ts"] } },
      { id: "permission-event", type: "permission.v2.asked", data: { id: "p1", sessionID: "s1", action: "shell", resources: ["bun test"] } },
      { id: "question-event", type: "question.v2.asked", data: { id: "q1", sessionID: "s1", questions: [{ question: "Which tests?", header: "Tests", options: [{ label: "Unit", description: "Fast" }], multiple: true, custom: true }] } },
      { id: "retry-event", type: "session.next.retried", data: { sessionID: "s1", timestamp: 4, message: "Rate limited" } },
      { id: "error-event", type: "session.error", data: { sessionID: "s1", error: { data: { message: "Provider failed" } } } },
      { id: "idle-event", type: "session.idle", data: { sessionID: "s1" } },
    ];
    const normalized = fixtures.flatMap(fixture => normalizeProviderEvent(fixture).updates);
    expect(normalized.map(update => update.kind === "upsert" ? update.item.type : update.kind)).toEqual([
      // The retry's notice is followed by its "retrying" status: a scheduled
      // retry keeps the turn live.
      "file_change", "permission", "question", "notice", "status", "notice", "status", "status",
    ]);
    const question = normalized.find(update => update.kind === "upsert" && update.item.type === "question");
    expect(question).toEqual(expect.objectContaining({ item: expect.objectContaining({
      questions: [expect.objectContaining({ multiple: true, allowFreeForm: true })],
    }) }));
  });
});

describe("session lifecycle normalization", () => {
  const baseSession = {
    id: "ses_inventory",
    directory: "/workspace/project",
    title: "Inventory work",
    time: { created: 100, updated: 200 },
  };

  for (const kind of ["created", "updated", "deleted"] as const) {
    for (const envelope of ["data", "properties"] as const) {
      test(`normalizes session.${kind} from the ${envelope} envelope`, () => {
        const info = envelope === "data"
          ? { ...baseSession, parentID: "ses_parent" }
          : { ...baseSession, parentId: "ses_parent" };
        const normalized = normalizeProviderEvent({
          id: `${envelope}-${kind}`,
          type: `session.${kind}`,
          [envelope]: { ...(envelope === "data" ? { sessionID: baseSession.id } : {}), info },
        });

        expect(normalized).toEqual({
          conversationId: baseSession.id,
          updates: [],
          outcome: "handled",
          eventType: `session.${kind}`,
          sessionLifecycle: {
            kind,
            id: baseSession.id,
            directory: baseSession.directory,
            title: baseSession.title,
            parentId: "ses_parent",
          },
        });
      });
    }
  }

  test("keeps session.updated configuration behavior beside lifecycle metadata", () => {
    const native = normalizeProviderEvent({
      type: "session.updated",
      data: {
        sessionID: baseSession.id,
        info: {
          ...baseSession,
          agent: "plan",
          model: { providerID: "anthropic", id: "claude-sonnet", variant: "high" },
        },
      },
    });
    expect(native).toEqual(expect.objectContaining({
      outcome: "handled",
      configuration: {
        mode: "plan",
        model: { providerId: "anthropic", modelId: "claude-sonnet" },
        variant: "high",
      },
      replaceModel: true,
      sessionLifecycle: expect.objectContaining({ kind: "updated", id: baseSession.id }),
    }));

    const compatibility = normalizeProviderEvent({
      type: "session.updated",
      properties: {
        info: {
          ...baseSession,
          agent: "build",
          providerID: "openai",
          modelID: "gpt-5.6-sol",
          variant: "default",
        },
      },
    });
    expect(compatibility).toEqual(expect.objectContaining({
      conversationId: baseSession.id,
      outcome: "handled",
      configuration: {
        mode: "build",
        model: { providerId: "openai", modelId: "gpt-5.6-sol" },
      },
      replaceModel: true,
    }));
    expect(compatibility.configuration).not.toHaveProperty("variant");
  });

  test("does not include timestamps in inventory identity", () => {
    const lifecycle = (created: number, updated: number) => normalizeProviderEvent({
      type: "session.updated",
      data: { info: { ...baseSession, time: { created, updated } } },
    }).sessionLifecycle;

    expect(lifecycle(1, 2)).toEqual(lifecycle(10_000, 20_000));
    expect(lifecycle(1, 2)).toEqual({
      kind: "updated",
      id: baseSession.id,
      directory: baseSession.directory,
      title: baseSession.title,
    });
  });

  test("accepts location directories and an explicitly empty parent as top-level metadata", () => {
    const normalized = normalizeProviderEvent({
      type: "session.created",
      properties: {
        info: {
          id: "ses_location",
          location: { directory: "/workspace/location" },
          title: "Located session",
          parentID: "",
        },
      },
    });

    expect(normalized.sessionLifecycle).toEqual({
      kind: "created",
      id: "ses_location",
      directory: "/workspace/location",
      title: "Located session",
    });
    expect(normalized.outcome).toBe("handled");
  });

  test("reports malformed recognized lifecycle events as unparseable", () => {
    const malformed = [
      { type: "session.created", data: { sessionID: "ses_missing_info" } },
      { type: "session.updated", properties: { info: { ...baseSession, directory: undefined } } },
      { type: "session.deleted", data: { info: { ...baseSession, title: undefined } } },
      { type: "session.deleted", properties: { info: { ...baseSession, parentID: 42 } } },
    ];

    for (const event of malformed) {
      const normalized = normalizeProviderEvent(event);
      expect(normalized.outcome).toBe("unparseable");
      expect(normalized.updates).toEqual([]);
      expect(normalized.sessionLifecycle).toBeUndefined();
    }
  });
});

describe("provider text reconciliation", () => {
  test("deduplicates overlap, replay, and a cumulative update arriving after a delta", () => {
    const text = new ProviderTextReconciler();
    expect(text.incremental("part", " world")).toBe(" world");
    expect(text.cumulative("part", "hello world")).toBe("");
    expect(text.value("part")).toBe("hello world");
    expect(text.incremental("part", " world")).toBe("");
    expect(text.cumulative("part", "hello world!")).toBe("!");
    expect(text.value("part")).toBe("hello world!");
  });

  test("a question resolution without its asked event is dropped, not published empty", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const replied = { id: "1", type: "question.v2.replied", data: { sessionID: "s", requestID: "que_1", answers: [["Yes"]] } };
    for (const update of normalizeProviderEvent(replied).updates) projection.apply(update);
    // No renderable content and empty questions fail client validation — the
    // orphan resolution must neither publish nor enter the snapshot.
    expect(projection.items()).toEqual([]);

    const asked = { id: "2", type: "question.v2.asked", data: { sessionID: "s", id: "que_2", questions: [{ question: "Go?", header: "Next", options: [{ label: "Yes" }] }] } };
    const resolved = { id: "3", type: "question.v2.replied", data: { sessionID: "s", requestID: "que_2", answers: [["Yes"]] } };
    for (const event of [asked, resolved]) for (const update of normalizeProviderEvent(event).updates) projection.apply(update);
    expect(projection.items()).toEqual([expect.objectContaining({
      type: "question",
      status: "resolved",
      questions: [expect.objectContaining({ prompt: "Go?" })],
    })]);
  });

  test("a repeated identical delta with no intervening cumulative is legitimate text", () => {
    const text = new ProviderTextReconciler();
    expect(text.incremental("part", "line one")).toBe("line one");
    expect(text.incremental("part", "\n\n")).toBe("\n\n");
    expect(text.incremental("part", "\n\n")).toBe("\n\n");
    expect(text.incremental("part", "line")).toBe("line");
    expect(text.incremental("part", "line")).toBe("line");
    expect(text.value("part")).toBe("line one\n\n\n\nlineline");
  });

  test("updates one projected text and tool identity in place under replay", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const textEvents = [
      { id: "1", type: "session.next.text.delta", data: { sessionID: "s", textID: "p", timestamp: 1, delta: "Hello" } },
      { id: "2", type: "session.next.text.ended", data: { sessionID: "s", textID: "p", timestamp: 1, text: "Hello world" } },
      { id: "3", type: "session.next.text.delta", data: { sessionID: "s", textID: "p", timestamp: 1, delta: " world" } },
    ];
    for (const event of textEvents) for (const update of normalizeProviderEvent(event).updates) projection.apply(update);
    const tool = { id: "4", type: "session.next.tool.called", data: { sessionID: "s", callID: "call", timestamp: 2, name: "read", input: { path: "a" } } };
    const completed = { id: "5", type: "session.next.tool.success", data: { sessionID: "s", callID: "call", timestamp: 2, name: "read", content: [{ type: "text", text: "ok" }] } };
    for (const event of [tool, tool, completed, tool]) for (const update of normalizeProviderEvent(event).updates) projection.apply(update);

    expect(projection.items()).toEqual([
      expect.objectContaining({ type: "assistant_message", markdown: "Hello world" }),
      expect.objectContaining({ type: "tool", status: "completed", output: "ok" }),
    ]);
    expect(projection.replay.latestCursor()).not.toBe("");
  });

  // The live tail the renderer shows comes from `output` being kept as the tool
  // runs: a progress event carries the content so far, and it lands on the same
  // running tool entry, updated in place rather than added as a new row.
  test("a running tool's progress content lands on its output, in place", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const running = { id: "p1", type: "session.next.tool.progress", data: { sessionID: "s", callID: "call", timestamp: 1, name: "grep", content: [{ type: "text", text: "line one" }] } };
    const more = { id: "p2", type: "session.next.tool.progress", data: { sessionID: "s", callID: "call", timestamp: 1, name: "grep", content: [{ type: "text", text: "line one\nline two" }] } };
    for (const event of [running, more]) for (const update of normalizeProviderEvent(event).updates) projection.apply(update);
    expect(projection.items()).toEqual([
      expect.objectContaining({ type: "tool", status: "running", output: "line one\nline two" }),
    ]);
  });

  test("a live shell keeps rolling metadata output until final output replaces it", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const running = { id: "shell-1", type: "session.next.tool.progress", data: {
      sessionID: "s", callID: "shell", timestamp: 1, name: "bash",
      input: { command: "bun test" }, metadata: { output: "running line" },
    } };
    const completed = { id: "shell-2", type: "session.next.tool.success", data: {
      sessionID: "s", callID: "shell", timestamp: 1, name: "bash",
      input: { command: "bun test" }, output: "final line", metadata: { output: "stale rolling line", exit: 0 },
    } };

    for (const update of normalizeProviderEvent(running).updates) projection.apply(update);
    expect(projection.items()).toEqual([
      expect.objectContaining({ id: "tool:shell", type: "command", status: "running", output: "running line" }),
    ]);

    for (const update of normalizeProviderEvent(completed).updates) projection.apply(update);
    expect(projection.items()).toEqual([
      expect.objectContaining({ id: "tool:shell", type: "command", status: "completed", output: "final line", exitCode: 0 }),
    ]);
  });

  test("shell metadata accepts exit and compatibility exitCode for zero and non-zero outcomes", () => {
    for (const [metadata, status, exitCode] of [
      [{ exit: 0 }, "completed", 0],
      [{ exit: 7 }, "failed", 7],
      [{ exitCode: 0 }, "completed", 0],
      [{ exitCode: 9 }, "failed", 9],
    ] as const) {
      const normalized = normalizeProviderEvent({ id: `exit-${exitCode}`, type: "session.next.tool.success", data: {
        sessionID: "s", callID: `call-${String(exitCode)}-${"exit" in metadata ? "native" : "compat"}`,
        name: "bash", input: { command: "check" }, output: "result", metadata,
      } });
      expect(normalized.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({
        type: "command", status, output: "result", exitCode,
      }) });
    }
  });

  test("an exact legacy shell-ended event without an exit code ends and retains output", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const fixtures = [
      { id: "legacy-start", type: "session.next.shell.started", properties: { sessionID: "s", callID: "legacy", command: "printf done" } },
      { id: "legacy-end", type: "session.next.shell.ended", properties: { sessionID: "s", callID: "legacy", command: "printf done", output: "done" } },
    ];
    for (const fixture of fixtures) {
      for (const update of normalizeProviderEvent(fixture).updates) projection.apply(update);
    }
    expect(projection.items()).toEqual([
      expect.objectContaining({ id: "command:legacy", type: "command", status: "completed", output: "done" }),
    ]);
  });
});

// Token usage is a message-level fact, so it rides ONE item keyed by the
// message — `usage:<id>`, with empty markdown, which the renderer draws no
// bubble for. Never a text part: `message.updated` restates a growing
// cumulative figure and a message can emit several parts, so a per-part
// figure is one message's spend claimed by two items. Live and stored
// produce the same item id, so a conversation reads back as it streamed.
describe("token usage", () => {
  const tokens = { input: 12_000, output: 400, reasoning: 90, cache: { read: 8_000, write: 512 } };
  const usage = { input: 12_000, output: 400, reasoning: 90, cacheRead: 8_000, cacheWrite: 512 };

  test("a stored assistant message carries its usage once, beside its parts", () => {
    const items = normalizeProviderMessage({
      info: { id: "msg_a", sessionID: "s1", role: "assistant", providerID: "anthropic", modelID: "claude-sonnet", time: { created: 6 }, tokens },
      parts: [
        { id: "prt_one", type: "text", text: "First." },
        { id: "prt_tool", type: "tool", tool: "read", callID: "c", state: { status: "completed", input: {}, output: "ok" } },
        { id: "prt_two", type: "text", text: "Second." },
      ],
    });
    // Two text parts, one figure: neither bubble claims the message's total.
    expect(items).toEqual([
      expect.objectContaining({ id: "part:prt_one", type: "assistant_message" }),
      expect.objectContaining({ id: "tool:prt_tool" }),
      expect.objectContaining({ id: "part:prt_two", type: "assistant_message" }),
      expect.objectContaining({ id: "usage:msg_a", type: "assistant_message", markdown: "", usage, model: { providerId: "anthropic", modelId: "claude-sonnet" } }),
    ]);
    expect(items.filter(item => "usage" in item)).toHaveLength(1);
  });

  test("a message with no reported tokens carries no usage at all", () => {
    const items = normalizeProviderMessage({
      info: { id: "msg_a", sessionID: "s1", role: "assistant", time: { created: 6 } },
      parts: [{ id: "prt_one", type: "text", text: "First." }],
    });
    expect(items[0]).not.toHaveProperty("usage");
    // Nor does a tokens object the agent left empty — no component reported is
    // not the same statement as every component being zero.
    const empty = normalizeProviderMessage({
      info: { id: "msg_b", sessionID: "s1", role: "assistant", time: { created: 6 }, tokens: {} },
      parts: [{ id: "prt_two", type: "text", text: "Second." }],
    });
    expect(empty[0]).not.toHaveProperty("usage");
  });

  test("live usage arrives beside the streamed part without touching its text", () => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const events = [
      { id: "1", type: "message.part.updated", data: { message: { time: 3 }, part: { id: "prt", messageID: "msg", sessionID: "s", type: "text", text: "Half an ans" } } },
      { id: "2", type: "message.part.updated", data: { message: { time: 3 }, part: { id: "prt", messageID: "msg", sessionID: "s", type: "text", text: "Half an answer, then all of it." } } },
      { id: "3", type: "message.updated", data: { info: { id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens } } },
    ];
    for (const event of events) for (const update of normalizeProviderEvent(event, memory).updates) projection.apply(update);

    expect(projection.items()).toEqual([
      expect.objectContaining({ id: "part:prt", type: "assistant_message", markdown: "Half an answer, then all of it." }),
      expect.objectContaining({ id: "usage:msg", type: "assistant_message", markdown: "", usage }),
    ]);
  });

  test("a message with two text parts states its spend once, not once per part", () => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    // The shape that double-counted: part A, a cumulative report, part B, the
    // report restated. Attached per part, A kept the first total while B took
    // the second, so aggregating assistant usage counted one message twice.
    const events = [
      { id: "1", type: "message.part.updated", data: { part: { id: "prt_a", messageID: "msg", sessionID: "s", type: "text", text: "First." } } },
      { id: "2", type: "message.updated", data: { info: { id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens: { input: 100 } } } },
      { id: "3", type: "message.part.updated", data: { part: { id: "prt_b", messageID: "msg", sessionID: "s", type: "text", text: "Second." } } },
      { id: "4", type: "message.updated", data: { info: { id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens: { input: 180 } } } },
    ];
    for (const event of events) for (const update of normalizeProviderEvent(event, memory).updates) projection.apply(update);

    const carrying = projection.items().filter(item => item.type === "assistant_message" && item.usage);
    expect(carrying).toEqual([
      expect.objectContaining({ id: "usage:msg", markdown: "", usage: { input: 180 } }),
    ]);
  });

  test("usage that beats the first part needs no part to land on", () => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const updated = { id: "1", type: "message.updated", data: { info: { id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens } } };
    for (const update of normalizeProviderEvent(updated, memory).updates) projection.apply(update);
    // The carrier holds the figure whether or not a part ever comes; empty
    // markdown is what keeps it off the screen.
    expect(projection.items()).toEqual([
      expect.objectContaining({ id: "usage:msg", type: "assistant_message", markdown: "", usage }),
    ]);

    const part = { id: "2", type: "message.part.updated", data: { part: { id: "prt", messageID: "msg", sessionID: "s", type: "text", text: "The answer." } } };
    for (const update of normalizeProviderEvent(part, memory).updates) projection.apply(update);
    // The part arrives as itself; the figure stays where it was reported.
    expect(projection.items()).toEqual([
      expect.objectContaining({ id: "usage:msg", markdown: "", usage }),
      expect.objectContaining({ id: "part:prt", type: "assistant_message", markdown: "The answer." }),
    ]);
  });

  test.each([
    { name: "ordinary", initial: "Answer", final: "Answer completed" },
    { name: "visual", initial: "![shot][ref]\n\n[ref]: result.p", final: "![shot][ref]\n\n[ref]: result.png" },
  ])("usage arriving before a $name part retains its own clock while text completion stays before the steer", ({ initial, final }) => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const emit = (type: string, timestamp: number, data: Record<string, unknown>) => normalizeProviderEvent({ type, properties: { sessionID: "s", timestamp, ...data } }, memory).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
    const info = (input: number) => ({ id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens: { input } });
    const snapshot = () => ({ conversation: { id: "s", title: "s", createdAt: 1, updatedAt: 1, status: "running" as const }, configuration: {}, generation: "g", cursor: projection.replay.latestCursor(), items: projection.items() });
    emit("message.updated", 3, { info: info(100) });
    emit("message.part.updated", 10, { part: { id: "prt", messageID: "msg", sessionID: "s", type: "text", text: initial } });
    expect(projection.items().map(item => [item.id, item.createdAt])).toEqual([["usage:msg", 3], ["part:prt", 10]]);
    projection.upsert({ id: "message:steer", type: "user_message", createdAt: 20, text: "Keep going" });
    emit("message.updated", 25, { info: info(180) });
    const before = snapshot();
    const completed = emit("message.part.updated", 30, { part: { id: "prt", messageID: "msg", sessionID: "s", type: "text", text: final, time: { end: 30 } } });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ type: "item.upsert", generation: "g", conversationId: "s", sequence: 5, item: { id: "part:prt", createdAt: 10, markdown: final } });
    const ordered = [["usage:msg", 3], ["part:prt", 10], ["message:steer", 20]];
    expect(projection.items().map(item => [item.id, item.createdAt])).toEqual(ordered);
    expect(projection.items()[0]).toMatchObject({ id: "usage:msg", markdown: "", usage: { input: 180 }, createdAt: 3 });
    const part = projection.items()[1]!;
    expect(part).toMatchObject({ id: "part:prt", markdown: final, createdAt: 10 });
    expect(part).not.toHaveProperty("usage");
    expect(part).not.toHaveProperty("completedAt");
    expect((part as typeof part & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
    const applied = applyChatEvent(projectionFromSnapshot(before), completed[0]!);
    expect(applied.outcome).toBe("applied");
    expect(prependSnapshot(applied.projection, snapshot()).items.map(item => [item.id, item.createdAt])).toEqual(ordered);
  });

  test("a message with no text part still reports its usage for attribution", () => {
    const memory = createProviderEventMemory();
    // A purely agentic message: tool and reasoning parts only, so no text
    // part ever registers. Its spend reaches the subagent tally through the
    // envelope, and the conversation's own readout through the carrier item.
    const updated = { id: "1", type: "message.updated", data: { info: { id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens } } };
    const normalized = normalizeProviderEvent(updated, memory);
    expect(normalized.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "usage:msg", markdown: "", usage }) },
    ]);
    expect(normalized.assistantUsage).toEqual({ messageId: "msg", usage });
  });

  test("removing a message withdraws its usage carrier and attribution key", () => {
    const memory = createProviderEventMemory();
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const updated = { id: "1", type: "message.updated", properties: { info: { id: "msg", sessionID: "s", role: "assistant", time: { created: 3 }, tokens } } };
    for (const update of normalizeProviderEvent(updated, memory).updates) projection.apply(update);
    expect(projection.has("usage:msg")).toBe(true);

    const removed = normalizeProviderEvent({ id: "2", type: "message.removed", properties: { sessionID: "s", messageID: "msg" } }, memory);
    expect(removed.removedMessageId).toBe("msg");
    expect(removed.updates).toContainEqual({ kind: "remove", itemId: "usage:msg" });
    for (const update of removed.updates) projection.apply(update);
    expect(projection.has("usage:msg")).toBe(false);
  });

  test("a stored assistant message names the prompt it answers where the record does", () => {
    // Classic records carry `parentID`; the v2 record has no such field, so
    // its prompt is left for the transcript walk to supply. A record naming
    // neither prompt nor agent still reports its usage.
    expect(storedMessageUsage({ info: { id: "msg_c", role: "assistant", parentID: "msg_prompt", agent: "general", tokens: { input: 7 } }, parts: [] }))
      .toEqual({ messageId: "msg_c", createdAt: 0, usage: { input: 7 }, promptId: "msg_prompt" });
    expect(storedMessageUsage({ id: "msg_v2", type: "assistant", agent: "general", tokens: { input: 5 } }))
      .toEqual({ messageId: "msg_v2", createdAt: 0, usage: { input: 5 } });
    expect(storedMessageUsage({ info: { id: "msg_bare", role: "assistant", tokens: { input: 1 } }, parts: [] }))
      .toEqual({ messageId: "msg_bare", createdAt: 0, usage: { input: 1 } });
  });

  test("only a stored user message is a prompt, in either store shape", () => {
    expect(storedPromptId({ info: { id: "msg_u", role: "user" }, parts: [] })).toBe("msg_u");
    expect(storedPromptId({ id: "msg_u2", type: "user", text: "hi" })).toBe("msg_u2");
    expect(storedPromptId({ info: { id: "msg_a", role: "assistant" }, parts: [] })).toBeUndefined();
    expect(storedPromptId({ id: "msg_s", type: "synthetic", text: "note" })).toBeUndefined();
  });

  test("a live assistant message reports the prompt it answers, and a restatement keeps it", () => {
    const memory = createProviderEventMemory();
    const event = (id: string, tokens: object) => ({ id, type: "message.updated", data: { info: { id: "msg", sessionID: "s", role: "assistant", parentID: "msg_prompt", modelID: "m", time: { created: 3 }, tokens } } });
    const first = normalizeProviderEvent(event("1", { input: 10 }), memory);
    expect(first.assistantUsage).toEqual({ messageId: "msg", usage: { input: 10 }, promptId: "msg_prompt" });
    expect(first.assistantModel).toEqual({ messageId: "msg", model: "m", createdAt: 3, promptId: "msg_prompt" });
    const restated = normalizeProviderEvent(event("2", { input: 25 }), memory);
    expect(restated.assistantUsage).toEqual({ messageId: "msg", usage: { input: 25 }, promptId: "msg_prompt" });
  });

  test("a native steer takes over subagent billing only when delivered", () => {
    const memory = createProviderEventMemory();
    const emit = (type: string, data: Record<string, unknown>) =>
      normalizeProviderEvent({ type: `session.next.${type}`, data: { sessionID: "child", ...data } }, memory);
    const start = (assistantMessageID: string) => emit("step.started", { assistantMessageID, model: { id: "astra", providerID: "openai" } });
    const end = (assistantMessageID: string, input: number, cost: number) => emit("step.ended", { assistantMessageID, tokens: { input }, cost });
    const steer = { messageID: "p2", delivery: "steer", prompt: { text: "Second task" } };
    emit("prompted", { messageID: "p1", prompt: { text: "First task" } });
    expect(start("m1").assistantModel?.promptId).toBe("p1");
    emit("prompt.admitted", steer);
    expect(end("m1", 1000, 0.5).assistantUsage).toEqual({ messageId: "m1", promptId: "p1", usage: { input: 1000, costUsd: 0.5 } });
    emit("prompted", steer);
    expect(start("m2").assistantModel?.promptId).toBe("p2");
    expect(end("m2", 400, 0.2).assistantUsage).toEqual({ messageId: "m2", promptId: "p2", usage: { input: 400, costUsd: 0.2 } });
  });

  test("a live assistant message that names no prompt answers the newest one its session received", () => {
    const memory = createProviderEventMemory();
    const user = (id: string, sessionID: string) => ({ id: `u:${id}`, type: "message.updated", data: { info: { id, sessionID, role: "user", time: { created: 1 } } } });
    const assistant = (id: string, sessionID: string) => ({ id: `a:${id}`, type: "message.updated", data: { info: { id, sessionID, role: "assistant", time: { created: 2 }, tokens: { input: 1 } } } });
    normalizeProviderEvent(user("prompt_1", "s"), memory);
    normalizeProviderEvent(user("other_prompt", "elsewhere"), memory);
    expect(normalizeProviderEvent(assistant("reply_1", "s"), memory).assistantUsage?.promptId).toBe("prompt_1");
    // A further task given to the same session is a further prompt.
    normalizeProviderEvent(user("prompt_2", "s"), memory);
    expect(normalizeProviderEvent(assistant("reply_2", "s"), memory).assistantUsage?.promptId).toBe("prompt_2");
    // A session that was never seen to receive one names none.
    expect(normalizeProviderEvent(assistant("reply_x", "unseen"), memory).assistantUsage).toEqual({ messageId: "reply_x", usage: { input: 1 } });
  });

  test("the usage carrier names the agent that produced the message, live and stored", () => {
    const memory = createProviderEventMemory();
    const live = normalizeProviderEvent({ id: "1", type: "message.updated", data: { info: { id: "msg_l", sessionID: "s", role: "assistant", agent: "compaction", time: { created: 3 }, tokens: { input: 9 } } } }, memory);
    expect(live.updates).toContainEqual({ kind: "upsert", item: expect.objectContaining({ id: "usage:msg_l", agent: "compaction" }) });
    const classic = normalizeProviderMessage({ info: { id: "msg_c", role: "assistant", agent: "build", tokens: { input: 5 } }, parts: [] });
    expect(classic.find(item => item.id === "usage:msg_c")).toEqual(expect.objectContaining({ agent: "build" }));
    // Older classic records named it `mode`.
    const older = normalizeProviderMessage({ info: { id: "msg_o", role: "assistant", mode: "plan", tokens: { input: 5 } }, parts: [] });
    expect(older.find(item => item.id === "usage:msg_o")).toEqual(expect.objectContaining({ agent: "plan" }));
    const v2 = normalizeProviderMessage({ id: "msg_v2", type: "assistant", agent: "build", content: [], tokens: { input: 5 } });
    expect(v2.find(item => item.id === "usage:msg_v2")).toEqual(expect.objectContaining({ agent: "build" }));
    // No agent named: the carrier asserts none.
    const bare = normalizeProviderMessage({ id: "msg_b", type: "assistant", content: [], tokens: { input: 5 } });
    expect(bare.find(item => item.id === "usage:msg_b")).not.toHaveProperty("agent");
  });

  test("a flat v2 stored record names its model as a reference, not a modelID field", () => {
    // The v2 store writes `model: { id, providerID }` where the classic store
    // wrote `modelID`. Reconstruction reads stored records, and a completed
    // attribution is banked — read only the classic field and a persisted v2
    // child restores its cost with no model label, permanently.
    expect(storedMessageUsage({ id: "msg_v2", type: "assistant", model: { id: "gpt-5.6-sol", providerID: "openai" }, tokens: { input: 5 } }))
      .toEqual({ messageId: "msg_v2", createdAt: 0, usage: { input: 5 }, model: "gpt-5.6-sol" });
    expect(storedMessageUsage({ info: { id: "msg_classic", role: "assistant", modelID: "claude-sonnet-4-5", tokens: { input: 7 } }, parts: [] }))
      .toEqual({ messageId: "msg_classic", createdAt: 0, usage: { input: 7 }, model: "claude-sonnet-4-5" });
  });

  test("a message's price rides its usage, live and from history, and zero is kept", () => {
    // `cost` is a sibling of `tokens` on the message, so it has to be read
    // beside them rather than from them. History is what restores a
    // reopened conversation's cost, so the stored reader must see it too.
    expect(storedMessageUsage({ id: "msg_v2", type: "assistant", model: { id: "gpt-5.6-sol", providerID: "openai" }, tokens: { input: 5 }, cost: 0.0125 }))
      .toEqual({ messageId: "msg_v2", createdAt: 0, usage: { input: 5, costUsd: 0.0125 }, model: "gpt-5.6-sol" });
    const stored = normalizeProviderMessage({
      info: { id: "msg_c", sessionID: "s1", role: "assistant", providerID: "openai", modelID: "gpt-5.6-sol", time: { created: 6 }, tokens: { input: 5 }, cost: 0.0125 },
      parts: [{ id: "prt_c", type: "text", text: "Priced." }],
    });
    expect(stored.find(item => item.id === "usage:msg_c")).toEqual(expect.objectContaining({ usage: { input: 5, costUsd: 0.0125 } }));
    const memory = createProviderEventMemory();
    const live = normalizeProviderEvent({
      id: "1", type: "message.updated",
      data: { info: { id: "msg_l", sessionID: "s", role: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 3 }, tokens: { input: 100 }, cost: 0.02 } },
    }, memory);
    expect(live.updates.find(update => update.kind === "upsert" && update.item.id === "usage:msg_l"))
      .toEqual(expect.objectContaining({ item: expect.objectContaining({ usage: { input: 100, costUsd: 0.02 } }) }));
    // OpenCode reports 0 for a model it has no price for. That is a
    // statement ("unpriced"), kept as zero for the readout to judge; only a
    // missing or malformed figure is absent.
    expect(storedMessageUsage({ id: "msg_free", type: "assistant", tokens: { input: 5 }, cost: 0 })?.usage).toEqual({ input: 5, costUsd: 0 });
    expect(storedMessageUsage({ id: "msg_nan", type: "assistant", tokens: { input: 5 }, cost: "0.02" })?.usage).toEqual({ input: 5 });
    expect(storedMessageUsage({ id: "msg_neg", type: "assistant", tokens: { input: 5 }, cost: -1 })?.usage).toEqual({ input: 5 });
  });

  test("a stored message with only tool parts keeps its usage on a hidden carrier", () => {
    const items = normalizeProviderMessage({
      info: { id: "msg_t", sessionID: "s1", role: "assistant", time: { created: 6 }, tokens },
      parts: [{ id: "prt_tool", type: "tool", tool: "read", callID: "c", state: { status: "completed", input: {}, output: "ok" } }],
    });
    // Reopening a conversation whose newest message was tool-only must not
    // lose the window's current fill.
    expect(items).toEqual([
      expect.objectContaining({ id: "tool:prt_tool" }),
      expect.objectContaining({ id: "usage:msg_t", type: "assistant_message", markdown: "", usage }),
    ]);
  });

  test("a user message's tokens are not read, and no memory means no usage", () => {
    const memory = createProviderEventMemory();
    const user = { id: "1", type: "message.updated", data: { info: { id: "msg_u", sessionID: "s", role: "user", time: { created: 1 }, tokens } } };
    expect(normalizeProviderEvent(user, memory).updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ type: "user_message" }) },
    ]);
    expect(normalizeProviderEvent(user, memory).updates.some(update =>
      update.kind === "upsert" && update.item.id.startsWith("usage:"))).toBe(false);

    // Called without memory (the shape most of this suite uses), an
    // assistant's usage still reports — it needs no memory to place.
    const assistant = { id: "2", type: "message.updated", data: { info: { id: "msg_a", sessionID: "s", role: "assistant", time: { created: 2 }, tokens } } };
    expect(normalizeProviderEvent(assistant).updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "usage:msg_a", markdown: "", usage }) },
    ]);
  });
});

describe("both OpenCode event naming generations", () => {
  function apply(events: Array<Record<string, unknown>>) {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    for (const event of events) {
      for (const update of normalizeProviderEvent(event).updates) projection.apply(update);
    }
    return projection;
  }

  // The exact bridged shape observed in the OpenCode 1.18 binary:
  // action → permission, resources → patterns, save → always.
  const classicAsked = {
    id: "e1",
    type: "permission.asked",
    properties: { id: "perm_1", sessionID: "s", permission: "skill", patterns: ["review-code"], always: [], metadata: {} },
  };
  const v2Asked = {
    id: "e2",
    type: "permission.v2.asked",
    data: { id: "perm_1", sessionID: "s", action: "skill", resources: ["review-code"] },
  };

  test("a classic permission ask renders as a pending request", () => {
    const items = apply([classicAsked]).items();
    expect(items).toEqual([expect.objectContaining({
      id: "permission:perm_1",
      type: "permission",
      requestId: "perm_1",
      action: "skill",
      resources: ["review-code"],
      status: "pending",
    })]);
  });

  // OpenCode attaches an edit's pending change on the permission's
  // `metadata.diff` — a `@@`-hunk unified diff, the shape observed in the
  // 1.18 binary. A permission without one carries no diff.
  test("an edit permission keeps its pending diff, a plain one carries none", () => {
    const edit = { id: "e3", type: "permission.v2.asked", data: { id: "perm_2", sessionID: "s", action: "edit", resources: ["src/app.ts"], metadata: { diff: "@@ -1 +1 @@\n-old\n+new" } } };
    const [item] = apply([edit]).items();
    expect(item).toEqual(expect.objectContaining({ id: "permission:perm_2", diff: "@@ -1 +1 @@\n-old\n+new" }));

    const [plain] = apply([v2Asked]).items();
    expect(plain).not.toHaveProperty("diff");
  });

  // Captured live from the OpenCode 1.18.29 binary for a `git status --short`
  // Bash call: the classic event names the command in `patterns` and the rule
  // an "always" reply would install in `always`. The two differ, which is
  // the whole reason the card carries both. The v2 shape follows the pinned
  // schema (`packages/schema/src/permission.ts`): `resources` and optional
  // `save`; the 1.18.29 v2 stream did not announce this request at all.
  const liveClassicAsked = {
    id: "evt_08710f4e500118Yk5JLSdunwMm",
    type: "permission.asked",
    properties: {
      id: "per_08710f4e4001Yau4bCos7QJKz3",
      sessionID: "ses_f78ef1234ffeVVXiXgdMrBHRDU",
      permission: "bash",
      patterns: ["git status --short"],
      metadata: { command: "git status --short" },
      always: ["git status *"],
      tool: { messageID: "msg_08710ee860015HQM7qPhPSk1bV", callID: "call_32030879c1ef480e9cf4a819" },
    },
  };
  const liveV2Asked = {
    id: "evt_v2",
    type: "permission.v2.asked",
    data: { id: "per_08710f4e4001Yau4bCos7QJKz3", sessionID: "ses_f78ef1234ffeVVXiXgdMrBHRDU", action: "bash", resources: ["git status --short"], save: ["git status *"], metadata: { command: "git status --short" } },
  };

  test("a request carries the rule an always reply installs, apart from its command, under either generation", () => {
    for (const asked of [liveClassicAsked, liveV2Asked]) {
      const [item] = apply([asked]).items();
      expect(item).toEqual(expect.objectContaining({
        id: "permission:per_08710f4e4001Yau4bCos7QJKz3",
        action: "bash",
        resources: ["git status --short"],
        alwaysPatterns: ["git status *"],
        status: "pending",
      }));
    }
    // Announced under both, the patterns are carried once.
    const items = apply([liveClassicAsked, liveV2Asked]).items();
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(expect.objectContaining({ alwaysPatterns: ["git status *"] }));
    // Neither spelling present: nothing reusable, said as an empty list.
    expect(apply([v2Asked]).items()[0]).toEqual(expect.objectContaining({ alwaysPatterns: [] }));
  });

  // The classic event names the tool call the request belongs to
  // (`tool.callID`, the id the tool row was minted from); the 1.18.29 v2
  // spelling carries no such reference. A card with the reference can show
  // the call's arguments; one without falls back on the action name.
  test("a request names the tool row it belongs to when the event carries the call", () => {
    expect(apply([liveClassicAsked]).items()[0]).toEqual(expect.objectContaining({ sourceToolId: "tool:call_32030879c1ef480e9cf4a819" }));
    expect(apply([liveV2Asked]).items()[0]).not.toHaveProperty("sourceToolId");
    // Announced under both, the reference survives whichever arrives second.
    for (const order of [[liveClassicAsked, liveV2Asked], [liveV2Asked, liveClassicAsked]]) {
      expect(apply(order).items()[0]).toEqual(expect.objectContaining({ sourceToolId: "tool:call_32030879c1ef480e9cf4a819" }));
    }
  });

  test("a later announcement without patterns keeps the ones already known", () => {
    // The v2 schema's `save` is optional. A bridge that announces the same
    // request twice, the second time without it, must not blank the rule.
    const v2WithoutSave = { ...liveV2Asked, data: { ...liveV2Asked.data, save: undefined } };
    const items = apply([liveClassicAsked, v2WithoutSave]).items();
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(expect.objectContaining({ alwaysPatterns: ["git status *"] }));
  });

  test("empty strings never reach the client", () => {
    const dirty = { ...liveClassicAsked, properties: { ...liveClassicAsked.properties, patterns: ["git status --short", ""], always: ["", "git status *"] } };
    expect(apply([dirty]).items()[0]).toEqual(expect.objectContaining({ resources: ["git status --short"], alwaysPatterns: ["git status *"] }));
  });

  test("a reply keeps the ask's always patterns", () => {
    const items = apply([
      liveClassicAsked,
      { id: "e3", type: "permission.replied", properties: { sessionID: "ses_f78ef1234ffeVVXiXgdMrBHRDU", requestID: "per_08710f4e4001Yau4bCos7QJKz3", reply: "always" } },
    ]).items();
    expect(items[0]).toEqual(expect.objectContaining({ status: "resolved", outcome: "approved-session", alwaysPatterns: ["git status *"] }));
  });

  test("the same request under both generations settles as one entry, either order", () => {
    for (const order of [[v2Asked, classicAsked], [classicAsked, v2Asked]]) {
      const items = apply(order).items();
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual(expect.objectContaining({
        id: "permission:perm_1",
        action: "skill",
        resources: ["review-code"],
        status: "pending",
      }));
    }
  });

  test("a classic reply resolves the entry its ask created", () => {
    const items = apply([
      classicAsked,
      { id: "e3", type: "permission.replied", properties: { sessionID: "s", requestID: "perm_1", reply: "once" } },
    ]).items();
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(expect.objectContaining({
      status: "resolved",
      outcome: "approved-once",
      // The reply carries no action or resources; the merge keeps the ask's.
      action: "skill",
      resources: ["review-code"],
    }));
  });

  test("a classic question ask renders and resolves", () => {
    const asked = {
      id: "q1",
      type: "question.asked",
      properties: {
        id: "que_1",
        sessionID: "s",
        questions: [{ prompt: "Proceed?", header: "Skill", options: [{ label: "Yes" }, { label: "No" }] }],
      },
    };
    const pending = apply([asked]).items();
    expect(pending).toEqual([expect.objectContaining({ id: "question:que_1", type: "question", status: "pending" })]);

    const resolved = apply([
      asked,
      { id: "q2", type: "question.replied", properties: { sessionID: "s", requestID: "que_1", answers: [["Yes"]] } },
    ]).items();
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toEqual(expect.objectContaining({
      status: "resolved",
      outcome: { kind: "answered", answers: [["Yes"]] },
    }));
  });

  test("a classic question rejection records the rejection", () => {
    const items = apply([
      { id: "q1", type: "question.asked", properties: { id: "que_2", sessionID: "s", questions: [{ prompt: "Go?", options: [] }] } },
      { id: "q2", type: "question.rejected", properties: { sessionID: "s", requestID: "que_2" } },
    ]).items();
    expect(items[0]).toEqual(expect.objectContaining({ status: "resolved", outcome: { kind: "rejected" } }));
  });

  test("classic interaction events are recognized, not counted as discards", () => {
    for (const event of [classicAsked, { id: "q", type: "question.asked", properties: { id: "q1", sessionID: "s", questions: [] } }]) {
      expect(normalizeProviderEvent(event).outcome).toBe("handled");
    }
  });
});

describe("compaction and revert stop the transcript from lying", () => {
  const assistant = (id: string, created: number, input: number) => ({
    id, sessionID: "s", role: "assistant", time: { created }, tokens: { input }, cost: 0.1,
  });
  const previous = assistant("a", 10, 300);
  const summary = { ...assistant("b", 20, 350), summary: true, finish: "stop", time: { created: 20, completed: 25 } };
  const next = assistant("c", 30, 40);
  const compacted = { type: "session.compacted", properties: { sessionID: "s" } };
  const updated = (info: typeof previous) => ({ type: "message.updated", properties: { info } });

  test("native 1.19 history writes a compaction only at completion, without a status", () => {
    const before = normalizeProviderMessage({ type: "assistant", id: "a", time: { created: 10 }, tokens: { input: 300 } });
    const compaction = { type: "compaction", id: "b", reason: "manual", summary: "Earlier turns", recent: "a", time: { created: 20 } };
    const read = (message: typeof compaction & { status?: string }) =>
      contextReadout([...before, ...normalizeProviderMessage(message)], [], undefined, "total")?.used;
    expect(read(compaction)).toBeUndefined();
    expect(read({ ...compaction, status: "running" })).toBe(300);
    expect(read({ ...compaction, status: "failed" })).toBe(300);
  });

  test("native 1.19 steps refill the meter after compaction without a classic message event", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const memory = createProviderEventMemory();
    const emit = (type: string, timestamp: number, data: Record<string, unknown>) => {
      const event = normalizeProviderEvent({ type: `session.next.${type}`, data: { sessionID: "s", timestamp, ...data } }, memory);
      for (const update of event.updates) projection.apply(update);
      return event;
    };
    const read = () => contextReadout(projection.items(), [], undefined, "total");
    const tokens = { input: 20, output: 5, reasoning: 3, cache: { read: 10, write: 2 } };
    emit("step.ended", 10, { assistantMessageID: "a", finish: "stop", tokens: { ...tokens, input: 280 }, cost: 0.1 });
    expect(read()?.used).toBe(300);
    emit("compaction.ended", 20, { messageID: "b", reason: "manual", text: "Earlier turns", recent: "a" });
    expect(read()).toBeUndefined();
    emit("prompted", 25, { messageID: "p", prompt: { text: "Continue" } });
    const step = { assistantMessageID: "c", agent: "build", model: { providerID: "openai", id: "astra" } };
    const started = emit("step.started", 30, step);
    expect(started.assistantModel).toMatchObject({ messageId: "c", model: "astra", promptId: "p" });
    expect(read()).toBeUndefined();
    const end = { assistantMessageID: "c", finish: "stop", tokens, cost: 0.02, files: ["a.ts"] };
    const ended = emit("step.ended", 35, end);
    expect(ended.assistantUsage).toMatchObject({ messageId: "c", usage: { costUsd: 0.02 }, promptId: "p" });
    expect(read()).toMatchObject({ used: 40, model: { providerId: "openai", modelId: "astra" } });
    expect(projection.items()).toContainEqual(expect.objectContaining({ type: "file_change", path: "a.ts" }));
    const stored = normalizeProviderMessage({ ...step, ...end, id: "c", type: "assistant", time: { created: 30, completed: 35 } });
    expect(projection.get("usage:c")).toEqual(stored.find(item => item.id === "usage:c"));
  });

  test.each(["live", "stored"])("classic %s compaction clears the paid summary until the next call", path => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const memory = createProviderEventMemory();
    const emit = (event: Record<string, unknown>) => {
      for (const update of normalizeProviderEvent(event, memory).updates) projection.apply(update);
    };
    const add = (info: typeof previous) => {
      const parts = info === summary ? [{ id: "p", messageID: info.id, type: "text", text: "Earlier turns" }] : [];
      if (path === "stored") {
        for (const item of normalizeProviderMessage({ info, parts })) projection.upsert(item);
      } else {
        emit(updated(info));
        for (const part of parts) emit({ type: "message.part.updated", properties: { sessionID: "s", part, timestamp: 21 } });
      }
    };
    const read = () => contextReadout(projection.items(), [], undefined, "total")?.used;
    add(previous);
    expect(read()).toBe(300);
    add(summary);
    if (path === "live") emit(compacted);
    expect(read()).toBeUndefined();
    expect(projection.items().filter(item => item.type === "notice")).toHaveLength(1);
    expect(projection.items().flatMap(item => item.type === "assistant_message" && item.markdown ? [item.markdown] : [])).toEqual(["Earlier turns"]);
    expect(projection.items().flatMap(item => item.type === "assistant_message" && item.usage ? [item.usage.costUsd] : [])).toEqual([0.1, 0.1]);
    add(next);
    expect(read()).toBe(40);
  });

  test.each([summary.time, { created: 20 }])("removing a classic summary restores the previous reading after reconnect: %j", time => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    const memory = createProviderEventMemory();
    for (const event of [updated(previous), updated({ ...summary, time }), compacted]) {
      for (const update of normalizeProviderEvent(event, memory).updates) projection.apply(update);
    }
    const read = () => contextReadout(projection.items(), [], undefined, "total")?.used;
    expect(read()).toBeUndefined();
    const removal = { type: "message.removed", properties: { sessionID: "s", messageID: summary.id } };
    for (const update of normalizeProviderEvent(removal, createProviderEventMemory()).updates) projection.apply(update);
    expect(read()).toBe(300);
  });

  test("a finished classic summary without an end timestamp sorts after its own usage", () => {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    for (const item of normalizeProviderMessage({ info: { ...summary, time: { created: 20 } }, parts: [] })) projection.upsert(item);
    expect(contextReadout(projection.items(), [], undefined, "total")).toBeUndefined();
  });

  test("classic completion without a witnessed summary still clears usage; unfinished and failed summaries do not", () => {
    const before = normalizeProviderMessage({ info: previous, parts: [] });
    expect(contextReadout([...before, ...items(compacted)], [], undefined, "total")).toBeUndefined();
    for (const info of [
      { ...summary, finish: undefined, time: { created: 20 }, tokens: { input: 0 } },
      { ...summary, error: { name: "MessageAbortedError", data: { message: "Stopped" } }, tokens: { input: 0 } },
      { ...summary, finish: "error", tokens: { input: 0 } },
    ]) {
      for (const rows of [normalizeProviderMessage({ info, parts: [] }), items(updated(info))]) {
        expect(contextReadout([...before, ...rows], [], undefined, "total")?.used).toBe(300);
      }
    }
  });

  function items(event: Record<string, unknown>) {
    const projection = new ConversationProjection(new ConversationReplay("g", "s", 10_000));
    for (const update of normalizeProviderEvent(event).updates) projection.apply(update);
    return projection.items();
  }

  test("a compacted conversation says so instead of appearing to lose content", () => {
    expect(items({ id: "c1", type: "session.next.compaction.started", data: { sessionID: "s" } })[0])
      .toEqual(expect.objectContaining({ type: "notice", level: "info", message: expect.stringContaining("Compacting") }));

    expect(items({ id: "c2", type: "session.next.compaction.ended", data: { sessionID: "s", summary: "Summarized 40 turns" } })[0])
      .toEqual(expect.objectContaining({ type: "notice", message: "Summarized 40 turns" }));

    // No summary in the payload still explains what happened.
    expect(items({ id: "c3", type: "session.next.compaction.ended", data: { sessionID: "s" } })[0])
      .toEqual(expect.objectContaining({ type: "notice", message: expect.stringContaining("compacted") }));
  });

  test("revert lifecycle events request authoritative reconciliation without adding notices", () => {
    for (const [type, lifecycle] of [
      ["session.next.revert.staged", "staged"],
      ["session.next.revert.committed", "committed"],
      ["session.next.revert.cleared", "cleared"],
    ] as const) {
      const normalized = normalizeProviderEvent({ id: type, type, data: { sessionID: "s" } });
      expect(normalized).toEqual(expect.objectContaining({
        conversationId: "s",
        outcome: "handled",
        updates: [],
        revertLifecycle: lifecycle,
      }));
      expect(items({ id: type, type, data: { sessionID: "s" } })).toEqual([]);
    }
  });

  test("compaction delta is intentionally ignored, not counted as a discard", () => {
    expect(normalizeProviderEvent({ id: "d", type: "session.next.compaction.delta", data: { sessionID: "s" } }).outcome).toBe("ignored");
    // While a genuinely unknown type stays countable.
    expect(normalizeProviderEvent({ id: "x", type: "session.next.something.new", data: { sessionID: "s" } }).outcome).toBe("unrecognized");
  });
});

describe("interaction items name the conversation that owns them", () => {
  // Answers are addressed to the owner, so an item without one would send a
  // reply to whichever conversation happened to be on screen.
  const events = [
    { id: "e", type: "permission.v2.asked", data: { id: "p1", sessionID: "s9", action: "bash", resources: ["ls"] } },
    { id: "e", type: "permission.asked", properties: { id: "p2", sessionID: "s9", permission: "bash", patterns: ["ls"] } },
    { id: "e", type: "permission.v2.replied", data: { sessionID: "s9", requestID: "p1", reply: "once" } },
    { id: "e", type: "permission.replied", properties: { sessionID: "s9", requestID: "p2", reply: "once" } },
    { id: "e", type: "question.v2.asked", data: { id: "q1", sessionID: "s9", questions: [] } },
    { id: "e", type: "question.asked", properties: { id: "q2", sessionID: "s9", questions: [] } },
    { id: "e", type: "question.v2.replied", data: { sessionID: "s9", requestID: "q1", answers: [["a"]] } },
    { id: "e", type: "question.rejected", properties: { sessionID: "s9", requestID: "q2" } },
  ];

  test("every event path stamps the owner, in both naming generations", () => {
    for (const event of events) {
      const updates = normalizeProviderEvent(event).updates;
      expect(updates.length).toBeGreaterThan(0);
      for (const update of updates) {
        if (update.kind !== "upsert") continue;
        expect(update.item).toEqual(expect.objectContaining({ conversationId: "s9" }));
      }
    }
  });
});

describe("user message attachments", () => {
  test("v2 user files echo verbatim uris that recover the issued id", () => {
    const items = normalizeProviderMessage({
      id: "msg_1",
      type: "user",
      time: { created: 5 },
      text: "look",
      files: [
        { uri: "file:///state/uatu/attachments/ab/11111111-2222-4333-8444-555555555555.png", mime: "image/png", name: "shot.png" },
        { uri: "file:///somewhere/else/readme.png", mime: "image/png", name: "unlinked.png" },
      ],
    });
    expect(items).toEqual([{
      id: "message:msg_1",
      type: "user_message",
      createdAt: 5,
      text: "look",
      attachments: [
        { id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" },
        // Not an issued-id basename: an id-less placeholder reference.
        { name: "unlinked.png", mimeType: "image/png" },
      ],
    }]);
  });

  test("a v2 user message without files carries no attachments key", () => {
    const [item] = normalizeProviderMessage({ id: "msg_2", type: "user", time: { created: 1 }, text: "plain" });
    expect(item).not.toHaveProperty("attachments");
  });

  test("classic stored file parts degrade to placeholders without passing bytes through", () => {
    const items = normalizeProviderMessage({
      info: { id: "msg_3", role: "user", time: { created: 7 } },
      parts: [
        { type: "text", text: "see attached" },
        { type: "file", mime: "image/png", filename: "probe.png", url: "data:image/png;base64,AAAA" },
      ],
    });
    expect(items).toEqual([{
      id: "message:msg_3",
      type: "user_message",
      createdAt: 7,
      text: "see attached",
      attachments: [{ name: "probe.png", mimeType: "image/png" }],
    }]);
    expect(JSON.stringify(items)).not.toContain("base64");
  });
});

describe("durable-store user messages (post-turn classic form)", () => {
  test("synthetic captions stay out of the text and give the attachment its id back", () => {
    // The exact shape a live session's durable store held after a real turn:
    // real text, a synthetic Read caption carrying the stored path, and the
    // file part rewritten to an inline data: URL.
    const items = normalizeProviderMessage({
      info: { id: "msg_9", role: "user", time: { created: 3 } },
      parts: [
        { type: "text", text: "Reply with the single word ok." },
        { type: "text", synthetic: true, text: 'Called the Read tool with the following input: {"filePath":"/Users/x/.local/state/uatu/attachments/14adeeded8179012/eb638c39-4073-490b-b957-f5d5d1544a48.png"}' },
        { type: "file", url: "data:image/png;base64,AAAA", mime: "image/png", filename: "live-check.png" },
      ],
    });
    expect(items).toEqual([{
      id: "message:msg_9",
      type: "user_message",
      createdAt: 3,
      text: "Reply with the single word ok.",
      attachments: [{ id: "eb638c39-4073-490b-b957-f5d5d1544a48", name: "live-check.png", mimeType: "image/png" }],
    }]);
    expect(JSON.stringify(items)).not.toContain("base64");
    expect(JSON.stringify(items)).not.toContain("Read tool");
  });

  test("a file part without any caption stays an id-less placeholder", () => {
    const items = normalizeProviderMessage({
      info: { id: "msg_10", role: "user", time: { created: 3 } },
      parts: [
        { type: "text", text: "see attached" },
        { type: "file", url: "data:image/png;base64,AAAA", mime: "image/png", filename: "orphan.png" },
      ],
    });
    expect(items[0]).toEqual(expect.objectContaining({
      attachments: [{ name: "orphan.png", mimeType: "image/png" }],
    }));
  });

  test("captions pair with file parts in order across multiple attachments", () => {
    const caption = (uuid: string) => ({ type: "text", synthetic: true, text: `Called the Read tool with the following input: {"filePath":"/state/a/${uuid}.webp"}` });
    const items = normalizeProviderMessage({
      info: { id: "msg_11", role: "user", time: { created: 3 } },
      parts: [
        { type: "text", text: "two images" },
        caption("11111111-2222-4333-8444-555555555555"),
        caption("22222222-2222-4333-8444-555555555555"),
        { type: "file", url: "data:image/webp;base64,AAAA", mime: "image/webp", filename: "one.webp" },
        { type: "file", url: "data:image/webp;base64,AAAA", mime: "image/webp", filename: "two.webp" },
      ],
    });
    expect((items[0] as { attachments?: unknown }).attachments).toEqual([
      { id: "11111111-2222-4333-8444-555555555555", name: "one.webp", mimeType: "image/webp" },
      { id: "22222222-2222-4333-8444-555555555555", name: "two.webp", mimeType: "image/webp" },
    ]);
  });
});

describe("attachment contract filtering and caption alignment", () => {
  test("non-image and mime-less provider files stay out of the attachments field", () => {
    const [flat] = normalizeProviderMessage({
      id: "msg_20", type: "user", time: { created: 1 }, text: "mixed",
      files: [
        { uri: "file:///s/11111111-2222-4333-8444-555555555555.png", mime: "image/png", name: "ok.png" },
        { uri: "file:///s/notes.txt", mime: "text/plain", name: "notes.txt" },
        { uri: "file:///s/mystery.bin", name: "mystery.bin" },
        { uri: "file:///s/vector.svg", mime: "image/svg+xml", name: "vector.svg" },
      ],
    });
    expect((flat as { attachments?: unknown[] }).attachments).toEqual([
      { id: "11111111-2222-4333-8444-555555555555", name: "ok.png", mimeType: "image/png" },
    ]);
    const [stored] = normalizeProviderMessage({
      info: { id: "msg_21", role: "user", time: { created: 1 } },
      parts: [
        { type: "text", text: "mixed" },
        { type: "file", url: "data:text/plain;base64,AAAA", mime: "text/plain", filename: "notes.txt" },
      ],
    });
    expect(stored).not.toHaveProperty("attachments");
  });

  test("a drifted caption yields a placeholder for its own slot, never a shifted id", () => {
    const items = normalizeProviderMessage({
      info: { id: "msg_22", role: "user", time: { created: 1 } },
      parts: [
        { type: "text", text: "two images" },
        { type: "text", synthetic: true, text: "Called the Read tool with something unrecognizable" },
        { type: "text", synthetic: true, text: 'Called the Read tool with the following input: {"filePath":"/s/22222222-2222-4333-8444-555555555555.webp"}' },
        { type: "file", url: "data:image/webp;base64,AAAA", mime: "image/webp", filename: "one.webp" },
        { type: "file", url: "data:image/webp;base64,AAAA", mime: "image/webp", filename: "two.webp" },
      ],
    });
    expect((items[0] as { attachments?: unknown[] }).attachments).toEqual([
      // Slot one drifted: placeholder, NOT the second caption's id.
      { name: "one.webp", mimeType: "image/webp" },
      { id: "22222222-2222-4333-8444-555555555555", name: "two.webp", mimeType: "image/webp" },
    ]);
  });
});

describe("replayed attachment names honor the response contract", () => {
  test("an overlong provider filename truncates to 200 code points on both paths", () => {
    const longName = "n".repeat(250) + ".png";
    const [flat] = normalizeProviderMessage({
      id: "msg_30", type: "user", time: { created: 1 }, text: "long",
      files: [{ uri: "file:///s/11111111-2222-4333-8444-555555555555.png", mime: "image/png", name: longName }],
    });
    const flatName = (flat as { attachments: Array<{ name: string }> }).attachments[0]!.name;
    expect([...flatName].length).toBe(200);
    const [stored] = normalizeProviderMessage({
      info: { id: "msg_31", role: "user", time: { created: 1 } },
      parts: [{ type: "file", url: "data:image/png;base64,AAAA", mime: "image/png", filename: longName }],
    });
    const storedName = (stored as { attachments: Array<{ name: string }> }).attachments[0]!.name;
    expect([...storedName].length).toBe(200);
  });
});

describe("caption cardinality and replay bounds", () => {
  test("a missing caption part disables positional recovery entirely", () => {
    // One caption, two files: which file the surviving caption belongs to is
    // unprovable, so both slots degrade to placeholders.
    const items = normalizeProviderMessage({
      info: { id: "msg_40", role: "user", time: { created: 1 } },
      parts: [
        { type: "text", text: "two images" },
        { type: "text", synthetic: true, text: 'Called the Read tool with the following input: {"filePath":"/s/22222222-2222-4333-8444-555555555555.webp"}' },
        { type: "file", url: "data:image/webp;base64,AAAA", mime: "image/webp", filename: "one.webp" },
        { type: "file", url: "data:image/webp;base64,AAAA", mime: "image/webp", filename: "two.webp" },
      ],
    });
    expect((items[0] as { attachments?: unknown[] }).attachments).toEqual([
      { name: "one.webp", mimeType: "image/webp" },
      { name: "two.webp", mimeType: "image/webp" },
    ]);
  });

  test("replayed attachments cap at eight on both paths", () => {
    const files = Array.from({ length: 10 }, (_, index) => ({
      uri: `file:///s/${index}1111111-2222-4333-8444-555555555555.png`, mime: "image/png", name: `f${index}.png`,
    }));
    const [flat] = normalizeProviderMessage({ id: "msg_41", type: "user", time: { created: 1 }, text: "many", files });
    expect((flat as { attachments: unknown[] }).attachments).toHaveLength(8);
    const parts = Array.from({ length: 10 }, (_, index) => ({
      type: "file", url: "data:image/png;base64,AAAA", mime: "image/png", filename: `f${index}.png`,
    }));
    const [stored] = normalizeProviderMessage({ info: { id: "msg_42", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "many" }, ...parts] });
    expect((stored as { attachments: unknown[] }).attachments).toHaveLength(8);
  });
});

// The error OpenCode 1.18.34 reported for a rejected Groq key on 2026-10-03,
// trimmed of its response headers.
describe("OpenCode 1.x login failures", () => {
  const rejectedKey = { name: "APIError", data: { message: "Invalid API Key", statusCode: 401, isRetryable: false } };

  test("a provider's 401 or a missing credential marks the failure notice as a login failure", () => {
    for (const error of [rejectedKey, { name: "ProviderAuthError", data: { providerID: "groq", message: "No credentials for groq" } }]) {
      const updates = normalizeProviderEvent({ id: "error-event", type: "session.error", data: { sessionID: "s1", error } }).updates;
      const notice = updates.find(update => update.kind === "upsert");
      expect(notice).toMatchObject({ kind: "upsert", item: { type: "notice", level: "error", code: "login-failed", message: error.data.message } });
      if (notice?.kind === "upsert") expect(parseConversationItem(JSON.parse(JSON.stringify(notice.item)))).toEqual(notice.item);
    }
  });

  test("any other failure stays an ordinary error notice", () => {
    for (const error of [{ name: "APIError", data: { message: "Overloaded", statusCode: 529 } }, { data: { message: "Provider failed" } }]) {
      const notice = normalizeProviderEvent({ id: "error-event", type: "session.error", data: { sessionID: "s1", error } }).updates.find(update => update.kind === "upsert");
      expect(notice?.kind === "upsert" && notice.item.type === "notice" && notice.item.code).toBeFalsy();
    }
  });
});

// D1 liveness contract: OpenCode 1.x carries no turn tokens, and a status is a
// repeat (the provider marks only a witnessed session.idle) or a continuation
// (a retryable failed step), never both.
test("OpenCode 1.x normalization conforms to the liveness contract", () => {
  const memory = createProviderEventMemory(), checker = livenessChecker();
  const event = (type: string, properties: Record<string, unknown> = {}, alias = false) =>
    checker.observe(normalizeProviderEvent({ type, properties: { sessionID: "s", timestamp: 1, assistantMessageID: "m", ...properties }, ...(alias ? { [OPENCODE_COMPLETION_ALIAS]: true } : {}) }, memory).updates);
  const updates = [
    ...event("session.status", { status: { type: "busy" } }),
    ...event("message.part.updated", { part: { id: "p", messageID: "m", type: "text", text: "![shot](s.png)" } }),
    ...event("message.part.updated", { part: { id: "p", messageID: "m", type: "text", text: "![shot](s.png)", time: { end: 2 } } }),
    ...event("session.next.text.started", { textID: "t", text: "" }),
    ...event("session.next.text.delta", { textID: "t", delta: "Hi" }),
    ...event("session.next.text.ended", { textID: "t", text: "Hi" }),
    ...event("session.next.step.failed", { error: { message: "Rate limited" } }),
    ...event("session.status", { status: { type: "retry", attempt: 1, message: "Retrying", next: 2 } }),
    ...event("session.status", { status: { type: "idle" } }),
    ...event("session.idle", {}, true),
    ...event("session.idle"),
    ...event("session.error", { error: { name: "UnknownError", data: { message: "Boom" } } }),
  ];
  const history = normalizeProviderMessage({ info: { id: "api", role: "assistant", time: { created: 1, completed: 2 } }, parts: [{ id: "h", type: "text", text: "![shot](s.png)" }] });
  expect(updates.length).toBeGreaterThan(0);
  expect(checker.result()).toMatchObject({ tokens: 0, both: 0, repeatOffCompleted: 0, continuesOffFailed: 0, textFactChanges: [], tokenChanges: [] });
  expect(checker.result().repeats).toBeGreaterThan(0);
  expect(checker.result().continuations).toBeGreaterThan(0);
  expect(livenessConformance(history)).toMatchObject({ tokens: 0 });
});

describe("1.x tool-result images", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  test("a completed tool part's image attachment becomes the row's image; a reference without bytes is marked not retained", () => {
    const [row] = normalizeProviderMessage({
      info: { id: "msg_a", sessionID: "s1", role: "assistant", time: { created: 6 } },
      parts: [{ id: "prt_shot", type: "tool", tool: "playwright_screenshot", callID: "call_1", state: {
        status: "completed", input: {}, output: "Captured", title: "", metadata: {}, time: { start: 6, end: 7 },
        attachments: [{ id: "f1", sessionID: "s1", messageID: "msg_a", type: "file", mime: "image/png", url: `data:image/png;base64,${PNG}` }],
      } }],
    });
    expect(row).toMatchObject({ id: "tool:prt_shot", type: "tool", output: "Captured", images: [{ mimeType: "image/png", data: PNG }] });
    expect(parseConversationItem(JSON.parse(JSON.stringify(row)))).toMatchObject({ images: [{ mimeType: "image/png" }] });

    const [dropped] = normalizeProviderMessage({
      info: { id: "msg_b", sessionID: "s1", role: "assistant", time: { created: 8 } },
      parts: [{ id: "prt_ref", type: "tool", tool: "playwright_screenshot", callID: "call_2", state: {
        status: "completed", input: {}, output: "Captured", title: "", metadata: {}, time: { start: 8, end: 9 },
        attachments: [{ id: "f2", sessionID: "s1", messageID: "msg_b", type: "file", mime: "image/png", url: "file:///tmp/shot.png" }],
      } }],
    });
    expect(dropped).toMatchObject({ output: "Captured", imagesOmitted: true });
    expect(dropped).not.toHaveProperty("images");
  });
});
