// Raw OpenCode 1.x fixtures for subagent accounting: launcher rows in a
// parent's timeline and the records of the child sessions they launch. Shared
// by the worker-accounting module tests and the coordinator's wiring tests.

import type { ConversationItem, ToolItem } from "../../src/chat/types";

// A subagent handed a further task (OpenCode's `task_id`) is ONE session and
// TWO rows. These fixtures are that shape: a prompt per task, a row per task.
export const taskRow = (part: string, created: number, description: string, target = "child", resumed = false, gave?: string) => ({
  id: `launch_${part}`, type: "assistant", time: { created },
  content: [{ id: part, type: "tool", tool: "task", callID: part, state: {
    status: "completed", input: { description, subagent_type: "general", ...(gave === undefined ? {} : { prompt: gave }), ...(resumed ? { task_id: target } : {}) }, metadata: { sessionId: target }, output: "done",
  } }],
});
// Classic-store records, the shape a compacting subagent's session has: a
// user message per task, plus the two OpenCode adds when the subagent
// summarises itself — a compaction request and a synthetic "continue".
export const asked = (id: string, created: number, text: string) => ({ info: { id, role: "user", time: { created } }, parts: [{ type: "text", text }] });
export const compactionRequest = (id: string, created: number) => ({ info: { id, role: "user", time: { created } }, parts: [{ type: "compaction" }] });
export const continued = (id: string, created: number) => ({ info: { id, role: "user", time: { created } }, parts: [{ type: "text", text: "Continue if you have next steps, or stop and ask for clarification.", synthetic: true }] });
export const answered = (id: string, created: number, promptId: string, input: number, cost: number) => ({ info: { id, role: "assistant", parentID: promptId, modelID: "gpt-5.6-sol", providerID: "openai", time: { created }, tokens: { input, output: 0 }, cost }, parts: [] });
export const prompt = (id: string, created: number) => ({ id, type: "user", time: { created }, text: "do it" });
export const reply = (id: string, created: number, input: number, cost: number) => ({ id, type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created }, tokens: { input, output: input / 100 }, cost });
export const rowsOf = (items: ConversationItem[]) => items.filter((item): item is ToolItem => item.type === "tool").sort((left, right) => left.createdAt - right.createdAt);
