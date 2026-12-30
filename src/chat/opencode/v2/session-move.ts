// A V2 move names the destination in data.location, not necessarily
// event.location. Only the membership change crosses the provider boundary.
import path from "node:path";
import type {
  NormalizedProviderEvent,
  ProviderSession,
} from "../../provider";
import {
  type KnownEvent,
  type RecordValue,
  record,
  string,
} from "../normalization";

export function sessionMove(data: RecordValue, workspace: string): KnownEvent {
  const id = string(data.sessionID, "session id");
  const destination = string(record(data.location).directory, "move destination");
  if (!path.isAbsolute(destination) || destination.includes("\0")) throw new Error("invalid move destination");
  const kind = path.resolve(destination) === workspace ? "arrived" : "departed";
  return { conversationId: id, updates: [], sessionLifecycle: { kind, id, directory: workspace, title: "", sparse: true } };
}

// Keep the read in stream order: a subsequent end must beat this activity
// snapshot. An unreadable active list cannot prove a start or a completion.
export async function confirmArrival(
  event: NormalizedProviderEvent,
  signal: AbortSignal,
  lookup: (id: string, signal: AbortSignal) => Promise<ProviderSession | null>,
  running: (id: string, signal: AbortSignal) => Promise<boolean>,
): Promise<NormalizedProviderEvent> {
  const move = event.sessionLifecycle!;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
  const session = await lookup(move.id, deadline);
  if (!session || session.id !== move.id || path.resolve(session.directory) !== move.directory) {
    return { eventType: event.eventType, updates: [], outcome: "ignored" };
  }
  const active = await running(move.id, deadline).catch(() => false);
  return {
    ...event,
    sessionLifecycle: { kind: "arrived", id: session.id, directory: session.directory, title: session.title, parentId: session.parentId },
    updates: active ? [{ kind: "status", status: "running" }] : [],
  };
}
