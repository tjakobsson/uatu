import { describe, expect, test } from "bun:test";
import { deriveTodoActivities, describeToolDetail, formatDelay, humanizeToolName, naiveLineDiff, patchDiffLines, patchFiles, taskResultText, todoActivitySummary, toolSubject } from "./tool-detail";
import { createClaudeEventMemory, normalizeClaudeMessage } from "./claude/normalization";
import type { ToolItem } from "./types";

describe("describeToolDetail", () => {
  test("classifies edit calls and diffs only the changed region", () => {
    const detail = describeToolDetail({
      name: "edit",
      input: JSON.stringify({ filePath: "src/app.ts", oldString: "a\nb\nc", newString: "a\nB\nc" }),
    });
    expect(detail).toEqual({
      kind: "edit",
      label: "Edit",
      path: "src/app.ts",
      diff: [{ sign: "-", text: "b" }, { sign: "+", text: "B" }],
    });
    expect(toolSubject(detail)).toBe("src/app.ts");
  });

  test("classifies write, read, search, and fetch calls", () => {
    expect(describeToolDetail({ name: "write", input: JSON.stringify({ filePath: "notes.md", content: "hi" }) }))
      .toEqual({ kind: "write", label: "Write", path: "notes.md", content: "hi" });
    expect(describeToolDetail({ name: "read", input: JSON.stringify({ filePath: "notes.md", offset: 10 }) }))
      .toEqual({ kind: "read", label: "Read", path: "notes.md", startLine: 10 });
    expect(describeToolDetail({ name: "grep", input: JSON.stringify({ pattern: "todo", path: "src" }) }))
      .toEqual({ kind: "search", label: "Grep", query: "todo", where: "src" });
    expect(describeToolDetail({ name: "webfetch", input: JSON.stringify({ url: "https://example.com" }) }))
      .toEqual({ kind: "fetch", label: "Fetch", url: "https://example.com" });
  });

  test("classifies todo updates with per-entry state", () => {
    const detail = describeToolDetail({
      name: "todowrite",
      input: JSON.stringify({ todos: [
        { content: "one", status: "completed" },
        { content: "two", status: "in_progress" },
        { content: "three", status: "pending" },
      ] }),
    });
    expect(detail).toEqual({ kind: "todo", label: "Todos", entries: [
      { text: "one", state: "done" },
      { text: "two", state: "active" },
      { text: "three", state: "pending" },
    ] });
  });

  test("a shell command is its own subject, with the description as meta", () => {
    const single = describeToolDetail({ name: "Bash", input: JSON.stringify({ command: "./hello.sh", description: "Run the greeting script" }) });
    expect(single).toEqual({ kind: "bash", label: "Bash", command: "./hello.sh", description: "Run the greeting script", background: false });
    expect(toolSubject(single)).toBe("./hello.sh");

    // A multi-line command is cut at its first line in the subject and
    // marked as continuing; the body keeps it whole.
    const multi = describeToolDetail({ name: "Bash", input: JSON.stringify({ command: "cd src &&\nls -la \\\n  | head" }) });
    expect(multi).toEqual({ kind: "bash", label: "Bash", command: "cd src &&\nls -la \\\n  | head", background: false });
    expect(toolSubject(multi)).toBe("cd src && …");

    // A backgrounded launch is flagged so its task row can link back.
    const background = describeToolDetail({ name: "Bash", input: JSON.stringify({ command: "sleep 20 && echo done", run_in_background: true }) });
    expect(background).toEqual({ kind: "bash", label: "Bash", command: "sleep 20 && echo done", background: true });
    expect(toolSubject(background)).toBe("sleep 20 && echo done");

    // A very long single line is bounded, not truncated silently.
    const long = describeToolDetail({ name: "bash", input: JSON.stringify({ command: `echo ${"x".repeat(300)}` }) });
    expect(toolSubject(long)!.length).toBeLessThanOrEqual(160);
    expect(toolSubject(long)!.endsWith("…")).toBe(true);
    // No command, no bash detail.
    expect(describeToolDetail({ name: "Bash", input: JSON.stringify({ description: "nothing" }) })).toEqual({ kind: "generic", label: "Bash", subject: "nothing" });
    // An agent that reports the command as plain text still names it.
    expect(describeToolDetail({ name: "Bash", input: "bun test" })).toEqual({ kind: "bash", label: "Bash", command: "bun test", background: false });
  });

  test("a tool without a view of its own names what it acted on", () => {
    const subject = (input: unknown) => toolSubject(describeToolDetail({ name: "mcp__server__thing", input: JSON.stringify(input) }));
    expect(subject({ query: "retry limit", limit: 5 })).toBe("retry limit");
    expect(subject({ description: "Look it up", path: "src/a.ts" })).toBe("src/a.ts");
    expect(subject({ limit: 5 })).toBeUndefined();
    expect(subject({ query: "  " })).toBeUndefined();
  });

  test("falls back to generic for unknown tools and malformed input", () => {
    expect(describeToolDetail({ name: "mcp__server__thing", input: "{}" })).toEqual({ kind: "generic", label: "mcp__server__thing" });
    expect(describeToolDetail({ name: "edit", input: "not json" })).toEqual({ kind: "generic", label: "Edit", subject: "not json" });
    expect(describeToolDetail({ name: "edit" })).toEqual({ kind: "generic", label: "Edit" });
  });
});

