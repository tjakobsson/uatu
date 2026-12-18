import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { CRON_EXPIRY_MS, transcriptCrons, claudeProjectDir, foldCommandMarkup, listTranscriptSessions, parseTaskNotification, promptText, readSessionTranscript, readTranscriptTitles, reversibleTurnText, sessionTranscriptPath } from "./transcript";
import { normalizeTranscriptEntries } from "./normalization";
import { compactWorkerEvidence } from "../worker-dismissal-evidence";
import spikeWakeups from "../../../tests/fixtures/claude-sdk/spike-wakeups.json";
import spikeRevival from "../../../tests/fixtures/claude-sdk/spike-cron-revival.json";
import { nextCronFire } from "./cron";
import { queuedCommandRecord, taskNotificationEnvelope } from "../../../tests/fixtures/claude-queued-notification";

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function userLine(uuid: string, text: string, timestamp: string, extra: Record<string, unknown> = {}): string {
  return line({ type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, message: { role: "user", content: text }, ...extra });
}

function assistantLine(uuid: string, text: string, timestamp: string, extra: Record<string, unknown> = {}): string {
  return line({ type: "assistant", uuid, parentUuid: null, isSidechain: false, timestamp, message: { role: "assistant", content: [{ type: "text", text }] }, ...extra });
}

function fixture(): { workspace: string; configDir: string; projectDir: string } {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-transcript-")));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const configDir = path.join(root, "claude-config");
  const projectDir = claudeProjectDir(workspace, configDir);
  mkdirSync(projectDir, { recursive: true });
  return { workspace, configDir, projectDir };
}

describe("project directory encoding", () => {
  test("replaces every non-alphanumeric with a dash, like the real store", () => {
    const encoded = path.basename(claudeProjectDir("/Users/x/src/github.com/acme/repo_1", "/cfg"));
    expect(encoded).toBe("-Users-x-src-github-com-acme-repo-1");
  });

  test("caps very long paths with a stable disambiguating suffix", () => {
    const long = `/tmp/${"a".repeat(300)}`;
    const encoded = path.basename(claudeProjectDir(long, "/cfg"));
    expect(encoded.length).toBeLessThanOrEqual(210);
    expect(encoded).toMatch(/^-tmp-a+-[a-z0-9]+$/);
    // Deterministic: the same path encodes identically across calls.
    expect(path.basename(claudeProjectDir(long, "/cfg"))).toBe(encoded);
  });

  test("session transcript paths refuse path-shaped session ids", () => {
    expect(() => sessionTranscriptPath("/workspace", "../escape", "/cfg")).toThrow("invalid session id");
    expect(() => sessionTranscriptPath("/workspace", "a/b", "/cfg")).toThrow("invalid session id");
  });
});

