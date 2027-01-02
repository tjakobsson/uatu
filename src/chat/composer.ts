import { quotedPrompt, splitQuotedPrompt } from "../preview/quote";
import { boundedSet } from "../shared/bounded-map";
import { CHAT_PROMPT_BYTES } from "../shared/chat-limits";
import { ChatTransportError, ChatConnectionInterruptedError, STEER_ALREADY_DELIVERED_CODE, STEER_WITHDRAWAL_UNCONFIRMED_CODE } from "./client";
import type { ChatApiClient } from "./client";
import { AutomaticBackgroundNotices, actionOrigin, automaticBackgroundNote } from "./automatic-background";
import { newRequestId } from "./ids";
import { addAcceptedDraft, confirmAcceptedDraft, dropQueuedMessage, markDraftUnconfirmed, noteQueuedMessage, projectionFromSnapshot, removeAcceptedDraft, type ChatProjection } from "./projection";
import { localHistoryOperation, parsePromptSlashCommand, sideQuestionOperation } from "./slash-commands";
import { CHAT_ATTACHMENT_MAX_BYTES, CHAT_ATTACHMENT_MIME_TYPES, CHAT_ATTACHMENTS_PER_MESSAGE, isLiveConversationStatus, steerRefusedRequestId } from "./types";
import type { AutomaticBackgroundFeedback, ChatCapability, ChatCommand, ChatEvent, ConversationConfiguration, ConversationSnapshot, ConversationStatus, MessageAttachment, MessageDelivery, ModelSelection, QueuedMessage, ReversibleHistoryResult } from "./types";

export type PendingAttachment = MessageAttachment & { id: string; previewUrl: string };
type PendingSave = {
  text: string;
  attachments: readonly PendingAttachment[];
  requestId: string;
  original?: QueuedMessage;
  running: boolean;
  refusal?: string;
};

function sameImages(sent: readonly PendingAttachment[], actual: readonly MessageAttachment[] = []): boolean {
  return sent.length === actual.length && sent.every(({ id, name, mimeType }, i) =>
    actual[i]?.id === id && actual[i].name === name && actual[i].mimeType === mimeType);
}

function confirmsSave(save: PendingSave, current: ChatProjection, entry?: QueuedMessage): boolean {
  const matches = (candidate: Pick<QueuedMessage, "text" | "attachments">) =>
    candidate.text === save.text && sameImages(save.attachments, candidate.attachments);
  if (entry) return !entry.editId && matches(entry);
  // Delivery keeps the prompt request; a steer can also change its dock id.
  const original = save.original;
  if (!original) return false;
  const { requestId, submissionId } = original;
  if (requestId && current.items.some(item => item.type === "user_message" && item.requestId === requestId && matches(item))) return true;
  return current.queued.some(candidate => {
    if (candidate.delivery !== "steer" || candidate.editId || !matches(candidate)) return false;
    if (submissionId) return candidate.submissionId === submissionId;
    if (requestId) return candidate.requestId === requestId;
    // Legacy projections lack both identities. An unchanged message
    // returning to the inbox would be indistinguishable from Cancel.
    return !candidate.submissionId && !candidate.requestId && !matches(original);
  });
}

export type PendingAction = "remove" | "edit" | "queue" | "steer" | "send-now" | "discard";
export type HistoryOperation = "undo" | "redo" | "revert" | "restore";
export type PendingQueueAction = { terminal?: boolean; edit?: true };
const TOO_LATE = "Too late — already delivered";

/** Whether busy ordinary text steers: held by the agent until a step boundary
 * (`steering`), or handed to the running turn at once (`immediate-steering`).
 * Either way the composer offers the same steer and queue deliveries; only
 * `steering` has pending Steer entries in the dock. */
export function steersWhileBusy(declares: (capability: ChatCapability) => boolean): boolean {
  return declares("steering") || declares("immediate-steering");
}
/** Whether a steer sent now reaches the agent rather than waiting in Uatu. An
 * inbox (`steering`) also wakes a resting session with a backlog; an
 * immediate steer only ever joins a running turn. */
export function steerReachesAgent(declares: (capability: ChatCapability) => boolean,
  at: { status: ConversationStatus | undefined; pending: number }): boolean {
  const live = isLiveConversationStatus(at.status);
  return declares("steering") && (live || at.pending > 0) || declares("immediate-steering") && live;
}
/** Where a resync swallowed by a history operation sits against the newest
 * position the page received for its conversation: at or behind it (a
 * finished visual's), or ahead of it. The stream owner classifies it. */
export type HistoryResync = "behind" | "ahead";
const messageOf = (error: unknown) => error instanceof Error ? error.message : "Chat failed";

/** Projection stays with its existing owner. These operations run synchronously;
 * committed events must be observed before any awaiting mutation can settle. */
export interface ComposerConversation {
  selected(): string | null;
  read(): ChatProjection | null;
  write(projection: ChatProjection): void;
  epoch(): number;
  cancelling(): boolean;
  declares(capability: ChatCapability): boolean;
  commands(): ChatCommand[];
  commandsAvailable(): boolean;
  reloadCommands(): Promise<boolean>;
  agentId(): string | undefined;
  refreshCommands(agentId: string): void;
  configuration(): { value: ConversationConfiguration; stage: unknown };
  consumeConfiguration(id: string, stage: unknown): void;
  /** Whether the model a message goes to can see images: the held one of the
   * edit given, otherwise the composer's choice. */
  imageSupport(edit: ComposerEdit | null): { supported: true } | { supported: false; modelName: string };
  refresh(id: string, pending?: { id: string; action: PendingQueueAction }): Promise<boolean>;
  /** A history operation on the selected conversation ended. `unanswered`: it
   * hands over a resync its reads left unanswered, which starts recovery as a
   * resync arriving now would. Either way, a recovery waiting for the
   * operation resumes. */
  historyEnded(id: string, unanswered: boolean): void;
}

/** Storage adapter owns persistence and the visible textarea, never capture or
 * restoration policy. Writes to another conversation must not touch its field.
 * A draft is its typed text and its quote attachments (the preview's marked
 * quotes, each the text preview/quote.ts formats), kept with the text. */
export interface ComposerDrafts {
  read(id: string): string;
  write(id: string, text: string): void;
  /** The draft set aside while a pending message is edited: its text with its
   * quotes after it, as quotedPrompt writes them. */
  readKept(id: string): string;
  writeKept(id: string, text: string): void;
  /** The pending message this composer is editing. It outlives a reload with
   * its text, which is the draft meanwhile. */
  readEdit(id: string): ComposerEdit | null;
  writeEdit(id: string, edit: ComposerEdit | null): void;
  readQuotes(id: string): readonly string[];
  writeQuotes(id: string, quotes: readonly string[]): void;
}
/** `model` is the one the message was sent with, which it goes to whatever the
 * composer shows meanwhile; absent, the agent chooses. */
export type ComposerEdit = { messageId: string; editId: string; model?: ModelSelection };

export type ComposerChange = "state" | "attachments" | "pending" | "projection" | "accepted" | "restored" | "draft" | "submit" | "edit" | "history";
export interface ComposerPresentation {
  changed(change: ComposerChange, id?: string): void;
  error(message: string | null, id?: string): void;
  note(message: string | null, error?: boolean): void;
  announce(message: string, error?: boolean): void;
  accepted(result: Awaited<ReturnType<ChatApiClient["prompt"]>>): void;
  heldByHold(): void;
  /** The user's own message is about to join the transcript, not the dock. */
  intoTranscript(): void;
}

/** An operation-owned, one-shot confirmation. Presentation owns showing or
 * cancelling it. False means stale/refused, so presentation must not report
 * completion or restore focus as if the mutation succeeded. */
export type ComposerConfirmation = { title: string; explanation: string; acceptLabel: string; confirm(): Promise<boolean> };
type Resources = { create(file: File): string; release(url: string): void; id(): string };
export type ComposerTransport = Pick<ChatApiClient, "prompt" | "uploadAttachment" | "attachmentUrl" | "generate" | "removeQueued" | "editQueued" | "changeDelivery" | "sendNow" | "discardUnconfirmedSteer" | "undo" | "redo" | "revert" | "restore">;

/** Browser-facing composer. Workflows below are private, not caller closures.
 * No teardown on pagehide: that event does not end the document lifetime. */
