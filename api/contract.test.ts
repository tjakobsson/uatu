import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { readApiChangelog } from "../scripts/api-contract/changelog";
import { assertCompatibilityPolicy, compareContracts } from "../scripts/api-contract/compatibility";

import { createAjv, openApiOperations, readJson, readYaml, schemaForAjv, validateApi } from "../scripts/validate-api";
import { HUB_COOKIE_NAME, hubCookieName } from "../src/hub/auth";
import { isVisibleFolderName } from "../src/hub/folder-manager";
import type { DocumentPatch, DocumentSnapshot } from "../src/shared/document-updates";
import {
  formatLiveEnvelope,
  formatLiveHello,
  LIVE_ENVELOPE_EVENT,
  LIVE_HELLO_EVENT,
  LIVE_KEEPALIVE_FRAME,
  LIVE_KEEPALIVE_MS,
  LIVE_MAX_CURSOR_BYTES,
  LIVE_MAX_KEY_BYTES,
  LIVE_MAX_SUBSCRIPTIONS,
  LIVE_MAX_WORKSPACE_ID_BYTES,
  LIVE_OPEN_FRAME,
  LIVE_STREAM_PATH,
  LIVE_TOPICS,
  type LiveEnvelope,
  parseLiveEnvelope,
  parseLiveHello,
  parseLiveStreamQuery,
  parseLiveSubscriptionChange,
  sanitizeWorkspaceActivity,
  WORKTREE_INVALIDATION,
} from "../src/shared/live-protocol";
import {
  WORKTREE_AVAILABILITIES,
  WORKTREE_CREATE_MODES,
  WORKTREE_CREATE_PHASES,
  WORKTREE_DELETE_PHASES,
  WORKTREE_ERROR_CODES,
  WORKTREE_INVENTORY_STATUSES,
  WORKTREE_OPERATION_KINDS,
  WORKTREE_OWNERSHIPS,
  WORKTREE_RETRY_ACTIONS,
} from "../src/shared/worktree-contract";

type Inventory = { operations: Array<{ operationId: string; domain: string; method: string; path: string; childPath?: string; transport?: string; runtime: string }> };
type Streaming = { channels: Record<string, unknown>; schemas: Record<string, object> };