describe("reading one transcript", () => {
  test("tool result record timestamps survive disk reading and normalization", async () => {
    const { projectDir } = fixture();
    const file = path.join(projectDir, "tool-times.jsonl");
    writeFileSync(file, [
      assistantLine("call", "", "2026-09-15T10:00:00.000Z", { message: { role: "assistant", content: [
        { type: "tool_use", id: "bash", name: "Bash", input: { command: "pwd" } },
        { type: "tool_use", id: "read", name: "Read", input: { file_path: "missing" } },
      ] } }),
      userLine("read-result", "", "2026-09-15T10:00:02.000Z", { message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "read", is_error: true, content: "missing" },
      ] } }),
      userLine("bash-result", "", "2026-09-15T10:00:04.000Z", { message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "bash", content: "/workspace" },
      ] } }),
    ].join(""));
    const { entries, skipped } = await readSessionTranscript(file);
    expect(skipped).toEqual({});
    expect(normalizeTranscriptEntries(entries).items).toMatchObject([
      { id: "tool:bash", status: "completed", createdAt: Date.parse("2026-09-15T10:00:00Z"), completedAt: Date.parse("2026-09-15T10:00:04Z") },
      { id: "tool:read", status: "failed", completedAt: Date.parse("2026-09-15T10:00:02Z") },
    ]);
  });

  test("keeps user and assistant entries, skips and counts everything else", async () => {
    const { projectDir } = fixture();
    const file = path.join(projectDir, "session-1.jsonl");
    writeFileSync(file, [
      line({ type: "queue-operation", operation: "enqueue", timestamp: "2026-08-22T15:53:56.063Z" }),
      userLine("u1", "hello", "2026-08-22T15:54:00.000Z"),
      "this line is not JSON at all {{{\n",
      line({ type: "system", subtype: "hook", timestamp: "2026-08-22T15:54:01.000Z" }),
      assistantLine("a1", "hi there", "2026-08-22T15:54:02.000Z"),
      // A recognizable type whose payload is missing what the shape requires.
      line({ type: "assistant", uuid: "broken", timestamp: "2026-08-22T15:54:03.000Z" }),
    ].join(""));

    const { entries, skipped } = await readSessionTranscript(file);
    expect(entries.map(entry => entry.uuid)).toEqual(["u1", "a1"]);
    expect(entries[0]).toEqual(expect.objectContaining({ kind: "user", parentToolUseId: null, isSidechain: false }));
    expect(entries[0]!.timestamp).toBe(Date.parse("2026-08-22T15:54:00.000Z"));
    expect(skipped).toEqual({ "queue-operation": 1, "": 1, system: 1, assistant: 1 });
  });

  test("marks sidechain entries and their launching tool use", async () => {
    const { projectDir } = fixture();
    const file = path.join(projectDir, "session-2.jsonl");
    writeFileSync(file, [
      userLine("u1", "spawn a subagent", "2026-08-22T15:54:00.000Z"),
      userLine("side-1", "child prompt", "2026-08-22T15:54:01.000Z", { isSidechain: true, parent_tool_use_id: "toolu_123" }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries[1]).toEqual(expect.objectContaining({ isSidechain: true, parentToolUseId: "toolu_123" }));
  });

  test("prompt text reads strings and text blocks but never tool results", () => {
    const stringEntry = { kind: "user", uuid: "u", parentUuid: null, timestamp: 1, isSidechain: false, parentToolUseId: null, message: { role: "user", content: "typed text" } } as const;
    const blockEntry = { ...stringEntry, message: { role: "user", content: [{ type: "text", text: "block text" }] } };
    const toolResultEntry = { ...stringEntry, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "output" }] } };
    expect(promptText(stringEntry)).toBe("typed text");
    expect(promptText(blockEntry)).toBe("block text");
    expect(promptText(toolResultEntry)).toBeNull();
  });

  test("entries carry who authored a user record, as the store names it", async () => {
    const { projectDir } = fixture();
    const file = path.join(projectDir, "authored.jsonl");
    writeFileSync(file, [
      userLine("u1", "typed", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, isMeta: false }),
      userLine("u2", "Base directory for this skill: /x", "2026-09-09T04:47:01.000Z", { isMeta: true }),
      userLine("u3", "<task-notification>\n<task-id>b1</task-id>\n</task-notification>", "2026-09-09T04:47:02.000Z", { origin: { kind: "task-notification" }, promptSource: "sdk" }),
      // Older records name no author; a malformed origin names none either.
      userLine("u4", "older", "2026-09-09T04:47:03.000Z"),
      userLine("u5", "odd", "2026-09-09T04:47:04.000Z", { origin: "human", isMeta: "yes" }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => [entry.origin, entry.isMeta])).toEqual([
      ["human", undefined], [undefined, true], ["task-notification", undefined], [undefined, undefined], [undefined, undefined],
    ]);
    // Neither harness-authored record is a prompt: not a first prompt, not a title.
    expect(promptText(entries[0]!)).toBe("typed");
    expect(promptText(entries[1]!)).toBeNull();
    expect(promptText(entries[2]!)).toBeNull();
    expect(promptText(entries[3]!)).toBe("older");
  });

  test("a session whose first records are harness-authored is titled by the person's prompt", async () => {
    const { workspace, configDir, projectDir } = fixture();
    writeFileSync(path.join(projectDir, "skill-first.jsonl"), [
      userLine("u1", "Base directory for this skill: /x", "2026-09-09T04:47:00.000Z", { isMeta: true, cwd: workspace }),
      userLine("u2", "<task-notification>\n<task-id>b1</task-id>\n<summary>done</summary>\n</task-notification>", "2026-09-09T04:47:01.000Z", { origin: { kind: "task-notification" }, cwd: workspace }),
      userLine("u3", "what happened?", "2026-09-09T04:47:02.000Z", { origin: { kind: "human" }, cwd: workspace }),
    ].join(""));
    const { sessions } = await listTranscriptSessions(workspace, configDir);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.firstPrompt).toBe("what happened?");
  });

  test("a task notification delivered mid-turn as a queued_command attachment settles the same task row as the user record", async () => {
    const { workspace, configDir, projectDir } = fixture();
    const notification = "<task-notification>\n<task-id>bp1</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n<status>completed</status>\n<summary>Background command \"CI\" completed (exit code 0)</summary>\n</task-notification>";
    const launch = line({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-09-09T04:47:01.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_bg", name: "Bash", input: { command: "gh run watch", description: "CI", run_in_background: true } }] } });
    const attachment = (type: string, prompt: string) => queuedCommandRecord({ parentUuid: "a1", prompt, commandMode: "task-notification" }).replace('"type":"queued_command"', `"type":"${type}"`);
    const read = async (name: string, ...rest: string[]) => {
      const file = path.join(projectDir, `${name}.jsonl`);
      writeFileSync(file, [userLine("u1", "go", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, cwd: workspace }), launch, ...rest].join(""));
      return normalizeTranscriptEntries((await readSessionTranscript(file)).entries).items.filter(item => item.type === "background_task");
    };
    const viaUser = await read("user", userLine("n1", notification, "2026-09-09T04:47:02.000Z", { parentUuid: "a1", origin: { kind: "task-notification" } }));
    const viaAttachment = await read("attached", attachment("queued_command", notification));
    expect(viaUser).toEqual([expect.objectContaining({ id: "task:bp1", taskId: "bp1", toolUseId: "toolu_bg", status: "completed" })]);
    expect(viaAttachment).toEqual(viaUser);
    // The Hub's dismissal check reads this evidence: the finished worker the
    // live stream shows must be in it, or a batch containing it is refused.
    const evidence = compactWorkerEvidence(viaAttachment);
    expect(evidence.filter(entry => entry.dismissible).map(entry => entry.executionId).sort())
      .toEqual(["worker-dismissal:task:bp1", "worker-dismissal:tool:toolu_bg"]);
    // Other attachments and queued commands that are not notifications render nothing.
    expect(await read("other", attachment("queued_command", "hello"), attachment("todo_reminder", notification))).toEqual([]);
  });

  test("a queued_command the person typed is not a task notification, even when it pastes an envelope", async () => {
    const { workspace, projectDir } = fixture();
    const envelope = "<task-notification>\n<task-id>bp1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>";
    const file = path.join(projectDir, "typed.jsonl");
    writeFileSync(file, [
      userLine("u1", "go", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, cwd: workspace }),
      queuedCommandRecord({ prompt: envelope, commandMode: "prompt" }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => entry.uuid)).toEqual(["u1"]);
    expect(normalizeTranscriptEntries(entries).items.filter(item => item.type === "background_task")).toEqual([]);
  });

  test("a stored user-form notice still counts as a reversible turn; a converted queued one does not", async () => {
    const envelope = taskNotificationEnvelope({ taskId: "b1" });
    expect(reversibleTurnText({ kind: "user", message: { content: "go" } })).toBe("go");
    // Saved rewind boundaries are turn indexes, so the old counting holds.
    expect(reversibleTurnText({ kind: "user", message: { content: envelope } })).toBe(envelope);
    expect(reversibleTurnText({ kind: "user", fromQueuedCommand: true, message: { content: envelope } })).toBeNull();
    const { workspace, projectDir } = fixture();
    const file = path.join(projectDir, "turns.jsonl");
    writeFileSync(file, [
      userLine("u1", "go", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, cwd: workspace }),
      queuedCommandRecord({ prompt: envelope, commandMode: "task-notification" }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => reversibleTurnText(entry))).toEqual(["go", null]);
  });

  test("a stored user record carrying fromQueuedCommand still counts as a reversible turn", async () => {
    const { workspace, projectDir } = fixture();
    const file = path.join(projectDir, "forged.jsonl");
    writeFileSync(file, userLine("u1", "go", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, cwd: workspace, fromQueuedCommand: true }));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => reversibleTurnText(entry))).toEqual(["go"]);
  });

  test("a queued_command with an explicit non-notification origin is not converted, and a block-array prompt is", async () => {
    const { workspace, projectDir } = fixture();
    const envelope = taskNotificationEnvelope();
    const file = path.join(projectDir, "forms.jsonl");
    writeFileSync(file, [
      userLine("u1", "go", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, cwd: workspace }),
      // The real shape: authorship sits on the attachment.
      queuedCommandRecord({ uuid: "h1", prompt: envelope, origin: { kind: "human" } }),
      // An outer origin is honoured too.
      queuedCommandRecord({ uuid: "h2", prompt: envelope, outer: { origin: { kind: "human" } } }),
      queuedCommandRecord({ uuid: "t1", prompt: envelope, commandMode: "task-notification", origin: { kind: "task-notification" } }),
      queuedCommandRecord({ uuid: "b1", prompt: [{ type: "text", text: envelope.slice(0, 20) }, { type: "image" }, { type: "text", text: envelope.slice(20) }] }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => entry.uuid)).toEqual(["u1", "t1", "b1"]);
    expect(normalizeTranscriptEntries(entries).items.filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ taskId: "bp1", status: "completed" })]);
  });

  test("a statusless queued notice is not converted; every terminal status is", async () => {
    const { workspace, projectDir } = fixture();
    const file = path.join(projectDir, "statuses.jsonl");
    writeFileSync(file, [
      userLine("u1", "go", "2026-09-09T04:47:00.000Z", { origin: { kind: "human" }, cwd: workspace }),
      queuedCommandRecord({ uuid: "none", prompt: taskNotificationEnvelope({ status: null }), commandMode: "task-notification" }),
      ...["completed", "failed", "killed", "stopped"].map(status => queuedCommandRecord({ uuid: status, prompt: taskNotificationEnvelope({ taskId: status, status }), commandMode: "task-notification" })),
      queuedCommandRecord({ uuid: "weird", prompt: taskNotificationEnvelope({ status: "running" }), commandMode: "task-notification" }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => entry.uuid)).toEqual(["u1", "completed", "failed", "killed", "stopped"]);
  });

  test("a legacy notification is not a session's first prompt, but a person's envelope is", async () => {
    const { workspace, configDir, projectDir } = fixture();
    const envelope = taskNotificationEnvelope({ taskId: "b1" });
    // Written before `origin` existed: only the shape says what it is, and
    // the title must read it the same way the replayed timeline does.
    writeFileSync(path.join(projectDir, "legacy.jsonl"), [
      userLine("u1", envelope, "2026-09-09T04:47:00.000Z", { cwd: workspace }),
      userLine("u2", "what happened?", "2026-09-09T04:47:01.000Z", { cwd: workspace }),
    ].join(""));
    // The store says a person wrote this one, so it is their prompt even
    // though it is shaped like an envelope.
    writeFileSync(path.join(projectDir, "pasted.jsonl"),
      userLine("u1", envelope, "2026-09-09T04:48:00.000Z", { origin: { kind: "human" }, cwd: workspace }));
    const { sessions } = await listTranscriptSessions(workspace, configDir);
    const byId = new Map(sessions.map(session => [session.id, session.firstPrompt]));
    expect(byId.get("legacy")).toBe("what happened?");
    expect(byId.get("pasted")).toBe(envelope);
  });

  test("a stored task notification parses to its fields; quoted markup does not", () => {
    expect(parseTaskNotification("<task-notification>\n<task-id>bp1gl2rjw</task-id>\n<tool-use-id>toolu_01</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>Background command \"Wait for CI\" completed (exit code 0)</summary>\n</task-notification>\n"))
      .toEqual({ taskId: "bp1gl2rjw", toolUseId: "toolu_01", status: "completed", summary: "Background command \"Wait for CI\" completed (exit code 0)" });
    // A monitor's event: no status or tool, free text after the tags.
    expect(parseTaskNotification("<task-notification>\n<task-id>bvadsqbov</task-id>\n<summary>Monitor event: \"codex review\"</summary>\n<event>SUMMARY &lt;!-- x --&gt;</event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>"))
      .toEqual({ taskId: "bvadsqbov", summary: "Monitor event: \"codex review\"" });
    // Only the generated envelope: a task id is required, and the text
    // must be the envelope and nothing else.
    expect(parseTaskNotification("<task-notification>\n<summary>no id</summary>\n</task-notification>")).toBeNull();
    expect(parseTaskNotification("look at this <task-notification><task-id>b1</task-id></task-notification> I saw")).toBeNull();
    expect(parseTaskNotification("<task-notification><task-id>b1</task-id></task-notification> and then some")).toBeNull();
    expect(parseTaskNotification("plain prompt")).toBeNull();
  });

  test("prompt text folds slash-command markup to what was typed", () => {
    const markup = "<command-message>openspec-explore</command-message>\n<command-name>/openspec-explore</command-name>\n<command-args>why is the build slow?</command-args>";
    const stringEntry = { kind: "user", uuid: "u", parentUuid: null, timestamp: 1, isSidechain: false, parentToolUseId: null, message: { role: "user", content: markup } } as const;
    const blockEntry = { ...stringEntry, message: { role: "user", content: [{ type: "text", text: markup }] } };
    expect(promptText(stringEntry)).toBe("/openspec-explore why is the build slow?");
    expect(promptText(blockEntry)).toBe("/openspec-explore why is the build slow?");
  });
});