export class Composer {
  // Only browser-owned resources and operation evidence live here. Queue,
  // timeline, configuration revisions and history truth remain in the projection.
  private readonly attachments = new Map<string, PendingAttachment[]>();
  private readonly unavailable = new Map<string, MessageAttachment[]>();
  private readonly keptAttachments = new Map<string, { pending: PendingAttachment[]; unavailable: MessageAttachment[] }>();
  private readonly staging = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly reserves = new Map<string, number>();
  private readonly refusals = new Map<string, number>();
  private readonly retries = new Map<string, { text: string; requestId: string; attachments: string;
    authority: { conversationId: string; epoch: number; generation: string } }>();
  private readonly withdrawals = new Map<string, Map<string, { operation: string; entry: QueuedMessage }>>();
  private readonly actions = new Map<string, Map<string, PendingQueueAction>>();
  // Edits begun here whose hold no queue frame has shown yet: until one does,
  // a frame without it is older than the edit, not its end.
  private readonly unseenEdits = new Set<string>();
  // Edits whose attachments this page holds: begun here, or read back from
  // the queue after a reload, which keeps only the text.
  private readonly loadedEdits = new Set<string>();
  // Only an unanswered Save can be retried under the same request or
  // settled by the queue. A definite refusal survives the following refresh.
  private readonly saves = new Map<string, PendingSave>();
  private readonly unknown = new Map<string, ChatProjection["acceptedDrafts"]>();
  // Steer refusals seen for drafts not yet settled, by conversation and
  // request, with the agent's reason: a refusal can arrive before the
  // submission's receipt, or while another conversation is open.
  private readonly refusedSteers = new Map<string, Map<string, string>>();
  // Requests whose own user row has been seen, by conversation (the latest
  // few): the row settles the draft for good, so neither a receipt that
  // comes after it nor a reopen whose newest page lacks it brings it back.
  private readonly confirmedRequests = new Map<string, Set<string>>();
  private readonly notices = new AutomaticBackgroundNotices();
  private readonly answers = new Map<string, { question: string; text: string; failed?: boolean }>();
  private readonly generating = new Set<string>();
  private readonly histories = new Set<string>();
  // Resyncs swallowed during a history operation, by conversation. One
  // "behind" shares a received event's sequence (a finished visual's), so a
  // read that was already running cannot cover it by catch-up; one "ahead"
  // is the rewrite's own, which the refresh after the rewrite answers past
  // once it installs. A mark the operation leaves unanswered goes to
  // recovery when it ends.
  private readonly historyResyncs = new Map<string, HistoryResync>();
  private readonly historyRefresh = new Set<string>();
  private readonly historyRetries = new Map<string, { operation: HistoryOperation; messageId?: string; requestId: string; result?: ReversibleHistoryResult }>();
  // A held /reload refreshes its owning agent's catalogs only when its own
  // turn completes. An early completion before acceptance conservatively
  // refreshes without retiring the still-unnamed operation.
  private readonly reloads = new Map<string, Array<{ agentId: string; messageId?: string }>>();
  private readonly previews = new Set<string>();
  // Retain the old UI's global submission/history lock across conversations.
  // Per-conversation sets track operation state, not independent submission locks.
  private busy = false;
  private disposed = false;

  constructor(private readonly conversation: ComposerConversation, private readonly transport: ComposerTransport,
    private readonly drafts: ComposerDrafts, private readonly presentation: ComposerPresentation,
    private readonly resources: Resources = { create: file => URL.createObjectURL(file), release: url => URL.revokeObjectURL(url), id: newRequestId }) {}

