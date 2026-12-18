/** A `<task-notification>` envelope the way Claude Code stores it; `status` null omits the tag. */
export function taskNotificationEnvelope(options: { taskId?: string; toolUseId?: string; status?: string | null; summary?: string } = {}): string {
  const { taskId = "bp1", toolUseId, status = "completed", summary = "done" } = options;
  return [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
    ...(status === null ? [] : [`<status>${status}</status>`]),
    `<summary>${summary}</summary>`,
    "</task-notification>",
  ].join("\n");
}

/**
 * One JSONL line for a `queued_command` attachment record. By default it has
 * the real stored shape: the authorship (`origin`) sits on the attachment,
 * not on the outer record. `outer` adds fields to the outer record.
 */
export function queuedCommandRecord(options: {
  uuid?: string;
  parentUuid?: string;
  timestamp?: string;
  prompt: unknown;
  commandMode?: string;
  origin?: { kind: string };
  outer?: Record<string, unknown>;
}): string {
  const { uuid = "n1", parentUuid = "u1", timestamp = "2026-09-09T04:47:02.000Z", prompt, commandMode, origin, outer = {} } = options;
  return `${JSON.stringify({
    type: "attachment",
    uuid,
    parentUuid,
    isSidechain: false,
    timestamp,
    ...outer,
    attachment: { type: "queued_command", prompt, ...(commandMode ? { commandMode } : {}), ...(origin ? { origin } : {}) },
  })}\n`;
}