describe("API contract structure", () => {
  test("switches keep the public ID and require new workspace and bundled-web validators", async () => {
    const {
      parseChatEvent,
      parseConversationItem,
      parseConversationSummary,
    } = await import("../src/chat/validation");
    const {
      BUNDLED_WEB_REVISION,
      WORKSPACE_API_REVISION,
    } = await import("../src/shared/version");
    expect(WORKSPACE_API_REVISION).toBeGreaterThanOrEqual(42);
    expect(BUNDLED_WEB_REVISION).toBeGreaterThanOrEqual(9);
    const { components: { schemas } } = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const compile = (schema: object) => createAjv().compile(schemaForAjv(schema, schemas));
    const summarySchema = schemas.ConversationSummary as { properties: Record<string, object> };
    const validateSummary = compile(summarySchema);
    const validateItem = compile(schemas.ConversationItem!);
    const validatePrompt = compile(schemas.ChatPromptRequest!);
    const validateConflict = compile(schemas.ChatSwitchConflict!);
    const { encodeReplayCursor } = await import("../src/chat/replay");
    const { toPublicCursor } = await import("../src/chat/thread-history");
    const { publicRow } = await import("../src/chat/thread-id");
    const thread = {
      id: "opencode:conversation-1", title: "API contract follow-up", createdAt: 1724100000000,
      segments: [
        { nativeId: "opencode:conversation-1", at: 1724100000000 },
        { nativeId: "claude:session-2", at: 1724100100000 },
      ],
    };
    const example = async (name: string, sequence: number) => {
      const { data } = await readJson<{ data: { key: string; cursor: string; event: { data: unknown } } }>(`api/examples/sse/live-conversation-${name}.json`);
      const event = parseChatEvent(data.event.data);
      const native = { generation: "generation-1", sequence };
      expect(data.key).toBe(thread.id);
      expect(data.cursor).toBe(toPublicCursor(thread, encodeReplayCursor(native)));
      expect(event.conversationId).toBe(data.key);
      expect(encodeReplayCursor(event)).toBe(data.cursor);
      return event;
    };
    const reply = await example("switch", 2);
    const updated = await example("updated", 3);
    const report = await example("context-report", 4);
    if (report.type !== "item.upsert" || report.item.type !== "context_report" || !report.item.session) {
      throw new Error("Expected switched Claude session totals");
    }
    const { session } = report.item;
    expect(report.item).toMatchObject({
      id: publicRow(1, `context:report:${report.item.createdAt}:ledger:00000000-0000-4000-8000-000000000001`),
      segment: 1,
      sourceAgent: "claude",
    });
    expect(validateItem(report.item), JSON.stringify(validateItem.errors)).toBe(true);
    const { since, ...totals } = session;
    expect(since).toBe(thread.segments[1]!.at);
    expect(validateItem({ ...report.item, session: totals })).toBe(true);
    const { cacheWrite: _cacheWrite, ...incomplete } = session.models[0]!;
    for (const invalid of [
      { ...session, apiDurationMs: -1 },
      { ...session, extra: true },
      { ...session, models: [incomplete] },
      { ...session, models: [{ ...session.models[0], costUsd: -1 }] },
      { ...session, models: [{ ...session.models[0], extra: true }] },
      { ...session, models: [{ ...session.models[0], id: "" }] },
      { ...session, since: -1 },
    ]) {
      const bad = { ...report.item, session: invalid };
      expect(validateItem(bad)).toBe(false);
      expect(() => parseConversationItem(bad)).toThrow();
    }
    if (updated.type !== "conversation.updated" || reply.type !== "item.upsert") throw new Error("Unexpected switch fixtures");
    const { conversation } = updated;
    const { item } = reply;
    expect(conversation).toMatchObject({ id: "opencode:conversation-1", agent: { id: "claude" }, switchRevision: 1 });
    expect(item).toMatchObject({ type: "assistant_message", id: publicRow(1, "message:msg-7"), segment: 1, sourceAgent: "claude" });
    const { switchRevision: _revision, ...legacy } = conversation;
    const { switchRevision: _field, ...properties } = summarySchema.properties;
    const previous = compile({ ...summarySchema, properties });
    expect(previous(legacy)).toBe(true);
    expect(previous(conversation)).toBe(false);
    expect(validateSummary(legacy)).toBe(true);
    expect(validateSummary(conversation)).toBe(true);
    expect(validateItem(item)).toBe(true);
    const prompt = { requestId: "review", text: "Review", targetAgentId: "claude", switchRevision: 0 };
    expect(validatePrompt(prompt)).toBe(true);
    const ordinary = { requestId: "follow-up", text: "Explain" };
    expect(validatePrompt(ordinary)).toBe(true);
    expect(validatePrompt({ ...ordinary, switchRevision: 1 })).toBe(true);
    expect(validatePrompt({ ...ordinary, targetAgentId: "claude" })).toBe(false);
    expect(validatePrompt({ ...prompt, targetAgentId: "claude:private" })).toBe(false);
    expect(validatePrompt({ ...prompt, nativeId: "hidden" })).toBe(false);
    expect(validatePrompt({ ...prompt, targetAgentId: "" })).toBe(false);
    expect(validatePrompt({ ...prompt, text: "" })).toBe(false);
    const image = { name: "test.png", mimeType: "image/png" };
    expect(validatePrompt({ ...prompt, text: "", attachments: [image] })).toBe(false);
    expect(validatePrompt({ ...prompt, text: "", attachments: [{ ...image, id: "image" }] })).toBe(true);
    expect(validateConflict({ error: "Pending interaction" })).toBe(true);
    expect(validateConflict({ error: "Sign in", code: "agent-login-required" })).toBe(true);
    expect(validateConflict({ error: "Unknown outcome", code: "operation_outcome_unknown" })).toBe(true);
    expect(validateConflict({ error: "Pending interaction", code: "chat_error" })).toBe(false);
    expect(validateConflict({ error: "Pending interaction", blocker: "interaction" })).toBe(false);
    for (const invalid of [
      -1,
      0.1,
      Number.MAX_SAFE_INTEGER + 1,
      "1",
      null,
    ]) {
      expect(validateSummary({ ...conversation, switchRevision: invalid })).toBe(false);
      expect(validatePrompt({ ...prompt, switchRevision: invalid })).toBe(false);
      expect(() => parseConversationSummary({ ...conversation, switchRevision: invalid })).toThrow();
      expect(validateItem({ ...item, segment: invalid })).toBe(false);
      expect(() => parseConversationItem({ ...item, segment: invalid })).toThrow();
    }
    for (const sourceAgent of [
      "",
      "bad\nid",
      1,
      null,
    ]) {
      expect(validateItem({ ...item, sourceAgent })).toBe(false);
      expect(() => parseConversationItem({ ...item, sourceAgent })).toThrow();
    }
  });

  test("admission uncertainty remains optional, closed, and restricted to unconfirmed entries", async () => {
    const { parseQueuedMessages } = await import("../src/chat/validation");
    // Admission uncertainty shipped at workspace revision 39 and bundled-web
    // revision 6: later revisions still carry it, so a bump edits no line here.
    const { BUNDLED_WEB_REVISION } = await import("../src/shared/version");
    const metadata = await readJson<{ workspaceApiRevision: number }>("api/contract.json");
    expect(metadata.workspaceApiRevision).toBeGreaterThanOrEqual(39);
    expect(BUNDLED_WEB_REVISION).toBeGreaterThanOrEqual(6);
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schema = spec.components.schemas.QueuedMessage as { properties: Record<string, object> };
    const validate = createAjv().compile(schemaForAjv(schema, spec.components.schemas));
    const entry = { id: "unknown", text: "Keep input", delivery: "steer", queuedAt: 1, unconfirmed: true, admissionUncertaintyId: "opaque-1" };
    expect(validate(entry), JSON.stringify(validate.errors)).toBe(true);
    expect(parseQueuedMessages([entry])).toEqual([entry]);
    expect(validate({ ...entry, delivery: "queue" })).toBe(true);
    expect(parseQueuedMessages([{ ...entry, delivery: "queue" }])).toEqual([{ ...entry, delivery: "queue" }]);
    for (const invalid of [{ ...entry, unconfirmed: undefined }, ...["", null, 1, "x".repeat(513), "bad\nidentity"].map(admissionUncertaintyId => ({ ...entry, admissionUncertaintyId }))]) {
      expect(validate(invalid)).toBe(false);
      expect(() => parseQueuedMessages([invalid])).toThrow();
    }
    const { admissionUncertaintyId: _token, ...previousProperties } = schema.properties;
    const previous = createAjv().compile(schemaForAjv({ ...schema, properties: previousProperties }, spec.components.schemas));
    expect(previous(entry)).toBe(false);
    const { admissionUncertaintyId: _value, ...legacy } = entry;
    expect(previous(legacy)).toBe(true);
  });
  test("the agent descriptor's declared login is required and closed in the contract and the client validator", async () => {
    const { parseChatAgentDescriptor } = await import("../src/chat/validation");
    const { OPENCODE_AGENT } = await import("../src/chat/opencode/descriptor");
    const { CLAUDE_CODE_AGENT } = await import("../src/chat/claude/descriptor");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schemas = spec.components.schemas;
    const validate = createAjv().compile(schemaForAjv(schemas.ChatAgentDescriptor, schemas));
    const unmanaged = { id: "stub", name: "Stub Agent", login: { command: "stub login", hubManaged: false } };
    // `maxLength` counts code points: 512 supplementary characters fit, 513 do not, in both.
    const longest = { ...unmanaged, login: { command: "\u{1D7D8}".repeat(512), hubManaged: false } };
    for (const descriptor of [OPENCODE_AGENT, CLAUDE_CODE_AGENT, unmanaged, longest]) {
      expect(validate(descriptor), JSON.stringify(validate.errors)).toBe(true);
      expect(parseChatAgentDescriptor(descriptor)).toEqual(descriptor);
    }
    const { login: _login, ...legacy } = unmanaged;
    for (const invalid of [legacy, { ...unmanaged, login: { command: "", hubManaged: false } }, { ...unmanaged, login: { command: "stub login" } }, { ...unmanaged, login: { command: "stub login", hubManaged: "no" } }, { ...unmanaged, login: { command: "stub login", hubManaged: false, extra: 1 } }, { ...unmanaged, login: { command: "stub login", hubManaged: false, "": 0 } }, { ...unmanaged, login: { command: "\u{1D7D8}".repeat(513), hubManaged: false } }]) {
      expect(validate(invalid)).toBe(false);
      expect(() => parseChatAgentDescriptor(invalid)).toThrow();
    }
    // Revision 38's closed descriptor rejects the new field, hence the bump.
    const schema = schemas.ChatAgentDescriptor as { required: string[]; properties: Record<string, object> };
    const { login: _property, ...previousProperties } = schema.properties;
    const previous = createAjv().compile(schemaForAjv({ ...schema, required: schema.required.filter(name => name !== "login"), properties: previousProperties }, schemas));
    expect(previous(legacy)).toBe(true);
    expect(previous(unmanaged)).toBe(false);
  });
  test("a list-priced OpenCode usage carrier is marked an estimate and fits the published closed TokenUsage schema (#591)", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const { BUNDLED_WEB_REVISION } = await import("../src/shared/version");
    // Revision 7's closed validators reject the new field, hence the bump.
    expect(BUNDLED_WEB_REVISION).toBeGreaterThanOrEqual(8);
    const { ListPrices, priceTable } = await import("../src/chat/opencode/v2/list-prices");
    const { createOpenCodeV2Memory, createOpenCodeV2Normalizer, normalizeStoredMessage } = await import("../src/chat/opencode/v2/normalization");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.ConversationItem, spec.components.schemas));
    const prices = new ListPrices(async () => ({ table: priceTable({ openai: { id: "openai", models: { listed: { id: "listed", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) }));
    prices.warm();
    await prices.settled();
    const tokens = { input: 1_000, output: 100, reasoning: 20, cache: { read: 0, write: 0 } };
    const model = { providerID: "openai", id: "listed" };
    const normalize = createOpenCodeV2Normalizer(process.cwd());
    const memory = createOpenCodeV2Memory({ prices });
    normalize({ id: "start", type: "session.step.started", created: 1, data: { sessionID: "s", assistantMessageID: "m", started: 1, model } }, memory);
    const live = normalize({ id: "end", type: "session.step.ended", created: 2, data: { sessionID: "s", assistantMessageID: "m", finish: "stop", tokens, cost: 0 } }, memory)
      .updates.flatMap(update => update.kind === "upsert" && update.item.id === "usage:m" ? [update.item] : []);
    const stored = normalizeStoredMessage({ id: "h", type: "assistant", time: { created: 3 }, model, content: [], tokens, cost: 0 }, true, undefined, undefined, undefined, prices)
      .filter(item => item.id === "usage:h");
    expect([...live, ...stored]).toHaveLength(2);
    for (const carrier of [...live, ...stored]) {
      // Priced at the list price and marked an estimate, in the published fields.
      expect((carrier as { usage?: { costUsd?: number; costEstimated?: boolean } }).usage).toMatchObject({ costEstimated: true });
      expect((carrier as { usage?: { costUsd?: number } }).usage?.costUsd).toBeGreaterThan(0);
      expect(validate(carrier), JSON.stringify(validate.errors)).toBe(true);
      expect(parseConversationItem(carrier)).toEqual(carrier);
    }
    // A worker's session cost that includes list-priced steps says so too.
    const worker = { id: "worker", type: "background_task", taskId: "worker", description: "Worker", status: "running", createdAt: 0,
      workerSession: { model: "listed", effort: null, costUsd: 0.0036, costEstimated: true } };
    expect(validate(worker), JSON.stringify(validate.errors)).toBe(true);
    expect(parseConversationItem(worker)).toEqual(worker);
    // Published as present only as `true`, on both carriers.
    expect(validate({ ...live[0]!, usage: { costUsd: 0.01, costEstimated: false } })).toBe(false);
    expect(validate({ ...worker, workerSession: { ...worker.workerSession, costEstimated: false } })).toBe(false);
  });
  test("later visits qualify usage and steer-refused examples like the workspace", async () => {
    const { publicRow } = await import("../src/chat/thread-id");
    const { steerRefusedNotice } = await import("../src/chat/types");
    const { parseConversationItem } = await import("../src/chat/validation");
    const { components: { schemas } } = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schema = schemas.ConversationItem as { examples: unknown[] };
    const validate = createAjv().compile(schemaForAjv(schema, schemas));
    const items = schema.examples.map(item => {
      expect(validate(item), JSON.stringify(validate.errors)).toBe(true);
      return parseConversationItem(item);
    });
    expect(items).toContainEqual(expect.objectContaining({
      type: "assistant_message", id: publicRow(1, "usage:msg-7"), segment: 1, markdown: "", usage: { input: 42, output: 9 },
    }));
    const notice = steerRefusedNotice("request-7", "The agent refused this steer.", 1724100300001);
    expect(items).toContainEqual({ ...notice, id: publicRow(2, notice.id), segment: 2, sourceAgent: "antigravity" });
  });
  test("a steer-refused notice fits the closed notice schema and names its request through its id", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const { steerRefusedNotice, steerRefusedRequestId } = await import("../src/chat/types");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.ConversationItem, spec.components.schemas));
    const notice = steerRefusedNotice("request-7", "agy did not take it", 1);
    expect(validate(notice), JSON.stringify(validate.errors)).toBe(true);
    expect(parseConversationItem(notice)).toEqual(notice);
    expect(steerRefusedRequestId(notice)).toBe("request-7");
    expect(steerRefusedRequestId({ ...notice, code: "login-failed" })).toBeUndefined();
  });
  test("withheld outcomes agree across closed worker schemas and deny dismissal", async () => {
    const { parseConversationItem, parseChatEvent } = await import("../src/chat/validation");
    const { workerDismissalEvidence } = await import("../src/chat/worker-dismissal-evidence");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schemas = spec.components.schemas;
    const validate = createAjv().compile(schemaForAjv(schemas.ConversationItem, schemas));
    const legacy = { id: "worker", type: "background_task", taskId: "worker", description: "Worker", status: "running", createdAt: 0,
      activity: { kind: "unavailable", executionId: "v1:fixture" } };
    expect(validate(legacy), JSON.stringify(validate.errors)).toBe(true);
    expect(parseConversationItem(legacy)).toEqual(legacy);
    for (const outcomeWithheld of [true, false]) {
      const item = { ...legacy, outcomeWithheld };
      expect(validate(item), JSON.stringify(validate.errors)).toBe(true);
      expect(parseConversationItem(item)).toEqual(item);
      expect(parseChatEvent({ generation: "generation", sequence: 1, conversationId: "opencode:parent", type: "item.upsert", item })).toMatchObject({ type: "item.upsert", item });
      expect(workerDismissalEvidence(item)?.dismissible).toBe(!outcomeWithheld);
    }
    for (const outcomeWithheld of [null, "true", 1]) {
      expect(validate({ ...legacy, outcomeWithheld })).toBe(false);
      expect(() => parseConversationItem({ ...legacy, outcomeWithheld })).toThrow();
    }
    const schema = schemas.ConversationItem as { oneOf: Array<{ properties?: Record<string, unknown> }> };
    const previous = { ...schema, oneOf: schema.oneOf.map(variant => {
      if (!variant.properties?.outcomeWithheld) return variant;
      const { outcomeWithheld: _withheld, ...properties } = variant.properties;
      return { ...variant, properties };
    }) };
    const old = createAjv().compile(schemaForAjv(previous, schemas));
    expect(old(legacy)).toBe(true);
    expect(old({ ...legacy, outcomeWithheld: true })).toBe(false);
  });
  test("worker launch references are optional continuity data in the expanded closed activity schema", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schemas = spec.components.schemas;
    const validate = createAjv().compile(schemaForAjv(schemas.ConversationItem, schemas));
    const legacy = { id: "worker", type: "background_task", taskId: "worker", description: "Worker", status: "running", createdAt: 0,
      activity: { kind: "working" }, control: { available: false } };
    const item = { ...legacy, activity: { ...legacy.activity, launchRef: "launch-ref:fixture" } };
    expect(validate(legacy), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(item), JSON.stringify(validate.errors)).toBe(true);
    expect(parseConversationItem(item)).toEqual(item);
    for (const launchRef of [null, "", true, "x".repeat(513), "å".repeat(257), "ref invalid", "ref\ninvalid", "ref\u007finvalid"]) {
      const invalid = { ...item, activity: { ...item.activity, launchRef } };
      expect(validate(invalid)).toBe(false);
      expect(() => parseConversationItem(invalid)).toThrow();
    }
    const activity = schemas.WorkerActivity as { properties: Record<string, object> };
    const { launchRef: _reference, ...previousProperties } = activity.properties;
    const previousSchemas = { ...schemas, WorkerActivity: { ...activity, properties: previousProperties } };
    const previous = createAjv().compile(schemaForAjv(schemas.ConversationItem, previousSchemas));
    expect(previous(item)).toBe(false);
    expect(previous(legacy)).toBe(true);
  });
  test("background terminal report clocks agree across closed wire validators and retain absence", async () => {
    const { parseConversationItem, parseChatEvent } = await import("../src/chat/validation");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.ConversationItem, spec.components.schemas));
    const legacy = { id: "worker", type: "background_task", taskId: "worker", description: "Worker", status: "completed", createdAt: 0 };
    expect(validate(legacy)).toBe(true);
    expect(parseConversationItem(legacy)).toEqual(legacy);
    for (const terminalReportedAt of [0, 40]) {
      const item = { ...legacy, terminalReportedAt };
      expect(validate(item), JSON.stringify(validate.errors)).toBe(true);
      expect(parseConversationItem(item)).toEqual(item);
      const event = { generation: "generation", sequence: 1, conversationId: "opencode:parent", type: "item.upsert", item };
      expect(parseChatEvent(event)).toEqual(event);
    }
    for (const terminalReportedAt of [null, -1, "40", true]) {
      expect(validate({ ...legacy, terminalReportedAt })).toBe(false);
      expect(() => parseConversationItem({ ...legacy, terminalReportedAt })).toThrow();
    }
    // NaN/Infinity are not JSON wire numbers. Check the runtime guard too;
    // the repository's non-strict Ajv intentionally accepts JS Infinity.
    for (const terminalReportedAt of [NaN, Infinity]) expect(() => parseConversationItem({ ...legacy, terminalReportedAt })).toThrow();
    expect(validate({ ...legacy, completedAt: 40 })).toBe(false);
    // Revision 29's closed background item cannot accept this optional field.
    const schema = spec.components.schemas.ConversationItem as { oneOf: Array<{ properties?: Record<string, unknown> }> };
    const previous = { ...schema, oneOf: schema.oneOf.map(variant => {
      if (!variant.properties?.terminalReportedAt) return variant;
      const { terminalReportedAt: _clock, ...properties } = variant.properties;
      return { ...variant, properties };
    }) };
    const old = createAjv().compile(schemaForAjv(previous, spec.components.schemas));
    expect(old(legacy)).toBe(true);
    expect(old({ ...legacy, terminalReportedAt: 40 })).toBe(false);
  });

  test("pending submission identity agrees across closed wire validators without becoming a client receipt", async () => {
    const { parseQueuedMessages, parseChatEvent } = await import("../src/chat/validation");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.QueuedMessage, spec.components.schemas));
    const legacy = { id: "current-native", text: "", delivery: "queue", queuedAt: 1, requestId: "unscoped-client-id" };
    const entry = { ...legacy, submissionId: "original-held" };
    expect(validate(entry), JSON.stringify(validate.errors)).toBe(true);
    expect(parseQueuedMessages([entry])).toEqual([entry]);
    expect(validate(legacy)).toBe(true);
    expect(parseQueuedMessages([legacy])).toEqual([legacy]);
    // Revision 28 was closed: adding even an optional response property
    // requires the workspace-only revision bump for strict consumers.
    const schema = spec.components.schemas.QueuedMessage as { properties: Record<string, object> };
    const { submissionId: _newIdentity, ...oldProperties } = schema.properties;
    const previous = createAjv().compile(schemaForAjv({ ...schema, properties: oldProperties }, spec.components.schemas));
    expect(previous(legacy)).toBe(true);
    expect(previous(entry)).toBe(false);
    const event = { generation: "generation", sequence: 1, conversationId: "opencode:ses", type: "conversation.queue", queued: [entry], change: { kind: "switched", messageId: entry.id } };
    expect(parseChatEvent(event)).toEqual(event);
    for (const submissionId of ["", null, 123, "x".repeat(513), "invalid\nidentity"]) {
      expect(validate({ ...entry, submissionId })).toBe(false);
      expect(() => parseQueuedMessages([{ ...entry, submissionId }])).toThrow();
    }
    expect(validate({ ...entry, accountId: "not-part-of-identity" })).toBe(false);
  });

  test("unconfirmed pending input stays explicit in the closed public queue payload", async () => {
    const { parseQueuedMessages } = await import("../src/chat/validation");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.QueuedMessage, spec.components.schemas));
    const entry = { id: "native", text: "Keep input", delivery: "steer", queuedAt: 1, unconfirmed: true };
    expect(validate(entry), JSON.stringify(validate.errors)).toBe(true);
    expect(parseQueuedMessages([entry])).toEqual([entry]);
    for (const unconfirmed of [false, "true", null]) {
      expect(validate({ ...entry, unconfirmed })).toBe(false);
      expect(() => parseQueuedMessages([{ ...entry, unconfirmed }])).toThrow();
    }
  });
  test("personal chat preferences have closed versioned wire contracts matching runtime validation", async () => {
    const { parsePersonalChatPreferencesUpdate } = await import("../src/hub/personal-chat-preferences");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.UpdatePersonalChatPreferencesRequest, spec.components.schemas));
    const valid = { version: 1, expectedRevision: 0, autoBackgroundOnSteer: false };
    expect(validate(valid)).toBe(true);
    expect(parsePersonalChatPreferencesUpdate(valid)).toEqual(valid);
    for (const invalid of [{ ...valid, user: "bob" }, { ...valid, version: 2 }, { ...valid, expectedRevision: -1 }, { ...valid, autoBackgroundOnSteer: "false" }, {}]) {
      expect(validate(invalid)).toBe(false);
      expect(() => parsePersonalChatPreferencesUpdate(invalid)).toThrow();
    }
  });
  test("personal Files views agree with server validation", async () => {
    const { parsePersonalWorkspaceStatePatch } = await import("../src/hub/personal-state");
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.PersonalStatePatch, spec.components.schemas));
    for (const filesFilter of ["all", "recent", "changed", null]) {
      expect(validate({ filesFilter })).toBe(true);
      expect(parsePersonalWorkspaceStatePatch({ filesFilter })).toEqual({ filesFilter });
    }
    for (const filesFilter of ["newest", "", true, 1]) {
      expect(validate({ filesFilter })).toBe(false);
      expect(() => parsePersonalWorkspaceStatePatch({ filesFilter })).toThrow();
    }
    for (const showIgnored of [true, false, null]) {
      expect(validate({ showIgnored })).toBe(true);
      expect(parsePersonalWorkspaceStatePatch({ showIgnored })).toEqual({ showIgnored });
    }
    for (const showIgnored of ["false", 1, {}, []]) {
      expect(validate({ showIgnored })).toBe(false);
      expect(() => parsePersonalWorkspaceStatePatch({ showIgnored })).toThrow();
    }
  });
  test("document metadata keeps ignore classification separate from content revision", async () => {
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(spec.components.schemas.DocumentMeta, spec.components.schemas));
    const doc = { id: "/docs/output.wav", rootId: "/docs", relativePath: "output.wav", name: "output.wav", kind: "binary", mtimeMs: 1, revision: 2 };
    expect(validate(doc)).toBe(true);
    for (const gitIgnoreStatus of ["ignored", "not-ignored", "unknown"]) {
      expect(validate({ ...doc, gitIgnoreStatus, ignoreVisibilityException: false })).toBe(true);
    }
    for (const gitIgnoreStatus of [true, null, "clean"]) expect(validate({ ...doc, gitIgnoreStatus })).toBe(false);
    expect(validate({ ...doc, ignoreVisibilityException: "true" })).toBe(false);
  });
  test("document metadata classifies HTML as its own kind, which revision 39's closed enum rejects", async () => {
    const spec = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schemas = spec.components.schemas;
    const validate = createAjv().compile(schemaForAjv(schemas.DocumentMeta, schemas));
    const doc = { id: "/docs/index.html", rootId: "/docs", relativePath: "index.html", name: "index.html", kind: "html", mtimeMs: 1, revision: 2 };
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...doc, kind: "page" })).toBe(false);
    const schema = schemas.DocumentMeta as { properties: Record<string, { enum?: string[] }> };
    const previousKind = { enum: schema.properties.kind!.enum!.filter(kind => kind !== "html") };
    const previous = createAjv().compile(schemaForAjv({ ...schema, properties: { ...schema.properties, kind: previousKind } }, schemas));
    expect(previous(doc)).toBe(false);
    expect(previous({ ...doc, kind: "text" })).toBe(true);
  });
  test("background task uncertainty and child inspection agree across strict wire validators", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.ConversationItem, openapi.components.schemas));
    const item = { id: "task:worker", type: "background_task", taskId: "worker", createdAt: 1, description: "Inspect fixture", status: "running", childConversationId: "opencode:child", subagentType: "Explore", prompt: "Inspect fixture", stateUncertain: true };
    expect(parseConversationItem(item)).toEqual(item);
    expect(validate(item), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...item, stateUncertain: "true" })).toBe(false);
    expect(() => parseConversationItem({ ...item, stateUncertain: "true" })).toThrow();
    const result = { ...item, resultId: "result-1", toolUseIds: ["call-1", "call-2"] };
    expect(parseConversationItem(result)).toEqual(result);
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    for (const invalid of [{ ...result, resultId: "" }, { ...result, toolUseIds: [] }, { ...result, toolUseIds: [12] }]) {
      expect(validate(invalid)).toBe(false);
      expect(() => parseConversationItem(invalid)).toThrow();
    }
  });
  test("metadata, schemas, and all source examples validate", async () => {
    await validateApi();
    // CPU-bound: about a second alone, several when other test files share the
    // cores (`bun test --parallel`), so the default five seconds is no bound.
  }, 30_000);

  test("OpenAPI operations exactly match the public inventory", async () => {
    const [openapi, inventory] = await Promise.all([
      readYaml<Parameters<typeof openApiOperations>[0]>("api/openapi.yaml"),
      readYaml<Inventory>("api/operations.yaml"),
    ]);
    const actual = openApiOperations(openapi).map(({ method, path, operationId }) => `${operationId} ${method} ${path}`).sort();
    const expected = inventory.operations.map(({ method, path, operationId }) => `${operationId} ${method} ${path}`).sort();
    expect(actual).toEqual(expected);
    expect(new Set(inventory.operations.map(operation => operation.operationId)).size).toBe(inventory.operations.length);
  });

  test("Hub cookie authentication matches the runtime cookie name", async () => {
    const openapi = await readYaml<{ components: { securitySchemes: { hubCookie: { name: string; description: string } } } }>("api/openapi.yaml");
    // The literal is the default-port name. The port-suffixed form the
    // runtime derives elsewhere cannot be an apiKey `name`, so the scheme's
    // description carries the rule.
    expect(openapi.components.securitySchemes.hubCookie.name).toBe(HUB_COOKIE_NAME);
    expect(openapi.components.securitySchemes.hubCookie.name).toBe(hubCookieName(new URL("https://hub.example/")));
    expect(openapi.components.securitySchemes.hubCookie.description).toContain("uatu_hub_<port>");
    expect(hubCookieName(new URL("http://127.0.0.1:4701/"))).toBe("uatu_hub_4701");
  });

  test("public logout uses the bearer JSON transport", async () => {
    const openapi = await readYaml<{ paths: { "/logout": { post: { security: unknown } } } }>("api/openapi.yaml");
    expect(openapi.paths["/logout"].post.security).toEqual([{ hubBearer: [] }]);
  });

  test("the public contract is the Hub API and the workspace API is an explicit internal exclusion", async () => {
    const [openapi, inventory, streaming, excluded] = await Promise.all([
      readYaml<{ paths: Record<string, unknown> }>("api/openapi.yaml"),
      readYaml<Inventory>("api/operations.yaml"),
      readYaml<{ channels: Record<string, { path?: string }> }>("api/streaming.yaml"),
      readYaml<{ exclusions: Array<{ id: string; pathPattern?: string; reason?: string }> }>("api/exclusions.yaml"),
    ]);
    // The Hub serves personal state, dismissals and the activity acknowledgement itself
    // under the workspace prefix, so they are Hub operations. Nothing the
    // Hub proxies to the child is public.
    const personalStatePath = "/s/{workspaceId}/api/personal-state";
    const activityViewedPath = "/s/{workspaceId}/api/activity-viewed";
    const workerDismissalsPath = "/s/{workspaceId}/api/personal-worker-dismissals";
    expect(Object.keys(openapi.paths).filter(path => path.startsWith("/s/")).sort()).toEqual([activityViewedPath, personalStatePath, workerDismissalsPath]);
    const hubServed = inventory.operations.filter(operation => operation.path.startsWith("/s/"));
    expect(hubServed.map(operation => operation.operationId).sort()).toEqual(["hubAcknowledgeWorkspaceActivity", "hubGetWorkerDismissals", "hubUpdateWorkerDismissal", "workspaceGetPersonalState", "workspacePatchPersonalState"]);
    for (const operation of hubServed) {
      expect(operation).toMatchObject({ domain: "hub", runtime: "src/hub/server.ts" });
      expect(operation.childPath).toBeUndefined();
    }
    // The Hub tag is what makes the compatibility check charge a break here
    // to the Hub revision rather than the workspace revision.
    const personalState = openapi.paths[personalStatePath] as Record<"get" | "patch", { tags?: string[] }>;
    const activityViewed = openapi.paths[activityViewedPath] as Record<"post", { tags?: string[] }>;
    expect([personalState.get.tags, personalState.patch.tags, activityViewed.post.tags]).toEqual([["Hub"], ["Hub"], ["Hub"]]);
    const dismissals = openapi.paths[workerDismissalsPath] as Record<"get" | "post", { tags?: string[] }>;
    expect([dismissals.get.tags, dismissals.post.tags]).toEqual([["Hub"], ["Hub"]]);
    // New operation IDs begin with `hub`. The personal-state IDs predate the
    // move to the Hub domain and are kept, since a rename breaks generated clients.
    const retainedIds = new Set(hubServed.map(operation => operation.operationId));
    expect(inventory.operations.filter(operation => operation.domain !== "hub" || !(operation.operationId.startsWith("hub") || retainedIds.has(operation.operationId))).map(operation => operation.operationId)).toEqual([]);
    expect(Object.entries(streaming.channels).filter(([, channel]) => channel.path?.startsWith("/s/")).map(([name]) => name)).toEqual([]);
    expect(excluded.exclusions.find(item => item.id === "workspace-api")?.pathPattern).toBe("/s/{workspaceId}/api/*");
    // The streams the Hub refuses say where their events went.
    for (const id of ["workspace-state-stream-refused", "workspace-inventory-stream-refused", "workspace-conversation-stream-refused", "workspace-activity-stream-refused", "workspace-notification-stream-refused"]) {
      expect(excluded.exclusions.find(item => item.id === id)?.reason).toContain("/api/hub/live");
    }
  });

  test("worker dismissal request union has a Hub revision and migration beyond singleton revision 13", async () => {
    const [openapi, metadata, changelog] = await Promise.all([
      readYaml<Record<string, unknown>>("api/openapi.yaml"),
      readJson<Record<string, unknown>>("api/contract.json"),
      readApiChangelog("api/CHANGELOG.md"),
    ]);
    // Pin the previous published request shape, not a checkout-relative base:
    // singleton requests still work, but object -> union changes SDK shape
    // and is breaking under the conservative contract comparison policy.
    const base = structuredClone(openapi);
    const paths = base.paths as Record<string, { post: { requestBody: { content: Record<string, { schema: unknown }> } } }>;
    paths["/s/{workspaceId}/api/personal-worker-dismissals"]!.post.requestBody.content["application/json"]!.schema = {
      $ref: "#/components/schemas/WorkerDismissalMutation",
    };
    const result = compareContracts(base, openapi);
    expect(result.changedDomains).toEqual(["hub"]);
    expect(result.breaking.hub).toContain("POST /s/{workspaceId}/api/personal-worker-dismissals: request schema for application/json: oneOf branch count changed");
    expect(result.breaking.workspace).toEqual([]);
    // The dismissal union shipped at the Hub 14 / Workspace 35 pair.
    expect(() => assertCompatibilityPolicy(result, { hubApiRevision: 13, workspaceApiRevision: 35 }, { ...metadata, hubApiRevision: 14, workspaceApiRevision: 35 }, changelog)).not.toThrow();
  });

  test("metadata revisions agree with OpenAPI and changelog", async () => {
    const [metadata, openapi, changelog] = await Promise.all([
      readJson<{ stability: "experimental" | "stable"; hubApiRevision: number; workspaceApiRevision: number }>("api/contract.json"),
      readYaml<{ info: { version: string; summary: string; "x-uatu-revisions": { hubApiRevision: number; workspaceApiRevision: number } } }>("api/openapi.yaml"),
      readApiChangelog("api/CHANGELOG.md"),
    ]);
    expect(openapi.info["x-uatu-revisions"]).toEqual({
      hubApiRevision: metadata.hubApiRevision,
      workspaceApiRevision: metadata.workspaceApiRevision,
    });
    // `info.version` restates the pair as `<hub>.<workspace>.0`, tagged
    // `-experimental` while the contract is, so a revision bump that misses it
    // publishes a document whose version names the previous generation.
    const tag = metadata.stability === "experimental" ? "-experimental" : "";
    expect(openapi.info.version).toBe(`${metadata.hubApiRevision}.${metadata.workspaceApiRevision}.0${tag}`);
    expect(openapi.info.summary).toBe(`Hub revision ${metadata.hubApiRevision} and workspace revision ${metadata.workspaceApiRevision}`);
    expect(changelog).toContain(`## Hub ${metadata.hubApiRevision} / Workspace ${metadata.workspaceApiRevision}`);
    expect(changelog).toMatch(/Compatibility: (initial|additive|breaking)/);
    expect(changelog).toMatch(/### Migration\n\n\S/);
  });

  test("every exclusion is explicit and uniquely identified", async () => {
    const manifest = await readYaml<{ exclusions: Array<Record<string, unknown>> }>("api/exclusions.yaml");
    expect(manifest.exclusions.length).toBeGreaterThan(0);
    expect(new Set(manifest.exclusions.map(item => item.id)).size).toBe(manifest.exclusions.length);
    for (const item of manifest.exclusions) {
      expect(typeof item.id).toBe("string");
      expect(typeof item.reason).toBe("string");
      expect("path" in item || "pathPattern" in item).toBe(true);
      expect(Array.isArray(item.methods)).toBe(true);
    }
  });
});