  get submitting(): boolean { return this.busy; }
  edit(text: string): void { const id = this.conversation.selected(); if (id) this.drafts.write(id, text); }
  pendingAttachments(id = this.conversation.selected()): readonly PendingAttachment[] { return id ? this.attachments.get(id) ?? [] : []; }
  pendingQuotes(id = this.conversation.selected()): readonly string[] { return id ? this.drafts.readQuotes(id) : []; }
  /** Attaches quotes, after those already staged, to a conversation's draft. */
  attachQuotes(id: string, quotes: readonly string[]): void {
    if (!quotes.length || this.disposed) return;
    this.drafts.writeQuotes(id, [...this.drafts.readQuotes(id), ...quotes.map(quote => quote.replace(/\s+$/, ""))]);
    this.changed("attachments", id);
  }
  removeQuote(index: number): void {
    const id = this.conversation.selected(); if (!id) return;
    this.drafts.writeQuotes(id, this.drafts.readQuotes(id).filter((_, position) => position !== index));
    this.changed("attachments");
  }
  unavailableAttachments(id = this.conversation.selected()): readonly MessageAttachment[] { return id ? this.unavailable.get(id) ?? [] : []; }
  uploading(id: string): boolean { return this.staging.has(id); }
  withdrawalRetries(id: string): Pick<ReadonlySet<string>, "has"> | undefined { return this.withdrawals.get(id); }
  pendingActions(id: string): Pick<ReadonlySet<string>, "has"> | undefined { return this.actions.get(id); }
  feedback(id: string): string { return this.notices.text(id); }
  sideAnswer(id: string) { return this.answers.get(id); }
  sideGenerating(id: string): boolean { return this.generating.has(id); }
  historyBusy(id: string): boolean { return this.histories.has(id); }
  needsHistoryRefresh(id: string): boolean { return this.historyRefresh.has(id); }
  historyResync(id: string, resync: HistoryResync): boolean {
    if (!this.histories.has(id)) return false;
    this.historyResyncs.set(id, resync === "behind" || this.historyResyncs.get(id) === "behind" ? "behind" : "ahead");
    return true;
  }
  acceptedDrafts(id: string) { return [...(this.unknown.get(id) ?? [])]; }
  acceptSnapshot(snapshot: ConversationSnapshot, acceptedDrafts: ChatProjection["acceptedDrafts"]): ChatProjection {
    let current = this.protect(projectionFromSnapshot(snapshot, acceptedDrafts));
    const unknown = current.acceptedDrafts.filter(draft => draft.unconfirmed);
    if (unknown.length) boundedSet(this.unknown, current.conversationId, unknown.slice(-20), 100);
    else this.unknown.delete(current.conversationId);
    // A refusal that came while this conversation was not open is in its
    // history: it settles the draft it names now.
    const drafts = new Set(current.acceptedDrafts.map(draft => draft.requestId));
    for (const item of snapshot.items) {
      const refused = steerRefusedRequestId(item);
      if (refused && drafts.has(refused) && item.type === "notice") this.noteSteerRefusal(current.conversationId, refused, item.message);
    }
    current = this.settleRefusedSteers(current.conversationId, current);
    for (const item of snapshot.items) if (item.type === "user_message" && item.requestId) this.noteConfirmed(current.conversationId, item.requestId);
    current = this.dropConfirmed(current.conversationId, current);
    this.historyRefresh.delete(current.conversationId);
    this.reconcileEdit(current);
    return current;
  }
  /** Called only after the projection owner classified the event. The module
   * consumes positive settlement evidence, never infers it from queue absence. */
  observe(event: ChatEvent, applied: boolean): void {
    if (event.type === "conversation.status") this.statusChanged(event.conversationId, event.status);
    // A refusal is evidence however the projection classified its event.
    const refused = event.type === "item.upsert" ? steerRefusedRequestId(event.item) : undefined;
    if (refused && event.type === "item.upsert" && event.item.type === "notice") {
      this.noteSteerRefusal(event.conversationId, refused, event.item.message);
      this.settleRefusedSteers(event.conversationId);
    }
    if (event.type === "item.upsert" && event.item.type === "user_message" && event.item.requestId) {
      this.noteConfirmed(event.conversationId, event.item.requestId);
      this.dropConfirmed(event.conversationId);
    }
    if (!applied) return;
    if (event.type === "conversation.queue" && (event.change.kind === "removed" || event.change.kind === "delivered")) this.terminal(event.conversationId, event.change.messageId);
    if (event.type === "conversation.queue") {
      if ((event.change.kind === "removed" || event.change.kind === "delivered") && this.editing(event.conversationId)?.messageId === event.change.messageId) this.unseenEdits.delete(this.editing(event.conversationId)!.editId);
      const current = this.conversation.read();
      if (current?.conversationId === event.conversationId) this.reconcileEdit(current);
    }
    if (event.type === "conversation.queue" || event.type === "item.upsert") this.update(event.conversationId, current => this.protect(current));
  }
  checkedSnapshot(id: string, snapshot: ConversationSnapshot, pending?: { id: string; action: PendingQueueAction }): ConversationSnapshot {
    if (!pending) return snapshot;
    if (snapshot.conversation.id !== id || !Array.isArray(snapshot.queued)) throw new Error("Pending status check did not include the conversation queue.");
    return pending.action.terminal ? { ...snapshot, queued: snapshot.queued.filter(entry => entry.id !== pending.id) } : snapshot;
  }
  private terminal(id: string, messageId: string): void {
    const action = this.actions.get(id)?.get(messageId);
    if (action) action.terminal = true;
    const entries = this.withdrawals.get(id);
    const notice = entries?.get(messageId);
    if (notice) this.notices.record(id, notice.operation, "not-needed");
    entries?.delete(messageId);
    if (!entries?.size) this.withdrawals.delete(id);
  }
  private statusChanged(id: string, status: ChatProjection["status"]): void {
    const reloads = this.reloads.get(id);
    if (!reloads || status !== "completed" && status !== "failed" && status !== "interrupted") return;
    const queued = new Set(this.conversation.read()?.queued.map(entry => entry.id));
    const index = reloads.findIndex(entry => entry.messageId === undefined || !queued.has(entry.messageId));
    const reload = reloads[index];
    if (!reload) return;
    if (reload.messageId !== undefined) reloads.splice(index, 1);
    if (!reloads.length) this.reloads.delete(id);
    if (status === "completed") this.conversation.refreshCommands(reload.agentId);
  }
  /** The pending message whose text the composer holds, if one is being edited. */
  editing(id = this.conversation.selected()): ComposerEdit | null { return id ? this.drafts.readEdit(id) : null; }
  /** An edit ends without this composer when its message leaves the queue or
   * another client takes the edit over. The text written here is never lost. */
  private reconcileEdit(current: ChatProjection): void {
    const id = current.conversationId, edit = this.editing(id), save = this.saves.get(id);
    if (!edit) return;
    const entry = current.queued.find(candidate => candidate.id === edit.messageId);
    if (entry?.editId === edit.editId) {
      this.unseenEdits.delete(edit.editId);
      if (!this.loadedEdits.has(edit.editId)) {
        this.loadedEdits.add(edit.editId);
        this.loadAttachments(id, entry.attachments);
        this.changed("restored", id);
      }
      return;
    }
    if (save?.running || this.unseenEdits.has(edit.editId)) return;
    if (save && !save.refusal && confirmsSave(save, current, entry)) {
      // The failed response put the captured prompt ahead of any newer work.
      // Undo only the intact prefixes from merge, never a rewritten draft.
      const { text, quotes } = splitQuotedPrompt(save.text);
      const draft = this.drafts.read(id), currentQuotes = this.drafts.readQuotes(id);
      if (text.trim() && (draft === text || draft.startsWith(`${text}\n`))) this.drafts.write(id, draft.slice(text.length + 1));
      if (quotes.length && quotes.every((quote, i) => currentQuotes[i] === quote)) this.drafts.writeQuotes(id, currentQuotes.slice(quotes.length));
      this.endEdit(id, save);
      this.presentation.error(null, id);
      return;
    }
    this.drafts.writeEdit(id, null);
    this.saves.delete(id);
    this.changed("projection", id);
    this.presentation.error(save?.refusal ?? (entry?.editId ? "This message is now being edited somewhere else. Your text stays here as a draft."
      : entry ? "The edit was ended somewhere else. Your text stays here as a draft."
      : "The message you were editing is no longer in the queue. Your text stays here as a draft."), id);
  }
  /** The edited content leaves the composer, and a kept draft has it again.
   * Images attached after a save took its own (`saved`) are part of that draft. */
  private endEdit(id: string, saved?: PendingSave): void {
    const edit = this.editing(id);
    if (edit) { this.unseenEdits.delete(edit.editId); this.loadedEdits.delete(edit.editId); }
    this.drafts.writeEdit(id, null);
    this.saves.delete(id);
    const draft = saved ? this.written(id) : "";
    this.drafts.write(id, ""); this.drafts.writeQuotes(id, []);
    const newer = this.pendingAttachments(id).filter(entry => saved && !saved.attachments.includes(entry));
    for (const entry of this.pendingAttachments(id)) if (!newer.includes(entry)) this.release(entry.previewUrl);
    this.putAttachments(id, []); this.putUnavailable(id, []);
    this.returnKeptDraft(id);
    if (newer.length) this.putAttachments(id, [...this.pendingAttachments(id), ...newer]);
    if (draft) this.merge(id, draft);
    this.changed("restored", id);
  }
  /** Release just this server hold, without touching either local draft. */
  private async releaseEdit(id: string, edit: ComposerEdit): Promise<void> {
    const requestId = this.resources.id();
    try {
      await this.repeatUnanswered(() => this.transport.editQueued(id, edit.messageId, requestId, { action: "cancel", editId: edit.editId }));
    } catch (error) {
      // Refused: the edit had already ended, which is what Cancel asks for.
      if (!(error instanceof ChatTransportError && error.status === 409)) throw error;
    }
    if (this.disposed) return;
    this.update(id, p => ({ ...p, queued: p.queued.map(entry => entry.id === edit.messageId && entry.editId === edit.editId ? { ...entry, editId: undefined } : entry) }));
  }
  /** Leaves the pending message as it was, free to be delivered again. */
  async cancelEdit(id = this.conversation.selected()): Promise<void> {
    const edit = this.editing(id);
    if (!id || !edit || this.busy || this.disposed) return;
    this.busy = true; this.changed();
    try {
      await this.releaseEdit(id, edit);
    } catch (error) {
      if (!this.disposed) this.presentation.error(`${messageOf(error)}. The message is still being edited.`, id);
      return;
    } finally { this.busy = false; this.changed(); }
    if (this.disposed) return;
    this.presentation.error(null, id); this.presentation.note(null);
    // An image still on its way belonged to the edit, not to the draft that returns.
    if (this.staging.has(id)) this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.endEdit(id);
  }
  // Ending an edit is receipt-keyed and changes one entry once, so an
  // unanswered request can be repeated under the same identity.
  private async repeatUnanswered<T>(request: () => Promise<T>): Promise<T> {
    try { return await request(); }
    catch (error) {
      if (this.disposed || !(error instanceof ChatConnectionInterruptedError || error instanceof ChatTransportError && error.status === undefined)) throw error;
      return request();
    }
  }
  private async saveEdit(id: string, edit: ComposerEdit, text: string): Promise<void> {
    const attachments = this.pendingAttachments(id), last = this.saves.get(id);
    const staged = attachments.map(({ id, name, mimeType }) => ({ id, name, mimeType }));
    const requestId = last?.text === text && !last.refusal && sameImages(last.attachments, attachments) ? last.requestId : this.resources.id();
    const original = this.conversation.read()?.queued.find(entry => entry.id === edit.messageId);
    const save: PendingSave = { text, attachments, requestId, original, running: true };
    this.saves.set(id, save);
    this.presentation.note("Saving...");
    try {
      await this.repeatUnanswered(() => this.transport.editQueued(id, edit.messageId, save.requestId, { action: "save", editId: edit.editId, text, ...(staged.length ? { attachments: staged } : {}) }));
      if (this.disposed) return;
      this.update(id, p => ({ ...p, queued: p.queued.map(entry => entry.id === edit.messageId && entry.editId === edit.editId ? { ...entry, editId: undefined, text, attachments: staged.length ? staged : undefined } : entry) }));
      this.presentation.error(null, id); this.presentation.note(null);
      this.endEdit(id, save);
    } catch (error) {
      if (this.disposed) return;
      save.running = false;
      // The queue may already have confirmed this Save while its response
      // was pending. Don't restore the saved payload or wait for another frame.
      const current = this.conversation.read();
      const unanswered = error instanceof ChatTransportError && (error.status === undefined || error.status >= 500);
      if (unanswered && current?.conversationId === id && !this.unseenEdits.has(edit.editId)
        && confirmsSave(save, current, current.queued.find(entry => entry.id === edit.messageId))) {
        this.presentation.error(null, id); this.presentation.note(null);
        this.endEdit(id, save);
        return;
      }
      this.merge(id, text);
      const message = `${messageOf(error)}. Your changes are not saved yet.`;
      if (error instanceof ChatTransportError && error.status === 409) save.refusal = message;
      this.presentation.error(message, id); this.presentation.note(null); this.presentation.announce(message, true);
      this.changed("restored", id);
      // A refusal can mean the edit is over; the queue as it stands says so.
      // That read is newer than the edit's begin, seen in a queue frame or not.
      if (save.refusal) { this.unseenEdits.delete(edit.editId); await this.conversation.refresh(id); }
    }
  }
  /** Whether another draft waits behind the one being written. */
  hasKeptDraft(id = this.conversation.selected()): boolean { return id !== null && (this.drafts.readKept(id).trim() !== "" || this.keptAttachments.has(id)); }
  /** The draft as one prompt: its typed text with its quotes. */
  private written(id: string): string { return quotedPrompt(this.drafts.read(id), this.drafts.readQuotes(id)); }
  private blank(id: string): boolean { return !this.drafts.read(id).trim() && !this.drafts.readQuotes(id).length && !this.pendingAttachments(id).length && !this.unavailableAttachments(id).length; }
  /** Trades the draft being written for the kept one; either may be empty. */
  swapKeptDraft(id = this.conversation.selected()): void {
    if (!id || this.editing(id) || !this.hasKeptDraft(id)) return;
    if (this.staging.has(id)) { this.presentation.error("Wait for the images to upload, then switch drafts.", id); return; }
    this.exchangeKept(id);
    this.changed("edit", id);
  }
  private exchangeKept(id: string): void {
    const written = this.written(id), returning = splitQuotedPrompt(this.drafts.readKept(id)), kept = this.keptAttachments.get(id);
    const pending = [...this.pendingAttachments(id)], unavailable = [...this.unavailableAttachments(id)];
    this.drafts.write(id, returning.text); this.drafts.writeQuotes(id, returning.quotes);
    this.drafts.writeKept(id, written.trim() ? written : "");
    this.putAttachments(id, kept?.pending ?? []); this.putUnavailable(id, kept?.unavailable ?? []);
    if (pending.length || unavailable.length) this.keptAttachments.set(id, { pending, unavailable }); else this.keptAttachments.delete(id);
  }
  /** Once the message is on its way, the kept draft has the composer again. */
  private returnKeptDraft(id: string): void {
    if (!this.hasKeptDraft(id) || !this.blank(id)) return;
    this.exchangeKept(id);
    this.changed("restored", id);
  }
  private converted(current: ChatProjection, entry: QueuedMessage): boolean {
    return !!entry.submissionId && !current.queued.some(candidate => candidate.id === entry.id)
      && current.queued.some(candidate => candidate.submissionId === entry.submissionId && candidate.delivery === "queue" && !candidate.unconfirmed);
  }
  private protect(current: ChatProjection): ChatProjection {
    const withdrawals = this.withdrawals.get(current.conversationId);
    if (!withdrawals) return current;
    const queued = [...current.queued];
    for (const [id, notice] of withdrawals) {
      if (current.items.some(item => item.id === `message:${id}`) || this.converted(current, notice.entry)) this.terminal(current.conversationId, id);
      else if (!queued.some(entry => entry.id === id)) queued.push(notice.entry);
    }
    return { ...current, queued: queued.map(entry => withdrawals.has(entry.id) ? { ...entry, unconfirmed: true as const } : entry) };
  }
  private update(id: string, update: (current: ChatProjection) => ChatProjection): void {
    const current = this.conversation.read();
    if (current?.conversationId === id) this.conversation.write(update(current));
  }
  private changed(change: ComposerChange = "state", id?: string): void { if (!this.disposed) this.presentation.changed(change, id); }
  private putAttachments(id: string, entries: PendingAttachment[]): void { if (entries.length) this.attachments.set(id, entries); else this.attachments.delete(id); }
  private putUnavailable(id: string, entries: MessageAttachment[]): void { if (entries.length) this.unavailable.set(id, entries); else this.unavailable.delete(id); }
  noteAttachmentRefusal(id: string, count = 1): void { if (count > 0) this.refusals.set(id, (this.refusals.get(id) ?? 0) + count); }
  removeAttachment(entry: MessageAttachment): void {
    const id = this.conversation.selected(); if (!id) return;
    const available = this.attachments.get(id) ?? [];
    if (available.includes(entry as PendingAttachment)) {
      this.release((entry as PendingAttachment).previewUrl);
      this.putAttachments(id, available.filter(candidate => candidate !== entry));
    } else this.putUnavailable(id, (this.unavailable.get(id) ?? []).filter(candidate => candidate !== entry));
    this.changed("attachments");
  }
  private release(url: string): void { if (this.previews.delete(url)) this.resources.release(url); }
  async attach(files: readonly File[]): Promise<void> {
    const id = this.conversation.selected();
    if (!id || !files.length || !this.conversation.declares("attachments") || this.disposed) return;
    const edit = this.editing(id), support = this.conversation.imageSupport(edit);
    if (!support.supported) { this.presentation.error(edit ? `This message goes to ${support.modelName}, which cannot see images.` : `${support.modelName} cannot see images. Pick a model with image support to attach.`); return; }
    const generation = this.generations.get(id) ?? 0;
    const task = (this.staging.get(id) ?? Promise.resolve()).then(async () => {
      for (const file of files) {
        if (this.disposed || (this.generations.get(id) ?? 0) !== generation) return;
        if ((this.attachments.get(id)?.length ?? 0) + (this.reserves.get(id) ?? 0) >= CHAT_ATTACHMENTS_PER_MESSAGE) {
          this.presentation.error(`A message can carry at most ${CHAT_ATTACHMENTS_PER_MESSAGE} images.`, id); this.noteAttachmentRefusal(id); break;
        }
        let refusal: string | undefined;
        if (file.type && !(CHAT_ATTACHMENT_MIME_TYPES as readonly string[]).includes(file.type.toLowerCase())) refusal = `${file.name || "That file"} is not a supported image (PNG, JPEG, GIF, WebP).`;
        else if (file.size > CHAT_ATTACHMENT_MAX_BYTES) refusal = `${file.name || "That image"} is larger than the ${Math.round(CHAT_ATTACHMENT_MAX_BYTES / (1024 * 1024))} MiB limit.`;
        if (refusal) { this.presentation.error(refusal, id); this.noteAttachmentRefusal(id); continue; }
        try {
          const stored = await this.transport.uploadAttachment(id, file);
          if (this.disposed || (this.generations.get(id) ?? 0) !== generation) return;
          let name = file.name.trim() ? file.name : "image";
          while (new TextEncoder().encode(name).length > 200) name = name.slice(0, -1);
          if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
          const previewUrl = this.resources.create(file);
          this.previews.add(previewUrl);
          this.putAttachments(id, [...this.pendingAttachments(id), { id: stored.id, name: name || "image", mimeType: stored.mimeType, previewUrl }]);
        } catch (error) { this.presentation.error(`Could not attach ${file.name || "image"}: ${messageOf(error)}`, id); this.noteAttachmentRefusal(id); }
      }
    });
    this.staging.set(id, task); this.changed();
    try { await task; } finally { if (this.staging.get(id) === task) this.staging.delete(id); }
    this.changed("attachments");
  }
  private noteConfirmed(id: string, requestId: string): void {
    const known = new Set(this.confirmedRequests.get(id));
    known.delete(requestId); known.add(requestId);
    for (const oldest of known) { if (known.size <= 50) break; known.delete(oldest); }
    boundedSet(this.confirmedRequests, id, known, 100);
  }
  /** Drafts whose own row was seen are settled: dropped from the retained
   * copies and from the open projection, or from `current` when given. */
  private dropConfirmed(id: string): void;
  private dropConfirmed(id: string, current: ChatProjection): ChatProjection;
  private dropConfirmed(id: string, current?: ChatProjection): ChatProjection | void {
    const confirmed = this.confirmedRequests.get(id);
    if (!confirmed?.size) return current;
    const pending = this.unknown.get(id) ?? [];
    const rest = pending.filter(draft => !confirmed.has(draft.requestId));
    if (rest.length !== pending.length) { if (rest.length) boundedSet(this.unknown, id, rest, 100); else this.unknown.delete(id); }
    const settle = (projection: ChatProjection) => projection.acceptedDrafts.some(draft => confirmed.has(draft.requestId))
      ? { ...projection, acceptedDrafts: projection.acceptedDrafts.filter(draft => !confirmed.has(draft.requestId)) }
      : projection;
    if (current) return settle(current);
    this.update(id, settle);
  }
  private noteSteerRefusal(id: string, requestId: string, reason: string): void {
    const known = this.refusedSteers.get(id) ?? new Map<string, string>();
    known.delete(requestId); known.set(requestId, reason);
    for (const oldest of known.keys()) { if (known.size <= 20) break; known.delete(oldest); }
    boundedSet(this.refusedSteers, id, known, 100);
  }
  /** The agent refused a steer it was sent: each unconfirmed draft it names
   * returns to the composer with the reason. Without `current` the open
   * projection is updated; with it (a snapshot being installed), that one is
   * returned settled. */
  private settleRefusedSteers(id: string): void;
  private settleRefusedSteers(id: string, current: ChatProjection): ChatProjection;
  private settleRefusedSteers(id: string, current?: ChatProjection): ChatProjection | void {
    const refused = this.refusedSteers.get(id);
    const pending = this.unknown.get(id) ?? [];
    const settled = refused ? pending.filter(draft => refused.has(draft.requestId)) : [];
    if (!refused || !settled.length) return current;
    const rest = pending.filter(draft => !refused.has(draft.requestId));
    if (rest.length) boundedSet(this.unknown, id, rest, 100); else this.unknown.delete(id);
    for (const draft of settled) {
      const reason = refused.get(draft.requestId)!;
      refused.delete(draft.requestId);
      if (current) current = removeAcceptedDraft(current, draft.requestId);
      else this.update(id, p => removeAcceptedDraft(p, draft.requestId));
      this.giveBack(id, draft.text);
      this.changed("restored", id);
      this.presentation.error(`${reason}. Draft restored.`, id);
    }
    if (!refused.size) this.refusedSteers.delete(id);
    return current;
  }

