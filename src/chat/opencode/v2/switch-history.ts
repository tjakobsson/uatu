// Index immutable worker inputs, never an idle verdict. Each switch must
// still fold them against current ownership, execution and inbox evidence.
import { historyVersion } from "../../history-reuse";
import { switchRowBlocker } from "../../switch-blockers";
import type { BackgroundTaskItem } from "../../types";
import { record } from "../normalization";
import type { WorkerOccurrenceEvidence } from "./background";
import { prepareStoredMessage } from "./normalization";

type Message = Record<string, unknown>;
type Inputs = ReturnType<typeof collect>;
const indexes = new WeakMap<readonly Message[], Inputs>();

export function idleSignature(messages: readonly Message[]) {
  return historyVersion(messages.filter(message => message.type === "idle")
    .map(message => [typeof message.id === "string" ? message.id : "", record(message.time).created, message.outcome])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

function collect(messages: readonly Message[]) {
  const children = new Set<string>(), calls = new Set<string>();
  const candidates = new Map<Message, string[]>(), workers = new Set<Message>();
  const launches = new Set<string>();
  for (const message of messages) {
    const prepared = prepareStoredMessage(message);
    if (prepared.notificationChild) children.add(prepared.notificationChild);
    if (prepared.notification) workers.add(message);
    if (!prepared.tools.size) continue;
    const ids: string[] = [];
    for (const { fact } of prepared.tools.values()) {
      ids.push(fact.call);
      if (fact.reportedChild) children.add(fact.reportedChild);
      if (fact.background) launches.add(JSON.stringify([fact.message, fact.call]));
      if (fact.workerType === "agent" || fact.reportedChild || fact.requestedChild || fact.background) {
        workers.add(message);
        calls.add(fact.call);
      }
    }
    candidates.set(message, ids);
  }
  // Even an unrelated tool reusing a launcher's call can contradict it.
  for (const [message, ids] of candidates) if (ids.some(id => calls.has(id))) workers.add(message);
  return { children, launches, signature: idleSignature(messages), workers: messages.filter(message => workers.has(message)) };
}

// Inbox qualification can also use an already indexed set of launches and
// reports. An ordinary native reader does not have to build this index.
export function indexedWorkerMessages(messages: readonly Message[]) {
  return indexes.get(messages)?.workers ?? messages;
}

export function switchInputs(messages: readonly Message[]) {
  let inputs = indexes.get(messages);
  if (!inputs) {
    inputs = collect(messages);
    indexes.set(messages, inputs);
  }
  return inputs;
}

export function assertSwitchWorkersIdle(inputs: Inputs, tasks: BackgroundTaskItem[], occurrences: ReadonlyMap<string, WorkerOccurrenceEvidence>) {
  const missing = new Set(inputs.launches);
  for (const task of tasks) {
    const blocker = switchRowBlocker(task);
    if (blocker) throw new Error(blocker);
    for (const launch of occurrences.get(task.taskId)?.launches ?? []) missing.delete(JSON.stringify([launch.message, launch.call]));
  }
  // An incomplete or malformed launcher can yield no task at all. Absence
  // of a row is not a terminal result for a known background invocation.
  if (missing.size) throw new Error("Background work could not be verified.");
}

// Keep every end and possible match, including malformed and hidden ones.
// A different canonical answer can also rule out a competing execution.
// The ordinary fold still decides visibility and authority.
const selections = new WeakMap<Message[], { key: string; selected: Message[] }>();

export function switchChildHistory(messages: Message[], boundary: string | undefined, summaries: Set<string>) {
  const key = historyVersion([boundary, [...summaries]]);
  const previous = selections.get(messages);
  if (previous?.key === key) return previous.selected;
  const selected = messages.filter(message => {
    if (message.type === "idle" || message.id === boundary) return true;
    if (message.type !== "assistant" || !summaries.size) return false;
    if (!Array.isArray(message.content)) return typeof message.text === "string" && summaries.has(message.text);
    if (message.finish === "stop" && message.content.length === 1 && record(message.content[0]).type === "text") return true;
    return message.content.some(part => {
      const { text, type } = record(part);
      return type === "text" && typeof text === "string" && summaries.has(text);
    });
  });
  selections.set(messages, { key, selected });
  return selected;
}