describe("worktree contract agrees with the shared wire protocol", () => {
  test("published enum families exactly match the runtime vocabulary", async () => {
    type Schema = { enum?: string[]; properties?: Record<string, Schema> };
    const openapi = await readYaml<{ components: { schemas: Record<string, Schema> } }>("api/openapi.yaml");
    const schemas = openapi.components.schemas;
    const families: Array<[Schema, readonly string[]]> = [
      [schemas.WorktreeOwnership!, WORKTREE_OWNERSHIPS],
      [schemas.WorktreeAvailability!, WORKTREE_AVAILABILITIES],
      [schemas.WorktreeErrorCode!, WORKTREE_ERROR_CODES],
      [schemas.WorktreeRetryAction!, WORKTREE_RETRY_ACTIONS],
      // Create and delete share `complete`; the wire schema is their union,
      // not an ordering of either operation's phase transitions.
      [schemas.WorktreePhase!, [...new Set([...WORKTREE_CREATE_PHASES, ...WORKTREE_DELETE_PHASES])]],
      [schemas.WorktreeInventoryResponse!.properties!.inventory!.properties!.status!, WORKTREE_INVENTORY_STATUSES],
      [schemas.WorktreeOperationResult!.properties!.kind!, WORKTREE_OPERATION_KINDS],
      [schemas.CreateWorktreeRequest!.properties!.mode!, WORKTREE_CREATE_MODES],
    ];
    for (const [schema, values] of families) {
      expect(schema.enum).toBeDefined();
      expect([...schema.enum!].sort()).toEqual([...values].sort());
    }
  });
});