describe("humanizeToolName", () => {
  test("title-cases simple names and preserves qualified ones", () => {
    expect(humanizeToolName("read")).toBe("Read");
    expect(humanizeToolName("apply_patch")).toBe("Apply patch");
    expect(humanizeToolName("server.tool/name")).toBe("server.tool/name");
  });
  test("names Uatu's own tools for people and leaves other MCP tools as they were", () => {
    expect(humanizeToolName("mcp__uatu-render__render_screenshot")).toBe("Render: screenshot");
    expect(humanizeToolName("uatu-render_render_open")).toBe("Render: open");
    expect(describeToolDetail({ name: "mcp__uatu-render__render_click", input: "{\"ref\":\"abcde1\"}" }).label).toBe("Render: click");
    expect(humanizeToolName("mcp__playwright__browser_click")).toBe("mcp__playwright__browser_click");
    expect(humanizeToolName("github_create_issue")).toBe("Github create issue");
  });
});

describe("naiveLineDiff", () => {
  test("skips the common prefix and suffix", () => {
    expect(naiveLineDiff("a\nb\nc\nd", "a\nx\ny\nd")).toEqual([
      { sign: "-", text: "b" },
      { sign: "-", text: "c" },
      { sign: "+", text: "x" },
      { sign: "+", text: "y" },
    ]);
  });

  test("handles pure additions and removals", () => {
    expect(naiveLineDiff("", "new")).toEqual([{ sign: "+", text: "new" }]);
    expect(naiveLineDiff("old", "")).toEqual([{ sign: "-", text: "old" }]);
    expect(naiveLineDiff("same", "same")).toEqual([]);
  });
});


