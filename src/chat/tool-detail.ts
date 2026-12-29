import type { ToolItem } from "./types";
import { uatuToolDisplayName } from "./uatu-tools/display-name";

export type DiffLine = { sign: "-" | "+"; text: string };

export type ToolDetail =
  | { kind: "edit"; label: string; path: string; diff: DiffLine[] }
  | { kind: "write"; label: string; path: string; content: string }
  | { kind: "read"; label: string; path: string; startLine?: number }
  | { kind: "search"; label: string; query: string; where?: string }
  | { kind: "fetch"; label: string; url: string }
  | { kind: "todo"; label: string; entries: Array<{ text: string; state: "pending" | "active" | "done" }> }
  | { kind: "patch"; label: string; files: string[]; diff: DiffLine[] }
  | { kind: "question"; label: string; asked: Array<{ header: string; prompt: string }>; answer?: string }
  | { kind: "agent"; label: string; description: string; subagent?: string; prompt: string; conversationId?: string; result?: string }
  // A skill Claude Code ran as a fork has a transcript of its own:
  // `conversationId` is the child it forked into, known only once the fork's
  // result names it (design D10).
  | { kind: "skill"; label: string; name: string; conversationId?: string }
  // A shell command: the command line is the subject, the agent's own
  // description of it the meta line, and `background` marks a launch the
  // agent sent to the background (Claude Code's `run_in_background`), which
  // is what a later background-task row links to by tool_use_id.
  | { kind: "bash"; label: string; command: string; description?: string; background: boolean }
  // Claude Code scheduling its own future turns (ScheduleWakeup, CronCreate,
  // CronDelete, CronList): what was scheduled, when, and with which prompt.
  // The schedule's life is the `scheduled_wakeup` row's; this is the call.
  | { kind: "schedule"; label: string; action: "wakeup" | "end-loop" | "create" | "delete" | "list"; prompt?: string; delaySeconds?: number; reason?: string; cron?: string; recurring?: boolean; durable?: boolean; cronId?: string }
  // A tool with no view of its own: `subject` is what its input names, when it
  // names something a reader would recognize.
  | { kind: "generic"; label: string; subject?: string };

// A subject is one line of a row; a shell pipeline is cut there and bounded
// so the row stays legible and the whole command still lives in the body.
const SUBJECT_LIMIT = 160;

type DetailInput = Pick<ToolItem, "name" | "input" | "output" | "childConversationId">;
const detailCache = new Map<DetailInput, { source: DetailInput; detail: ToolDetail; bytes: number }>();
let detailBytes = 0;
const DETAIL_BYTE_LIMIT = 4 * 1024 * 1024;

export function describeToolDetail(item: DetailInput): ToolDetail {
  const existing = detailCache.get(item);
  if (existing) {
    detailCache.delete(item);
    detailBytes -= existing.bytes;
    if (existing.source.name === item.name && existing.source.input === item.input && existing.source.output === item.output && existing.source.childConversationId === item.childConversationId) {
      detailCache.set(item, existing);
      detailBytes += existing.bytes;
      return existing.detail;
    }
  }
  const detail = parseToolDetail(item);
  const source = { name: item.name, input: item.input, output: item.output, childConversationId: item.childConversationId };
  const bytes = 2 * (JSON.stringify(source).length + JSON.stringify(detail).length);
  if (bytes <= DETAIL_BYTE_LIMIT) {
    while (detailCache.size >= 256 || detailBytes + bytes > DETAIL_BYTE_LIMIT) {
      const [key, entry] = detailCache.entries().next().value!;
      detailCache.delete(key);
      detailBytes -= entry.bytes;
    }
    detailCache.set(item, { source, detail, bytes });
    detailBytes += bytes;
  }
  return detail;
}

