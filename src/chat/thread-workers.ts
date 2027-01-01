// Fold authoritative evidence across linked sessions without changing
// the identity of a worker when its CLI is selected again.
import type { Thread } from "./thread-store";
import { ownedWorkerIdentity } from "./worker-dismissal-identity";
import {
  dismissalIdentifier,
  WORKER_EVIDENCE_LIMIT,
  WorkerEvidenceError,
  type WorkerEvidenceSnapshot,
} from "./worker-dismissal-evidence";

function unavailable(): never {
  throw new WorkerEvidenceError("unavailable", "Invalid or ambiguous linked worker evidence");
}

/** Compact reads cover a whole native session, not a page or a visit.
 * The first visit is that session's stable namespace, including on return. */
export async function threadWorkerEvidence(thread: Thread,
  read: (nativeId: string) => Promise<WorkerEvidenceSnapshot>): Promise<WorkerEvidenceSnapshot> {
  if (thread.segments[0]?.nativeId !== thread.id) unavailable();
  const visited = new Set<string>();
  const seen = new Set<string>();
  const entries: WorkerEvidenceSnapshot["entries"] = [];
  for (const [owner, { nativeId }] of thread.segments.entries()) {
    if (visited.has(nativeId)) continue;
    visited.add(nativeId);
    const snapshot = await read(nativeId);
    if (snapshot?.version !== 1 || snapshot.conversationId !== nativeId || snapshot.complete !== true
      || !Array.isArray(snapshot.entries)) unavailable();
    if (entries.length + snapshot.entries.length > WORKER_EVIDENCE_LIMIT) {
      throw new WorkerEvidenceError("capacity", "worker dismissal evidence capacity reached");
    }
    for (const row of snapshot.entries) {
      if (!dismissalIdentifier(row?.executionId) || !dismissalIdentifier(row.signature)
        || typeof row.active !== "boolean" || typeof row.dismissible !== "boolean" || row.active && row.dismissible) unavailable();
      const executionId = ownedWorkerIdentity(owner, row.executionId);
      if (!dismissalIdentifier(executionId) || seen.has(executionId)) unavailable();
      seen.add(executionId);
      entries.push({ executionId, signature: row.signature, active: row.active, dismissible: row.dismissible });
    }
  }
  return { version: 1, conversationId: thread.id, complete: true, entries };
}
