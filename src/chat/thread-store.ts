// Workspace-local links and admission evidence. The SQLite database
// contains opaque native positions, never the text of a conversation.
import { Database } from "bun:sqlite";
import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  mkdirSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { resolveAttachmentStateRoot } from "./attachment-store";
import { InteractionConflictError } from "./adapter/errors";
import type { ConversationConfiguration } from "./types";
import { ConversationNotFoundError } from "./workspace";
import { agentOf } from "./thread-id";

export type Segment = {
  nativeId: string;
  at: number;
  // The provider position *after* this visit, fixed when the reader leaves.
  end?: string;
  lastItem?: string;
  interrupted?: true;
  // The first user message on this visit. Returning to a session must not
  // include that session's earlier visits in a second segment.
  first?: string;
  // An older pending steer may open the visit before the replacement that
  // carries the actual context envelope.
  envelopeRow?: string;
  requestId?: string;
  envelope?: { prefixBytes: number; digest: string };
  // Withdrawing an admitted replacement does not undo a native commit
  // of the reverted branch. The next send still needs its context.
  withdrawn?: { replaceFirst: boolean };
  replacement?: {
    requestId: string;
    prefixBytes: number;
    digest: string;
    pending?: {
      after: string | null;
      key?: string;
      fingerprint?: string;
      inboxId?: string;
      promptDigest: string;
      replaceFirst: boolean;
      steers: string[];
    };
  };
};

export type Thread = {
  id: string;
  title: string;
  createdAt: number;
  segments: Segment[];
};

export type SwitchIntent = {
  key: string;
  fingerprint: string;
  next: Thread;
  target: string;
  dispatched: boolean;
  promptDigest?: string;
  // Validated destination position just before dispatch. Null is the start
  // of a new, empty native history; undefined predates this evidence.
  admissionAfter?: string | null;
  processId?: number;
};

export type SwitchReceipt = {
  fingerprint: string;
  messageId: string;
  configuration: ConversationConfiguration;
  revision: number;
};

