import { createHash } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { boundedSet } from "../../shared/bounded-map";
import { countChatWork } from "../performance";
import { nextCronFire } from "./cron";

/**
 * Read-only access to Claude Code's native session storage:
 * `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl` (D6). Enumeration and
 * turn-free history come from here; live turns and resume never do — they go
 * through the SDK, so a format change here degrades listings, not
 * conversations. Every line is shape-validated; anything unrecognized is
 * skipped and counted by type, never fatal.
 */

// The store caps the encoded directory name and disambiguates the remainder
// with a short hash. Interoperability constants of the storage layout, pinned
// by tests against directories the real CLI created.
const PROJECT_DIR_LENGTH_CAP = 200;

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude");
}

/** `/Users/x/repo` → `<configDir>/projects/-Users-x-repo`. */
export function claudeProjectDir(workspacePath: string, configDir: string = claudeConfigDir()): string {
  return path.join(configDir, "projects", encodeProjectPath(canonicalize(workspacePath)));
}

function canonicalize(input: string): string {
  let resolved = input;
  try {
    resolved = realpathSync.native(input);
  } catch {
    // A directory that cannot be resolved still encodes deterministically.
  }
  return process.platform === "darwin" ? resolved.normalize("NFC") : resolved;
}

function encodeProjectPath(input: string): string {
  const replaced = input.replace(/[^a-zA-Z0-9]/g, "-");
  if (replaced.length <= PROJECT_DIR_LENGTH_CAP) return replaced;
  return `${replaced.slice(0, PROJECT_DIR_LENGTH_CAP)}-${hashSuffix(input)}`;
}

function hashSuffix(input: string): string {
  let hash = 0;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) - hash + input.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

export const TASK_NOTIFICATION_ORIGIN = "task-notification";
/** The `commandMode` Claude Code gives a queued task notification. */
const QUEUED_NOTIFICATION_MODE = "task-notification";
/** The statuses a settled task's notification carries. */
const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed", "stopped"]);

export type TranscriptEntry = {
  // `system` is admitted for the compaction boundary,
  // which the timeline marks (spec: the timeline marks where compaction
  // happened) and the readout resets on, live and on reload alike; and a
  // local command's output (`local_command`), which is the store's only
  // record of what a typed command such as a review printed (design D15),
  // and `turn_duration`, the native agent-turn completion boundary. The
  // latter supplies internal turn metadata, not a timeline row or duration.
  kind: "user" | "assistant" | "system";
  uuid: string;
  parentUuid: string | null;
  timestamp: number;
  isSidechain: boolean;
  // The Task tool_use that launched this sidechain entry, when recorded.
  parentToolUseId: string | null;
  cwd?: string;
  // The API-shaped message payload: { role, content } with content either a
  // string or an array of typed blocks. Interpreted by the normalizer, not
  // here. Empty for a system record, which carries no message.
  message: Record<string, unknown>;
  // A system record's subtype and, for a compaction boundary, the store's
  // own figures (camelCase on disk, unlike the live message's snake_case).
  subtype?: string;
  compactMetadata?: { trigger?: string; preTokens?: number; postTokens?: number };
  // A local command record's own text, as stored: the command's output in
  // `<local-command-stdout>` markup. The normalizer reads the output out of
  // it; nothing else of the record is kept.
  content?: string;
  // The store's own record of a tool's outcome, when present. A Task
  // completion carries the subagent linkage here: agentId, resolvedModel,
  // usage.
  toolUseResult?: Record<string, unknown>;
  // Who authored a user record, as the store names it (`origin.kind`):
  // "human" for typed prompts, "task-notification" for the message the
  // CLI sends the model when background work settles. Absent from older
  // records and from every non-user record.
  origin?: string;
  // The store's flag for a user record the CLI injected on the person's
  // behalf — a skill's preamble, a local-command caveat, an image caption.
  // Not the person's words, so never a prompt or a bubble.
  isMeta?: boolean;
  // Set when the entry was read from a `queued_command` attachment rather
  // than stored as a user record. Such a notification never counted as a turn,
  // so undo keeps leaving it out; a stored user-form notice always did, and
  // saved rewind boundaries are turn indexes that depend on that.
  fromQueuedCommand?: true;
  // What started the turn this record opens, as newer CLIs store it:
  // "sdk" for a prompt an SDK host sent, "scheduled" for a fired wakeup
  // (spike, claude-scheduled-wakeups D8). Absent from older records.
  turnOrigin?: string;
  // An assistant record the CLI wrote for a failed API call names the
  // failure here (`authentication_failed`, `rate_limit`, …).
  error?: string;
};

/** A parsed, non-blank transcript line (see `parseTranscriptLine`). */
export type TranscriptLine = { entry: TranscriptEntry } | { skipped: string };

/** Bytes read per chunk by the one-pass scan and the transcript index's scan (`transcript-scan.ts`). */
export const TRANSCRIPT_CHUNK_BYTES = 8 * 1024 * 1024;
export const NEWLINE = 0x0a;

/**
 * One pass over a transcript file in bounded chunks, handing each non-blank
 * line to `visit` in order; `visit` returns false to stop early. It reads up
 * to the size the file had when the scan began and never holds the file as
 * one string, so a transcript beyond a JavaScript string's limit still
 * scans. A last line without its newline is visited, as a whole-file split
 * would. For a one-off question about a file the transcript index does not
 * hold; the index is the reader for a conversation's own transcript.
 * Resolves with the bytes read.
 */