function parseToolDetail(item: DetailInput): ToolDetail {
  const label = humanizeToolName(item.name);
  const input = parseInput(item.input);
  switch (item.name.toLowerCase()) {
    // OpenCode edits files through `apply_patch`, never `edit`/`write`, so
    // those cases below are dead for it and every edit fell through to the
    // raw-JSON generic view. The patch envelope carries the +/- lines
    // already; we only need the file list for the summary.
    case "apply_patch": {
      const patch = optionalText(input.patchText);
      if (patch === undefined) break;
      return { kind: "patch", label: "Edit", files: patchFiles(patch), diff: patchDiffLines(patch) };
    }
    // A question is both an event and, on replay, a tool part. Rendering the
    // part as generic JSON is what made answered questions unreadable when
    // reopening a conversation.
    case "question": {
      const asked = Array.isArray(input.questions) ? input.questions : undefined;
      if (!asked) break;
      return {
        kind: "question",
        label: "Question",
        asked: asked.flatMap(value => {
          const entry = record(value);
          const prompt = optionalText(entry.question);
          if (prompt === undefined) return [];
          return [{ header: optionalText(entry.header) ?? "Question", prompt }];
        }),
        ...(optionalText(item.output) === undefined ? {} : { answer: text(item.output) }),
      };
    }
    // Claude Code's Bash tool: the one thing worth knowing about the row is
    // what it ran. Without this case it fell to the raw-JSON generic view
    // and a run of five commands read "Bash ×5".
    case "bash": {
      const command = optionalText(input.command) ?? plainInput(item.input);
      if (command === undefined) break;
      const description = optionalText(input.description);
      return {
        kind: "bash",
        label: "Bash",
        command,
        ...(description === undefined ? {} : { description }),
        background: input.run_in_background === true,
      };
    }
    case "edit": {
      const path = pathOf(input);
      if (path === undefined) break;
      return { kind: "edit", label, path, diff: naiveLineDiff(text(input.oldString ?? input.old_string), text(input.newString ?? input.new_string)) };
    }
    case "write": {
      const path = pathOf(input);
      if (path === undefined) break;
      return { kind: "write", label, path, content: text(input.content) };
    }
    case "read": {
      const path = pathOf(input) ?? plainInput(item.input);
      if (path === undefined) break;
      const offset = number(input.offset);
      return { kind: "read", label, path, ...(offset === undefined ? {} : { startLine: offset }) };
    }
    case "grep":
    case "glob":
    case "list": {
      const query = optionalText(input.pattern ?? input.query) ?? (item.name.toLowerCase() === "list" ? optionalText(input.path) : undefined);
      if (query === undefined) break;
      const where = optionalText(input.path ?? input.include);
      return { kind: "search", label, query, ...(where !== undefined && where !== query ? { where } : {}) };
    }
    case "webfetch":
    case "fetch": {
      const url = optionalText(input.url);
      if (url === undefined) break;
      return { kind: "fetch", label, url };
    }
    // A subagent row said only "Agent task running" — the one thing worth
    // knowing is which agent, doing what. Both are in the input. OpenCode 1.x
    // names this tool `task`, OpenCode 2.x `subagent`, Claude Code `Agent` —
    // same shape, except that 2.x names the agent `agent`, not `subagent_type`.
    case "task":
    case "subagent":
    case "agent": {
      const description = optionalText(input.description);
      if (description === undefined) break;
      const result = taskResultText(item.output);
      const subagent = optionalText(input.subagent_type) ?? optionalText(input.agent);
      return {
        kind: "agent",
        label: "Agent",
        description,
        ...(subagent === undefined ? {} : { subagent }),
        prompt: text(input.prompt),
        ...(item.childConversationId === undefined ? {} : { conversationId: item.childConversationId }),
        ...(result === undefined ? {} : { result }),
      };
    }
    // Loading a skill is one fact — which one. The raw JSON view buried the
    // name inside an input blob. The input's key moved with CLI generations —
    // `skill` on the fork-era Claude Code, `name` on some providers, and the
    // current Claude Code Skill tool takes the id alone (tool schema: "the
    // skill ID must match an available skill") — but in every shape that
    // value is the display name (GitHub #524).
    case "skill": {
      const skillName = optionalText(input.name ?? input.skill ?? input.id);
      if (skillName === undefined) break;
      return { kind: "skill", label: "Skill", name: skillName, ...(item.childConversationId === undefined ? {} : { conversationId: item.childConversationId }) };
    }
    // The tool name alone says what the call does; the fields refine it.
    case "schedulewakeup": {
      if (input.stop === true) return { kind: "schedule", label: "End loop", action: "end-loop" };
      const delay = number(input.delaySeconds);
      return {
        kind: "schedule",
        label: "Schedule wakeup",
        action: "wakeup",
        ...(optionalText(input.prompt) === undefined ? {} : { prompt: text(input.prompt) }),
        ...(delay === undefined ? {} : { delaySeconds: delay }),
        ...(optionalText(input.reason) === undefined ? {} : { reason: text(input.reason) }),
      };
    }
    case "croncreate": {
      const cron = optionalText(input.cron);
      return {
        kind: "schedule",
        label: "Schedule task",
        action: "create",
        ...(optionalText(input.prompt) === undefined ? {} : { prompt: text(input.prompt) }),
        ...(cron === undefined ? {} : { cron }),
        // CronCreate's own default: recurring unless told otherwise.
        recurring: input.recurring !== false,
        ...(input.durable === true ? { durable: true } : {}),
      };
    }
    case "crondelete": {
      const cronId = optionalText(input.id);
      return { kind: "schedule", label: "Cancel scheduled task", action: "delete", ...(cronId === undefined ? {} : { cronId }) };
    }
    case "cronlist":
      return { kind: "schedule", label: "List scheduled tasks", action: "list" };
    case "todowrite": {
      const todos = Array.isArray(input.todos) ? input.todos : undefined;
      if (!todos) break;
      return {
        kind: "todo",
        label: "Todos",
        entries: todos.flatMap(value => {
          const todo = record(value);
          const entryText = optionalText(todo.content) ?? optionalText(todo.activeForm);
          if (entryText === undefined) return [];
          const status = optionalText(todo.status);
          return [{ text: entryText, state: status === "completed" ? "done" as const : status === "in_progress" ? "active" as const : "pending" as const }];
        }),
      };
    }
  }
  const subject = genericSubject(item.input, input);
  return { kind: "generic", label, ...(subject === undefined ? {} : { subject }) };
}