describe("streaming protocol is closed", () => {
  test("rejects unknown events, topics, signal kinds, and activity fields", async () => {
    const contract = await readYaml<Streaming & { channels: { cloneJobEvents: { events: Array<{ name: string }> }; live: { events: Array<{ name: string }> } } }>("api/streaming.yaml");
    const ajv = createAjv();
    const compile = (name: string) => ajv.compile(schemaForAjv(contract.schemas[name], contract.schemas));
    expect(compile("ClonePhase")({ phase: "unknown" })).toBe(false);
    expect(contract.channels.cloneJobEvents.events.map(event => event.name)).not.toContain("error");
    expect(contract.channels.live.events.map(event => event.name)).toEqual(["hello", "live"]);

    const envelope = compile("LiveEnvelope");
    const ready = { ws: "uatu", topic: "conversation", key: "opencode:conversation-1", cursor: "", event: { kind: "ready" } };
    expect(envelope(ready)).toBe(true);
    expect(envelope({ ...ready, topic: "terminal" })).toBe(false);
    expect(envelope({ ...ready, event: { kind: "error" } })).toBe(false);
    expect(envelope({ ...ready, event: { kind: "data" } })).toBe(false);
    expect(envelope({ ...ready, event: { kind: "ready", data: {} } })).toBe(false);
    expect(envelope({ ...ready, id: "7" })).toBe(false);

    const activity = compile("WorkspaceActivity");
    expect(activity({ running: true, working: false, awaiting: true, finished: false })).toBe(true);
    expect(activity({ running: true, working: false, awaiting: true })).toBe(false);
    expect(activity({ running: true, working: false })).toBe(false);
    expect(activity({ running: true, working: false, awaiting: true, finished: false, title: "Fix the build" })).toBe(false);
    expect(compile("LiveHello")({ streamId: "" })).toBe(false);
  });
});