export async function scanTranscript(
  file: string,
  visit: (line: TranscriptLine) => boolean | void,
  chunkBytes = TRANSCRIPT_CHUNK_BYTES,
): Promise<{ bytesRead: number }> {
  // Not the index's chunk loop (`scanRange`): this one visits an unterminated last line and stops early, while the index's carries that line over and tracks offsets; only the chunk size is shared.
  const handle = await fs.open(file, "r");
  let bytesRead = 0;
  try {
    const size = (await handle.stat()).size;
    // The unfinished line as the parts of it seen so far: joined once, when
    // its newline arrives, so a very long line is copied once, not per chunk.
    let parts: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(chunkBytes, size)));
    while (bytesRead < size) {
      const { bytesRead: read } = await handle.read(chunk, 0, Math.min(chunk.length, size - bytesRead), bytesRead);
      if (read === 0) break;
      bytesRead += read;
      const fresh = chunk.subarray(0, read);
      let start = 0;
      for (let newline = fresh.indexOf(NEWLINE); newline >= 0; newline = fresh.indexOf(NEWLINE, start)) {
        const text = parts.length
          ? Buffer.concat([...parts, fresh.subarray(start, newline)]).toString("utf8")
          : fresh.toString("utf8", start, newline);
        parts = [];
        start = newline + 1;
        const line = parseTranscriptLine(text);
        if (line && visit(line) === false) return { bytesRead };
      }
      // Copied: the chunk buffer is reused by the next read.
      if (start < fresh.length) parts.push(Buffer.from(fresh.subarray(start)));
    }
    const last = parts.length ? parseTranscriptLine(Buffer.concat(parts).toString("utf8")) : null;
    if (last && visit(last) === false) return { bytesRead };
    return { bytesRead };
  } finally {
    countChatWork("claude-one-pass-bytes", bytesRead);
    await handle.close().catch(() => undefined);
  }
}

/**
 * One transcript line: its entry, the declared type of a line that carries
 * nothing for the timeline ("" when it is not JSON), or null for a blank
 * line. The single admission rule for `scanTranscript`, the transcript
 * index and the tests' whole-file helper.
 */
export function parseTranscriptLine(line: string): TranscriptLine | null {
  if (!line.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { skipped: "" };
  }
  const entry = validateEntry(value);
  if (entry) return { entry };
  return { skipped: typeof (value as { type?: unknown })?.type === "string" ? (value as { type: string }).type : "" };
}

function validateEntry(value: unknown): TranscriptEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { record, fromQueuedCommand } = queuedNotificationAsUser(value as Record<string, unknown>);
  const compaction = record.type === "system" && record.subtype === "compact_boundary";
  const localCommand = record.type === "system" && record.subtype === "local_command" && typeof record.content === "string";
  const turnComplete = record.type === "system" && record.subtype === "turn_duration";
  if (record.type !== "user" && record.type !== "assistant" && !compaction && !localCommand && !turnComplete) return null;
  if (typeof record.uuid !== "string" || !record.uuid) return null;
  const message = compaction || localCommand || turnComplete ? (record.message ?? {}) : record.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
  if (Number.isNaN(timestamp)) return null;
  const origin = originKind(record.origin);
  const metadata = compaction && record.compactMetadata && typeof record.compactMetadata === "object" && !Array.isArray(record.compactMetadata)
    ? record.compactMetadata as Record<string, unknown> : undefined;
  return {
    kind: record.type as "user" | "assistant" | "system",
    ...(compaction ? {
      subtype: "compact_boundary",
      compactMetadata: {
        ...(typeof metadata?.trigger === "string" ? { trigger: metadata.trigger } : {}),
        ...(typeof metadata?.preTokens === "number" ? { preTokens: metadata.preTokens } : {}),
        ...(typeof metadata?.postTokens === "number" ? { postTokens: metadata.postTokens } : {}),
      },
    } : {}),
    ...(localCommand ? { subtype: "local_command", content: record.content as string } : {}),
    ...(turnComplete ? { subtype: "turn_duration" } : {}),
    uuid: record.uuid,
    parentUuid: typeof record.parentUuid === "string" ? record.parentUuid : null,
    timestamp,
    isSidechain: record.isSidechain === true,
    parentToolUseId: typeof record.parent_tool_use_id === "string" ? record.parent_tool_use_id
      : typeof record.parentToolUseId === "string" ? record.parentToolUseId : null,
    ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
    message: message as Record<string, unknown>,
    ...(record.toolUseResult && typeof record.toolUseResult === "object" && !Array.isArray(record.toolUseResult)
      ? { toolUseResult: record.toolUseResult as Record<string, unknown> }
      : {}),
    ...(origin ? { origin } : {}),
    ...(record.isMeta === true ? { isMeta: true } : {}),
    ...(fromQueuedCommand ? { fromQueuedCommand: true as const } : {}),
    ...(typeof record.turnOrigin === "string" && record.turnOrigin ? { turnOrigin: record.turnOrigin } : {}),
    ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
  };
}

/**
 * A task notification the CLI delivers while a turn runs is stored as an
 * `attachment` of type `queued_command`, not as the user record a settled
 * idle session gets. It is the same notification, so it is admitted as that
 * user record; every other attachment stays out of the timeline.
 */
function queuedNotificationAsUser(record: Record<string, unknown>): { record: Record<string, unknown>; fromQueuedCommand: boolean } {
  const unchanged = { record, fromQueuedCommand: false };
  if (record.type !== "attachment") return unchanged;
  const attachment = record.attachment;
  if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) return unchanged;
  const { type, prompt: rawPrompt, commandMode, origin } = attachment as { type?: unknown; prompt?: unknown; commandMode?: unknown; origin?: unknown };
  if (type !== "queued_command") return unchanged;
  const prompt = queuedPromptText(rawPrompt);
  const notification = prompt === null ? null : parseTaskNotification(prompt);
  if (prompt === null || notification === null) return unchanged;
  // Only a settled task is a completion. A queued notice without a terminal
  // status is a Monitor event, not a completion; converting it would mark a
  // live task completed, so the gate must stay.
  if (!notification.status || !TERMINAL_TASK_STATUSES.has(notification.status)) return unchanged;
  // A person's queued typed prompt stays theirs, whatever it pastes: the
  // attachment's own mode or an explicit origin says so. Only where the
  // store states neither does the envelope's shape decide.
  if (commandMode !== undefined && commandMode !== QUEUED_NOTIFICATION_MODE) return unchanged;
  // The store puts authorship on the attachment; an outer origin counts too.
  for (const authored of [originKind(origin), originKind(record.origin)]) {
    if (authored !== undefined && authored !== TASK_NOTIFICATION_ORIGIN) return unchanged;
  }
  return {
    record: { ...record, type: "user", origin: { kind: TASK_NOTIFICATION_ORIGIN }, message: { role: "user", content: prompt } },
    fromQueuedCommand: true,
  };
}