describe("OpenCode-native tool payloads", () => {
  const patchText = [
    "*** Begin Patch",
    "*** Update File: /ws/openspec/change.yaml",
    "@@",
    " schema: spec-driven",
    "+skip_specs: true",
    "*** Add File: /ws/docs/note.md",
    "+hello",
    "*** End Patch",
  ].join("\n");

  test("apply_patch reads the envelope's files and diff lines", () => {
    const detail = describeToolDetail({ name: "apply_patch", input: JSON.stringify({ patchText }) });
    expect(detail.kind).toBe("patch");
    expect(patchFiles(patchText)).toEqual(["/ws/openspec/change.yaml", "/ws/docs/note.md"]);
    expect(patchDiffLines(patchText)).toEqual([
      { sign: "+", text: "skip_specs: true" },
      { sign: "+", text: "hello" },
    ]);
    expect(toolSubject(detail)).toBe("2 files");
  });

  test("a changed line that looks like a file header is still a changed line", () => {
    // The one case a prefix filter cannot get right: deleting `-- security
    // check` produces `--- security check`, and adding `++counter ` produces
    // `+++counter `. Dropped from the card, a reader approves an edit without
    // having been shown every line of it.
    const gitDiff = [
      "diff --git a/src/guard.ts b/src/guard.ts",
      "index 1111111..2222222 100644",
      "--- a/src/guard.ts",
      "+++ b/src/guard.ts",
      "@@ -1,4 +1,4 @@",
      " const guard = () => {",
      "--- security check",
      "+++counter ",
      " };",
    ].join("\n");
    expect(patchDiffLines(gitDiff)).toEqual([
      { sign: "-", text: "-- security check" },
      { sign: "+", text: "++counter " },
    ]);
  });

  test("an envelope section without @@ markers keeps header-looking changes", () => {
    // The apply_patch envelope allows hunks with no `@@` context marker at
    // all, and it has no `--- `/`+++ ` file markers of its own — so inside an
    // envelope section those prefixes are always content. Treating them as
    // headers there re-created the very bug the position tracking fixed:
    // deleting `-- security check` vanished from the card.
    const envelope = [
      "*** Begin Patch",
      "*** Update File: /ws/db/query.sql",
      "--- security check",
      "+++ audited check",
      "*** End Patch",
    ].join("\n");
    expect(patchDiffLines(envelope)).toEqual([
      { sign: "-", text: "-- security check" },
      { sign: "+", text: "++ audited check" },
    ]);
  });

  test("each file section's own headers are dropped, in a multi-file diff", () => {
    const twoFiles = [
      "diff --git a/one.ts b/one.ts",
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1 +1 @@",
      "-first",
      "diff --git a/two.ts b/two.ts",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1 +1 @@",
      "+second",
    ].join("\n");
    // The second file's markers must be dropped too: a hunk left open by the
    // first file would have taken them for content.
    expect(patchDiffLines(twoFiles)).toEqual([
      { sign: "-", text: "first" },
      { sign: "+", text: "second" },
    ]);
  });

  test("a replayed question part keeps its questions and answer", () => {
    const detail = describeToolDetail({
      name: "question",
      input: JSON.stringify({ questions: [{ question: "Archive it?", header: "Incomplete" }] }),
      output: "User answered: yes",
    });
    expect(detail).toEqual({
      kind: "question",
      label: "Question",
      asked: [{ header: "Incomplete", prompt: "Archive it?" }],
      answer: "User answered: yes",
    });
    expect(toolSubject(detail)).toBe("Incomplete");
  });

  test("a task call names the agent, its assignment, and its child session", () => {
    const detail = describeToolDetail({
      name: "task",
      input: JSON.stringify({ description: "Triage issues", subagent_type: "explore", prompt: "Go" }),
      childConversationId: "ses_child",
    });
    expect(detail).toEqual({
      kind: "agent",
      label: "Agent",
      description: "Triage issues",
      subagent: "explore",
      prompt: "Go",
      conversationId: "ses_child",
    });
    expect(toolSubject(detail)).toBe("explore · Triage issues");
  });

  test("a finished task exposes the subagent's report without the machine envelope", () => {
    const detail = describeToolDetail({
      name: "task",
      input: JSON.stringify({ description: "Write poem", prompt: "Go" }),
      output: '<task id="ses_child" state="completed">\n<task_result>\n**Paper Moon**\n\nNight folds its map.\n</task_result>\n</task>',
    });
    expect(detail).toMatchObject({ kind: "agent", result: "**Paper Moon**\n\nNight folds its map." });
  });

  // OpenCode 2.x renamed the tool `subagent` and the agent field `agent`, and
  // wraps the report in its own envelope. Payloads as a 2.0.18 server
  // recorded them; before this case the row fell to the generic tool view,
  // with no Agent card and no way into the child's transcript.
  test("an OpenCode 2.x subagent call reads as the same agent row as a 1.x task", () => {
    const detail = describeToolDetail({
      name: "subagent",
      input: JSON.stringify({ agent: "general", description: "List files in current directory", prompt: "List the files in the current directory." }),
      output: '<subagent sessionID="ses_child" state="completed">\nThe current directory contains the following files:\n\n1. **README.md**\n2. **notes.txt**\n</subagent>',
      childConversationId: "ses_child",
    });
    expect(detail).toEqual({
      kind: "agent",
      label: "Agent",
      description: "List files in current directory",
      subagent: "general",
      prompt: "List the files in the current directory.",
      conversationId: "ses_child",
      result: "The current directory contains the following files:\n\n1. **README.md**\n2. **notes.txt**",
    });
    expect(toolSubject(detail)).toBe("general · List files in current directory");
  });

  test("a 2.x report that quotes the envelope keeps everything inside the outer one", () => {
    expect(taskResultText('<subagent sessionID="ses_a" state="completed">\nIt printed <subagent>x</subagent> verbatim.\n</subagent>'))
      .toBe("It printed <subagent>x</subagent> verbatim.");
    expect(taskResultText('<subagent sessionID="ses_a" state="completed">\n\n</subagent>')).toBeUndefined();
    // Quoting 1.x's envelope must not cut the report down to the quoted part.
    expect(taskResultText('<subagent sessionID="ses_a" state="completed">\n1.x wrapped it as <task_result>x</task_result>, 2.x does not.\n</subagent>'))
      .toBe("1.x wrapped it as <task_result>x</task_result>, 2.x does not.");
  });

  test("an unwrapped task output passes through and empty output stays absent", () => {
    expect(taskResultText("plain report")).toBe("plain report");
    expect(taskResultText("")).toBeUndefined();
    expect(taskResultText(undefined)).toBeUndefined();
    expect(taskResultText("<task id='x'><task_result>  </task_result></task>")).toBeUndefined();
  });

  // A settled Agent row read as `[ { "type": "text", "text": "…" } ]`: the
  // Claude tool result carries its content as the API's content-block array,
  // and the normalizer stringified it instead of taking the text out. The row
  // shows the subagent's report, so the chain from frame to detail is pinned
  // here rather than the detail alone.
  test("a settled Agent row shows the subagent's prose, not the result envelope", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: "2026-09-22T12:00:00.000Z", message: { role: "assistant", model: "claude-opus-5", content: [
      { type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Summarize the files", subagent_type: "Explore", prompt: "Summarize each file." } },
    ] } }, memory, "live");
    const report = "Here are summaries of four files…";
    const settled = normalizeClaudeMessage({ type: "user", uuid: "u1", timestamp: "2026-09-22T12:04:00.000Z", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_agent", content: [{ type: "text", text: report }] },
    ] } }, memory, "live", "57489e13");
    const item = settled.updates.flatMap(update => update.kind === "upsert" && update.item.type === "tool" ? [update.item as ToolItem] : [])[0]!;
    expect(item.output).toBe(report);
    expect(describeToolDetail(item)).toMatchObject({ kind: "agent", description: "Summarize the files", result: report });
  });

  // Anything that is not an all-text array keeps its JSON view: a tool whose
  // result is a shape rather than prose must not lose it to an unwrap.
  test("a result that is not plain text blocks still reads as JSON", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: "2026-09-22T12:00:00.000Z", message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_shot", name: "Screenshot", input: {} },
    ] } }, memory, "live");
    const settled = normalizeClaudeMessage({ type: "user", uuid: "u1", timestamp: "2026-09-22T12:00:01.000Z", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_shot", content: [{ type: "resource", uri: "file:///shot" }] },
    ] } }, memory, "live");
    const item = settled.updates.flatMap(update => update.kind === "upsert" && update.item.type === "tool" ? [update.item as ToolItem] : [])[0]!;
    expect(item.output).toContain("\"type\": \"resource\"");
  });

  test("a skill load is one fact: which skill", () => {
    const detail = describeToolDetail({ name: "skill", input: JSON.stringify({ name: "openspec-propose" }) });
    expect(detail).toEqual({ kind: "skill", label: "Skill", name: "openspec-propose" });
    expect(toolSubject(detail)).toBe("openspec-propose");
  });

  // GitHub #524: the current Claude Code Skill tool names the skill by id
  // alone (tool schema: "the skill ID must match an available skill"). With
  // only `name`/`skill` recognized, the row fell back to a generic blob whose
  // subject was nothing — a timeline of skill loads read as bare "Skill" rows.
  test("a skill input naming the skill only by id still names it", () => {
    const detail = describeToolDetail({ name: "skill", input: JSON.stringify({ id: "frontend-design" }) });
    expect(detail).toEqual({ kind: "skill", label: "Skill", name: "frontend-design" });
    expect(toolSubject(detail)).toBe("frontend-design");
  });
});