  /** A send stopped before dispatch: its prompt returns to the draft, and the
   * views redraw it (the attachment strip was cleared on submit). */
  private restore(id: string, prompt: string): void {
    this.merge(id, prompt);
    this.changed("restored", id);
  }
  /** Returns a sent prompt to the draft ahead of anything newer: its typed
   * text, and the quotes it carried as quote attachments again. */
  private merge(id: string, prompt: string): void {
    const { text, quotes } = splitQuotedPrompt(prompt);
    if (quotes.length) this.drafts.writeQuotes(id, [...quotes, ...this.drafts.readQuotes(id)]);
    if (!text.trim()) return;
    const newer = this.drafts.read(id);
    this.drafts.write(id, newer.trim() ? `${text}\n${newer}` : text);
  }
  /** What was on its way comes back to the draft it was written in. A queued
   * message opened for editing since has the composer: then that is the kept one. */
  private giveBack(id: string, text: string, from: ComposerEdit | null = null, pending: PendingAttachment[] = [], unavailable: MessageAttachment[] = []): void {
    const edit = this.editing(id);
    if (!edit || edit.editId === from?.editId) {
      if (pending.length) this.putAttachments(id, [...pending, ...this.pendingAttachments(id)]);
      if (unavailable.length) this.putUnavailable(id, [...unavailable, ...this.unavailableAttachments(id)]);
      this.merge(id, text);
      return;
    }
    const newer = splitQuotedPrompt(this.drafts.readKept(id)), returned = splitQuotedPrompt(text), kept = this.keptAttachments.get(id);
    if (text.trim()) this.drafts.writeKept(id, quotedPrompt([returned.text, newer.text].filter(part => part.trim()).join("\n"), [...returned.quotes, ...newer.quotes]));
    if (pending.length || unavailable.length) this.keptAttachments.set(id, { pending: [...pending, ...kept?.pending ?? []], unavailable: [...unavailable, ...kept?.unavailable ?? []] });
  }
  private recordBackground(id: string, operation: string, result: AutomaticBackgroundFeedback, action: string, text: string): void {
    if (result.automaticBackground === "unknown") { void this.checkUnknown(id, operation, action, text, "automatic backgrounding"); return; }
    if (result.automaticBackground && result.automaticBackground !== "accepted" && result.automaticBackground !== "not-needed") this.notices.unconfirmed(id, operation, `${actionOrigin(action, text)}: ${automaticBackgroundNote(result.automaticBackground)}`);
    else this.notices.record(id, operation, result.automaticBackground);
    this.changed();
  }
  private async checkUnknown(id: string, operation: string, action: string, text: string, subject = "acceptance"): Promise<void> {
    this.notices.unconfirmed(id, operation, action, text, subject); this.changed();
    const available = await this.conversation.refresh(id);
    this.notices.checked(id, operation, available); this.changed();
  }
  async submit(options: { delivery?: MessageDelivery; byHold?: boolean } = {}): Promise<void> {
    const current = this.conversation.read();
    if (!current) { this.presentation.note("Conversation history is not loaded. Nothing was sent; your draft was kept. Use Retry read or select another conversation.", true); return; }
    if (this.busy || this.conversation.cancelling() || this.disposed) return;
    const id = current.conversationId, text = this.drafts.read(id);
    const side = sideQuestionOperation(text);
    if (this.editing(id) && (side || localHistoryOperation(text, this.conversation.commands(), this.conversation.declares("reversible-history")))) {
      this.presentation.error(`${text.trim().split(/\s/)[0]} cannot wait in the queue. Change the text, or cancel the edit.`, id);
      return;
    }
    if (side) { await this.askSide(id, text, side.question); return; }
    const history = localHistoryOperation(text, this.conversation.commands(), this.conversation.declares("reversible-history"));
    if (history) {
      if (!this.conversation.commandsAvailable()) {
        this.busy = true; this.presentation.note("Reloading commands..."); this.changed();
        const loaded = await this.conversation.reloadCommands(); this.busy = false;
        if (!loaded) { const message = `Chat commands could not be loaded. Submit /${history} again to retry; the command and attachments were kept.`; this.presentation.error(message, id); this.presentation.note(this.conversation.selected() === id ? message : null); this.changed(); return; }
        if (this.conversation.selected() !== id) { this.changed(); return; }
      }
      await this.history(history, id); return;
    }
    const quotes = this.drafts.readQuotes(id);
    // A command takes arguments, not quotes: flattened into its arguments
    // they would be dropped by a command that ignores them. Like images
    // (refused at admission), quotes keep a command from being sent.
    if (quotes.length && text.startsWith("/") && !this.conversation.commandsAvailable()) {
      this.busy = true; this.presentation.note("Reloading commands..."); this.changed();
      const loaded = await this.conversation.reloadCommands(); this.busy = false;
      if (!loaded) { const message = "Chat commands could not be loaded, so Uatu cannot tell whether this is a command, which cannot carry quotes. Send again to retry; the message and quotes were kept."; this.presentation.error(message, id); this.presentation.note(this.conversation.selected() === id ? message : null); this.changed(); return; }
      if (this.conversation.selected() !== id) { this.changed(); return; }
      // The draft stayed editable while the list loaded: what was submitted
      // is no longer what the draft says, so nothing is sent or cleared.
      const now = this.drafts.readQuotes(id);
      if (this.drafts.read(id) !== text || now.length !== quotes.length || now.some((quote, index) => quote !== quotes[index])) {
        this.presentation.note("Your message changed while chat commands loaded. Nothing was sent; send again when it is ready."); this.changed(); return;
      }
      // Busy is over: the views re-enable Send before any refusal below.
      this.presentation.note(null); this.changed();
    }
    const command = quotes.length ? parsePromptSlashCommand(text, this.conversation.commands()) : undefined;
    if (command) { this.presentation.error(`/${command.name} is a command and cannot carry quotes. Nothing was sent. Remove the quotes to run it, or send them in a message without the command.`, id); return; }
    if (!text.trim() && !quotes.length && !this.pendingAttachments(id).length && !this.staging.has(id)) return;
    // The prompt route's limit, checked on what would be sent: the typed
    // text and the quotes after it. Nothing is cleared.
    const bytes = new TextEncoder().encode(quotedPrompt(text, quotes)).length;
    if (bytes > CHAT_PROMPT_BYTES) {
      const size = (value: number) => `${Math.ceil(value / 1024)} KiB`;
      this.presentation.error(`This message is too large to send: ${size(bytes)}${quotes.length ? " with its quotes" : ""}, and the limit is ${size(CHAT_PROMPT_BYTES)}. ${quotes.length ? "Remove a quote or shorten the text" : "Shorten the text"}, then send again.`, id);
      return;
    }
    await this.send(id, quotedPrompt(text, quotes), options);
  }
  /** `text` is the whole prompt: the typed text with the draft's quotes. */
  private async send(id: string, text: string, options: { delivery?: MessageDelivery; byHold?: boolean }): Promise<void> {
    const refusals = this.refusals.get(id) ?? 0, edit = this.editing(id);
    // Clear before any yield: edits while uploads drain belong to the next draft.
    this.busy = true; this.presentation.error(null); this.drafts.write(id, ""); this.drafts.writeQuotes(id, []); this.changed("draft", id); this.changed("attachments", id);
    try {
      let tail = this.staging.get(id);
      if (tail) {
        this.presentation.note("Uploading images...");
        while (tail) { await tail.catch(() => undefined); const next = this.staging.get(id); tail = next === tail ? undefined : next; }
        if (this.disposed) return;
        if (this.conversation.read()?.conversationId !== id) { this.giveBack(id, text, edit); this.changed("restored", id); return; }
      }
      // Written to change a queued message, it is not sent as one of its own
      // when that edit ended while its images were on their way.
      if (this.editing(id)?.editId !== edit?.editId) { this.giveBack(id, text, edit); this.changed("restored", id); this.presentation.note("Message not sent; draft kept"); return; }
      if ((this.refusals.get(id) ?? 0) !== refusals) { this.restore(id, text); this.presentation.note("Message not sent; draft kept"); return; }
      if (!text.trim() && !this.pendingAttachments(id).length) { if (!this.drafts.read(id).trim() && text) this.drafts.write(id, text); return; }
      const support = this.conversation.imageSupport(edit);
      if (!support.supported && this.pendingAttachments(id).length) { this.restore(id, text); this.presentation.error(edit ? `This message goes to ${support.modelName}, which cannot see images. Remove them to save.` : `${support.modelName} cannot see images. Remove them or pick a model with image support.`); return; }
      await (edit ? this.saveEdit(id, edit, text) : this.dispatch(id, text, options));
    } finally { this.busy = false; if (!this.editing(id)) this.returnKeptDraft(id); this.changed(); }
  }
  private async dispatch(id: string, text: string, options: { delivery?: MessageDelivery; byHold?: boolean }): Promise<void> {
    const staged = [...this.pendingAttachments(id)], missing = [...this.unavailableAttachments(id)];
    const refs = staged.map(({ id, name, mimeType }) => ({ id, name, mimeType }));
    // Captured attachments still consume draft capacity until accepted or
    // restored; otherwise intake during a refusal could create an unsendable draft.
    this.reserves.set(id, (this.reserves.get(id) ?? 0) + staged.length);
    const releaseReserve = () => { const count = (this.reserves.get(id) ?? 0) - staged.length; if (count > 0) this.reserves.set(id, count); else this.reserves.delete(id); };
    const key = staged.map(entry => entry.id).join("\n"), retry = this.retries.get(id);
    const retried = retry?.text === text && retry.attachments === key;
    const requestId = retried ? retry!.requestId : this.resources.id();
    const { value: configuration, stage } = this.conversation.configuration();
    const current = this.conversation.read()!;
    const epoch = this.conversation.epoch(), queueRevision = current.queueRevision, configurationRevision = current.configurationRevision;
    // Retrying the same logical request can return a cached acceptance. It
    // does not renew the original attempt's permission to insert a message.
    const authority = retried ? retry!.authority : { conversationId: id, epoch, generation: current.generation };
    const declares = (capability: ChatCapability) => this.conversation.declares(capability);
    const steers = steersWhileBusy(declares);
    const delivery = steers ? refs.length ? "queue" : options.delivery ?? "steer" : undefined;
    // A steer that would not reach the agent now is dispatched or held by the
    // workspace like any other submission.
    const nativeSteer = steers && !parsePromptSlashCommand(text, this.conversation.commands())
      && (declares("steering") && current.reversibleHistory?.staged === true
        || delivery === "steer" && steerReachesAgent(declares, { status: current.status, pending: current.queued.length }));
    this.update(id, p => addAcceptedDraft(p, { requestId, messageId: `pending:${requestId}`, text, ...(refs.length ? { attachments: refs } : {}) }));
    // Held for later, it shows in the dock and the reader stays where they are.
    // A resting conversation with a backlog holds it too, unless a steer wakes the agent.
    const joins = isLiveConversationStatus(current.status) ? nativeSteer && !declares("steering")
      : nativeSteer || current.reversibleHistory?.staged === true || current.queued.length === 0;
    if (joins) this.presentation.intoTranscript();
    this.putAttachments(id, []); this.putUnavailable(id, []); this.presentation.note("Sending..."); this.changed("submit", id);
    const agentId = this.conversation.agentId();
    const reload = agentId && /^\/reload(?:\s|$)/.test(text.trim()) ? { agentId } as { agentId: string; messageId?: string } : undefined;
    if (reload) this.reloads.set(id, [...(this.reloads.get(id) ?? []), reload]);
    const retireReload = () => {
      if (!reload) return;
      const rest = (this.reloads.get(id) ?? []).filter(entry => entry !== reload);
      if (rest.length) this.reloads.set(id, rest); else this.reloads.delete(id);
    };
    try {
      const accepted = await this.transport.prompt(id, requestId, text, configuration.model, configuration.mode, configuration.variant, refs.length ? refs : undefined, delivery);
      if (this.disposed) return;
      if (accepted.awaitingConfirmation) {
        // Sent to the agent, confirmed later (D9): kept as an unconfirmed
        // draft that its row or a refusal settles, never resent.
        this.retries.delete(id);
        this.presentation.accepted(accepted);
        const draft = { requestId, messageId: `pending:${requestId}`, text, ...(refs.length ? { attachments: refs } : {}), unconfirmed: true as const, awaiting: true as const };
        boundedSet(this.unknown, id, [...(this.unknown.get(id) ?? []).filter(entry => entry.requestId !== requestId), draft].slice(-20), 100);
        this.update(id, p => ({ ...p, acceptedDrafts: p.acceptedDrafts.map(entry => entry.requestId === requestId ? draft : entry) }));
        this.changed("accepted", id);
        this.presentation.note(null); this.presentation.error(null, id);
        for (const entry of staged) this.release(entry.previewUrl);
        // Its refusal, or its row, may have come before this receipt.
        this.settleRefusedSteers(id);
        this.dropConfirmed(id);
        return;
      }
      if (reload) { reload.messageId = accepted.messageId; if (!accepted.pending && accepted.operation !== "reload") retireReload(); }
      this.retries.delete(id);
      if (accepted.delivery !== "steer") this.conversation.consumeConfiguration(id, stage);
      this.presentation.accepted(accepted);
      this.update(id, p => {
        if (accepted.delivery !== "steer" && !retried && this.conversation.epoch() === epoch && p.configurationRevision === configurationRevision) p = { ...p, configuration: accepted.configuration };
        // Receipts bridge only a fresh acceptance. A replacement snapshot can
        // exclude a message without streaming its removal (bulk resync), so a
        // pre-replacement direct acknowledgement may settle the draft and
        // confirm a present row, but cannot recreate an absent one.
        return accepted.pending
          ? !retried && this.conversation.epoch() === epoch ? noteQueuedMessage(p, { id: accepted.messageId, text, queuedAt: Date.now(), delivery: accepted.delivery, requestId, ...(refs.length ? { attachments: refs } : {}) }, queueRevision) : removeAcceptedDraft(p, requestId)
          : confirmAcceptedDraft(p, { requestId, messageId: accepted.messageId, text, ...(refs.length ? { attachments: refs } : {}) }, { insert: accepted.operation !== "reload"
            && p.conversationId === authority.conversationId && this.conversation.selected() === authority.conversationId
            && this.conversation.epoch() === authority.epoch && p.generation === authority.generation });
      });
      this.changed("accepted", id);
      this.presentation.note(null);
      if (options.byHold && accepted.pending && accepted.delivery === "queue") this.presentation.heldByHold();
      this.recordBackground(id, requestId, accepted, "Steer", text); this.presentation.error(null, id);
      for (const entry of staged) this.release(entry.previewUrl);
    } catch (error) {
      if (this.disposed) return;
      retireReload();
      const unknown = error instanceof ChatTransportError && error.code === "operation_outcome_unknown" || nativeSteer && (error instanceof ChatConnectionInterruptedError || error instanceof ChatTransportError && (error.status === undefined || error.status >= 500));
      if (unknown) {
        // The operation may have applied. Retain original identity and refs as
        // uncertain input, not a restored draft that invites another submission.
        this.retries.delete(id);
        const draft = { requestId, messageId: `pending:${requestId}`, text, ...(refs.length ? { attachments: refs } : {}), unconfirmed: true as const };
        const retained = [...(this.unknown.get(id) ?? []).filter(entry => entry.requestId !== requestId), draft].slice(-20);
        boundedSet(this.unknown, id, retained, 100);
        this.update(id, p => { p = markDraftUnconfirmed(p, requestId); const ids = new Set(retained.map(entry => entry.requestId)); return { ...p, acceptedDrafts: p.acceptedDrafts.filter(entry => !entry.unconfirmed || ids.has(entry.requestId)) }; });
        this.changed("projection", id);
        for (const entry of staged) this.release(entry.previewUrl);
        this.settleRefusedSteers(id);
        this.dropConfirmed(id);
        void this.checkUnknown(id, requestId, `Steer (${requestId})`, text);
      } else {
        const message = messageOf(error); this.presentation.announce(message, true);
        this.retries.set(id, { text, requestId, attachments: key, authority });
        this.update(id, p => removeAcceptedDraft(p, requestId)); this.giveBack(id, text, null, staged, missing);
        this.changed("restored", id);
        this.presentation.error(`${message}. Draft restored.`, id); this.presentation.note("Message not accepted; draft restored");
      }
    } finally { releaseReserve(); }
  }