describe("conversation configuration", () => {
  test("assistant visuals agree with runtime validation", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.ConversationItem, openapi.components.schemas));
    const item = { id: "a", type: "assistant_message", createdAt: 1, markdown: "![image](image.svg)" };
    for (const visual of [
      { index: 0, status: "pending" },
      { index: 0, status: "unavailable", message: "Image is unavailable" },
      { index: 0, status: "unavailable", id: "a".repeat(64), mimeType: "image/svg+xml", message: "SVG preview is unavailable" },
      { index: 0, status: "ready", id: "a".repeat(64), mimeType: "image/svg+xml" },
      { index: 80, status: "ready", id: "a".repeat(64), mimeType: "image/png" },
    ]) {
      const wire = { ...item, visuals: [visual] };
      expect(validate(wire)).toBe(true);
      expect(parseConversationItem(wire)).toEqual(wire);
    }
    for (const visual of [{ index: Number.MAX_SAFE_INTEGER + 1, status: "pending" }, { index: -1, status: "pending" }, { index: 0, status: "ready" }, { index: 0, status: "ready", id: "../secret", mimeType: "text/html" }]) {
      const wire = { ...item, visuals: [visual] };
      expect(validate(wire)).toBe(false);
      expect(() => parseConversationItem(wire)).toThrow();
    }
    const excess = { ...item, visuals: Array.from({ length: 9 }, (_, index) => ({ index, status: "pending" })) };
    expect(validate(excess)).toBe(false);
    expect(() => parseConversationItem(excess)).toThrow();
  });
  test("window-only observations and execution keys agree with runtime validation", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.ConversationItem, openapi.components.schemas));
    const window = { id: "w", type: "context_window", createdAt: 1, model: { providerId: "anthropic", modelId: "opus" }, contextKey: "q1", limit: 1_000_000, window: { source: "session", freshness: "current", observedAt: 1 } } as const;
    expect(validate(window)).toBe(true);
    expect(parseConversationItem(window)).toEqual(window);
    expect(validate({ ...window, limit: 0 })).toBe(false);
    expect(validate({ ...window, total: 1 })).toBe(false);
    expect(validate({ id: "u", type: "assistant_message", createdAt: 1, markdown: "", contextKey: "q1" })).toBe(true);
    expect(validate({ id: "r", type: "context_report", createdAt: 1, total: 250_000, contextKey: "q1", window: window.window })).toBe(true);
  });
  test("tool and command optional completion timestamps agree with runtime validation", async () => {
    const { parseConversationItem } = await import("../src/chat/validation");
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.ConversationItem, openapi.components.schemas));
    for (const shape of [{ type: "tool", name: "Bash" }, { type: "command", command: "pwd" }]) {
      const item = { id: "t", createdAt: 1, status: "completed", ...shape };
      for (const fields of [{}, { completedAt: 0 }, { completedAt: 1_789_466_400_000 }]) {
        const wire = { ...item, ...fields };
        expect(validate(wire)).toBe(true);
        expect(parseConversationItem(wire)).toEqual(wire);
      }
      // JSON has no NaN/Infinity; runtime validation tests cover those values.
      for (const completedAt of [null, -1, "2026-09-15T10:00:00Z", true]) {
        expect(validate({ ...item, completedAt })).toBe(false);
        expect(() => parseConversationItem({ ...item, completedAt })).toThrow();
      }
    }
  });

  test("configuration requires a model when a variant is present", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.ConversationConfiguration, openapi.components.schemas));
    expect(validate({})).toBe(true);
    expect(validate({ model: { providerId: "anthropic", modelId: "claude" }, variant: "high" })).toBe(true);
    expect(validate({ variant: "high" })).toBe(false);
  });

});