// What a call acted on, by the input fields tools use for it, most telling
// first. An input that is not JSON is the whole argument, so it is the subject.
const SUBJECT_FIELDS = ["command", "filePath", "file_path", "path", "pattern", "query", "url", "name", "title", "description"];
function genericSubject(raw: string | undefined, input: Record<string, unknown>): string | undefined {
  for (const field of SUBJECT_FIELDS) {
    const value = optionalText(input[field]);
    if (value?.trim()) return commandSubject(value);
  }
  const plain = plainInput(raw);
  return plain === undefined ? undefined : commandSubject(plain);
}

/**
 * The subagent's report from a task tool's output, without the machine
 * envelope, which reads as debug output when shown verbatim. OpenCode 1.x
 * wraps it as <task id=…><task_result>…</task_result></task>; 2.x as
 * <subagent sessionID=… state="completed">…</subagent>, the report being
 * everything between the envelope's first and last line. The 2.x envelope is
 * anchored to the whole output and tried first, so a 2.x report that quotes
 * a 1.x `<task_result>` pair keeps all of its text.
 */
export function taskResultText(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /^\s*<subagent\b[^>]*>([\s\S]*)<\/subagent>\s*$/.exec(output)
    ?? /<task_result>([\s\S]*?)<\/task_result>/.exec(output);
  const body = (match ? match[1]! : output).trim();
  return body || undefined;
}

export function toolSubject(detail: ToolDetail): string | undefined {
  switch (detail.kind) {
    case "edit":
    case "write":
    case "read":
      return detail.path;
    case "search":
      return detail.query;
    case "fetch":
      return detail.url;
    case "patch":
      return detail.files.length === 1 ? detail.files[0] : detail.files.length > 1 ? `${detail.files.length} files` : undefined;
    case "question":
      return detail.asked[0]?.header;
    case "agent":
      return detail.subagent ? `${detail.subagent} · ${detail.description}` : detail.description;
    case "skill":
      return detail.name;
    case "bash":
      return commandSubject(detail.command);
    case "schedule":
      return scheduleSubject(detail);
    case "generic":
      return detail.subject;
    default:
      return undefined;
  }
}

/** "in 1 min", "every 0 9 * * 1-5", "once at 3 20 * * *", or the task id. */
function scheduleSubject(detail: Extract<ToolDetail, { kind: "schedule" }>): string | undefined {
  if (detail.action === "wakeup") return detail.delaySeconds === undefined ? undefined : `in ${formatDelay(detail.delaySeconds)}`;
  if (detail.action === "create") return detail.cron === undefined ? undefined : `${detail.recurring ? "every" : "once at"} ${detail.cron}`;
  if (detail.action === "delete") return detail.cronId;
  return undefined;
}