describe("todo activity", () => {
  const entries = (states: Array<"pending" | "active" | "done">) =>
    ["one", "two", "three"].map((text, index) => ({ text, state: states[index]! }));

  test("first snapshot is a creation", () => {
    expect(deriveTodoActivities([], entries(["pending", "pending", "pending"])))
      .toEqual([{ type: "created", count: 3 }]);
  });

  test("state transitions become started, completed, and reopened", () => {
    expect(deriveTodoActivities(entries(["pending", "pending", "pending"]), entries(["active", "pending", "pending"])))
      .toEqual([{ type: "started", task: "one" }]);
    expect(deriveTodoActivities(entries(["active", "pending", "pending"]), entries(["done", "active", "pending"])))
      .toEqual([{ type: "completed", task: "one" }, { type: "started", task: "two" }]);
    expect(deriveTodoActivities(entries(["done", "pending", "pending"]), entries(["pending", "pending", "pending"])))
      .toEqual([{ type: "reopened", task: "one" }]);
  });

  test("summary names the first activity and counts the rest", () => {
    const current = entries(["done", "active", "pending"]);
    const activities = deriveTodoActivities(entries(["active", "pending", "pending"]), current);
    expect(todoActivitySummary(activities, current)).toEqual({ label: "Completed +1", task: "one" });
    expect(todoActivitySummary([], current)).toEqual({ label: "Todos 1/3" });
    expect(todoActivitySummary([{ type: "created", count: 3 }], current)).toEqual({ label: "Added 3 todos" });
  });
});