  private async askSide(id: string, captured: string, question: string): Promise<void> {
    if (!this.conversation.declares("side-generation")) { this.presentation.error("/btw side answers are not supported by this agent. Nothing was sent."); return; }
    if (!question) { this.presentation.error("Add a side question after /btw. Nothing was sent."); return; }
    if (this.pendingAttachments(id).length || this.staging.has(id) || this.drafts.readQuotes(id).length) { this.presentation.error("/btw uses existing conversation context only. Remove pending images and quotes before asking a side question."); return; }
    if (this.generating.has(id)) { this.presentation.error("A side answer is already in progress for this conversation."); return; }
    this.generating.add(id); this.drafts.write(id, ""); this.presentation.error(null); this.changed("draft", id);
    try { const answer = await this.transport.generate(id, this.resources.id(), question); if (!this.disposed) boundedSet(this.answers, id, { question, text: answer.text }, 200); }
    catch (error) {
      if (this.disposed) return;
      const failure = `Side answer failed: ${messageOf(error)}. No conversation message was sent. No automatic retry was made.`;
      boundedSet(this.answers, id, { question, text: failure, failed: true }, 200);
      if (this.editing(id) || !this.drafts.read(id)) this.giveBack(id, captured);
      this.presentation.error(failure, id);
    } finally { this.generating.delete(id); this.changed(); }
  }