/** A wakeup delay as a person says it: "45s", "1 min", "20 min", "1 h 30 min". */
export function formatDelay(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole}s`;
  const minutes = Math.round(whole / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** The first line of a command, bounded, with a marker when more follows. */
export function commandSubject(command: string): string {
  const lines = command.split("\n").map(line => line.trim()).filter(Boolean);
  const first = lines[0] ?? command.trim();
  const bounded = first.length > SUBJECT_LIMIT ? `${first.slice(0, SUBJECT_LIMIT - 1)}…` : first;
  return lines.length > 1 ? `${bounded} …` : bounded;
}

export type TodoEntry = { text: string; state: "pending" | "active" | "done" };

export type TodoActivity =
  | { type: "created"; count: number }
  | { type: "added" | "started" | "completed" | "reopened"; task: string };

/**
 * The change between two successive todo snapshots. Each `todowrite` call
 * carries the whole list, so rendering them verbatim reprints the same list
 * on every tool call; what the reader wants is what moved.
 */
export function deriveTodoActivities(previous: readonly TodoEntry[], current: readonly TodoEntry[]): TodoActivity[] {
  if (previous.length === 0) return current.length > 0 ? [{ type: "created", count: current.length }] : [];
  const priorByKey = new Map(previous.map((task, index) => [`${index}:${task.text}`, task]));
  const activities: TodoActivity[] = [];
  for (const [index, task] of current.entries()) {
    const prior = priorByKey.get(`${index}:${task.text}`);
    if (!prior) {
      activities.push({ type: "added", task: task.text });
      continue;
    }
    if (prior.state === task.state) continue;
    if (task.state === "done") activities.push({ type: "completed", task: task.text });
    else if (prior.state === "done") activities.push({ type: "reopened", task: task.text });
    else if (task.state === "active") activities.push({ type: "started", task: task.text });
  }
  return activities;
}

export type TodoSummary = { label: string; task?: string };

/**
 * One-line summary of a todo update, shown in place of the whole list: the
 * activity as the label and the task it happened to beside it. The task
 * text is the point — "Completed" alone says nothing about what moved.
 */
export function todoActivitySummary(activities: readonly TodoActivity[], entries: readonly TodoEntry[]): TodoSummary {
  const first = activities[0];
  if (!first) {
    const done = entries.filter(entry => entry.state === "done").length;
    return { label: `Todos ${done}/${entries.length}` };
  }
  if (first.type === "created") return { label: `Added ${first.count} todo${first.count === 1 ? "" : "s"}` };
  const verb = { added: "Added", started: "Started", completed: "Completed", reopened: "Reopened" }[first.type];
  // Several tasks can move in one write (finishing one usually starts the
  // next). One item maps to one summary row, so the first activity is named
  // and the rest are counted rather than dropped.
  const extra = activities.length > 1 ? ` +${activities.length - 1}` : "";
  return { label: `${verb}${extra}`, task: first.task };
}

/** File paths named by an apply_patch envelope's `*** <verb> File:` headers. */
export function patchFiles(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1]!.trim());
}

/**
 * The +/- body of an apply_patch envelope. Envelope markers and hunk headers
 * are dropped; a leading space marks unchanged context, which is not a diff
 * line and would otherwise render as an addition.
 */
export function patchDiffLines(patch: string): DiffLine[] {
  // `--- ` and `+++ ` are file markers only in a unified diff's header — from
  // git's `diff `/`index ` preamble to that file's first `@@` hunk. Everywhere
  // else they are ordinary changed lines: deleting `-- security check`
  // produces exactly `--- security check`, and dropping it by prefix alone
  // meant someone could approve an edit without having been shown every line
  // of it. The apply_patch envelope has no such markers at all — after a
  // `*** <verb> File:` header every +/- line is a change, whether or not an
  // `@@` context marker ever appears — so an envelope verb opens content, not
  // another header. Position decides; the one thing tracked is which of the
  // two zones a line sits in.
  let inContent = false;
  return patch.split("\n").flatMap((line): DiffLine[] => {
    if (line.startsWith("@@") || line.startsWith("***")) {
      inContent = true;
      return [];
    }
    // Git's preamble: header again until this file section's first hunk.
    if (line.startsWith("diff ") || line.startsWith("index ")) {
      inContent = false;
      return [];
    }
    if (!inContent && (line.startsWith("--- ") || line.startsWith("+++ "))) return [];
    if (line.startsWith("+")) return [{ sign: "+", text: line.slice(1) }];
    if (line.startsWith("-")) return [{ sign: "-", text: line.slice(1) }];
    return [];
  });
}

export function humanizeToolName(name: string): string {
  // Uatu's own tools ("Render: open"), whatever the agent's MCP naming.
  const uatu = uatuToolDisplayName(name);
  if (uatu) return uatu;
  const known: Record<string, string> = { webfetch: "Fetch", todowrite: "Todos", todoread: "Todos", task: "Agent task" };
  const lower = name.toLowerCase();
  if (known[lower]) return known[lower];
  if (!/^[a-z0-9_-]+$/i.test(name) || name.includes("__")) return name;
  return name
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word, index) => index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word)
    .join(" ") || name;
}

export function naiveLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText ? oldText.split("\n") : [];
  const newLines = newText ? newText.split("\n") : [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix += 1;
  return [
    ...oldLines.slice(prefix, oldLines.length - suffix).map(line => ({ sign: "-" as const, text: line })),
    ...newLines.slice(prefix, newLines.length - suffix).map(line => ({ sign: "+" as const, text: line })),
  ];
}

function parseInput(input: string | undefined): Record<string, unknown> {
  if (!input) return {};
  try {
    return record(JSON.parse(input));
  } catch {
    return {};
  }
}

/** An input that is not JSON at all: the bare argument itself. */
function plainInput(input: string | undefined): string | undefined {
  const plain = input?.trim();
  return plain && !/^[[{"]/.test(plain) ? plain : undefined;
}

function pathOf(input: Record<string, unknown>): string | undefined {
  return optionalText(input.filePath ?? input.file_path ?? input.path);
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