/** A queued command's prompt: a string, or an array of content blocks whose text joins. */
function queuedPromptText(prompt: unknown): string | null {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return null;
  return prompt
    .filter((block): block is { type: "text"; text: string } => !!block && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
    .map(block => block.text)
    .join("\n");
}

function originKind(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === "string" && kind ? kind : undefined;
}

/**
 * Whether a stored user record is the settled-task notification the CLI
 * sent the model, rather than something the person typed.
 *
 * The one rule, so the replayed timeline and the session's title cannot
 * disagree about the same record. Authorship decides where the store
 * states it; the envelope's shape stands in only where it does not, for
 * records written before `origin` existed. A record the store attributes
 * to the person stays the person's, whatever its text looks like.
 */
export function readsAsTaskNotification(origin: string | undefined, text: string): boolean {
  if (origin === TASK_NOTIFICATION_ORIGIN) return true;
  return origin === undefined && parseTaskNotification(text) !== null;
}

/** The `turnOrigin` newer CLIs store on a fired wakeup's prompt. */
export const WAKEUP_TURN_ORIGIN = "scheduled";

/**
 * The prompt a scheduling tool call asked to be woken with — `ScheduleWakeup`
 * and `CronCreate` both carry it as `prompt` — or undefined for any other
 * call. What an older transcript's fired prompts are recognized by.
 */
export function scheduledWakeupPrompt(toolName: string, input: unknown): string | undefined {
  if (toolName !== "ScheduleWakeup" && toolName !== "CronCreate") return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const prompt = (input as Record<string, unknown>).prompt;
  return typeof prompt === "string" && prompt ? prompt : undefined;
}

/**
 * Whether a stored user record is the prompt a fired wakeup submitted,
 * rather than something the person typed or another injected record.
 *
 * The store says so where it can: `turnOrigin: "scheduled"` (2.1.281 on).
 * A record that names another turn origin is not one. Where the store
 * names none (older CLIs), the fired prompt is an `isMeta` record whose
 * text is exactly the prompt of a scheduling call made earlier in the same
 * transcript — the only trace of its origin the record's file keeps.
 */
export function readsAsWakeupPrompt(entry: { turnOrigin?: string; isMeta?: boolean }, text: string, scheduledPrompts: ReadonlySet<string>): boolean {
  if (entry.turnOrigin === WAKEUP_TURN_ORIGIN) return true;
  if (entry.turnOrigin !== undefined) return false;
  return entry.isMeta === true && text !== "" && scheduledPrompts.has(text);
}

/** A user turn a revert can return to, with its mainline entry position. */
export type ReversibleClaudeTurn = { uuid: string; text: string; entryIndex: number };

/** Whether a scanned line opens a reversible turn on the mainline. */
export function isReversibleTurn(line: TranscriptLine): boolean {
  return "entry" in line && !line.entry.isSidechain && reversibleTurnText(line.entry) !== null;
}

/**
 * The prompt text of a mainline entry that opens a reversible turn, or null.
 * Interrupt markers are recorded as user entries but are not prompts: no
 * checkpoint is keyed to them and no draft is worth restoring. A notification
 * read from a queued command never counted as a turn, and still does not.
 */
export function reversibleTurnText(entry: Pick<TranscriptEntry, "kind" | "message" | "fromQueuedCommand">): string | null {
  if (entry.kind !== "user" || entry.fromQueuedCommand) return null;
  const content = entry.message.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) && !content.some(block => (block as { type?: string })?.type === "tool_result")
      ? content.filter(block => (block as { type?: string })?.type === "text").map(block => (block as { text?: string }).text ?? "").join("\n")
      : "";
  return text.trim() && !/^\[Request interrupted/.test(text.trim()) ? text : null;
}

/** A cron the transcript says the CLI will rebuild when the session resumes. */
export type TranscriptCron = { id: string; prompt: string; cron: string; recurring: boolean; createdAt: number };

/** The CLI auto-expires a cron this long after it was created. */
export const CRON_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The `CronCreate` crons a session's transcript still holds (D11): every
 * `CronCreate` result, minus crons a `CronDelete` removed, one-shots that
 * already fired, one-shots whose time passed without a process (the CLI
 * drops those, spike D9), and crons past the CLI's 7-day expiry. `created`
 * is every `CronCreate` id, alive or not, which is what classifies a
 * wakeup as a cron. `ScheduleWakeup` never appears: it does not survive
 * its process.
 */
export function transcriptCrons(entries: readonly TranscriptEntry[], now: number): { alive: TranscriptCron[]; created: Set<string> } {
  const fold = new TranscriptCronFold();
  for (const entry of entries) fold.add(entry);
  return fold.result(now);
}

/**
 * `transcriptCrons` one entry at a time, for a reader that sees a transcript
 * grow. It keeps only what the answer needs: the `CronCreate`/`CronDelete`
 * calls, the crons, the deleted ids, and the recorded wakeup fires.
 */
export class TranscriptCronFold {
  private readonly calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  private readonly crons = new Map<string, TranscriptCron>();
  private readonly deleted = new Set<string>();
  private readonly firedPrompts: Array<{ text: string; at: number }> = [];
  private readonly prompts = new Set<string>();

  add(entry: TranscriptEntry): void {
    if (entry.isSidechain) return;
    const content = entry.message.content;
    if (entry.kind === "user" && !Array.isArray(content) && typeof content === "string") {
      if (readsAsWakeupPrompt(entry, content, this.prompts)) this.firedPrompts.push({ text: content, at: entry.timestamp });
      return;
    }
    if (!Array.isArray(content)) return;
    for (const value of content) {
      if (!value || typeof value !== "object") continue;
      const block = value as Record<string, unknown>;
      if (entry.kind === "assistant" && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        if (block.name !== "CronCreate" && block.name !== "CronDelete") continue;
        const input = block.input && typeof block.input === "object" && !Array.isArray(block.input) ? block.input as Record<string, unknown> : {};
        this.calls.set(block.id, { name: block.name, input });
        continue;
      }
      if (entry.kind !== "user" || block.type !== "tool_result" || typeof block.tool_use_id !== "string" || block.is_error === true) continue;
      const call = this.calls.get(block.tool_use_id);
      if (call?.name === "CronCreate") {
        const id = entry.toolUseResult?.id;
        const prompt = call.input.prompt;
        const cron = call.input.cron;
        if (typeof id !== "string" || !id || typeof prompt !== "string" || typeof cron !== "string") continue;
        this.crons.set(id, { id, prompt, cron, recurring: call.input.recurring !== false, createdAt: entry.timestamp });
        this.prompts.clear();
        for (const known of this.crons.values()) this.prompts.add(known.prompt);
      } else if (call?.name === "CronDelete" && typeof call.input.id === "string") {
        this.deleted.add(call.input.id);
      }
    }
  }

  result(now: number): { alive: TranscriptCron[]; created: Set<string> } {
    const { crons, deleted } = this;
    // Each recorded fire used up one one-shot, not every one-shot sharing its
    // prompt: the one it was, among those created before it and not yet
    // spent, is the one whose time had come — the earliest due by then, or,
    // if none was due yet (a fire a little early), the earliest due at all.
    const fired = new Set<string>();
    const oneShots = [...crons.values()]
      .filter(cron => !cron.recurring && !deleted.has(cron.id))
      .map(cron => ({ cron, fireAt: nextCronFire(cron.cron, cron.createdAt) ?? Infinity }));
    for (const record of this.firedPrompts) {
      const candidates = oneShots
        .filter(({ cron }) => !fired.has(cron.id) && cron.prompt === record.text && cron.createdAt <= record.at)
        .sort((left, right) => left.fireAt - right.fireAt || left.cron.createdAt - right.cron.createdAt);
      const spent = candidates.find(({ fireAt }) => fireAt <= record.at) ?? candidates[0];
      if (spent) fired.add(spent.cron.id);
    }
    const alive = [...crons.values()].filter(cron => {
      if (deleted.has(cron.id)) return false;
      if (now - cron.createdAt >= CRON_EXPIRY_MS) return false;
      if (cron.recurring) return true;
      if (fired.has(cron.id)) return false;
      // Still ahead, or unreadable (kept: the next session's Stop is the truth).
      const fireAt = nextCronFire(cron.cron, cron.createdAt);
      return fireAt === undefined || fireAt > now;
    });
    return { alive, created: new Set(crons.keys()) };
  }
}

/**
 * A subagent run's own transcript: the store keeps each run beside its
 * parent at `<projectDir>/<parentSessionId>/subagents/agent-<agentId>.jsonl`.
 */
export function subagentTranscriptPath(workspacePath: string, parentSessionId: string, agentId: string, configDir: string = claudeConfigDir()): string {
  if (!/^[A-Za-z0-9-]+$/.test(parentSessionId) || !/^[A-Za-z0-9-]+$/.test(agentId)) throw new Error("invalid session id");
  return path.join(claudeProjectDir(workspacePath, configDir), parentSessionId, "subagents", `agent-${agentId}.jsonl`);
}

export type TranscriptSessionSummary = {
  id: string;
  // The first user prompt's text, raw; the provider derives a display title.
  firstPrompt: string | null;
  createdAt: number;
  updatedAt: number;
  // The title Claude Code itself assigned (the last `ai-title` entry), and
  // the one a user set (the last `custom-title` entry); the provider ranks
  // custom over generated over prompt-derived (D12).
  generatedTitle?: string;
  customTitle?: string;
};

export type TranscriptTitles = { generatedTitle?: string; customTitle?: string };

// Title entries land wherever the CLI appended them — after the first turn
// for `ai-title`, at rename time for `custom-title` — so neither the head
// nor the tail alone can be trusted to hold them. The file is scanned for the
// two markers (a byte search, parsing only the lines that carry one). The
// answer is cached per file with how far the scan reached: an unchanged file
// is not read, and a file that only grew (same device and inode, larger) is
// scanned from the last complete line on, its titles written over the cached
// ones, so a streaming session pays for what it appended, not for its size.
// Anything else — shrunk, replaced, rewritten at the same size — rescans.
// So does growth whose first bytes are no longer the ones the entry was built
// from: a rewrite in place keeps the inode, so each entry remembers a hash of
// its file's first 4 KiB (all of it, if shorter) and growth rereads that
// prefix (one positional read) before trusting the cache.
const TITLE_MARKERS: Array<[Buffer, "generatedTitle" | "customTitle", string]> = [
  [Buffer.from('"type":"ai-title"'), "generatedTitle", "aiTitle"],
  [Buffer.from('"type":"custom-title"'), "customTitle", "customTitle"],
];
const TITLE_SCAN_CHUNK = 1 << 16;
/** What a cache remembers of a file's version: its identity and its size and mtime. */
type FileStamp = { dev: number; ino: number; size: number; mtimeMs: number };
const stampOf = (info: FileStamp): FileStamp => ({ dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
const sameFile = (stamp: FileStamp, info: FileStamp): boolean => stamp.dev === info.dev && stamp.ino === info.ino;
const unchanged = (stamp: FileStamp, info: FileStamp): boolean =>
  sameFile(stamp, info) && stamp.size === info.size && stamp.mtimeMs === info.mtimeMs;
/** The length and hash of the file's first bytes, so growth can tell an append from a rewrite in place. */
type Prefix = { prefixLength: number; prefixHash: number };
const PREFIX_BYTES = 4096;
const prefixFields = ({ prefixLength, prefixHash }: Prefix): Prefix => ({ prefixLength, prefixHash });
const prefixOf = (bytes: Buffer): Prefix => {
  const head = bytes.subarray(0, PREFIX_BYTES);
  return { prefixLength: head.length, prefixHash: Number(Bun.hash(head)) };
};
/** The prefix of a file nothing was read from yet (an empty file), which
 * `prefixHolds` always accepts. A literal, not `prefixOf`, so loading this
 * module never calls a Bun-only API (Playwright imports it under Node). */
const EMPTY_PREFIX: Prefix = { prefixLength: 0, prefixHash: 0 };
/** Where a transcript recorded its working directory: the exact bytes and their offset. */
type RecordedCwdBytes = { at: number; bytes: Buffer };
/** Whether `file` still begins with the bytes `entry` was built from and, for
 * a directory recorded past them, still records it in the same place. */
async function prefixHolds(file: string, entry: Prefix, recordedCwd?: RecordedCwdBytes): Promise<boolean> {
  if (entry.prefixLength === 0) return true;
  try {
    const handle = await fs.open(file, "r");
    countChatWork("claude-scan-opens", 1);
    try {
      const buffer = Buffer.alloc(entry.prefixLength);
      const { bytesRead } = await handle.read(buffer, 0, entry.prefixLength, 0);
      countChatWork("claude-scan-bytes", bytesRead);
      if (bytesRead !== entry.prefixLength || prefixOf(buffer).prefixHash !== entry.prefixHash) return false;
      if (!recordedCwd || recordedCwd.at + recordedCwd.bytes.length <= entry.prefixLength) return true;
      const current = Buffer.alloc(recordedCwd.bytes.length);
      const read = await handle.read(current, 0, current.length, recordedCwd.at);
      countChatWork("claude-scan-bytes", read.bytesRead);
      return read.bytesRead === current.length && current.equals(recordedCwd.bytes);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}
type TitleScan = FileStamp & Prefix & {
  /** End of the last complete line scanned; `complete` holds its titles. */
  offset: number;
  complete: TranscriptTitles;
  /** `complete` with any incomplete last line's title written over it. */
  titles: TranscriptTitles;
};
const titleCache = new Map<string, TitleScan>();

// Both per-file scan caches hold this many files, dropping the least recently
// used beyond it (a Map iterates in insertion order; use moves an entry to
// the end), so a project with more transcripts keeps the active ones' offsets.
const SCAN_CACHE_LIMIT = 4_096;
function cacheGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}
function cacheSet<V>(cache: Map<string, V>, key: string, value: V): void {
  boundedSet(cache, key, value, SCAN_CACHE_LIMIT);
}

/** The last title each marker names within `bytes` (whole lines only), written over `titles`. */
function scanTitleLines(bytes: Buffer, titles: TranscriptTitles): void {
  for (const [marker, key, field] of TITLE_MARKERS) {
    let from = 0;
    while (from < bytes.length) {
      const at = bytes.indexOf(marker, from);
      if (at < 0) break;
      const lineStart = bytes.lastIndexOf(0x0a, at) + 1;
      let lineEnd = bytes.indexOf(0x0a, at);
      if (lineEnd < 0) lineEnd = bytes.length;
      try {
        const record = JSON.parse(bytes.subarray(lineStart, lineEnd).toString("utf8")) as Record<string, unknown>;
        const value = typeof record[field] === "string" ? (record[field] as string).trim() : "";
        if (value) titles[key] = value;
      } catch {
        // A line that only looks like a title entry contributes nothing.
      }
      from = lineEnd + 1;
    }
  }
}

/** The session's own titles from its transcript, cached per file version. */
export async function readTranscriptTitles(file: string): Promise<TranscriptTitles> {
  let info;
  try {
    info = await fs.stat(file);
  } catch {
    return {};
  }
  const cached = cacheGet(titleCache, file);
  if (cached && unchanged(cached, info)) return cached.titles;
  const resume = cached && sameFile(cached, info) && info.size > cached.size && await prefixHolds(file, cached) ? cached : undefined;
  let prefix: Prefix | undefined = resume && prefixFields(resume);
  const complete: TranscriptTitles = { ...resume?.complete };
  let offset = resume?.offset ?? 0;
  let titles: TranscriptTitles;
  try {
    // Chunked, never the whole file: a listing scans every candidate
    // transcript, and one can run to hundreds of megabytes. Complete lines
    // are searched as each chunk lands; the trailing partial line carries
    // over, so a marker split across chunks is still seen whole. The scan
    // stops at the size the stat found; later bytes belong to the next read.
    const handle = await fs.open(file, "r");
    countChatWork("claude-scan-opens", 1);
    try {
      const chunk = Buffer.allocUnsafe(TITLE_SCAN_CHUNK);
      // The unfinished line as parts, joined once when its newline arrives.
      let carryParts: Buffer[] = [];
      let position = offset;
      while (position < info.size) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, info.size - position), position);
        if (bytesRead === 0) break;
        countChatWork("claude-scan-bytes", bytesRead);
        if (position === 0) prefix = prefixOf(chunk.subarray(0, bytesRead));
        position += bytesRead;
        const read = chunk.subarray(0, bytesRead);
        const newline = read.lastIndexOf(0x0a);
        if (newline < 0) {
          carryParts.push(Buffer.from(read));
          continue;
        }
        const lines = carryParts.length ? Buffer.concat([...carryParts, read.subarray(0, newline + 1)]) : read.subarray(0, newline + 1);
        scanTitleLines(lines, complete);
        offset += lines.length;
        carryParts = [Buffer.from(read.subarray(newline + 1))];
      }
      const carry = Buffer.concat(carryParts);
      // A last line without its newline counts as far as it parses; the next
      // scan reads it again from its start.
      titles = { ...complete };
      scanTitleLines(carry, titles);
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
  cacheSet(titleCache, file, { ...stampOf(info), ...(prefix ?? EMPTY_PREFIX), offset, complete, titles });
  return titles;
}

export type TranscriptSessionList = {
  sessions: TranscriptSessionSummary[];
  // Files skipped whole: unreadable, empty of entries, or recorded under a
  // different working directory than this workspace.
  skippedFiles: number;
};

/**
 * Every resumable session recorded for `workspacePath`, newest first. The
 * project-directory encoding already scopes by path, but encoding collisions
 * and moved directories exist — the entries' own recorded `cwd` is the
 * confinement authority (spec: a foreign directory's session is not offered).
 */
// Enumeration reads only this much of each file: enough for the identity
// facts (first prompt, recorded cwd, creation time). A long-running session
// grows to tens of megabytes, and inventory listing runs often — a full
// parse per file per listing stalls the whole single-threaded server.
const SUMMARY_HEAD_BYTES = 256 * 1024;
// Two bounds, two failure modes. Parsed-line budget: a file yielding no
// mainline entry across this much COMPLETE-line content (sidechain-only,
// corrupt) is skipped without reading it whole. Single-record budget: one
// unbroken line may run to the largest admitted prompt (eight 10 MiB
// images as base64, plus text) — a legitimate image-first transcript must
// not be dropped at an arbitrary cap, and memory peaks at one such line
// only when the file actually contains one.
const SUMMARY_PARSED_LIMIT_BYTES = 32 * 1024 * 1024;
const SUMMARY_RECORD_LIMIT_BYTES = 128 * 1024 * 1024;

export async function listTranscriptSessions(workspacePath: string, configDir: string = claudeConfigDir()): Promise<TranscriptSessionList> {
  const directory = claudeProjectDir(workspacePath, configDir);
  const canonicalWorkspace = canonicalize(workspacePath);
  let names: string[];
  try {
    names = (await fs.readdir(directory)).filter(name => name.endsWith(".jsonl"));
  } catch {
    return { sessions: [], skippedFiles: 0 };
  }
  const sessions: TranscriptSessionSummary[] = [];
  let skippedFiles = 0;
  for (const name of names) {
    try {
      const session = await summarizeTranscript(path.join(directory, name), path.basename(name, ".jsonl"), canonicalWorkspace);
      if (session) sessions.push(session);
      else skippedFiles += 1;
    } catch {
      skippedFiles += 1;
    }
  }
  sessions.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  return { sessions, skippedFiles };
}

/**
 * One session's summary, exactly as `listTranscriptSessions` would list it,
 * or null where the listing would not offer it (no transcript, no mainline
 * entry, a foreign recorded cwd). It reads that session's transcript alone,
 * so a lookup per streamed event costs one file, not the project directory.
 */
export async function readTranscriptSession(workspacePath: string, sessionId: string, configDir: string = claudeConfigDir()): Promise<TranscriptSessionSummary | null> {
  try {
    return await summarizeTranscript(sessionTranscriptPath(workspacePath, sessionId, configDir), sessionId, canonicalize(workspacePath));
  } catch {
    return null;
  }
}

/** A transcript's summary, or null when it is not offered for this workspace. Throws when unreadable. */
async function summarizeTranscript(file: string, id: string, canonicalWorkspace: string): Promise<TranscriptSessionSummary | null> {
  const facts = await readSummaryFacts(file);
  if (!facts) return null;
  // The entries' recorded cwd is the confinement authority; the directory
  // encoding is collision-prone ("/tmp/a-b" and "/tmp/a/b" encode alike), so
  // a transcript that records no directory at all is unverifiable and is not
  // offered.
  if (!facts.recordedCwd || canonicalize(facts.recordedCwd) !== canonicalWorkspace) return null;
  const titles = await readTranscriptTitles(file);
  return {
    id,
    firstPrompt: facts.firstPrompt,
    ...(titles.generatedTitle === undefined ? {} : { generatedTitle: titles.generatedTitle }),
    ...(titles.customTitle === undefined ? {} : { customTitle: titles.customTitle }),
    createdAt: facts.createdAt,
    updatedAt: facts.updatedAt,
  };
}

type SummaryFacts = { recordedCwd: string | undefined; firstPrompt: string | null; createdAt: number; updatedAt: number };
/** What the head scan gathered from the mainline entries it parsed. */
type HeadFacts = { entries: number; createdAt: number; lastAt: number; recordedCwd?: string; recordedCwdBytes?: RecordedCwdBytes; firstPrompt?: string };
type SummaryScan = FileStamp & Prefix & {
  /** Null for a file with no mainline entry. */
  facts: SummaryFacts | null;
  /** The offset past which growth no longer changes the facts: the end of
   * the head-window chunk in which the identity facts (a mainline entry, a
   * recorded cwd, a typed prompt) were all first found, or where the scan
   * stopped at its parsed or single-record limit without them. A scan of the
   * same file grown past it stops at the same place with the same facts. */
  settledAt: number | undefined;
  /** Set when the scan read the whole file: the facts of the complete lines
   * before `offset`, from which a scan of the same file grown continues. */
  resume: { offset: number; head: HeadFacts } | undefined;
  /** What growth rereads besides the prefix: the recorded directory decides
   * confinement, and a long first record puts it past the prefix. */
  recordedCwdBytes: RecordedCwdBytes | undefined;
};
// The head scan's answer per file. An unchanged file is not read. A file that
// only grew (same device and inode) past `settledAt` keeps its facts — they
// are its first entries — and takes its mtime as its recency, which is
// exactly what a fresh scan would answer. One that grew while its identity is
// still incomplete (an image-only first prompt, only CLI-authored records so
// far) continues the scan from its last complete line rather than byte 0, so
// a streaming session pays for what it appended. Growth first rereads the
// entry's 4 KiB prefix, and the recorded directory where that lies past it; a
// file that no longer holds them was rewritten in place, and scans again from
// byte 0, like anything else.
const summaryCache = new Map<string, SummaryScan>();

async function readSummaryFacts(file: string): Promise<SummaryFacts | null> {
  const info = await fs.stat(file);
  const cached = cacheGet(summaryCache, file);
  if (cached && sameFile(cached, info)) {
    if (unchanged(cached, info)) return cached.facts;
    const grown = info.size > cached.size && await prefixHolds(file, cached, cached.recordedCwdBytes);
    if (grown && cached.settledAt !== undefined && info.size > cached.settledAt) {
      const facts = cached.facts && { ...cached.facts, updatedAt: Math.round(info.mtimeMs) };
      cacheSet(summaryCache, file, { ...cached, size: info.size, mtimeMs: info.mtimeMs, facts });
      return facts;
    }
    if (grown && cached.resume) return scanSummaryHead(file, info, { ...cached.resume, prefix: prefixFields(cached) });
  }
  return scanSummaryHead(file, info);
}

const identityComplete = (head: HeadFacts): boolean =>
  head.entries > 0 && Boolean(head.recordedCwd) && head.firstPrompt !== undefined;

/** Folds the mainline entries among the lines of `bytes`, which start at `offset` in the file, into `head`. */
function foldSummaryLines(head: HeadFacts, bytes: Buffer, offset: number): void {
  const text = bytes.toString("utf8");
  let next = 0;
  for (const line of text.split("\n")) {
    const lineStart = next;
    next += line.length + 1;
    // Admitted as every transcript reader admits a line; blank, unparseable
    // and unrecognized lines contribute nothing to a summary.
    const parsed = parseTranscriptLine(line);
    if (!parsed || !("entry" in parsed)) continue;
    const { entry } = parsed;
    if (entry.isSidechain) continue;
    if (head.entries === 0) head.createdAt = entry.timestamp;
    head.entries += 1;
    head.lastAt = entry.timestamp;
    if (!head.recordedCwd && entry.cwd) {
      head.recordedCwd = entry.cwd;
      const field = `"cwd":${JSON.stringify(entry.cwd)}`;
      const at = line.lastIndexOf(field);
      if (at >= 0) head.recordedCwdBytes = { at: offset + Buffer.byteLength(text.slice(0, lineStart + at)), bytes: Buffer.from(field) };
    }
    if (head.firstPrompt === undefined && entry.kind === "user") {
      const prompt = promptText(entry);
      if (prompt !== null) head.firstPrompt = prompt;
    }
  }
}

/**
 * Scans the head of `file` for its summary facts and caches the answer, from
 * byte 0 or continuing an earlier whole-file scan of the same file (`from`).
 * Either way the answer is the one a scan from byte 0 gives: the scan reads
 * in head-window chunks that start at multiples of the window, and checks
 * its stopping rules only at their ends, so a continued scan stops where a
 * fresh one would.
 */
async function scanSummaryHead(file: string, info: FileStamp, from?: { offset: number; head: HeadFacts; prefix: Prefix }): Promise<SummaryFacts | null> {
  // The head can be defeated by a single oversized first line — an image
  // prompt's base64 easily exceeds it — and a session must not vanish from
  // the chooser for that. Grow the window until at least one mainline entry
  // parses (or the whole file has been read). A bounded streaming scan:
  // sequential chunks, only the trailing partial line carried between them
  // (as bytes, so multibyte characters split across a boundary survive). It
  // stops as soon as the identity facts are in hand, and a file that yields
  // no mainline entry within the scan limit — sidechain-only, corrupt — is
  // skipped rather than read whole.
  const head: HeadFacts = from ? { ...from.head } : { entries: 0, createdAt: 0, lastAt: 0 };
  // Complete lines before `lineStart` are folded into `head`; the bytes from
  // there to `offset` are an unfinished line.
  let lineStart = from?.offset ?? 0;
  let offset = lineStart;
  let settledAt: number | undefined;
  let prefix: Prefix | undefined = from?.prefix;
  // The facts with the file's unterminated last line folded in, once the
  // scan reaches the end.
  let atEndFacts: HeadFacts | undefined;
  const handle = await fs.open(file, "r");
  countChatWork("claude-scan-opens", 1);
  try {
    let residualParts: Buffer[] = [];
    // Mid-chunk is only where a continued scan starts; a fresh scan did not
    // stop there, so neither does it.
    while (
      offset < info.size && (offset % SUMMARY_HEAD_BYTES !== 0 || (
        settledAt === undefined
        && lineStart < SUMMARY_PARSED_LIMIT_BYTES
        && offset - lineStart < SUMMARY_RECORD_LIMIT_BYTES
      ))
    ) {
      const chunkEnd = (Math.floor(offset / SUMMARY_HEAD_BYTES) + 1) * SUMMARY_HEAD_BYTES;
      const length = Math.min(chunkEnd, info.size) - offset;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      countChatWork("claude-scan-bytes", bytesRead);
      if (offset === 0) prefix = prefixOf(chunk);
      offset += bytesRead;
      const atEnd = offset >= info.size;
      // A record spanning many chunks accumulates without recopying: the
      // concat happens once, when a delimiter finally arrives.
      if (!atEnd && chunk.indexOf(0x0a) < 0) {
        residualParts.push(chunk);
        continue;
      }
      const combined = residualParts.length ? Buffer.concat([...residualParts, chunk]) : chunk;
      const complete = combined.subarray(0, combined.lastIndexOf(0x0a) + 1);
      const rest = combined.subarray(complete.length);
      foldSummaryLines(head, complete, lineStart);
      lineStart += complete.length;
      residualParts = rest.length ? [rest] : [];
      if (atEnd) {
        atEndFacts = { ...head };
        foldSummaryLines(atEndFacts, rest, lineStart);
      }
      // The first chunk parses in full so a small file keeps its
      // deterministic timestamps; beyond it, stop once the identity facts are
      // known. A file grown past this chunk's end stops here too.
      if (identityComplete(atEndFacts ?? head)) settledAt = Math.ceil(offset / SUMMARY_HEAD_BYTES) * SUMMARY_HEAD_BYTES;
    }
    // Stopped by a limit short of the end: the head facts are final however
    // the file grows, so growth past this point is served from cache.
    if (settledAt === undefined && offset < info.size) settledAt = offset;
  } finally {
    await handle.close();
  }
  const found = atEndFacts ?? head;
  const facts: SummaryFacts | null = found.entries === 0 ? null : {
    recordedCwd: found.recordedCwd,
    firstPrompt: found.firstPrompt ?? null,
    createdAt: found.createdAt,
    // Deterministic from entries when the head covered the whole file; a
    // file too large for that uses its mtime — recency is what the ordering
    // needs, and reading the tail would defeat the bound.
    updatedAt: atEndFacts ? atEndFacts.lastAt : Math.round(info.mtimeMs),
  };
  // A directory written in a form whose bytes were not located cannot be
  // checked again after growth, so growth rescans that file from byte 0.
  const checkable = !found.recordedCwd || found.recordedCwdBytes !== undefined;
  cacheSet(summaryCache, file, {
    ...stampOf(info), ...(prefix ?? EMPTY_PREFIX), facts,
    settledAt: checkable ? settledAt : undefined,
    resume: checkable && atEndFacts ? { offset: lineStart, head } : undefined,
    recordedCwdBytes: found.recordedCwdBytes,
  });
  return facts;
}

/**
 * The user-typed text of an entry, or null for tool results, non-text, and
 * records the CLI authored on the person's behalf (a skill preamble, a
 * background task's notification): those are neither a session's first
 * prompt nor its title.
 */
export function promptText(entry: TranscriptEntry): string | null {
  if (entry.isMeta === true) return null;
  const content = entry.message.content;
  if (typeof content === "string") {
    return readsAsTaskNotification(entry.origin, content) ? null : foldCommandMarkup(content);
  }
  if (!Array.isArray(content)) return null;
  const blocks = content.filter((block): block is { type: string; text?: unknown } =>
    Boolean(block) && typeof block === "object");
  if (blocks.some(block => block.type === "tool_result")) return null;
  const text = blocks
    .filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text as string)
    .join("\n");
  if (text.length === 0) return null;
  return readsAsTaskNotification(entry.origin, text) ? null : foldCommandMarkup(text);
}

/**
 * A slash-command prompt as the person typed it. Claude Code stores such a
 * prompt as markup — `<command-name>/x</command-name>` plus
 * `<command-args>y</command-args>` and a `<command-message>` label — rather
 * than the composer text; this folds it back to `/x y`.
 *
 * Only the generated envelope folds: the text, ignoring surrounding
 * whitespace, opens with a command-message or command-name tag, ends with
 * the command-args tag when there is one, and holds nothing but those tags.
 * The name and label may come in either order (the store emits both). A
 * prompt that merely quotes a tag inline is not a command and comes back
 * unchanged, as does anything else that fails the shape.
 *
 * The arguments are free-form and may themselves quote tag-shaped text, so
 * they are read as the outer envelope (first open tag to last close tag) and
 * the name and label are looked up outside it.
 */
export function foldCommandMarkup(text: string): string {
  const body = text.trim();
  if (!body.startsWith("<command-message>") && !body.startsWith("<command-name>")) return text;
  const args = outerSpan(body, "command-args");
  if (args && args.end !== body.length) return text;
  let outside = args ? cut(body, args) : body;
  const name = innerSpan(outside, "command-name");
  const command = name?.value.trim() ?? "";
  if (!name || !command) return text;
  outside = cut(outside, name);
  const message = innerSpan(outside, "command-message");
  if (message) outside = cut(outside, message);
  // Anything left over means the tags were quoted, not generated.
  if (outside.trim()) return text;
  const argText = args?.value.trim() ?? "";
  return argText ? `${command} ${argText}` : command;
}

/**
 * What Claude Code tells the model when a background task settles. The
 * SDK stream carries this as a `task_notification` system message, but the
 * transcript stores only the prompt it became: a user record whose text is
 * a `<task-notification>` envelope (or, when it arrived mid-turn, the same
 * envelope as a `queued_command` attachment's prompt) of `<task-id>`, `<tool-use-id>`,
 * `<status>`, `<summary>` (and, for a monitor, an `<event>` body plus free
 * text). Nothing else about the task survives in the store, so a reopened
 * conversation reads the task's outcome from here.
 */
export type StoredTaskNotification = {
  taskId: string;
  toolUseId?: string;
  status?: string;
  summary?: string;
};

/**
 * The notification's fields, or null when the text is not one. Only the
 * generated envelope parses: the text, ignoring surrounding whitespace, is
 * exactly one `<task-notification>…</task-notification>` naming a task id.
 * A prompt that merely quotes the tag inline is the person's own words and
 * comes back null.
 */
export function parseTaskNotification(text: string): StoredTaskNotification | null {
  const body = text.trim();
  const envelope = outerSpan(body, "task-notification");
  if (!envelope || envelope.start !== 0 || envelope.end !== body.length) return null;
  const inner = envelope.value;
  const taskId = innerSpan(inner, "task-id")?.value.trim();
  if (!taskId) return null;
  const toolUseId = innerSpan(inner, "tool-use-id")?.value.trim();
  const status = innerSpan(inner, "status")?.value.trim();
  const summary = innerSpan(inner, "summary")?.value.trim();
  return {
    taskId,
    ...(toolUseId ? { toolUseId } : {}),
    ...(status ? { status } : {}),
    ...(summary ? { summary } : {}),
  };
}

type TagSpan = { start: number; end: number; value: string };

/** The first `<tag>` through the first `</tag>` after it. */
function innerSpan(text: string, tag: string): TagSpan | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  if (start < 0) return null;
  const closeAt = text.indexOf(close, start + open.length);
  if (closeAt < 0) return null;
  return { start, end: closeAt + close.length, value: text.slice(start + open.length, closeAt) };
}

/** The first `<tag>` through the LAST `</tag>`: the outer envelope. */
function outerSpan(text: string, tag: string): TagSpan | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  if (start < 0) return null;
  const closeAt = text.lastIndexOf(close);
  if (closeAt < start + open.length) return null;
  return { start, end: closeAt + close.length, value: text.slice(start + open.length, closeAt) };
}

function cut(text: string, span: TagSpan): string {
  return text.slice(0, span.start) + text.slice(span.end);
}

/** Stable per-file identity for a session id, mirroring the store layout. */
export function sessionTranscriptPath(workspacePath: string, sessionId: string, configDir: string = claudeConfigDir()): string {
  // Session ids come from the SDK (uuids); reject anything path-shaped so a
  // hostile id can never escape the project directory.
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) throw new Error("invalid session id");
  return path.join(claudeProjectDir(workspacePath, configDir), `${sessionId}.jsonl`);
}

/** Deterministic short digest used by tests to name fixture sessions. */
export function fixtureSessionId(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}