describe("live stream topics", () => {
  test("snapshot documents and patch upserts require valid file revisions", async () => {
    const [openapi, snapshotFixture, patchFixture] = await Promise.all([
      readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml"),
      readJson<{ data: { event: { data: DocumentSnapshot } } }>("api/examples/sse/live-document.json"),
      readJson<{ data: { event: { data: DocumentPatch } } }>("api/examples/sse/live-document-patch.json"),
    ]);
    const snapshot = snapshotFixture.data.event.data;
    const patch = patchFixture.data.event.data;
    const { revision, ...document } = patch.upserts[0]!;
    const snapshotWith = (doc: object) => ({ ...snapshot, roots: [{ ...patch.roots![0], docs: [doc] }] });
    const patchWith = (doc: object) => ({ ...patch, upserts: [doc] });
    for (const [schema, withEntry, fileRevision] of [
      ["WorkspaceState", snapshotWith, snapshot.revision],
      ["DocumentPatch", patchWith, revision],
    ] as const) {
      for (const schemaName of [schema, "DocumentUpdate"]) {
        const validate = createAjv().compile(schemaForAjv(openapi.components.schemas[schemaName], openapi.components.schemas));
        expect(validate(withEntry({ ...document, revision: fileRevision }))).toBe(true);
        expect(validate(withEntry(document)), `${schemaName}: ${schema} entry without revision`).toBe(false);
        for (const revision of [null, -1, 1.5, "1"]) {
          expect(validate(withEntry({ ...document, revision }))).toBe(false);
        }
      }
    }
  });

  test("document snapshots require their protocol and freshness fields", async () => {
    const [openapi, fixture] = await Promise.all([
      readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml"),
      readJson<{ data: { event: { data: Record<string, unknown> } } }>("api/examples/sse/live-document.json"),
    ]);
    for (const schema of ["WorkspaceState", "DocumentUpdate"]) {
      const validate = createAjv().compile(schemaForAjv(openapi.components.schemas[schema], openapi.components.schemas));
      const snapshot = fixture.data.event.data;
      expect(validate(snapshot)).toBe(true);
      for (const field of ["kind", "epoch", "revision", "discovery", "repositoryState"]) {
        const incomplete = { ...snapshot };
        delete incomplete[field];
        expect(validate(incomplete), `${schema} without ${field}`).toBe(false);
      }
    }
  });

  test("each topic names its payload schema and the domain that owns it", async () => {
    const streaming = await readYaml<{ channels: { live: { topics: Record<string, unknown> } } }>("api/streaming.yaml");
    expect(streaming.channels.live.topics).toMatchObject({
      document: { domain: "workspace", dataSchema: "DocumentUpdate" },
      inventory: { domain: "workspace", dataSchema: "ConversationInventoryEvent" },
      conversation: { domain: "workspace", dataSchema: "ChatEvent", resyncDataSchema: "ChatResyncEvent" },
      activity: { domain: "hub", dataSchema: "WorkspaceActivity" },
    });
    expect(Object.keys(streaming.channels.live.topics).sort()).toEqual([...LIVE_TOPICS].sort());
  });

  test("the inventory payload is exact, closed, and carries no conversation identity", async () => {
    const [openapi, fixture] = await Promise.all([
      readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml"),
      readJson<{ event: string; data: { topic: string; event: { kind: string; data?: unknown } } }>("api/examples/sse/live-inventory.json"),
    ]);
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.ConversationInventoryEvent, openapi.components.schemas));
    expect(fixture.event).toBe("live");
    expect(fixture.data.topic).toBe("inventory");
    expect(fixture.data.event).toEqual({ kind: "data", data: { type: "conversation.inventory" } });
    expect(validate(fixture.data.event.data)).toBe(true);
    expect(validate({ type: "conversation.inventory", catalogs: { claude: "g:2" } })).toBe(true);
    expect(validate({ type: "conversation.inventory", catalogs: { claude: 2 } })).toBe(false);
    expect(validate({ type: "conversation.inventory", conversationId: "conversation-1" })).toBe(false);
    expect(validate({ type: "conversation.updated" })).toBe(false);
  });
});