  private editBlocked(id: string): string | undefined {
    if (this.staging.has(id)) return "Wait for the images to upload, then edit the pending message.";
    if (!this.blank(id) && this.hasKeptDraft(id)) return "Send or clear the message you are writing first. Another draft is already kept.";
  }

  /** Confirmation questions are synchronous, preserving native dialog activation.
   * A direct action acquires its lock synchronously and settles asynchronously. */
  pending(messageId: string, action: PendingAction): ComposerConfirmation | Promise<void> | undefined {
    const current = this.conversation.read();
    if (!current || this.disposed) return;
    const id = current.conversationId;
    const entry = current.queued.find(entry => entry.id === messageId);
    if (!entry || !this.eligible(id, entry, action)) return;
    if (action === "edit") {
      if ([...this.actions.get(id)?.values() ?? []].some(pending => pending.edit)) return;
      if (this.editing(id)) {
        this.presentation.error("Save or cancel the message you are editing first.", id);
        return;
      }
      // Undo and its kind put another text in the composer when they are done.
      if (this.histories.has(id)) {
        this.presentation.error("Wait for the conversation's history to change, then edit the pending message.", id);
        return;
      }
      // One draft can be set aside. A third text, or an image still on its way
      // into the draft, has nowhere of its own to go.
      const blocked = this.editBlocked(id);
      if (blocked) {
        this.presentation.error(blocked, id);
        return;
      }
    }
    const token = entry.admissionUncertaintyId;
    const paused = current.queued.filter(entry => entry.delivery === "steer" && entry.paused).length;
    const question = action === "discard" ? {
      title: "Discard local record?",
      explanation: "Delivery of this message is unconfirmed. Removing Uatu’s local record does not cancel or resend it; the original may still arrive. Other messages will stay queued until you choose Send now or submit a new message, or a later normal idle transition occurs.",
      acceptLabel: "Discard local record",
    } : (action === "send-now" || action === "steer") && entry.delivery === "queue" && paused ? {
      title: "Send queued message now?",
      explanation: `This also sends all ${paused} paused steer${paused === 1 ? "" : "s"}. Other queued messages stay held.`,
      acceptLabel: "Send now",
    } : undefined;
    if (question) {
      let consumed = false;
      return {
        ...question,
        confirm: async () => {
          if (consumed) return false;
          consumed = true;
          const now = this.conversation.read();
          const currentEntry = now?.conversationId === id ? now.queued.find(candidate => candidate.id === messageId) : undefined;
          if (this.disposed || !currentEntry || !this.eligible(id, currentEntry, action)
            || action === "discard" && currentEntry.admissionUncertaintyId !== token) return false;
          return this.runPending(id, entry, action);
        },
      };
    }
    return this.runPending(id, entry, action).then(() => undefined);
  }
  private eligible(id: string, entry: QueuedMessage, action: PendingAction): boolean {
    if (this.actions.get(id)?.has(entry.id)) return false;
    const withdrawal = this.withdrawals.get(id)?.has(entry.id);
    if (action === "discard") return entry.unconfirmed === true && !!entry.admissionUncertaintyId && !withdrawal;
    return !(entry.unconfirmed || withdrawal) || action === "remove" && !!withdrawal;
  }
  private async runPending(id: string, entry: QueuedMessage, action: PendingAction): Promise<boolean> {
    const messageId = entry.id, withdrawalUnknown = this.withdrawals.get(id)?.has(messageId);
    // Classify the initiating operation before presentation callbacks or transport
    // can switch the selected conversation and its advertised capabilities.
    const uncertainty = entry.delivery === "steer" && (action === "remove" || action === "edit" || action === "queue") ? "withdrawal"
      : this.conversation.declares("steering") && (action === "steer" || action === "send-now") ? "steer" : undefined;
    // A terminal fence belongs to this outstanding action. Never evict it or
    // replace it with a historical cache while its transport/read is pending.
    const inFlight = this.actions.get(id) ?? new Map<string, PendingQueueAction>(), pending: PendingQueueAction = action === "edit" ? { edit: true } : {};
    inFlight.set(messageId, pending);
    this.actions.set(id, inFlight);
    this.changed("pending", id);
    const operation = this.resources.id();
    const label = action === "steer" ? "Queue → Steer" : action === "send-now" ? "Send now" : action === "queue" ? "Steer → Queue" : action === "edit" ? "Edit pending message" : "Remove pending message";
    try {
      if (action === "discard") {
        await this.transport.discardUnconfirmedSteer(id, messageId, operation, entry.admissionUncertaintyId!);
        if (this.disposed) return false;
        this.notices.unconfirmed(id, `discard:${operation}`, `Delivery remains unconfirmed; the original may still arrive. ${actionOrigin("Local record discarded", entry.text)}. Discard did not cancel or resend it. Other messages were left queued.`);
        this.update(id, p => {
          const remaining = p.queued.find(candidate => candidate.id === messageId);
          return remaining && remaining.admissionUncertaintyId === entry.admissionUncertaintyId && this.eligibleDiscard(id, remaining) ? dropQueuedMessage(p, messageId) : p;
        });
        return true;
      }
      const result = action === "edit" ? await this.transport.editQueued(id, messageId, operation, { action: "begin" })
        : action === "remove" ? await this.transport.removeQueued(id, messageId, operation)
        : action === "queue" || action === "steer" ? await this.transport.changeDelivery(id, messageId, operation, action) : await this.transport.sendNow(id, messageId, operation);
      if (this.disposed) return false;
      if (action === "edit") {
        if (this.withdrawals.get(id)?.has(messageId)) throw new ChatTransportError("Withdrawal is still unconfirmed", 409, STEER_WITHDRAWAL_UNCONFIRMED_CODE);
        if ("editId" in result && result.editId) {
          // Typing or attaching while begin was in flight can use the last draft slot.
          const blocked = this.editBlocked(id);
          if (blocked) {
            try {
              await this.releaseEdit(id, { messageId: result.messageId, editId: result.editId });
            } catch (error) {
              if (!this.disposed) this.presentation.error(`${blocked} Could not confirm cancellation of the edit: ${messageOf(error)}`, id);
              return false;
            }
            if (!this.disposed) this.presentation.error(blocked, id);
            return false;
          }
          this.unseenEdits.add(result.editId); this.loadedEdits.add(result.editId);
          this.drafts.writeEdit(id, { messageId: result.messageId, editId: result.editId, ...(result.model ? { model: result.model } : {}) });
          this.loadPending(id, { text: result.text ?? entry.text, attachments: result.attachments });
          if (this.conversation.read()?.conversationId === id) this.reconcileEdit(this.conversation.read()!);
        }
      }
      if (action === "remove" && withdrawalUnknown && "removed" in result && result.removed === true) {
        this.terminal(id, messageId);
        this.update(id, p => dropQueuedMessage(p, messageId));
      }
      this.recordBackground(id, operation, result as AutomaticBackgroundFeedback, action === "steer" || action === "send-now" ? label : "Pending action", entry.text);
      if (this.conversation.selected() === id) this.presentation.note(null);
      return true;
    } catch (error) {
      if (this.disposed) return false;
      if (action === "discard") {
        await this.conversation.refresh(id);
        if (this.conversation.selected() === id) this.presentation.announce(`${messageOf(error)} Delivery remains unconfirmed; no message was cancelled or resent.`, true);
      } else await this.pendingFailed(error, id, entry, uncertainty, operation, label, pending);
      return false;
    } finally {
      inFlight.delete(messageId);
      if (!inFlight.size) this.actions.delete(id);
      this.changed("pending", id);
    }
  }
  private eligibleDiscard(id: string, entry: QueuedMessage): boolean { return entry.unconfirmed === true && !!entry.admissionUncertaintyId && !this.withdrawals.get(id)?.has(entry.id); }
  private convertStoredAttachments(attachments: readonly MessageAttachment[]) {
    const available: PendingAttachment[] = [], unavailable: MessageAttachment[] = [];
    for (const attachment of attachments) {
      if (attachment.id) available.push({ ...attachment, id: attachment.id, previewUrl: this.transport.attachmentUrl(attachment.id) }); else unavailable.push(attachment);
    }
    // Authenticated stored URLs are borrowed, never added to owned blob previews.
    return { available, unavailable };
  }
  private loadAttachments(id: string, attachments: readonly MessageAttachment[] = []): void {
    const { available, unavailable } = this.convertStoredAttachments(attachments);
    this.putAttachments(id, [...this.pendingAttachments(id), ...available]); this.putUnavailable(id, [...this.unavailableAttachments(id), ...unavailable]);
  }
  private loadPending(id: string, entry: Pick<QueuedMessage, "text" | "attachments">): void {
    // The message being edited gets the composer to itself. The draft there is
    // kept whole and comes back once the edit is saved or cancelled.
    if (!this.blank(id) && !this.hasKeptDraft(id)) this.exchangeKept(id);
    this.loadAttachments(id, entry.attachments);
    this.merge(id, entry.text);
    this.changed("edit", id);
  }
  private async pendingFailed(error: unknown, id: string, entry: QueuedMessage, uncertainty: "withdrawal" | "steer" | undefined, operation: string, label: string, pending: PendingQueueAction): Promise<void> {
    const withdrawal = uncertainty === "withdrawal", steer = uncertainty === "steer";
    if (error instanceof ChatTransportError && (error.code === STEER_WITHDRAWAL_UNCONFIRMED_CODE || withdrawal && (error.status === undefined || error.status >= 500 || error.code === "operation_outcome_unknown"))) {
      if (pending.terminal || this.conversation.read()?.conversationId === id && this.converted(this.conversation.read()!, entry)) return;
      const entries = this.withdrawals.get(id) ?? new Map<string, { operation: string; entry: QueuedMessage }>();
      const previous = entries.get(entry.id);
      if (previous) this.notices.record(id, previous.operation, "not-needed");
      boundedSet(entries, entry.id, { operation, entry }, 20);
      boundedSet(this.withdrawals, id, entries, 100);
      this.update(id, p => ({ ...p, queued: p.queued.map(candidate => candidate.id === entry.id ? { ...candidate, unconfirmed: true as const } : candidate) }));
      await this.checkUnknown(id, operation, label, entry.text, "withdrawal");
      return;
    }
    if (error instanceof ChatTransportError && (error.code === "operation_outcome_unknown" || steer && (error.status === undefined || error.status >= 500)) || error instanceof ChatConnectionInterruptedError) {
      await this.checkUnknown(id, operation, label, entry.text);
      return;
    }
    if (error instanceof ChatTransportError && error.status === 409) {
      if (error.code === STEER_ALREADY_DELIVERED_CODE) {
        this.terminal(id, entry.id);
        this.update(id, p => this.protect(dropQueuedMessage(p, entry.id)));
        this.presentation.error(TOO_LATE, id);
        if (this.conversation.selected() === id) this.presentation.note(TOO_LATE);
        return;
      }
      if (pending.terminal) return;
      const available = await this.conversation.refresh(id, { id: entry.id, action: pending });
      const message = `${messageOf(error)}${available ? "" : " Pending status could not be checked; no message was resent."}`;
      this.presentation.error(message, id);
      if (this.conversation.selected() === id) this.presentation.announce(message, true);
      return;
    }
    if (this.conversation.selected() === id) this.presentation.announce(messageOf(error), true);
  }