describe("fired wakeups in a stored transcript (claude-scheduled-wakeups D8)", () => {
  // The spike's own records: a ScheduleWakeup one-shot on the SDK-bundled
  // CLI (no turnOrigin) and on 2.1.281 (turnOrigin "scheduled"), and a
  // recurring CronCreate on 2.1.281.
  for (const run of spikeWakeups.runs) {
    test(`${run.tool} on CLI ${run.cli}: the fired prompt replays as a wakeup turn, the typed one as the user's`, async () => {
      const { projectDir } = fixture();
      const file = path.join(projectDir, `${run.tool}-${run.cli.split(" ")[0]}.jsonl`);
      writeFileSync(file, run.transcript.map(record => line(record)).join(""));
      const { entries } = await readSessionTranscript(file);
      const { items } = normalizeTranscriptEntries(entries);
      const prompts = items.filter(item => item.type === "user_message");
      const fired = (run.order.find(event => event.event === "hook:Stop" && Array.isArray(event.session_crons) && event.session_crons.length > 0) as { session_crons: Array<{ prompt: string }> }).session_crons[0]!.prompt;
      expect(prompts).toEqual([
        expect.objectContaining({ text: expect.stringContaining(`Use the ${run.tool} tool`) }),
        expect.objectContaining({ text: fired, origin: "wakeup" }),
      ]);
      expect(prompts[0]).not.toHaveProperty("origin");
      // No pending row replays: the session that held the schedule is gone.
      expect(items.some(item => item.type === "scheduled_wakeup")).toBe(false);
      // The agent's reply to the wakeup follows its header.
      const header = items.findIndex(item => item.type === "user_message" && item.origin === "wakeup");
      expect(items.slice(header + 1).some(item => item.type === "assistant_message" && /pong|ping/.test(item.markdown))).toBe(true);
    });
  }

  test("only a scheduled turn origin, or an injected record matching a scheduling call, is a wakeup", async () => {
    const { projectDir } = fixture();
    const file = path.join(projectDir, "wakeup-inference.jsonl");
    const schedule = line({ type: "assistant", uuid: "a1", parentUuid: null, isSidechain: false, timestamp: "2026-09-24T18:01:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "ScheduleWakeup", input: { delaySeconds: 60, prompt: "check the build" } }] } });
    writeFileSync(file, [
      schedule,
      // A skill preamble: injected, but no scheduling call asked for it.
      userLine("u1", "Base directory for this skill: /x", "2026-09-24T18:01:01.000Z", { isMeta: true }),
      // The person typing the scheduled text themselves is still the person.
      userLine("u2", "check the build", "2026-09-24T18:01:02.000Z"),
      // A record whose turn origin names something else is not a wakeup.
      userLine("u3", "check the build", "2026-09-24T18:01:03.000Z", { isMeta: true, turnOrigin: "sdk" }),
      // The fired prompt, as an older CLI stores it.
      userLine("u4", "check the build", "2026-09-24T18:03:00.000Z", { isMeta: true }),
      // A newer CLI's scheduled turn is one whatever its text.
      userLine("u5", "<<autonomous-loop-dynamic>>", "2026-09-24T18:05:00.000Z", { isMeta: true, turnOrigin: "scheduled" }),
    ].join(""));
    const { entries } = await readSessionTranscript(file);
    expect(entries.map(entry => entry.turnOrigin)).toEqual([undefined, undefined, undefined, "sdk", undefined, "scheduled"]);
    const { items } = normalizeTranscriptEntries(entries);
    expect(items.filter(item => item.type === "user_message").map(item => [item.id, item.type === "user_message" ? item.origin ?? "user" : ""])).toEqual([
      ["message:u2", "user"], ["message:u4", "wakeup"], ["message:u5", "wakeup"],
    ]);
    // Neither is a title or a first prompt.
    expect(promptText(entries[4]!)).toBeNull();
    expect(promptText(entries[5]!)).toBeNull();
  });
});

describe("paused crons derived from a transcript (claude-scheduled-wakeups D11)", () => {
  async function entriesOf(name: keyof typeof spikeRevival.sessions) {
    const { projectDir } = fixture();
    const file = path.join(projectDir, `${name}.jsonl`);
    writeFileSync(file, spikeRevival.sessions[name].map(record => line(record)).join(""));
    return (await readSessionTranscript(file)).entries;
  }
  const createdAt = (entries: Awaited<ReturnType<typeof entriesOf>>) => entries.find(entry => entry.toolUseResult?.id)!.timestamp;

  test("a cron CronDelete removed does not come back; the survivor does", async () => {
    const entries = await entriesOf("delete");
    const { alive, created } = transcriptCrons(entries, createdAt(entries) + 60_000);
    expect(created.size).toBe(2);
    expect(alive).toEqual([expect.objectContaining({ prompt: "KEEP reply with exactly the word keep", cron: "* * * * *", recurring: true })]);
  });

  test("a recurring cron lives until the CLI's 7-day expiry, blocked fires or not", async () => {
    const entries = await entriesOf("block");
    const at = createdAt(entries);
    expect(transcriptCrons(entries, at + 3_600_000).alive).toEqual([expect.objectContaining({ prompt: "BLOCK-ME reply with exactly the word ping", recurring: true })]);
    expect(transcriptCrons(entries, at + CRON_EXPIRY_MS).alive).toEqual([]);
    // The blocked-fire notices the CLI wrote are not replayed as anything.
    const { items } = normalizeTranscriptEntries(entries);
    expect(items.some(item => item.type === "notice" || (item.type === "user_message" && item.text.includes("blocked by hook")))).toBe(false);
  });

  test("a one-shot that fired is gone; before it fired it was pending", async () => {
    const entries = await entriesOf("oneshot");
    const firedAt = entries.find(entry => entry.turnOrigin === "scheduled")!.timestamp;
    expect(transcriptCrons(entries, firedAt + 1_000).alive).toEqual([]);
    // Read as of creation (the fired record is later in the file but not yet written then).
    const beforeFire = entries.filter(entry => entry.timestamp < firedAt);
    expect(transcriptCrons(beforeFire, createdAt(entries) + 1_000).alive).toEqual([expect.objectContaining({ prompt: "ONCE reply with exactly the word once", recurring: false })]);
  });

  test("one fire spends one one-shot: a later same-prompt one-shot stays alive", async () => {
    const records = spikeRevival.sessions.oneshot as Array<Record<string, unknown>>;
    const call = records.findIndex(record => JSON.stringify(record).includes('"name":"CronCreate"'));
    const created = records.findIndex(record => (record.toolUseResult as { id?: unknown } | undefined)?.id === "60ebe6d1");
    // A second one-shot with the very same prompt, due a minute after the
    // first in any zone: the fire spends the first, and the second's time
    // is still ahead when the transcript is read.
    const twin = (record: Record<string, unknown>) => JSON.parse(JSON.stringify(record)
      .replaceAll("toolu_01S3i1Bg9KFJvAGNaeQ1BRih", "toolu_twin")
      .replaceAll("60ebe6d1", "7a1b2c3d")
      .replaceAll("34 21 24 9 *", "35 21 24 9 *")) as Record<string, unknown>;
    const withTwin = [...records.slice(0, created + 1), twin(records[call]!), twin(records[created]!), ...records.slice(created + 1)];
    const { projectDir } = fixture();
    const file = path.join(projectDir, "twin.jsonl");
    writeFileSync(file, withTwin.map(record => line(record)).join(""));
    const { entries } = await readSessionTranscript(file);
    const firedAt = entries.find(entry => entry.turnOrigin === "scheduled")!.timestamp;
    const { alive, created: ids } = transcriptCrons(entries, firedAt + 1_000);
    expect([...ids]).toEqual(["60ebe6d1", "7a1b2c3d"]);
    expect(alive).toEqual([expect.objectContaining({ id: "7a1b2c3d", prompt: "ONCE reply with exactly the word once", recurring: false })]);
  });

  test("a one-shot whose time passed with no process is gone (the CLI drops it)", async () => {
    const entries = await entriesOf("missed");
    const at = createdAt(entries);
    // The cron is in the recording host's local time and so is its reading;
    // the fire time is taken from the evaluator rather than assumed.
    const fireAt = nextCronFire("54 2 25 9 *", at)!;
    expect(transcriptCrons(entries, fireAt - 1_000).alive).toEqual([expect.objectContaining({ prompt: "MISSED reply with exactly the word late", recurring: false })]);
    expect(transcriptCrons(entries, fireAt + 60_000).alive).toEqual([]);
  });
});

describe("folding slash-command markup", () => {
  test("joins the command name and its arguments", () => {
    expect(foldCommandMarkup("<command-message>openspec-explore</command-message>\n<command-name>/openspec-explore</command-name>\n<command-args>the user's actual text</command-args>"))
      .toBe("/openspec-explore the user's actual text");
  });

  test("tolerates the store's own tag order, indentation and empty arguments", () => {
    // Verbatim from a Claude Code transcript.
    expect(foldCommandMarkup("<command-name>/context</command-name>\n            <command-message>context</command-message>\n            <command-args></command-args>"))
      .toBe("/context");
    expect(foldCommandMarkup("<command-name>/clear</command-name>")).toBe("/clear");
  });

  test("keeps multi-line arguments and tolerates whitespace around the envelope", () => {
    expect(foldCommandMarkup("<command-name>/plan</command-name>\n<command-args>first line\nsecond line</command-args>"))
      .toBe("/plan first line\nsecond line");
    expect(foldCommandMarkup("  \n  <command-message>plan</command-message>\n  <command-name>/plan</command-name>\n  <command-args>y</command-args>\n"))
      .toBe("/plan y");
  });

  test("keeps tag-shaped text quoted inside the arguments", () => {
    // The person typed a command whose argument quotes the markup itself;
    // the store wraps that verbatim, so the outer envelope is the argument.
    const typed = "/review explain <command-args>foo</command-args>";
    expect(foldCommandMarkup("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>explain <command-args>foo</command-args></command-args>"))
      .toBe(typed);
    expect(foldCommandMarkup("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>explain <command-name>/foo</command-name> and <command-message>bar</command-message></command-args>"))
      .toBe("/review explain <command-name>/foo</command-name> and <command-message>bar</command-message>");
    expect(foldCommandMarkup("<command-name>/x</command-name>\n<command-args>a <command-args>b</command-args>\nc</command-args>"))
      .toBe("/x a <command-args>b</command-args>\nc");
  });

  test("leaves a prompt that quotes the tags inline unchanged", () => {
    // Only the generated envelope folds; a person talking about the markup
    // is not issuing a command.
    const quoted = "Can you explain <command-name>/init</command-name>?";
    expect(foldCommandMarkup(quoted)).toBe(quoted);
    const listed = "=====REAL TRANSCRIPTS\n60ee4ffc: <command-name>/clear</command-name>\n60ee4ffc: <command-message>clear</command-message>";
    expect(foldCommandMarkup(listed)).toBe(listed);
    const leadingTag = "<command-name>/init</command-name> is what the store writes, right?";
    expect(foldCommandMarkup(leadingTag)).toBe(leadingTag);
    // The store ends the envelope at its closing tag; text after it means
    // the tags were quoted.
    const trailing = "<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>y</command-args>\nand then some";
    expect(foldCommandMarkup(trailing)).toBe(trailing);
    const trailingNoArgs = "<command-name>/x</command-name>\nand then some";
    expect(foldCommandMarkup(trailingNoArgs)).toBe(trailingNoArgs);
  });

  test("leaves text without a command-name tag unchanged", () => {
    expect(foldCommandMarkup("plain question")).toBe("plain question");
    expect(foldCommandMarkup("<command-message>orphan</command-message> only")).toBe("<command-message>orphan</command-message> only");
    expect(foldCommandMarkup("")).toBe("");
  });
});

describe("enumerating a workspace's sessions", () => {
  test("lists sessions newest first with first prompts and timestamps", async () => {
    const { workspace, configDir, projectDir } = fixture();
    writeFileSync(path.join(projectDir, "older.jsonl"), [
      userLine("u1", "first question", "2026-08-22T10:00:00.000Z", { cwd: workspace }),
      assistantLine("a1", "answer", "2026-08-22T10:00:05.000Z"),
    ].join(""));
    writeFileSync(path.join(projectDir, "newer.jsonl"), [
      userLine("u2", "second question", "2026-08-22T12:00:00.000Z", { cwd: workspace }),
    ].join(""));

    const { sessions, skippedFiles } = await listTranscriptSessions(workspace, configDir);
    expect(skippedFiles).toBe(0);
    expect(sessions.map(session => session.id)).toEqual(["newer", "older"]);
    expect(sessions[1]).toEqual({
      id: "older",
      firstPrompt: "first question",
      createdAt: Date.parse("2026-08-22T10:00:00.000Z"),
      updatedAt: Date.parse("2026-08-22T10:00:05.000Z"),
    });
  });

  test("a session opened with a slash command summarizes as the typed command", async () => {
    const { workspace, configDir, projectDir } = fixture();
    writeFileSync(path.join(projectDir, "slash.jsonl"),
      userLine("u1", "<command-message>openspec-explore</command-message>\n<command-name>/openspec-explore</command-name>\n<command-args>why is the build slow?</command-args>", "2026-08-22T10:00:00.000Z", { cwd: workspace }));

    const { sessions } = await listTranscriptSessions(workspace, configDir);
    expect(sessions[0]!.firstPrompt).toBe("/openspec-explore why is the build slow?");
  });

  test("a session recorded under a foreign directory is not offered", async () => {
    const { workspace, configDir, projectDir } = fixture();
    writeFileSync(path.join(projectDir, "foreign.jsonl"),
      userLine("u1", "from elsewhere", "2026-08-22T10:00:00.000Z", { cwd: "/somewhere/else" }));
    writeFileSync(path.join(projectDir, "local.jsonl"),
      userLine("u2", "from here", "2026-08-22T11:00:00.000Z", { cwd: workspace }));

    const { sessions, skippedFiles } = await listTranscriptSessions(workspace, configDir);
    expect(sessions.map(session => session.id)).toEqual(["local"]);
    expect(skippedFiles).toBe(1);
  });

  test("an oversized first line (an image prompt) does not hide the session", async () => {
    const { workspace, configDir, projectDir } = fixture();
    // The first line alone exceeds the summary head window, the way a
    // base64 image block does.
    const hugeImage = JSON.stringify({
      type: "user", uuid: "u1", parentUuid: null, isSidechain: false,
      timestamp: "2026-08-22T10:00:00.000Z", cwd: workspace,
      message: { role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(600 * 1024) } },
        { type: "text", text: "what is in this picture?" },
      ] },
    });
    writeFileSync(path.join(projectDir, "pictured.jsonl"), `${hugeImage}\n${userLine("u2", "follow-up", "2026-08-22T10:05:00.000Z", { cwd: workspace })}`);

    const { sessions, skippedFiles } = await listTranscriptSessions(workspace, configDir);
    expect(skippedFiles).toBe(0);
    expect(sessions.map(session => session.id)).toEqual(["pictured"]);
    expect(sessions[0]!.firstPrompt).toBe("what is in this picture?");
  });

  test("a corrupt file degrades to a skip, never a failed enumeration", async () => {
    const { workspace, configDir, projectDir } = fixture();
    writeFileSync(path.join(projectDir, "corrupt.jsonl"), "not json\nstill not json\n");
    writeFileSync(path.join(projectDir, "good.jsonl"),
      userLine("u1", "works", "2026-08-22T11:00:00.000Z", { cwd: workspace }));

    const { sessions, skippedFiles } = await listTranscriptSessions(workspace, configDir);
    expect(sessions.map(session => session.id)).toEqual(["good"]);
    expect(skippedFiles).toBe(1);
  });

  test("a missing project directory is an empty list, not an error", async () => {
    const { workspace, configDir } = fixture();
    const { sessions, skippedFiles } = await listTranscriptSessions(path.join(workspace, "never-used"), configDir);
    expect(sessions).toEqual([]);
    expect(skippedFiles).toBe(0);
  });

  test("sidechain-only files are skipped; sidechains do not shape summaries", async () => {
    const { workspace, configDir, projectDir } = fixture();
    writeFileSync(path.join(projectDir, "children-only.jsonl"),
      userLine("side", "child work", "2026-08-22T10:00:00.000Z", { isSidechain: true }));
    writeFileSync(path.join(projectDir, "mixed.jsonl"), [
      userLine("u1", "parent prompt", "2026-08-22T11:00:00.000Z", { cwd: workspace }),
      userLine("side2", "child prompt", "2026-08-22T12:00:00.000Z", { isSidechain: true }),
    ].join(""));

    const { sessions, skippedFiles } = await listTranscriptSessions(workspace, configDir);
    expect(skippedFiles).toBe(1);
    expect(sessions).toEqual([expect.objectContaining({
      id: "mixed",
      firstPrompt: "parent prompt",
      // The sidechain's later timestamp does not extend the summary.
      updatedAt: Date.parse("2026-08-22T11:00:00.000Z"),
    })]);
  });
});