describe("live stream contract agrees with the shared wire protocol", () => {
  test("paths, frames, topics, and bounds", async () => {
    const [openapi, streaming] = await Promise.all([
      readYaml<{ paths: Record<string, unknown>; components: { schemas: Record<string, Record<string, unknown>> } }>("api/openapi.yaml"),
      readYaml<{
        channels: { live: { path: string; bounds: Record<string, number>; lifecycle: Record<string, string> } };
        schemas: Record<string, { properties: { topic: { enum: string[] } } }>;
      }>("api/streaming.yaml"),
    ]);
    expect(streaming.channels.live.path).toBe(LIVE_STREAM_PATH);
    expect(openapi.paths[LIVE_STREAM_PATH]).toBeDefined();
    expect(openapi.paths[`${LIVE_STREAM_PATH}/{streamId}/subscriptions`]).toBeDefined();
    expect(streaming.channels.live.lifecycle.open).toContain(`\`${LIVE_OPEN_FRAME.trim()}\``);
    expect(streaming.channels.live.lifecycle.keepalive).toContain(`\`${LIVE_KEEPALIVE_FRAME.trim()}\``);
    expect(streaming.schemas.LiveEnvelope!.properties.topic.enum).toEqual([...LIVE_TOPICS]);
    expect(streaming.channels.live.bounds).toEqual({
      maxSubscriptions: LIVE_MAX_SUBSCRIPTIONS,
      maxKeyUtf8Bytes: LIVE_MAX_KEY_BYTES,
      maxCursorUtf8Bytes: LIVE_MAX_CURSOR_BYTES,
      maxWorkspaceIdUtf8Bytes: LIVE_MAX_WORKSPACE_ID_BYTES,
      keepaliveSeconds: LIVE_KEEPALIVE_MS / 1000,
    });
    const schemas = openapi.components.schemas;
    expect(schemas.LiveSubscriptionList!.maxItems).toBe(LIVE_MAX_SUBSCRIPTIONS);
    expect(schemas.LiveSubscriptionKeyList!.maxItems).toBe(LIVE_MAX_SUBSCRIPTIONS);
    expect(schemas.LiveCursor!["x-uatu-maxUtf8Bytes"]).toBe(LIVE_MAX_CURSOR_BYTES);
    expect(schemas.LiveDocumentKey!["x-uatu-maxUtf8Bytes"]).toBe(LIVE_MAX_KEY_BYTES);
    expect(schemas.LiveConversationKey!["x-uatu-maxUtf8Bytes"]).toBe(LIVE_MAX_KEY_BYTES);
    // The descriptions state the bounds in prose too; keep them in step.
    expect(String(schemas.LiveDocumentKey!.description)).toContain(`${LIVE_MAX_KEY_BYTES} UTF-8 bytes`);
    expect(String(schemas.LiveConversationKey!.description)).toContain(`${LIVE_MAX_KEY_BYTES} UTF-8 bytes`);
    expect(String(schemas.LiveCursor!.description)).toContain(`${LIVE_MAX_CURSOR_BYTES} UTF-8 bytes`);
  });

  test("conversation reconnect intent agrees across opening and control subscription validators", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schemas = openapi.components.schemas;
    const list = createAjv().compile(schemaForAjv(schemas.LiveSubscriptionList, schemas));
    const change = createAjv().compile(schemaForAjv(schemas.LiveSubscriptionChange, schemas));
    const opening = (subscription: object) => parseLiveStreamQuery(new URLSearchParams({
      ws: "uatu", reconnect: "1", subs: JSON.stringify([subscription]),
    }));
    const conversation = { topic: "conversation", key: "opencode:conversation-1" };
    for (const subscription of [
      { ...conversation, cursor: "opaque-replay-cursor", reconnect: true },
      { ...conversation, cursor: "å".repeat(LIVE_MAX_CURSOR_BYTES / 2), reconnect: true },
      { ...conversation, reconnect: false },
      { ...conversation, cursor: "", reconnect: false },
      { ...conversation, cursor: "opaque-replay-cursor", reconnect: false },
      { ...conversation, cursor: "opaque-replay-cursor" },
      conversation,
    ]) {
      expect(list([subscription]), JSON.stringify(list.errors)).toBe(true);
      expect(change({ add: [subscription] }), JSON.stringify(change.errors)).toBe(true);
      const query = opening(subscription);
      expect("error" in query).toBe(false);
      if ("error" in query) throw new Error(query.error);
      // Parsing preserves the explicit false override despite GET reconnect=1;
      // no flag is invented when the subscription omits it.
      const { cursor, ...withoutCursor } = subscription as Record<string, unknown>;
      const normalized = cursor === "" ? withoutCursor : subscription;
      expect(query).toMatchObject({ reconnect: true, subs: [normalized] });
      expect(parseLiveSubscriptionChange({ add: [subscription] })).toEqual({ add: [normalized] });
    }
    const refused = [
      { ...conversation, reconnect: true },
      ...["", null, 1].map(cursor => ({ ...conversation, cursor, reconnect: true })),
      ...["true", 1, null, {}].map(reconnect => ({ ...conversation, cursor: "cursor", reconnect })),
      ...["document", "inventory", "worktrees", "personal"].flatMap(topic =>
        [true, false].map(reconnect => ({ topic, cursor: "cursor", reconnect }))),
    ];
    for (const subscription of refused) {
      expect(list([subscription])).toBe(false);
      expect(change({ add: [subscription] })).toBe(false);
      expect("error" in opening(subscription)).toBe(true);
      expect("error" in parseLiveSubscriptionChange({ add: [subscription] })).toBe(true);
    }
    const oversized = { ...conversation, cursor: "å".repeat(LIVE_MAX_CURSOR_BYTES / 2 + 1), reconnect: true };
    // Standard JSON Schema counts characters, not UTF-8 bytes. Retain the
    // LiveCursor byte annotation and test the actual parser's byte bound.
    expect("error" in opening(oversized)).toBe(true);
    expect("error" in parseLiveSubscriptionChange({ add: [oversized] })).toBe(true);

    // Keep the published object closed. Runtime subscription parsing strips
    // unknown properties, so schema rejection here is intentionally stricter.
    const unknown = { ...conversation, cursor: "cursor", reconnect: true, unknown: true };
    expect(list([unknown])).toBe(false);
    expect(change({ add: [unknown] })).toBe(false);
    expect(parseLiveSubscriptionChange({ add: [unknown] })).toEqual({ add: [{ ...conversation, cursor: "cursor", reconnect: true }] });
    const subscriptionSchema = schemas.LiveSubscription as { oneOf: Array<{ properties?: Record<string, object>; if?: object; then?: object }> };
    const previous = {
      ...subscriptionSchema,
      oneOf: subscriptionSchema.oneOf.map(variant => {
        if (!variant.properties?.reconnect) return variant;
        const { reconnect: _flag, ...properties } = variant.properties;
        const { if: _condition, then: _requirement, ...legacy } = variant;
        return { ...legacy, properties };
      }),
    };
    const old = createAjv().compile(schemaForAjv(previous, schemas));
    expect(old(conversation)).toBe(true);
    expect(old({ ...conversation, cursor: "cursor", reconnect: true })).toBe(false);
    expect(old({ ...conversation, reconnect: false })).toBe(false);
  });

  test("the Hub accepts every contract-valid subscription change and the contract states what it refuses", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.LiveSubscriptionChange, openapi.components.schemas));
    const accepts = (body: unknown) => !("error" in parseLiveSubscriptionChange(body));
    const valid = [
      {},
      { add: [{ topic: "document" }] },
      { add: [{ topic: "document", key: "compareTarget=last-commit&scope=file&documentId=README.md", cursor: "4" }] },
      { add: [{ topic: "inventory", cursor: "7" }] },
      { add: [{ topic: "conversation", key: "opencode:conversation-1", cursor: "eyJ2IjoxfQ" }], remove: [{ topic: "conversation", key: "opencode:conversation-0" }] },
      { remove: [{ topic: "document", key: "" }, { topic: "inventory" }] },
      { add: [{ topic: "worktrees" }] },
      { add: [{ topic: "worktrees", cursor: "ignored" }], remove: [{ topic: "worktrees" }] },
    ];
    for (const body of valid) {
      expect(validate(body)).toBe(true);
      expect(accepts(body)).toBe(true);
    }
    const refused = [
      { add: [{ topic: "activity" }] },
      { add: [{ topic: "conversation" }] },
      { add: [{ topic: "conversation", key: "" }] },
      { add: [{ topic: "inventory", key: "x" }] },
      { add: [{ topic: "worktrees", key: "x" }] },
      { add: Array.from({ length: LIVE_MAX_SUBSCRIPTIONS + 1 }, (_, index) => ({ topic: "conversation", key: `opencode:${index}` })) },
      { replace: [] },
      [],
    ];
    for (const body of refused) {
      expect(validate(body)).toBe(false);
      expect(accepts(body)).toBe(false);
    }
    // Byte bounds are x-uatu-maxUtf8Bytes annotations, which Ajv does not
    // enforce. The bounds test above pins them to the Hub's constants.
    expect(accepts({ add: [{ topic: "conversation", key: "k".repeat(LIVE_MAX_KEY_BYTES + 1) }] })).toBe(false);
    expect(accepts({ add: [{ topic: "inventory", cursor: "c".repeat(LIVE_MAX_CURSOR_BYTES + 1) }] })).toBe(false);
  });

  test("formatted frames and sanitized activity match the published schemas", async () => {
    const streaming = await readYaml<{ schemas: Record<string, object> }>("api/streaming.yaml");
    const compile = (name: string) => createAjv().compile(schemaForAjv(streaming.schemas[name], streaming.schemas));
    const activity = compile("WorkspaceActivity");
    for (const input of [undefined, null, {}, { running: true, working: true, awaiting: true, title: "secret" }, { running: false, working: true }, { running: "yes" }]) {
      expect(activity(sanitizeWorkspaceActivity(input))).toBe(true);
    }
    const frameData = (frame: string) => JSON.parse(frame.split("\n").find(line => line.startsWith("data: "))!.slice("data: ".length));
    expect(formatLiveHello({ streamId: "b7e2" }).startsWith(`event: ${LIVE_HELLO_EVENT}\n`)).toBe(true);
    expect(compile("LiveHello")(frameData(formatLiveHello({ streamId: "b7e2" })))).toBe(true);
    const envelope = compile("LiveEnvelope");
    const envelopes: LiveEnvelope[] = [
      { ws: "uatu", topic: "document", key: "scope=folder", cursor: "1", event: { kind: "data", data: { any: "payload" } } },
      { ws: "uatu", topic: "inventory", cursor: "2", event: { kind: "ready" } },
      { ws: "uatu", topic: "conversation", key: "opencode:c", cursor: "", event: { kind: "resync" } },
      { ws: "uatu", topic: "conversation", key: "opencode:c", cursor: "x", event: { kind: "unavailable" } },
      { ws: "payments-api", topic: "activity", cursor: "3", event: { kind: "data", data: { running: false, working: false, awaiting: false, finished: false } } },
      { ws: "uatu", topic: "worktrees", cursor: "", event: { kind: "data", data: WORKTREE_INVALIDATION } },
      { ws: "uatu", topic: "worktrees", cursor: "", event: { kind: "ready" } },
    ];
    expect(compile("WorktreeInventoryEvent")(WORKTREE_INVALIDATION)).toBe(true);
    expect(compile("WorktreeInventoryEvent")({ type: "worktree.inventory", path: "/secret" })).toBe(false);
    for (const value of envelopes) {
      const frame = formatLiveEnvelope(value);
      expect(frame.startsWith(`event: ${LIVE_ENVELOPE_EVENT}\n`)).toBe(true);
      expect(envelope(frameData(frame))).toBe(true);
    }
  });

  test("the client parser accepts every published live example unchanged", async () => {
    const directory = new URL("examples/sse/", new URL("./", import.meta.url));
    const names = (await readdir(directory)).filter(name => name.startsWith("live-") && name !== "live-hello.json");
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const fixture = await Bun.file(new URL(name, directory)).json() as { event: string; data: unknown };
      expect(fixture.event).toBe(LIVE_ENVELOPE_EVENT);
      expect(parseLiveEnvelope(JSON.stringify(fixture.data))).toEqual(fixture.data as LiveEnvelope);
    }
    const hello = await readJson<{ event: string; data: unknown }>("api/examples/sse/live-hello.json");
    expect(hello.event).toBe(LIVE_HELLO_EVENT);
    expect(parseLiveHello(JSON.stringify(hello.data))).toEqual(hello.data as { streamId: string });
  });
});