  private historyRetryInstruction(operation: HistoryOperation): string {
    const label = operation[0]!.toUpperCase() + operation.slice(1);
    return operation === "undo" || operation === "redo" ? `Submit /${operation} again` : `Choose ${label} message again`;
  }
  private historyPreservedState(operation: HistoryOperation): string {
    return operation === "undo" || operation === "redo" ? "command and attachments" : "composer and attachments";
  }
  async history(operation: HistoryOperation, id: string, messageId?: string): Promise<void> {
    if (this.busy || this.disposed) return;
    if (this.editing(id) || [...this.actions.get(id)?.values() ?? []].some(pending => pending.edit)) { this.presentation.error("Save or cancel the queued message you are editing first.", id); return; }
    const label = operation[0]!.toUpperCase() + operation.slice(1);
    this.busy = true;
    this.histories.add(id);
    this.presentation.error(null, id);
    this.presentation.note(operation === "restore" ? "Restoring..." : `${label}ing...`);
    this.changed("draft", id);
    const instruction = this.historyRetryInstruction(operation);
    const preserved = this.historyPreservedState(operation);
    try {
      const pending = this.historyRetries.get(id);
      if (pending?.result && pending.operation === operation && pending.messageId === messageId) {
        await this.installHistory(operation, id, pending.result);
        return;
      }
      if (this.historyRefresh.has(id) && !await this.conversation.refresh(id)) {
        const message = `The conversation could not be refreshed. ${instruction} to retry; the ${preserved} were kept.`;
        this.presentation.error(message, id);
        this.presentation.note(message);
        return;
      }
      const retry = pending?.operation === operation && pending.messageId === messageId ? pending : {
        operation,
        ...(messageId ? { messageId } : {}),
        requestId: this.resources.id(),
        result: undefined as ReversibleHistoryResult | undefined,
      };
      this.historyRetries.set(id, retry);
      const result = operation === "undo" || operation === "redo" ? await this.transport[operation](id, retry.requestId) : await this.transport[operation](id, messageId!, retry.requestId);
      if (this.disposed) return;
      if (result.outcome !== "changed") {
        this.historyRetries.delete(id);
        if (this.historyResyncs.delete(id) && !await this.conversation.refresh(id) && this.conversation.selected() === id) {
          this.historyRefresh.add(id);
          const message = `${result.outcome === "nothing-to-undo" ? "Nothing more to undo" : "Nothing to redo"}, but the conversation could not be refreshed. Submit /${operation} again to reconnect.`;
          this.presentation.error(message, id);
          this.presentation.note(message);
          return;
        }
        this.presentation.note(this.conversation.selected() === id ? result.outcome === "nothing-to-undo" ? "Nothing more to undo" : "Nothing to redo" : null);
        return;
      }
      retry.result = result;
      await this.installHistory(operation, id, result);
    } catch (error) {
      if (this.disposed) return;
      let message = `${label} failed: ${messageOf(error)}. ${preserved[0]!.toUpperCase()}${preserved.slice(1)} kept.`;
      if (this.historyResyncs.delete(id) && !await this.conversation.refresh(id) && this.conversation.selected() === id) {
        this.historyRefresh.add(id);
        message += ` The conversation also needs to reconnect; ${instruction} to retry.`;
      }
      this.presentation.error(message, id);
      this.presentation.note(this.conversation.selected() === id ? message : null);
    } finally {
      this.histories.delete(id);
      this.busy = false;
      // A resync left unanswered closed the stream or left a visual pending.
      // A shown reconnect error leaves reconnecting to the user's retry.
      const unanswered = this.historyResyncs.delete(id) && !this.historyRefresh.has(id);
      if (!this.disposed && this.conversation.selected() === id) this.conversation.historyEnded(id, unanswered);
      this.changed();
    }
  }
  private async installHistory(operation: HistoryOperation, id: string, result: ReversibleHistoryResult): Promise<void> {
    const label = operation[0]!.toUpperCase() + operation.slice(1);
    this.retries.delete(id);
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    if (this.conversation.selected() === id) {
      // This read covers any resync before it and, once it installs, the
      // rewrite's own (ahead) during it. One behind during it is a finished
      // visual's, which its catch-up cannot apply; it stays marked
      // for recovery.
      this.historyResyncs.delete(id);
      const installed = await this.conversation.refresh(id);
      if (installed && this.historyResyncs.get(id) === "ahead") this.historyResyncs.delete(id);
      if (this.disposed) return;
      if (this.conversation.selected() === id && !installed) {
        this.historyRefresh.add(id);
        const instruction = this.historyRetryInstruction(operation);
        const preserved = this.historyPreservedState(operation);
        const message = `${label} completed, but the conversation could not be refreshed. ${instruction} to reconnect; the ${preserved} were kept.`;
        this.presentation.error(message, id);
        this.presentation.note(message);
        return;
      }
    }
    for (const entry of this.pendingAttachments(id)) this.release(entry.previewUrl);
    this.putAttachments(id, []);
    this.putUnavailable(id, []);
    const restored = result.restoredDraft ?? { text: "" };
    // History deliberately replaces, rather than merges, this conversation's
    // draft, quotes included.
    const draft = splitQuotedPrompt(restored.text);
    this.drafts.write(id, draft.text);
    this.drafts.writeQuotes(id, draft.quotes);
    const { available, unavailable } = this.convertStoredAttachments(restored.attachments ?? []);
    this.putAttachments(id, available);
    this.putUnavailable(id, unavailable);
    this.historyRetries.delete(id);
    const count = this.unavailableAttachments(id).length;
    const message = count ? `${count} restored ${count === 1 ? "attachment is" : "attachments are"} unavailable and will not be sent.` : null;
    if (this.conversation.selected() !== id) {
      if (message) this.presentation.error(message, id);
      this.presentation.note(null);
      return;
    }
    this.presentation.error(message, id);
    const current = this.conversation.read();
    const steers = operation === "undo" && this.conversation.declares("steering") && current?.conversationId === id ? current.queued.filter(entry => entry.delivery === "steer").length : 0;
    const steerNote = steers ? ` ${steers} pending steer${steers === 1 ? "" : "s"} will be delivered together with your replacement.` : "";
    this.presentation.note(`${message ? `${label} complete. ${message}` : `${label} complete`}${steerNote}`);
    this.changed("history", id);
  }
  dispose(): void {
    this.disposed = true;
    for (const url of this.previews) this.release(url);
    this.attachments.clear();
  }
}