export function active(thread: Thread): Segment { return thread.segments[thread.segments.length - 1]!; }
export function revision(thread?: Thread): number { return thread ? thread.segments.length - 1 : 0; }
export function processExists(pid: number): boolean {
  // Only a missing process proves abandonment. Never expire slow actions
  // or assume a process we cannot signal has exited.
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

type StoreTable =
  | "intents"
  | "receipts"
  | "threads";
type ReservationCheck =
  | "all"
  | "history"
  | "ownDispatch";
export function requireRevision(thread: Thread | undefined, expected: number | undefined) {
  if ((expected ?? 0) !== revision(thread)) throw new InteractionConflictError("The conversation changed agents. Refresh and check the destination before sending.");
}

export function threadStateRoot() {
  return path.join(resolveAttachmentStateRoot(), "..", "threads");
}

// Only bindings, native positions and receipts live here. Bodies remain in
// the native histories. A transaction never spans a CLI call: an intent
// reserves the revision and the destination while that call is in flight.
export class ThreadStore {
  private readonly db: Database;
  private readonly executionToken = `execution:${randomUUID()}`;
  private closed = false;
  constructor(workspace: string, root = threadStateRoot()) {
    let file = ":memory:";
    if (root !== ":memory:") {
      const key = createHash("sha256").update(realpathSync(workspace)).digest("hex");
      const directory = path.join(root, key);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      file = path.join(directory, "threads.sqlite");
    }
    this.db = new Database(file, { create: true, strict: true });
    this.db.exec(`
      PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (native TEXT PRIMARY KEY, root TEXT NOT NULL, agent TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS intents (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations (id TEXT NOT NULL, token TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY(id, token));
      CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, body TEXT NOT NULL);
    `);
  }

  // Connection-local counter: only commits from other connections move it.
  dataVersion() {
    return this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
  }

  close() {
    if (this.closed) return;
    // The router retires its providers before closing this connection.
    try { this.db.run("DELETE FROM reservations WHERE token=?", [this.executionToken]); }
    finally { this.db.close(); this.closed = true; }
  }
  // A native turn can outlive the action that submitted it. One store's
  // idle observation must never clear another writer, even in the same PID.
  execution(nativeId: string, busy: boolean) {
    if (busy) this.db.run("INSERT INTO reservations VALUES(?,?,?) ON CONFLICT(id,token) DO NOTHING", [nativeId, this.executionToken, process.pid]);
    else this.db.run("DELETE FROM reservations WHERE id=? AND token=?", [nativeId, this.executionToken]);
  }
  private read<T>(table: StoreTable, id: string): T | undefined {
    const row = this.db.query<{ body: string }, [string]>(`SELECT body FROM ${table} WHERE ${table === "receipts" ? "key" : "id"}=?`).get(id);
    return row ? JSON.parse(row.body) as T : undefined;
  }
  thread(id: string) { return this.read<Thread>("threads", id); }
  intent(id: string) { return this.read<SwitchIntent>("intents", id); }
  receipt(key: string) { return this.read<SwitchReceipt>("receipts", key); }
  owner(native: string) {
    return this.db.query<{ root: string }, [string]>("SELECT root FROM members WHERE native=?").get(native)?.root;
  }
  linked(native: string): boolean {
    // A refused first switch can leave a member without a committed thread.
    return !!this.db.query("SELECT 1 FROM members JOIN threads ON threads.id=members.root WHERE native=?").get(native);
  }
  candidate(root: string, agent: string) {
    return this.db.query<{ native: string }, [string, string]>("SELECT native FROM members WHERE root=? AND agent=? ORDER BY rowid DESC LIMIT 1").get(root, agent)?.native;
  }
  inventory() {
    const owners = new Map(this.db.query<{ native: string; root: string }, []>("SELECT native,root FROM members").all().map(row => [row.native, row.root]));
    const threads = this.db.query<{ body: string }, []>("SELECT body FROM threads").all().map(row => JSON.parse(row.body) as Thread);
    return { owners, threads };
  }
  // Ordinary actions can overlap (e.g. send and interrupt). Each holds its
  // own reservation, admitted under the same SQLite write lock as begin.
  reserve(id: string, expected: number | undefined, changesHistory = false): () => void {
    // History changes must not overlap a replacement decision. Cancel,
    // permission replies and other controls remain independent.
    const serial = changesHistory && !!expected;
    const token = (serial ? "history:" : "") + randomUUID();
    this.db.transaction(() => {
      const owner = this.owner(id);
      if (owner && owner !== id) throw new ConversationNotFoundError();
      requireRevision(this.thread(id), expected);
      if (this.intent(id)) throw new InteractionConflictError("An agent switch is pending. Refresh before trying again.");
      if (serial) this.requireIdle(id, "history");
      this.db.run("INSERT INTO reservations VALUES(?,?,?)", [id, token, process.pid]);
    }).immediate();
    return () => { this.db.run("DELETE FROM reservations WHERE id=? AND token=?", [id, token]); };
  }
  private requireIdle(id: string, mode: ReservationCheck = "all") {
    const writers = this.db.query<{ pid: number }, [string, number, string]>(`
      SELECT DISTINCT pid FROM reservations
      WHERE id=? AND (?=0 OR token LIKE 'history:%') AND token<>?
    `).all(id, Number(mode === "history"), mode === "ownDispatch" ? this.executionToken : "");
    for (const { pid } of writers) {
      if (!processExists(pid)) {
        this.db.run("DELETE FROM reservations WHERE id=? AND pid=?", [id, pid]);
        continue;
      }
      throw new InteractionConflictError(mode === "history" ? "Conversation history is changing. Try again after this action finishes." : "Wait for the current chat action to finish before switching.");
    }
  }
  private bind(root: string, native: string, ownDispatch = false) {
    const owner = this.owner(native);
    if (owner && owner !== root || !owner && native !== root && (this.thread(native) || this.intent(native))) {
      throw new InteractionConflictError("This agent session already belongs to a conversation.");
    }
    // Check both the source at begin and a newly discovered destination
    // before hiding it from direct writes.
    this.requireIdle(native, ownDispatch ? "ownDispatch" : "all");
    if (!owner) this.db.run("INSERT INTO members VALUES(?,?,?)", [native, root, agentOf(native)]);
  }
  begin(id: string, expected: number, intent: SwitchIntent, source?: Thread) {
    this.db.transaction(() => {
      const thread = this.thread(id);
      requireRevision(thread, expected);
      if (source && JSON.stringify(thread) !== JSON.stringify(source)) {
        throw new InteractionConflictError("Conversation changed during switch preparation. Refresh and retry.");
      }
      if (this.intent(id)) throw new InteractionConflictError("An agent switch is already pending.");
      this.bind(id, id);
      if (thread && active(thread).nativeId !== id) this.requireIdle(active(thread).nativeId);
      const returning = this.candidate(id, intent.target);
      if (returning && returning !== id) this.requireIdle(returning);
      this.db.run("INSERT INTO intents VALUES(?,?)", [id, JSON.stringify(intent)]);
    }).immediate();
  }
  prepare(intent: SwitchIntent) {
    this.db.transaction(() => {
      const id = intent.next.id;
      this.checkIntent(id, intent.key);
      this.bind(id, active(intent.next).nativeId);
      const dispatchOwner = intent.dispatched ? this.executionToken : undefined;
      this.db.run("UPDATE intents SET body=? WHERE id=?", [JSON.stringify({ ...intent, dispatchOwner }), id]);
    }).immediate();
  }
  private checkIntent(id: string, key: string) {
    const pending = this.read<SwitchIntent & { dispatchOwner?: string }>("intents", id);
    if (pending?.key !== key) throw new InteractionConflictError("The pending switch has changed.");
    const thread = this.thread(id);
    this.requireIdle(thread ? active(thread).nativeId : id);
    return { pending, thread };
  }
  commit(intent: SwitchIntent, receipt: SwitchReceipt) {
    this.db.transaction(() => {
      const { id } = intent.next;
      const { pending, thread } = this.checkIntent(id, intent.key);
      requireRevision(thread, receipt.revision - 1);
      const destination = active(intent.next).nativeId;
      // Only our newly dispatched destination may already be running.
      this.bind(id, destination, pending.dispatchOwner === this.executionToken && active(pending.next).nativeId === destination);
      this.db.run("INSERT OR REPLACE INTO threads VALUES(?,?)", [id, JSON.stringify(intent.next)]);
      this.db.run("INSERT INTO receipts VALUES(?,?)", [intent.key, JSON.stringify(receipt)]);
      this.db.run("DELETE FROM receipts WHERE rowid <= (SELECT max(rowid) FROM receipts)-1024");
      this.db.run("DELETE FROM intents WHERE id=?", [id]);
    }).immediate();
  }
  refuse(id: string, key: string) {
    // Keep an empty, already-created target private for a subsequent retry.
    this.db.run("DELETE FROM intents WHERE id=? AND json_extract(body,'$.key')=?", [id, key]);
  }
  update(thread: Thread) {
    this.db.transaction(() => {
      requireRevision(this.thread(thread.id), revision(thread));
      if (this.intent(thread.id)) throw new InteractionConflictError("The conversation is switching agents.");
      this.db.run("UPDATE threads SET body=? WHERE id=?", [JSON.stringify(thread), thread.id]);
    }).immediate();
  }
}