describe("Hub credential contracts", () => {
  test("a populated Hub state includes workspace credential status and assignment names", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.HubState, openapi.components.schemas));
    expect(validate({
      version: "0.5.1 (abcdef0)",
      hubApiRevision: 4,
      workspaceApiRevision: 6,
      workspaces: [{
        id: "uatu",
        displayName: "Uatu Docs",
        path: "/src/uatu",
        backend: "local",
        running: true,
        credentialRestartRequired: true,
        credentialAssignments: {
          authentication: ["Work GitHub"],
          signing: ["Work signing"],
        },
        workspaceApiRevision: 6,
        shells: [{ attached: false, label: "zsh" }],
      }],
    })).toBe(true);
    expect(validate({
      version: "0.5.1 (abcdef0)",
      hubApiRevision: 4,
      workspaceApiRevision: 6,
      workspaces: [{ id: "uatu", displayName: "uatu", path: "/src/uatu", backend: "local", running: true, credentialRestartRequired: false, workspaceApiRevision: 6 }],
    })).toBe(false);
  });

  test("public DTO fixtures are closed and reject secret-bearing fields", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.PublicCredential, openapi.components.schemas));
    const base = {
      id: "credential-1",
      name: "Work credential",
      enabled: true,
      createdAt: "2026-08-20T12:00:00.000Z",
      assignments: [],
      readiness: [{ layer: "credential", status: "ready", message: "Credential is available." }],
    };
    const fixtures = [
      { ...base, type: "ssh", capabilities: ["ssh-authentication"], metadata: { publicKey: "ssh-ed25519 AAAA", fingerprint: "SHA256:public" } },
      { ...base, type: "openpgp", capabilities: ["openpgp-signing"], metadata: { publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----", fingerprint: "0123456789ABCDEF" } },
      { ...base, type: "token", capabilities: ["https-git"], metadata: { host: "github.com", username: "git" } },
    ];
    for (const fixture of fixtures) expect(validate(fixture)).toBe(true);
    for (const field of ["privateKey", "passphrase", "token", "secret", "agentSocket"]) {
      expect(validate({ ...fixtures[0], [field]: "must-not-ship" })).toBe(false);
      expect(validate({ ...fixtures[0], metadata: { ...fixtures[0]!.metadata, [field]: "must-not-ship" } })).toBe(false);
    }
  });

  test("assignment, tool, and clone-selection fixtures match their closed schemas", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const compile = (name: string) => createAjv().compile(schemaForAjv(openapi.components.schemas[name], openapi.components.schemas));
    expect(compile("CredentialAssignment")({ workspaceId: "uatu", credentialId: "credential-1", role: "authentication", host: "github.com" })).toBe(true);
    expect(compile("PublicCredentialTool")({ tool: "git", path: "/usr/bin/git", version: "git version 2.50.0", results: [], guidance: null })).toBe(true);
    const clone = compile("CreateCloneJobRequest");
    expect(clone({ url: "https://github.com/example/repo.git", dest: "/src" })).toBe(true);
    expect(clone({ url: "https://github.com/example/repo.git", dest: "/src", credentialId: "credential-1", retainAssignment: true })).toBe(true);
    expect(clone({ url: "https://github.com/example/repo.git", dest: "/src", retainAssignment: true })).toBe(false);
    expect(clone({ url: "https://github.com/example/repo.git", dest: "/src", credentialId: "credential-1", extra: true })).toBe(false);
    const paired = compile("AssignWorkspaceCredentialsRequest");
    expect(paired({ authentication: { credentialId: "credential-1", host: "github.com" }, signing: { credentialId: "credential-2" } })).toBe(true);
    expect(paired({})).toBe(false);
    expect(paired({ signing: { credentialId: "credential-2", extra: true } })).toBe(false);
  });

  test("SSH unlock permits empty input without relaxing generated passphrases", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const compile = (name: string) => createAjv().compile(schemaForAjv(openapi.components.schemas[name], openapi.components.schemas));
    expect(compile("UnlockCredentialRequest")({ passphrase: "" })).toBe(true);
    expect(compile("GenerateSshCredentialRequest")({ name: "SSH", capabilities: ["ssh-authentication"], passphrase: "" })).toBe(false);
    expect(compile("GenerateOpenPgpCredentialRequest")({ name: "PGP", userId: "User <u@example.test>", passphrase: "" })).toBe(false);
  });
});

describe("Hub folder mutation contracts", () => {
  test("requests, successes, and stop conflicts are closed", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const compile = (name: string) => createAjv().compile(schemaForAjv(openapi.components.schemas[name], openapi.components.schemas));

    const createRequest = compile("CreateFolderRequest");
    expect(createRequest({ parent: "/src", name: "new-project" })).toBe(true);
    expect(createRequest({ parent: "/src", name: "new-project", extra: true })).toBe(false);
    expect(createRequest({ parent: "/src", name: ".hidden" })).toBe(false);
    expect(createRequest({ parent: "/src", name: "nested/folder" })).toBe(false);

    const renameRequest = compile("RenameFolderRequest");
    expect(renameRequest({ path: "/src/old", name: "new", stop: true })).toBe(true);
    expect(renameRequest({ path: "/src/old", name: "new", stop: true, extra: true })).toBe(false);
    const removeRequest = compile("RemoveFolderRequest");
    expect(removeRequest({ path: "/src/old" })).toBe(true);
    expect(removeRequest({ path: "/src/old", stop: "yes" })).toBe(false);

    expect(compile("CreateFolderResult")({ path: "/src/new" })).toBe(true);
    expect(compile("CreateFolderResult")({ path: "/src/new", extra: true })).toBe(false);
    expect(compile("RenameFolderResult")({ path: "/src/new", workspaceIds: ["old"] })).toBe(true);
    expect(compile("RenameFolderResult")({ path: "/src/new", workspaceIds: [], extra: true })).toBe(false);
    expect(compile("RemoveFolderResult")({ path: "/src/old", workspaceId: "old" })).toBe(true);
    expect(compile("RemoveFolderResult")({ path: "/src/old", removed: true })).toBe(false);

    expect(compile("FolderMutationError")({ error: "destination already exists" })).toBe(true);
    expect(compile("FolderMutationError")({ error: "conflict", needsStop: true })).toBe(false);
    const stopConflict = compile("FolderStopConflict");
    expect(stopConflict({ error: "affected workspace sessions must be stopped", needsStop: true, workspaceIds: ["old"] })).toBe(true);
    expect(stopConflict({ error: "affected workspace sessions must be stopped", needsStop: false, workspaceIds: ["old"] })).toBe(false);
    expect(stopConflict({ error: "affected workspace sessions must be stopped", needsStop: true, workspaceIds: [], extra: true })).toBe(false);
  });

  test("FolderName accepts exactly the names the server accepts", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, { pattern: string }> } }>("api/openapi.yaml");
    const folderName = createAjv().compile(schemaForAjv(openapi.components.schemas.FolderName, openapi.components.schemas));
    // The compilation JSON Schema requires, and the one Ajv and the contract
    // harness both use: ECMA-262 in Unicode mode, matching whole code points.
    const pattern = new RegExp(openapi.components.schemas.FolderName.pattern, "u");

    for (const name of ["new-project", "docs 2", "日本語", "café"]) {
      expect(folderName(name)).toBe(true);
      expect(pattern.test(name)).toBe(true);
    }
    // Every one of these is rejected by the server's folder-name validator:
    // an OpenAPI-valid request must not be able to carry them. The last four
    // are format characters above the BMP, which only a Unicode-mode
    // validator sees as the single code points they are.
    for (const name of [
      "\u{200b}", // zero-width space alone: nonempty, renders blank
      "zero\u{200b}width",
      "project\u{202e}txt", // right-to-left override: displays as a different name
      "\u{ad}soft", // soft hyphen
      "\u{feff}bom", // byte order mark
      "word\u{2060}joiner",
      "ayah\u{6dd}", // Arabic end of ayah
      "\u{180e}mongolian", // Mongolian vowel separator
      "annotation\u{fff9}", // interlinear annotation anchor
      "tag\u{e0020}s", // tag space
      "music\u{1d173}", // musical symbol begin beam
      "\u{110bd}x", // Kaithi number sign
      "\u{e0001}x", // language tag
    ]) {
      expect(folderName(name)).toBe(false);
      expect(pattern.test(name)).toBe(false);
    }

    // Differential sweep over every code point, in the shapes that exercise
    // each clause of the rule: the published pattern and the Hub's own
    // predicate must agree everywhere, or a contract-valid name answers 400.
    const mismatches: string[] = [];
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue; // unpaired surrogates are not characters
      const character = String.fromCodePoint(codePoint);
      for (const name of [character, `a${character}b`, `${character}a`, `.${character}`]) {
        if (pattern.test(name) !== isVisibleFolderName(name)) {
          mismatches.push(`U+${codePoint.toString(16).toUpperCase()} in ${JSON.stringify(name)}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe("structured question answers", () => {
  test("requires ordered non-empty answer arrays and documents custom strings", async () => {
    const openapi = await readYaml<{ components: { schemas: Record<string, object> } }>("api/openapi.yaml");
    const schema = openapi.components.schemas.QuestionOutcome as {
      oneOf: Array<{ properties?: { answers?: { description?: string; items?: { minItems?: number } } } }>;
    };
    const answered = schema.oneOf.find(branch => branch.properties?.answers)?.properties?.answers;
    const validate = createAjv().compile(schemaForAjv(openapi.components.schemas.QuestionOutcome, openapi.components.schemas));

    expect(validate({ kind: "answered", answers: [["Option"], ["custom text"]] })).toBe(true);
    // Empty is legitimate only for a question marked optional — a rule the
    // schema cannot express per question, so the array admits it and the
    // workspace enforces it against the question itself.
    expect(validate({ kind: "answered", answers: [[]] })).toBe(true);
    expect(validate({ kind: "answered", answers: [["   "]] })).toBe(false);
    expect(validate({ kind: "answered", answers: [[""]] })).toBe(false);
    expect(answered?.items?.minItems).toBe(0);
    expect(answered?.description).toContain("same order");
    expect(answered?.description).toContain("custom strings");
    expect(answered?.description).toContain("optional");
  });
});