describe("Claude Code scheduling calls (claude-scheduled-wakeups)", () => {
  const detail = (name: string, input: Record<string, unknown>) => describeToolDetail({ name, input: JSON.stringify(input) });

  test("a wakeup names its delay and carries its prompt and reason; a stop ends the loop", () => {
    const wakeup = detail("ScheduleWakeup", { delaySeconds: 1200, reason: "waiting on CI", prompt: "check the build", noop: false });
    expect(wakeup).toEqual({ kind: "schedule", label: "Schedule wakeup", action: "wakeup", prompt: "check the build", delaySeconds: 1200, reason: "waiting on CI" });
    expect(toolSubject(wakeup)).toBe("in 20 min");
    expect(detail("ScheduleWakeup", { stop: true, prompt: "ignored" })).toEqual({ kind: "schedule", label: "End loop", action: "end-loop" });
  });

  test("cron calls say what repeats, what runs once, and what is cancelled", () => {
    const every = detail("CronCreate", { cron: "*/5 * * * *", prompt: "poll the queue" });
    expect(every).toEqual({ kind: "schedule", label: "Schedule task", action: "create", prompt: "poll the queue", cron: "*/5 * * * *", recurring: true });
    expect(toolSubject(every)).toBe("every */5 * * * *");
    const once = detail("CronCreate", { cron: "30 14 28 2 *", prompt: "remind me", recurring: false, durable: true });
    expect(once).toEqual(expect.objectContaining({ recurring: false, durable: true }));
    expect(toolSubject(once)).toBe("once at 30 14 28 2 *");
    const cancel = detail("CronDelete", { id: "0898e09c" });
    expect(cancel).toEqual({ kind: "schedule", label: "Cancel scheduled task", action: "delete", cronId: "0898e09c" });
    expect(toolSubject(cancel)).toBe("0898e09c");
    expect(detail("CronList", {})).toEqual({ kind: "schedule", label: "List scheduled tasks", action: "list" });
  });

  test("a delay reads the way a person says it", () => {
    expect([45, 60, 90, 1200, 3600, 5400].map(formatDelay)).toEqual(["45s", "1 min", "2 min", "20 min", "1 h", "1 h 30 min"]);
  });
});