describe("against the real store layout", () => {
  test("encodes this repository's path exactly as the installed CLI did", () => {
    // The spike observed the CLI create this directory for this repo; the
    // encoder must agree with it byte for byte.
    const encoded = path.basename(claudeProjectDir("/Users/tobias/src/github.com/tjakobsson/uatu", "/cfg"));
    expect(encoded).toBe("-Users-tobias-src-github-com-tjakobsson-uatu");
  });
});

describe("transcript titles (D12)", () => {
  test("the last ai-title and custom-title entries are read wherever they sit, and cached per file version", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "uatu-transcript-titles-"));
    const file = path.join(root, "s.jsonl");
    writeFileSync(file, [
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: root, message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "ai-title", aiTitle: "First title", sessionId: "s" }),
      JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-09-02T10:00:01.000Z", cwd: root, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(300_000) }] } }),
      JSON.stringify({ type: "ai-title", aiTitle: "  Second title  ", sessionId: "s" }),
    ].join("\n") + "\n");
    expect(await readTranscriptTitles(file)).toEqual({ generatedTitle: "Second title" });
    writeFileSync(file, `${JSON.stringify({ type: "custom-title", customTitle: "Mine", sessionId: "s" })}\n`, { flag: "a" });
    expect(await readTranscriptTitles(file)).toEqual({ generatedTitle: "Second title", customTitle: "Mine" });
    expect(await readTranscriptTitles(path.join(root, "missing.jsonl"))).toEqual({});
    // A title is what it says, suffix and all: the provider keeps the SDK's
    // fork bookkeeping out by naming the fork itself.
    writeFileSync(file, `${JSON.stringify({ type: "custom-title", customTitle: "Mine (fork)", sessionId: "s2" })}\n`, { flag: "a" });
    expect(await readTranscriptTitles(file)).toEqual({ generatedTitle: "Second title", customTitle: "Mine (fork)" });
    // A title past the first scan chunk, behind a line larger than the chunk
    // (an embedded image), is still found — and the scan never buffers the
    // file whole, so the cache key is the only thing that grows.
    const large = path.join(root, "large.jsonl");
    writeFileSync(large, [
      JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "x".repeat(300_000) } }),
      JSON.stringify({ type: "ai-title", aiTitle: "Past the chunk", sessionId: "large" }),
      JSON.stringify({ type: "custom-title", customTitle: "Split", sessionId: "large" }),
    ].join("\n") + "\n");
    expect(await readTranscriptTitles(large)).toEqual({ generatedTitle: "Past the chunk", customTitle: "Split" });
  });
});
