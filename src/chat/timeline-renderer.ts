import { appUrl } from "../shared/app-url";
import { backgroundTasksByTool } from "./background-tasks";
import { activeInteractionRequests } from "./interaction-order";
import { workerExecutionClockRuns, workerState, workerStateLabel } from "./worker-state";
import type { BackgroundTaskItem } from "./types";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { ATTACHMENT_VIEW_SELECTOR, attachmentViewAttributes, attachmentViewSelectorFor, clearAttachmentView } from "./attachment-view";
import { loginActionMarkup, type LoginAction } from "./login-action";
import { quotedMessageMarkup, quotedMessageName } from "./quote-chip";
import { renderTerminalText, tailStart, terminalLinesToHtml, terminalTextToHtml } from "./ansi";
import { appState } from "../shell/state";
import { renderChatMarkdown } from "./markdown";
import { decorateChatVisuals, reconcileChatVisuals, releaseChatVisuals } from "./visual-ui";
import { retainShellSelection, ShellOutputController, type ShellMutationHooks, type ShellOutputMetadata, type ShellPresentation } from "./shell-output";
import { measureChatWork } from "./performance";
import { resolveWorkspaceFileReference } from "./file-references";
import { commandSubject, describeToolDetail, deriveTodoActivities, patchDiffLines, todoActivitySummary, toolSubject, type DiffLine, type TodoEntry, type TodoSummary, type ToolDetail } from "./tool-detail";
import type { AcceptedDraft, ChatProjection } from "./projection";
import { ESTIMATE_LABEL, formatCost, hasPrice } from "./usage";
import { wakeupRowLabel } from "./scheduled-wakeups";
import { clockTime, dateTime, dayLabel, fullDate, knownTime, localDayKey, localDaysBetween, nextLocalMidnight, weekdayClock } from "./dates";
import { LOGIN_FAILED_NOTICE_CODE, isLiveConversationStatus, isRateLimitStanding, type ActivityStatus, type ConversationItem, type ConversationStatus, type MessageAttachment, type PermissionOutcome, type QueuedMessage, type QuestionRequest, type RevertedUserMessage, type StructuredQuestion, type TokenUsage, type ToolImage, type ToolItem } from "./types";
import { uatuToolDisplayName } from "./uatu-tools/display-name";

type RenderedEntry = { node: HTMLElement; item: ConversationItem; active: boolean; variant: string; shellVariant?: string };
const deferredBodies = new WeakMap<HTMLElement, () => void>();

export function materializeChatActivity(root: HTMLElement): void {
  for (const node of root.querySelectorAll<HTMLElement>("[data-chat-lazy]")) deferredBodies.get(node)?.();
}

export function revealChatMatch(range: Range): void {
  let element = range.startContainer.parentElement;
  while (element && element.id !== "chat-items" && element.id !== "chat-drilldown-items") {
    if (element instanceof HTMLDetailsElement) element.open = true;
    element = element.parentElement;
  }
}

/**
 * Keyed incremental timeline rendering: one persistent DOM node per item id.
 * Streaming deltas only touch the node they belong to, so pending question
 * forms, focus, selection, and find highlights in untouched items survive
 * every animation frame.
 */
export class TimelineRenderer {
  private readonly entries = new Map<string, RenderedEntry>();
  private readonly draftEntries = new Map<string, { node: HTMLElement; draft: AcceptedDraft }>();
  private readonly groupEntries = new Map<string, HTMLElement>();
  // One separator per local day shown, keyed by `YYYY-MM-DD` and reconciled
  // like the group lines: presentation of the items' own times, never an item.
  private readonly dayEntries = new Map<string, { node: HTMLElement; at: number }>();
  private dayRollover: ReturnType<typeof setTimeout> | undefined;
  // The midnight the rollover timer is aimed at, and the reader's day the
  // separators' labels were last written against.
  private dayRolloverAt: number | undefined;
  private labelledDay: string | undefined;
  private conversationId: string | null = null;
  // The reader's clock: "Today" is decided against it. Injectable for tests.
  now: () => number = () => Date.now();
  private readonly shells = new Map<string, ShellOutputController>();
  private readonly shellPresentations = new Map<string, Map<string, { state: ShellPresentation; open: boolean; closed: boolean }>>();
  private shellsHidden = false;
  conversationTitle: string | undefined;
  shellMutationHooks: ShellMutationHooks = {};

  /** Call for both retained renderers when Chat/page visibility changes. */
  setShellOutputsHidden(hidden: boolean): void {
    if (hidden === this.shellsHidden) return;
    this.shellsHidden = hidden;
    for (const shell of this.shells.values()) shell.setHidden(hidden);
  }

  /** Explicit conversation/owning-child navigation closes, but retains inline state. */
  closeShellOutputWindow(): void { for (const shell of this.shells.values()) shell.returnInline(); }
  getShellOutput(itemId: string): ShellOutputController | undefined { return this.shells.get(itemId); }

  /** Reconciles the DOM under `target` and returns the created or changed nodes. */
  // The owning agent's persistent-approval sentence, set by the surface from
  // the agent's declaration; a card renders whatever its agent declared.
  permissionScopeNote: string | undefined;
  // How this conversation's agent gets a login, set by the surface: a
  // login-failure notice offers it.
  loginAction: LoginAction | undefined;
  // Permission cards the reader has moved into the "Allow always"
  // confirmation stage. Owned by the surface, read here: the stage is a
  // reader's choice the renderer is told about, not something to recover
  // from the DOM it is about to replace. Ids leave the set on Confirm,
  // Cancel, and Escape (the surface) and when the card stops being the
  // answerable one (below). A request resolved elsewhere recedes as usual.
  readonly confirming = new Set<string>();
  // A selector to focus inside the next painted timeline. The confirmation
  // stage is built by a render, so the button it should land on does not
  // exist yet when the click that opens it is handled; the surface sets
  // this and consumes it after the paint.
  focusAfterPaint: string | undefined;
  deferClosedActivity = false;

  /** Who wrote the messages, for their accessible names. A subagent's
   *  transcript has other authors than the user's own. */
  private authors: MessageAuthors = { user: "You", assistant: "Agent" };
  setAuthors(user: string, assistant: string): void {
    if (this.authors.user === user && this.authors.assistant === assistant) return;
    this.authors = { user, assistant };
    for (const entry of this.entries.values()) nameMessage(entry.node, entry.item, this.authors);
  }

  // `turnStartedAt` is when the running turn began (the surface's per-
  // conversation clock): the working line states the elapsed time from it,
  // and stamps it on the node so the surface can tick the label between
  // renders. Absent for a settled conversation — nothing is working.
  render(target: HTMLElement, projection: ChatProjection | null, expanded: Set<string>, allowSubagents = true, allowRevert = false, turnStartedAt?: number): HTMLElement[] {
    const finish = measureChatWork("transcript-render");
    const selection = retainShellSelection(target);
    try { return this.renderTimeline(target, projection, expanded, allowSubagents, allowRevert, turnStartedAt); }
    finally { selection(); finish(); }
  }

  private renderTimeline(target: HTMLElement, projection: ChatProjection | null, expanded: Set<string>, allowSubagents: boolean, allowRevert: boolean, turnStartedAt?: number): HTMLElement[] {
    if (!projection) {
      this.reset(true);
      clearChildren(target);
      return [];
    }
    if (this.conversationId !== projection.conversationId) {
      this.reset(true);
      clearChildren(target);
      this.conversationId = projection.conversationId;
    }
    const dirty: HTMLElement[] = [];
    const ordered: HTMLElement[] = [];
    const activeRequests = new Set(activeInteractionRequests(projection.items, projection.conversationId).map(item => item.id));
    const toolRows = toolRowIndex(projection.items);
    const workers = backgroundTasksByTool(projection.items);

    const todoLabels = todoActivityLabels(projection.items);
    const durations = turnDurations(projection.items);
    const childLabels = new Map<string, string>();
    for (const entry of subagentEntries(projection.items)) {
      if (entry.conversationId && !childLabels.has(entry.conversationId)) {
        childLabels.set(entry.conversationId, subagentLabel(entry));
      }
    }

    // An assistant message with no text is data, not a bubble: the usage
    // carrier for a tool-only message (`usage:<id>` from normalization) and a
    // part the stream has not filled yet both hold facts the readouts consume
    // while having nothing to show. Filtered before rendering AND before
    // grouping, so a carrier sitting between two tool calls cannot split a
    // finished run's group.
    // A context report is data of the same kind: the readout consumes it,
    // the timeline never shows it.
    // A rate-limit standing is data of that same kind, and the reason it is
    // filtered here rather than never minted: the composer's plan chip reads
    // it out of the projection. The login restates it on every request, so
    // drawn as rows it would bury the work the reader came for — the one
    // place it belongs is the chip, which says it once and opens.
    // A running background task is presented in the composer's live list;
    // only a settled one takes a place in the timeline (D8). A foreground
    // run's row never does: it is listed with the subagents, and the command
    // that ran it prints its own output into the timeline (D13).
    const visible = projection.items.filter(item => !(item.type === "assistant_message" && item.markdown === "") && item.type !== "context_report" && item.type !== "context_window"
      && !isRateLimitStanding(item)
      && !(item.type === "background_task" && (item.status === "running" || item.foreground === true)));

    // A worker retains its start timestamp for elapsed time/correlation. Its
    // launcher can be reported later, but the settled report cannot precede
    // that cause. Preserve all unrelated conversation order and report bodies.
    for (const result of [...visible]) {
      if (result.type !== "background_task") continue;
      const resultIndex = visible.indexOf(result);
      const launcherIndex = visible.findLastIndex(item => (item.type === "tool" || item.type === "command") && workers.get(item.id) === result);
      if (launcherIndex <= resultIndex) continue;
      visible.splice(resultIndex, 1);
      visible.splice(launcherIndex, 0, result);
    }

    const nodes = new Map<string, HTMLElement>();
    for (const [visibleIndex, item] of visible.entries()) {
      const active = activeRequests.has(item.id);
      const todo = todoLabels.get(item.id);
      const duration = durations.get(item.id);
      // Everything outside the item itself that changes its markup, so a
      // cached node is only reused when it would render identically.
      const foreign = (item.type === "permission" || item.type === "question")
        && item.conversationId !== undefined && item.conversationId !== projection.conversationId;
      const origin = foreign
        ? { conversationId: item.conversationId!, label: childLabels.get(item.conversationId!) ?? "Subagent" }
        : undefined;
      const entry = this.entries.get(item.id);
      // Completion is monotonic for an item. A new turn makes the conversation
      // active again, but must not revoke copy actions from an answer that was
      // already observed in a terminal state. An assistant still streaming
      // when a later user message is visible remains incomplete.
      const completedAssistant = item.type === "assistant_message"
        && (entry?.node.dataset.complete === "true" || assistantMessageComplete(visible, visibleIndex, projection.status));
      // Only an answerable pending permission can be confirming; anything
      // else drops out so the set cannot hold a stale id.
      const confirming = this.confirming.has(item.id) && item.type === "permission" && item.status === "pending" && active;
      if (!confirming) this.confirming.delete(item.id);
      // The tool row a pending permission belongs to, when the card would
      // show its arguments. Part of the key: the row's input can land after
      // the card first rendered (a recovered request, a 1.x part under
      // load), and the card must fill in when it does.
      const linkedTool = item.type === "permission" ? linkedToolRow(item, toolRows) : undefined;
      const worker = workers.get(item.id);
      const variant = [JSON.stringify(worker ?? null), todo?.label ?? "", todo?.task ?? "", duration === undefined ? "" : String(duration), origin?.conversationId ?? "", origin?.label ?? "", String(allowSubagents), String(allowRevert), String(completedAssistant), this.permissionScopeNote ?? "", String(confirming), linkedTool?.id ?? "", linkedTool?.input ?? "", this.loginAction ? `${this.loginAction.agentName}\u0002${this.loginAction.href ?? ""}\u0002${this.loginAction.command}` : ""].join("\u0001");
      if (entry?.shellVariant !== undefined && entry.item === item && entry.active === active && entry.variant === variant
        && entry.shellVariant === this.shellVariant(entry.node, item.id)) {
        nodes.set(item.id, entry.node);
        continue;
      }
      if (shellMetadata(item, this.conversationTitle ?? projection.conversationId)) {
        const node = this.reconcileShell(item, entry, expanded, active, variant, worker);
        this.entries.get(item.id)!.shellVariant = this.shellVariant(node, item.id);
        nodes.set(item.id, node);
        dirty.push(node);
        continue;
      }
      if (this.shells.has(item.id)) { this.shells.get(item.id)!.dispose(); this.shells.delete(item.id); }
      if (entry && entry.item === item && entry.active === active && entry.variant === variant) {
        nodes.set(item.id, entry.node);
        continue;
      }
      if (entry && !entry.node.hasAttribute("data-chat-lazy") && entry.active === active && (item.type !== "question" || entry.variant === variant) && patchInPlace(entry, item, completedAssistant)) {
        entry.variant = variant;
        nodes.set(item.id, entry.node);
        dirty.push(entry.node);
        continue;
      }
      // A request does not take its open state from `expanded`: a pending one
      // is force-open (below), and force-opening it fires a toggle that records
      // it as "expanded" — so honouring that set would keep it open once it
      // resolves and defeat the receding. Instead a pending request opens, and
      // the pending→resolved transition starts the card closed. A card that was
      // already resolved keeps its DOM open state across rebuilds — a resolved
      // item republished with fresh identity (a resync re-running the
      // selection) is not a new resolution, and snapping shut a card the
      // reader opened to audit would punish them for a stream hiccup.
      const isRequest = item.type === "permission" || item.type === "question";
      const stayedResolved = (item.type === "permission" || item.type === "question")
        && item.status === "resolved"
        && entry !== undefined
        && (entry.item.type === "permission" || entry.item.type === "question")
        && entry.item.status === "resolved";
      // A row the stream opened for its live tail is not a row the reader
      // opened: taking its DOM state back as "expanded" would keep a finished
      // tool permanently expanded, since the auto-open rule would then never
      // get to say no. Its own rule decides again on every render instead.
      const open = isRequest
        ? stayedResolved && entry!.node.hasAttribute("open")
        : entry
          ? entry.node.hasAttribute("open") && !entry.node.hasAttribute("data-auto-open")
          : expanded.has(item.id);
      // Carried forward across the rebuild: an explicit close outranks the
      // auto-open rule for the rest of the run, so a tool that keeps talking
      // cannot reopen a row the reader shut.
      const readerClosed = entry?.node.hasAttribute(READER_CLOSED) ?? false;
      const markup = (defer: boolean) => renderItem(item, open, active, todo, duration, origin, readerClosed, allowSubagents, completedAssistant, allowRevert, this.permissionScopeNote, defer, confirming, linkedTool, this.loginAction, projection.conversationId ?? "", worker);
      const node = buildNode(markup(this.deferClosedActivity));
      if (this.deferClosedActivity && node.matches("details.chat-activity:not([open])")) {
        node.setAttribute("data-chat-lazy", "");
        const materialize = () => {
          if (!node.hasAttribute("data-chat-lazy")) return;
          const complete = buildNode(markup(false));
          for (const body of Array.from(complete.childNodes).slice(1)) node.append(body);
          node.removeAttribute("data-chat-lazy");
          deferredBodies.delete(node);
          decorateFileLinks(node);
          decorateAttachmentImages(node);
          decorateChatVisuals(node);
        };
        deferredBodies.set(node, materialize);
        node.addEventListener("toggle", () => { if (node.hasAttribute("open")) materialize(); });
      }
      nameMessage(node, item, this.authors);
      if (item.type === "assistant_message") decorateCodeBlocks(node);
      // The entry rebuilt: its old node is discarded, with its visuals' zoom.
      if (entry) releaseChatVisuals(entry.node);
      entry?.node.remove();
      this.entries.set(item.id, { node, item, active, variant });
      nodes.set(item.id, node);
      dirty.push(node);
    }

    // Assemble the top level: finished runs of activity rows and the live
    // tail of a running turn collapse behind one group line; everything else
    // stays flat. Member nodes keep their per-item identity — grouping only
    // changes where they are parented.
    const liveGroupIds = new Set<string>();
    // The awaiting form of the working line (a turn with nothing back yet)
    // is placed after the accepted drafts, not before them: the draft is the
    // prompt the agent is working on, and the line answers it.
    let awaitingNode: HTMLElement | null = null;
    // Day separators: each top-level unit (a flat item, a group by its first
    // member, a draft by now) that starts a new local day is preceded by that
    // day's separator — the first day included, so a reopened conversation
    // still says when it happened. An unknown time stays in the day before
    // it; a day that recurs (clock skew) is not labelled twice. A time later
    // than the reader's clock is an agent clock running ahead — nothing has
    // happened in the future — so it is read as now: a message stamped
    // 00:01 at the reader's 23:59 belongs under "Today", not under a
    // separator dated tomorrow. Existing labels are only rewritten when the
    // reader's day has changed since they were written (below), not on every
    // streaming render.
    const renderNow = this.now();
    const liveDays = new Set<string>();
    let currentDay: string | undefined;
    const place = (node: HTMLElement, reported: number | undefined) => {
      if (reported !== undefined && knownTime(reported)) {
        const at = Math.min(reported, renderNow);
        const key = localDayKey(at);
        if (key !== currentDay && !liveDays.has(key)) {
          liveDays.add(key);
          let day = this.dayEntries.get(key);
          if (!day) {
            day = { node: buildNode(renderDaySeparator(key, at, renderNow)), at };
            this.dayEntries.set(key, day);
            dirty.push(day.node);
          }
          ordered.push(day.node);
        }
        if (key !== currentDay) currentDay = key;
      }
      ordered.push(node);
    };
    for (const segment of activitySegments(visible, projection.status, projection.acceptedDrafts.some(draft => !draft.unconfirmed))) {
      if (!segment.group) {
        for (const item of segment.items) {
          const node = nodes.get(item.id);
          if (node) place(node, item.createdAt);
        }
        continue;
      }
      liveGroupIds.add(segment.group.id);
      let groupNode = this.groupEntries.get(segment.group.id);
      if (!groupNode) {
        groupNode = buildNode(renderGroup(segment.group.id, segment.items.length === 0, expanded.has(segment.group.id)));
        this.groupEntries.set(segment.group.id, groupNode);
        dirty.push(groupNode);
      }
      groupNode.dataset.outcome = segment.group.outcome;
      if (segment.group.live && turnStartedAt !== undefined) groupNode.dataset.workingSince = String(turnStartedAt);
      else delete groupNode.dataset.workingSince;
      const count = groupNode.querySelector(".chat-group-count");
      if (count) count.textContent = segment.group.live ? workingLabel(turnStartedAt === undefined ? undefined : Date.now() - turnStartedAt) : `${segment.items.length} steps`;
      const failed = groupNode.querySelector(".chat-group-outcome");
      if (failed) failed.textContent = failedLabel(segment.group.failed);
      const subject = groupNode.querySelector(".chat-activity-subject");
      if (subject) subject.textContent = segment.group.summary;
      if (segment.items.length === 0) {
        awaitingNode = groupNode;
        continue;
      }
      const body = groupNode.querySelector(".chat-group-items");
      if (body) {
        let memberCursor = body.firstElementChild;
        for (const item of segment.items) {
          const node = nodes.get(item.id);
          if (!node) continue;
          if (this.shells.get(item.id)?.readerOpened && !groupNode.hasAttribute(READER_CLOSED)) {
            groupNode.setAttribute("open", "");
            groupNode.removeAttribute("data-auto-open");
            groupNode.removeAttribute(READER_CLOSED);
            expanded.add(segment.group.id);
          }
          if (node === memberCursor) {
            memberCursor = memberCursor.nextElementSibling;
            continue;
          }
          body.insertBefore(node, memberCursor);
        }
      }
      place(groupNode, segment.items.find(item => knownTime(item.createdAt))?.createdAt);
    }

    for (const draft of projection.acceptedDrafts) {
      const entry = this.draftEntries.get(draft.requestId);
      // Its state is part of what it shows (sending, unconfirmed, awaiting confirmation).
      if (entry && entry.draft.messageId === draft.messageId && entry.draft.text === draft.text
        && entry.draft.unconfirmed === draft.unconfirmed && entry.draft.awaiting === draft.awaiting) {
        place(entry.node, renderNow);
        continue;
      }
      const node = buildNode(renderDraft(draft));
      node.setAttribute("aria-label", messageName(this.authors.user, renderNow));
      entry?.node.remove();
      this.draftEntries.set(draft.requestId, { node, draft });
      place(node, renderNow);
      dirty.push(node);
    }
    if (awaitingNode) ordered.push(awaitingNode);

    // Keep only nodes that still have a visible row. A remove and an empty
    // upsert can both arrive between paints; the id is still in the projection
    // then, but its old DOM node would be left after the ordered rows.
    for (const [id, entry] of this.entries) {
      if (!nodes.has(id)) {
        this.shellPresentations.get(this.conversationId!)?.delete(id);
        this.shells.get(id)?.dispose();
        this.shells.delete(id);
        deferredBodies.delete(entry.node);
        releaseChatVisuals(entry.node);
        entry.node.remove();
        this.entries.delete(id);
      }
    }
    const liveDrafts = new Set(projection.acceptedDrafts.map(draft => draft.requestId));
    for (const [id, entry] of this.draftEntries) {
      if (!liveDrafts.has(id)) {
        entry.node.remove();
        this.draftEntries.delete(id);
      }
    }

    let cursor = target.firstElementChild;
    for (const node of ordered) {
      if (node === cursor) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      target.insertBefore(node, cursor);
    }
    // After the walk: a dissolved group's members have been reparented back
    // to the top level, so removing the stale group node here deletes only
    // the empty shell.
    for (const [id, groupNode] of this.groupEntries) {
      if (!liveGroupIds.has(id)) {
        groupNode.remove();
        this.groupEntries.delete(id);
      }
    }
    for (const [key, day] of this.dayEntries) {
      if (!liveDays.has(key)) {
        day.node.remove();
        this.dayEntries.delete(key);
      }
    }
    // Labels are relative to the reader's day: rewrite them only when that
    // day has changed since they were written (a tab that slept past
    // midnight, before its timer ran), then keep one timer to the next
    // midnight.
    const today = localDayKey(renderNow);
    if (today !== this.labelledDay) this.relabelDays(renderNow);
    this.armDayRollover(renderNow);
    for (const node of dirty) {
      const shell = this.shells.get(node.dataset.chatItemId ?? "");
      if (shell) shell.attach(node);
      decorateChatVisuals(node);
    }
    return dirty;
  }

  /**
   * "Today" becomes "Yesterday" at the reader's midnight whether or not
   * anything arrives: one timer to the next local midnight relabels the
   * separators in place (text only), and re-arms itself. A render leaves a
   * timer already aimed at the coming midnight alone, so streaming does not
   * churn it; a render on a new day relabels (above) and re-aims it.
   */
  private armDayRollover(now: number): void {
    if (!this.dayEntries.size) {
      this.clearDayRollover();
      return;
    }
    const midnight = nextLocalMidnight(now);
    if (this.dayRollover !== undefined && this.dayRolloverAt === midnight) return;
    this.clearDayRollover();
    this.dayRolloverAt = midnight;
    this.dayRollover = setTimeout(() => {
      this.dayRollover = undefined;
      this.dayRolloverAt = undefined;
      const at = this.now();
      this.relabelDays(at);
      this.armDayRollover(at);
    }, Math.max(1_000, midnight - now + 1_000));
  }

  private clearDayRollover(): void {
    if (this.dayRollover !== undefined) clearTimeout(this.dayRollover);
    this.dayRollover = undefined;
    this.dayRolloverAt = undefined;
  }

  private relabelDays(now: number): void {
    for (const day of this.dayEntries.values()) labelDaySeparator(day.node, day.at, now);
    this.labelledDay = localDayKey(now);
  }

  private shellVariant(node: HTMLElement, itemId: string): string {
    return JSON.stringify([this.conversationTitle ?? this.conversationId, node.hasAttribute("open"), node.hasAttribute("data-auto-open"),
      node.hasAttribute(READER_CLOSED), node.hasAttribute("data-chat-lazy"), this.shells.get(itemId)?.readerOpened ?? false]);
  }

  private reconcileShell(item: ConversationItem, previous: RenderedEntry | undefined, expanded: Set<string>, active: boolean, variant: string, worker?: BackgroundTaskItem): HTMLElement {
    const metadata = shellMetadata(item, this.conversationTitle ?? this.conversationId!)!;
    const output = item.type === "command" || item.type === "tool" ? item.output : undefined;
    const old = previous?.node;
    const retained = this.shellPresentations.get(this.conversationId!)?.get(item.id);
    const closed = old?.hasAttribute(READER_CLOSED) ?? retained?.closed ?? false;
    const inspected = this.shells.get(item.id)?.readerOpened ?? retained?.state.readerOpened ?? false;
    const open = (inspected && !closed) || (old ? old.hasAttribute("open") && !old.hasAttribute("data-auto-open") : retained?.open ?? expanded.has(item.id));
    const auto = autoOpen(metadata.status, output) && !closed;
    const label = item.type === "tool" ? describeToolDetail(item).label : "Shell";
    const status = worker ? workerStateLabel(worker.status, worker.stateUncertain, worker.activity)
      : item.type === "tool" ? activityStatusText(item.status, item.elapsedMs) : activityStatusText(metadata.status, undefined);
    const template = buildNode(activityShell(escapeHtmlAttribute(item.id), worker ? workerActivityStatus(worker) : metadata.status, label, metadata.command, "", open, auto, closed, timestampAttribute(item.createdAt), status));
    const node = old ?? template;
    if (old) {
      if (previous && !shellMetadata(previous.item, metadata.conversation)) {
        for (const child of Array.from(node.childNodes).slice(1)) child.remove();
        deferredBodies.delete(node); node.removeAttribute("data-chat-lazy");
      }
      node.className = template.className;
      for (const attr of ["open", "data-auto-open", READER_CLOSED]) {
        if (template.hasAttribute(attr)) node.setAttribute(attr, ""); else node.removeAttribute(attr);
      }
      const summary = node.querySelector("summary")!;
      if (summary.innerHTML !== template.querySelector("summary")!.innerHTML) summary.innerHTML = template.querySelector("summary")!.innerHTML;
    }
    this.entries.set(item.id, { node, item, active, variant });
    const materialize = () => {
      const current = this.entries.get(item.id);
      if (!current || current.node !== node) return;
      let shell = this.shells.get(item.id);
      if (!shell) {
        shell = new ShellOutputController(this.conversationId!, item.id, shellMetadata(current.item, this.conversationTitle ?? this.conversationId!)!, {
          beforeMutation: () => this.shellMutationHooks.beforeMutation?.(),
          afterMutation: () => this.shellMutationHooks.afterMutation?.(),
          inspected: preserveClosed => {
            let ancestor: HTMLElement | null = node;
            while (ancestor) {
              if (ancestor.matches("details.chat-activity, details.chat-activity-group") && !(preserveClosed && ancestor.hasAttribute(READER_CLOSED))) {
                ancestor.setAttribute("open", ""); ancestor.removeAttribute("data-auto-open"); ancestor.removeAttribute(READER_CLOSED);
                const id = ancestor.dataset.chatItemId; if (id) expanded.add(id);
              }
              ancestor = ancestor.parentElement;
            }
            this.shellMutationHooks.inspected?.();
          },
        });
        this.shells.set(item.id, shell);
        if (this.shellsHidden) shell.setHidden(true);
        if (retained) shell.restorePresentation(retained.state);
        shell.attach(node);
      }
      node.removeAttribute("data-chat-lazy"); deferredBodies.delete(node);
      const value = current.item;
      shell.update(value.type === "command" || value.type === "tool" ? value.output : undefined, shellMetadata(value, this.conversationTitle ?? this.conversationId!)!, value.type === "tool" ? value.error : undefined);
    };
    if (this.shells.has(item.id) || !this.deferClosedActivity || open || auto) materialize();
    else {
      node.setAttribute("data-chat-lazy", ""); deferredBodies.set(node, materialize);
      if (!old) node.addEventListener("toggle", () => { if (node.hasAttribute("open")) deferredBodies.get(node)?.(); });
    }
    return node;
  }

  /** true detaches for navigation/loading; the default explicitly evicts state. */
  reset(retainShellPresentation = false): void {
    if (retainShellPresentation && this.conversationId) {
      let retained = this.shellPresentations.get(this.conversationId);
      if (!retained) this.shellPresentations.set(this.conversationId, retained = new Map());
      for (const [id, shell] of this.shells) {
        const node = this.entries.get(id)?.node;
        retained.set(id, { state: shell.presentation(), open: !!node?.hasAttribute("open") && !node.hasAttribute("data-auto-open"), closed: !!node?.hasAttribute(READER_CLOSED) });
      }
    } else if (!retainShellPresentation) this.shellPresentations.clear();
    for (const shell of this.shells.values()) shell.dispose();
    this.shells.clear();
    for (const entry of this.entries.values()) {
      deferredBodies.delete(entry.node);
      // The timeline is cleared: no entry's visual will be reused.
      releaseChatVisuals(entry.node);
    }
    this.entries.clear();
    this.draftEntries.clear();
    this.groupEntries.clear();
    this.dayEntries.clear();
    this.clearDayRollover();
    this.labelledDay = undefined;
    // A confirmation left open belongs to the conversation that was showing;
    // the next one starts every card at its pending choices, and a request
    // id reused elsewhere must not inherit the stage.
    this.confirming.clear();
    this.focusAfterPaint = undefined;
    this.conversationId = null;
  }
}

type MessageAuthors = { user: string; assistant: string };

/** "You, 07:47": the day is on the separator above and in the full title. */
function messageName(author: string, at: number): string {
  return knownTime(at) ? `${author}, ${clockTime(at)}` : author;
}

function nameMessage(node: HTMLElement, item: ConversationItem, authors: MessageAuthors): void {
  if (!node.matches("article")) return;
  if (item.type === "user_message") node.setAttribute("aria-label", messageName(authors.user, item.createdAt));
  else if (item.type === "assistant_message") node.setAttribute("aria-label", messageName(authors.assistant, item.createdAt));
}

function shellMetadata(item: ConversationItem, conversation: string): ShellOutputMetadata | null {
  const detail = item.type === "tool" ? describeToolDetail(item) : undefined;
  if (item.type !== "command" && detail?.kind !== "bash") return null;
  if (item.type !== "command" && item.type !== "tool") return null;
  const completedAt = item.completedAt;
  return {
    command: item.type === "command" ? item.command : detail!.kind === "bash" ? detail.command : "",
    conversation, status: item.status,
    ...(detail?.kind === "bash" ? { description: [detail.description, detail.background ? "started in the background" : ""].filter(Boolean).join(" · ") } : {}),
    ...(item.type === "command" && item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
    ...(completedAt === undefined ? {} : { completedAt }),
  };
}

/**
 * Summary label for each todo update, derived by walking the timeline in order
 * and diffing each snapshot against the one before it. Cross-item context, so
 * it cannot live in the per-item `describeToolDetail`.
 */
function todoActivityLabels(items: readonly ConversationItem[]): Map<string, TodoSummary> {
  const labels = new Map<string, TodoSummary>();
  let previous: TodoEntry[] = [];
  for (const item of items) {
    if (item.type !== "tool") continue;
    const detail = describeToolDetail(item);
    if (detail.kind !== "todo") continue;
    labels.set(item.id, todoActivitySummary(deriveTodoActivities(previous, detail.entries), detail.entries));
    previous = detail.entries;
  }
  return labels;
}

/**
 * The live todo list: the newest `todowrite` snapshot in the conversation.
 * Each write carries the whole list, so the last one is the current state.
 */
export function latestTodoEntries(items: readonly ConversationItem[]): TodoEntry[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.type !== "tool") continue;
    const detail = describeToolDetail(item);
    if (detail.kind === "todo") return detail.entries;
  }
  return [];
}

// `model` and `usage` come from the child session the subagent ran as,
// mirrored onto this tool item by the adapter — the client holds one
// conversation's projection and can never read a child's. Both are optional:
// a subagent that has not reported them still has a row to render.
export type SubagentEntry = {
  id: string;
  description: string;
  subagent?: string;
  status: ConversationStatus | string;
  conversationId?: string;
  model?: string;
  usage?: TokenUsage;
  // The agent's latest progress note for a still-running subagent, from the
  // background task that runs it. Absent once settled, or where the agent
  // reports none.
  progress?: string;
  // A skill Claude Code ran as a fork of itself rather than a subagent
  // launch (design D10). It belongs in the same track — it is a run of its
  // own with a transcript of its own — but it is named by the skill it runs,
  // not by a subagent type and a task description, so the label says so.
  kind?: "fork";
};

export function subagentLabel(entry: SubagentEntry): string {
  if (entry.kind === "fork") return `Skill · ${entry.description}`;
  return entry.subagent ? `${entry.subagent} · ${entry.description}` : entry.description;
}

/**
 * What a fork is doing right now, read off one of its tool rows in the
 * parent timeline: the tool and what it is working on ("Bash · git diff
 * HEAD"). The same two facts the row itself leads with.
 */
function toolActivityNote(detail: ToolDetail): string {
  const subject = toolSubject(detail);
  return subject ? `${detail.label} · ${subject}` : detail.label;
}

/**
 * Subagents launched in this conversation, in the order they started. Unlike
 * todos, each `task` call is its own agent rather than a snapshot of one list,
 * so every item counts — a fan-out of three is three entries.
 *
 * A skill Claude Code ran as a fork of itself counts too, from the moment it
 * starts. A current CLI names the fork at its start edge, so its Skill row is
 * openable from then on (design D13); an older one names it only when it
 * ends (design D10), and without an entry here the track — and the reader —
 * would have nothing at all to say about a run that may go on for minutes. A
 * skill that settles without ever naming a child was no fork but an ordinary
 * skill load, a moment's work, and leaves no entry behind.
 *
 * The run a typed command launches has no launching row at all; its own
 * foreground task row is its entry.
 */
export function subagentEntries(items: readonly ConversationItem[]): SubagentEntry[] {
  // The running task behind each launching row, by the tool use that launched
  // it. The task item knows the child from its start edge — the launching row
  // only learns it from the tool result, at the end — so while the run is
  // going, the task is what makes the row openable and names its progress.
  const runningTasks = backgroundTasksByTool(items);
  const entries: SubagentEntry[] = [];
  // The fork currently running, if any, and when its launching row was
  // created. Nothing in a tool item says which run produced it, so the
  // attribution is positional: while a Skill row is running the turn is
  // blocked on that tool call, and the only frames that can arrive are the
  // fork's own (a tool the parent started alongside the skill shares the
  // launching frame's timestamp, which is why the note takes rows created
  // strictly later). Two forks running at once are indistinguishable this
  // way — the later one takes the note — which is the price of a signal
  // that is otherwise not reported at all. A fork named at its start routes
  // its rows into its own transcript instead (design D13), so it leaves the
  // parent nothing to take a note from: its activity is in the transcript.
  let fork: { entry: SubagentEntry; createdAt: number } | undefined;
  for (const item of items) {
    // A run with no launching row of its own — the review a typed command
    // launches (design D13) — is listed from its own row, named by the
    // command, and openable from the moment Claude Code names it. There is
    // no tool row to merge it with, and it is no subagent type's launch.
    if (item.type === "background_task" && item.foreground === true) {
      entries.push({
        id: item.id,
        description: item.description,
        status: item.status,
        ...(item.childConversationId === undefined ? {} : { conversationId: item.childConversationId }),
        ...(item.status === "running" && item.progress !== undefined ? { progress: item.progress } : {}),
      });
      continue;
    }
    if (item.type !== "tool") continue;
    const detail = describeToolDetail(item);
    if (detail.kind === "skill") {
      const running = item.status === "running" || item.status === "pending";
      fork = undefined;
      // Running, or ended having named its child: either is a fork the
      // reader may want to follow. A settled skill with no child named
      // nothing and ran nothing — it stays out rather than lingering as a
      // finished run that never was.
      if (!running && detail.conversationId === undefined) continue;
      const entry: SubagentEntry = {
        id: item.id,
        description: detail.name,
        status: item.status,
        kind: "fork",
        ...(detail.conversationId === undefined ? {} : { conversationId: detail.conversationId }),
      };
      entries.push(entry);
      if (running) fork = { entry, createdAt: item.createdAt };
      continue;
    }
    if (detail.kind !== "agent") {
      if (fork && item.createdAt > fork.createdAt) fork.entry.progress = toolActivityNote(detail);
      continue;
    }
    const task = runningTasks.get(item.id);
    const conversationId = detail.conversationId ?? task?.childConversationId;
    // A live task outranks the launching row's own status. A backgrounded
    // Agent's tool result arrives at LAUNCH (`status: "async_launched"`), so
    // the row completes while the agent is still working — read literally it
    // would announce a running subagent as finished. The task row is the one
    // that knows the run is still going, so while it runs the entry reads as
    // running and carries the agent's latest progress note. A settled task,
    // or none at all, leaves the row to speak for itself.
    const progress = task?.status === "running" ? task.progress : undefined;
    entries.push({
      id: item.id,
      description: detail.description,
      ...(detail.subagent === undefined ? {} : { subagent: detail.subagent }),
      status: task?.stateUncertain ? "status unavailable" : task?.status ?? item.status,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(item.model === undefined ? {} : { model: item.model }),
      ...(item.usage === undefined ? {} : { usage: item.usage }),
      ...(progress === undefined ? {} : { progress }),
    });
  }
  return entries;
}

/**
 * What a group line's status dot says. `failed` outranks `live`: a step that
 * failed mid-turn is the one thing the reader must not miss while the line
 * stays collapsed, so the dot reddens the moment it happens rather than at
 * settle. `clean` is a finished group whose every member ended without
 * failing (a cancelled step is not a failure).
 */
export type GroupOutcome = "live" | "clean" | "failed";

type TimelineGroup = { id: string; live: boolean; summary: string; outcome: GroupOutcome; failed: number };

type TimelineSegment = {
  group: TimelineGroup | null;
  items: ConversationItem[];
};

const GROUP_MIN = 3;

type ActivityItem = Extract<ConversationItem, { type: "tool" | "command" | "reasoning" | "background_task" | "file_change" }>;

function isActivity(item: ConversationItem): item is ActivityItem {
  return item.type === "tool" || item.type === "command" || item.type === "reasoning" || item.type === "background_task" || item.type === "file_change";
}

/**
 * A member's lifecycle state, where it has one. A file-change row reports
 * what a step did to a file; it is not a step, so it has no state — it never
 * runs, never fails, and never holds a run back from folding. OpenCode
 * reports one per touched path on nearly every message, so a run split by
 * them would never reach GROUP_MIN.
 */
function stepStatus(item: ActivityItem): Exclude<ActivityItem, { type: "file_change" }>["status"] | undefined {
  return item.type === "file_change" ? undefined : item.status;
}

/**
 * Waiting on the agent's first sign of life for this turn: the prompt is
 * accepted and nothing newer than the reader's own message has arrived. A
 * local model that must load its weights sits in this state for a long
 * while, and the composer's "Working" line — visually hidden in touch mode —
 * would otherwise be the only thing saying anything was happening at all.
 * Pure over the timeline, so the working line can be one element from this
 * state through the steps to done.
 */
export function awaitingFirstResponse(items: readonly ConversationItem[], status: ConversationStatus, acceptedDrafts = false): boolean {
  if (!isLiveConversationStatus(status)) return false;
  if (acceptedDrafts) return true;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.type === "user_message") return true;
    // A previous turn's footer, a hidden usage carrier, a context report,
    // and a compaction marker say nothing about THIS turn's response; keep
    // looking past them.
    if (item.type === "turn_status" || item.type === "context_report" || item.type === "context_window" || item.type === "compaction") continue;
    if (item.type === "assistant_message" && item.markdown === "") continue;
    return false;
  }
  return false;
}

/**
 * Splits the timeline into flat items and groupable runs. A run of
 * consecutive activity rows (tool, command, reasoning, background task,
 * file change) collapses behind one group line when it is long enough and
 * every member has finished. The trailing run of a still-running turn collapses from its
 * very first member instead: that is the work happening now, and one line
 * saying so — opened on demand — keeps the timeline calm while it does.
 * Letting the first steps render flat and then fold at three would be the
 * flicker the line exists to remove. A turn with nothing back yet gets the
 * same line with no members, so the reader watches one element from
 * "accepted" to "done".
 *
 * The live tail is the run after the prompt of the running turn. While that
 * prompt exists only as an accepted draft — the user-message echo has not
 * landed — every item on the timeline precedes it, so a trailing run there
 * is the PREVIOUS turn's work and follows the finished-run rules; the draft
 * gets the awaiting line, and only that.
 */
function activitySegments(items: readonly ConversationItem[], status: ConversationStatus, acceptedDrafts = false): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let run: ActivityItem[] = [];
  const flushRun = (isTail: boolean) => {
    if (run.length === 0) return;
    const finished = run.every(item => stepStatus(item) !== "running" && stepStatus(item) !== "pending");
    const live = isTail && !acceptedDrafts && isLiveConversationStatus(status);
    segments.push(live || (run.length >= GROUP_MIN && finished)
      ? { group: describeGroup(run, live), items: run }
      : { group: null, items: run });
    run = [];
  };
  for (const item of items) {
    if (isActivity(item)) {
      run.push(item);
      continue;
    }
    flushRun(false);
    segments.push({ group: null, items: [item] });
  }
  flushRun(true);
  if (awaitingFirstResponse(items, status, acceptedDrafts)) {
    // Keyed by the prompt it answers: a different element from the group the
    // first step will start (which is keyed by that step), so the empty form
    // never carries an open state — there is nothing in it to open.
    const prompt = items.findLast(item => item.type === "user_message");
    segments.push({ group: { id: `group:${prompt?.id ?? "awaiting"}`, live: true, summary: "", outcome: "live", failed: 0 }, items: [] });
  }
  return segments;
}

function describeGroup(run: readonly ActivityItem[], live: boolean): TimelineGroup {
  const failed = run.filter(item => stepStatus(item) === "failed").length;
  return {
    id: `group:${run[0]!.id}`,
    live,
    summary: live ? currentStep(run) : groupSummary(run),
    outcome: failed > 0 ? "failed" : live ? "live" : "clean",
    failed,
  };
}

/**
 * The words beside the dot when a step failed — "1 failed" — so the outcome
 * reaches a reader who cannot tell the dot's colours apart or is hearing the
 * line read out. Clean and live say nothing here: the count and "Working"
 * already cover them, and a line that keeps saying "fine" is noise.
 */
function failedLabel(failed: number): string {
  return failed > 0 ? `${failed} failed` : "";
}

/**
 * The step in flight, for the working line: the last member still running or
 * pending, else the last step (between steps, the line names what just
 * happened rather than going blank). A file-change row is passed over for
 * that: "Updated foo.ts" on a live line reads as a step in flight, and it is
 * the result of the Edit before it. Only a tail of nothing but file rows
 * names one. Not the rolling summary — "Fetch … · WebSearch ×3" reads as a
 * ledger, and a status line should read as a status.
 */
function currentStep(run: readonly ActivityItem[]): string {
  const step = run.findLast(item => stepStatus(item) === "running" || stepStatus(item) === "pending")
    ?? run.findLast(item => item.type !== "file_change")
    ?? run[run.length - 1]!;
  const { label, subject } = stepName(step);
  return subject ? `${label} ${workspaceRelative(subject)}` : label;
}

/** "Working · 20s" from the turn's elapsed time; "Working" when no clock is known. */
export function workingLabel(elapsedMs: number | undefined): string {
  return elapsedMs === undefined ? "Working" : `Working · ${formatElapsed(elapsedMs)}`;
}

/** "12s" / "1m 5s", never empty — a clock that starts at "0s". */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// The markup of a group line, in its two forms. The populated form is a
// details whose body holds the member rows; the awaiting form has no members
// and is not a details, so it offers no cursor and no toggle — but it keeps
// the same classes and the same slots, so the swap to the populated form
// when the first step arrives moves nothing on screen. The awaiting form
// carries no item id: it is a status line, not a transcript entry, and
// everything that walks `[data-chat-item-id]` (anchors, the last delivered
// message) must keep seeing the entries only. The dot is decoration: what
// its colour says is also said in words (the failed count), so the line
// never relies on colour alone.
function renderGroup(id: string, awaiting: boolean, open: boolean): string {
  const line = `<span class="chat-group-dot" aria-hidden="true"></span><span class="chat-group-count"></span><span class="chat-group-outcome"></span><span class="chat-activity-subject"></span>`;
  if (awaiting) return `<div class="chat-item chat-activity-group is-awaiting"><div class="chat-group-line">${line}</div></div>`;
  return `<details class="chat-item chat-activity-group" data-chat-item-id="${escapeHtmlAttribute(id)}"${open ? " open" : ""}><summary>${line}</summary><div class="chat-group-items"></div></details>`;
}

/**
 * How a step is named on a group line: its kind, and what it acted on where
 * the agent said. Grouped reasoning stays "Thought" without a duration — the
 * line counts kinds of steps, and per-entry timings belong on the entries.
 * A file change is named by what happened to the file: "Updated foo.ts".
 */
function stepName(item: ActivityItem): { label: string; subject: string | undefined } {
  if (item.type === "file_change") return { label: FILE_CHANGE_LABELS[item.operation], subject: item.path };
  if (item.type === "command") return { label: "Shell", subject: commandSubject(item.command) };
  if (item.type === "reasoning") return { label: item.label ?? (item.status === "running" || item.status === "pending" ? "Thinking" : "Thought"), subject: undefined };
  if (item.type === "background_task") return { label: backgroundTaskLabel(item), subject: item.description };
  const detail = describeToolDetail(item);
  return { label: detail.label, subject: toolSubject(detail) };
}

const FILE_CHANGE_LABELS: Record<Extract<ConversationItem, { type: "file_change" }>["operation"], string> = { create: "Created", update: "Updated", delete: "Deleted" };

// How many steps a collapsed group names before it counts the rest.
const GROUP_NAMED = 3;

/**
 * The collapsed line of a group: the first few steps that acted on
 * something, named with it ("Bash ./hello.sh · Bash ls -la · Read
 * README.md"), then everything else counted by kind ("Thought ×3"). Naming
 * is what makes the line legible without opening it (spec: a group still
 * names the commands it contains); counting keeps a long run to one line,
 * and reasoning steps — which act on nothing — never take a named slot.
 * Neither does a file change: its path is the one the Edit before it already
 * named, so a slot spent on it says the same file twice and pushes the next
 * tool into the counted tail. File rows are counted ("Updated ×2").
 */
function groupSummary(run: readonly ActivityItem[]): string {
  const named: string[] = [];
  const counts = new Map<string, number>();
  for (const item of run) {
    const { label, subject } = stepName(item);
    if (subject && item.type !== "file_change" && named.length < GROUP_NAMED) {
      named.push(`${label} ${workspaceRelative(subject)}`);
      continue;
    }
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const counted = [...counts.entries()].map(([label, count]) => count > 1 ? `${label} ×${count}` : label);
  return [...named, ...counted].join(" · ");
}

/** "Thinking" while it streams; "Thought for 12s" (or just "Thought") after. */
export function reasoningLabel(item: Extract<ConversationItem, { type: "reasoning" }>): string {
  // Recalled context carries its own label; only the model's own thinking
  // is "Thought".
  if (item.label) return item.label;
  if (item.status === "running" || item.status === "pending") return "Thinking";
  const worked = item.durationMs === undefined ? "" : formatWorked(item.durationMs);
  return worked ? `Thought for ${worked}` : "Thought";
}

/**
 * Duration of each finished turn, keyed by its turn_status item: the span
 * from the prompt that started the turn to the status that closed it. One
 * footer per prompt — a second status without a new prompt gets no figure.
 */
function turnDurations(items: readonly ConversationItem[]): Map<string, number> {
  const durations = new Map<string, number>();
  let promptAt: number | null = null;
  for (const item of items) {
    if (item.type === "user_message") {
      if (item.createdAt) promptAt = item.createdAt;
      continue;
    }
    if (item.type === "turn_status" && promptAt !== null && item.createdAt > promptAt) {
      durations.set(item.id, item.createdAt - promptAt);
      promptAt = null;
    }
  }
  return durations;
}

function formatWorked(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "";
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Streaming-friendly updates that avoid rebuilding the node. */
function patchInPlace(entry: RenderedEntry, item: ConversationItem, completedAssistant = false): boolean {
  const current = entry.item;
  if (current.type !== item.type) return false;
  if (item.type === "assistant_message" && current.type === "assistant_message") {
    const content = entry.node.querySelector<HTMLElement>(".chat-assistant-content");
    if (!content) return false;
    if (current.markdown !== item.markdown || current.visuals !== item.visuals || entry.node.dataset.complete !== String(completedAssistant)) {
      const next = document.createElement("div");
      next.innerHTML = renderChatMarkdown(item.markdown, { streaming: !completedAssistant, visuals: item.visuals });
      const focused = reconcileChatVisuals(content, next);
      content.replaceChildren(...Array.from(next.childNodes));
      // Moving/replacing a visual through the staging tree blurs its control.
      // Restore only the matched occurrence/control, never autofocus or scroll.
      if (focused && content.contains(focused)) focused.focus({ preventScroll: true });
    }
    entry.node.dataset.complete = String(completedAssistant);
    if (!completedAssistant) entry.node.querySelectorAll("[data-chat-copy], [data-chat-wrap]").forEach(control => control.remove());
    decorateCodeBlocks(entry.node);
    entry.item = item;
    return true;
  }
  // A pending question is republished whenever its tool part moves, but a
  // rebuilt node would discard the answers being typed into it and reset the
  // step in view. An unchanged question keeps its DOM.
  if (item.type === "question" && current.type === "question") {
    if (current.status !== item.status || current.requestId !== item.requestId) return false;
    if (JSON.stringify(current.questions) !== JSON.stringify(item.questions)) return false;
    entry.item = item;
    return true;
  }
  if (item.type === "reasoning" && current.type === "reasoning") {
    entry.node.className = `chat-item chat-activity is-${item.status}`;
    const status = entry.node.querySelector(".chat-activity-status");
    if (status) status.textContent = activityStatusText(item.status, undefined);
    const label = entry.node.querySelector("summary > span");
    if (label) label.textContent = reasoningLabel(item);
    const pre = entry.node.querySelector("pre");
    if (pre) pre.textContent = item.text;
    entry.item = item;
    return true;
  }
  return false;
}

function clearChildren(target: HTMLElement): void {
  while (target.firstChild) target.firstChild.remove();
}

function buildNode(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host.firstElementChild as HTMLElement;
}

/**
 * Shared by timeline items, drafts, and the queue dock. A reference without
 * an id (a replayed attachment that could not be recovered) renders the
 * labeled placeholder immediately; one whose stored bytes have since
 * vanished gets the same treatment when its image errors
 * (decorateAttachmentImages). Names are hostile input: escaped everywhere.
 */
function renderMessageAttachments(attachments: readonly MessageAttachment[] | undefined): string {
  if (!attachments?.length) return "";
  const entries = attachments.map(attachment => {
    const name = escapeHtml(attachment.name);
    if (!attachment.id) {
      return `<span class="chat-message-attachment is-missing" role="listitem"><span class="chat-attachment-missing" aria-hidden="true">?</span><span class="chat-attachment-name">${name}</span></span>`;
    }
    const source = appUrl(`/api/chat/attachments/${encodeURIComponent(attachment.id)}`);
    const src = escapeHtmlAttribute(source);
    const label = escapeHtmlAttribute(`View ${attachment.name} full size`);
    return `<span class="chat-message-attachment" role="listitem"><button type="button" class="chat-attachment-view" ${attachmentViewAttributes({ source, name: attachment.name, type: attachment.mimeType })} aria-label="${label}"><img class="chat-message-attachment-thumb" src="${src}" alt="${escapeHtmlAttribute(attachment.name)}" loading="lazy"></button><span class="chat-attachment-name">${name}</span></span>`;
  });
  return `<div class="chat-message-attachments" role="list" aria-label="Attached images">${entries.join("")}</div>`;
}

/** Swaps a thumbnail whose bytes are gone for the labeled placeholder. */
export function decorateAttachmentImages(root: HTMLElement): void {
  for (const image of root.querySelectorAll<HTMLImageElement>(".chat-message-attachment-thumb")) {
    if (image.dataset.attachmentWatched) continue;
    image.dataset.attachmentWatched = "true";
    image.addEventListener("error", () => {
      const placeholder = document.createElement("span");
      placeholder.className = "chat-attachment-missing";
      placeholder.setAttribute("aria-hidden", "true");
      placeholder.textContent = "?";
      image.closest(".chat-message-attachment")?.classList.add("is-missing");
      // Bytes are gone; a viewer opening on this reference has nothing to show.
      const view = image.closest<HTMLButtonElement>(ATTACHMENT_VIEW_SELECTOR);
      if (view) {
        view.disabled = true;
        clearAttachmentView(view);
      }
      image.replaceWith(placeholder);
    }, { once: true });
  }
}

function renderDraft(draft: AcceptedDraft): string {
  const label = draft.awaiting ? "Sent — waiting for the agent to confirm" : draft.unconfirmed ? "Acceptance unconfirmed — do not repeat" : draft.messageId.startsWith("pending:") ? "Sending…" : "Delivered, waiting for agent history";
  return `<article class="chat-item chat-user-message is-pending" data-chat-item-id="draft-${escapeHtmlAttribute(draft.requestId)}">${renderMessageAttachments(draft.attachments)}${quotedMessageMarkup(draft.text, "p")}<small>${label}</small></article>`;
}

// What the dock needs beyond the entries to decide each one's actions
// (opencode-v2-steering D10): the agent's capabilities, whether the turn
// runs, and whether an entry's text is a command (commands are never steered).
export type QueueDockContext = {
  // Explicit page scope. Null leaves a conversation; omission supports older
  // callers without inheriting the last explicitly scoped conversation.
  conversationId?: string | null;
  steering: boolean;
  sendNow: boolean;
  running: boolean;
  isCommand: (text: string) => boolean;
  // The dock note while any steer is pending: delivery-time configuration,
  // plus a visible warning above the entries when a replacement is staged.
  note?: HTMLElement;
  replacement?: boolean;
  pausedSteers?: number;
  /** The heading says what the paused list waits for, so its cards do not. */
  pauseExplained?: boolean;
  /** How many messages are held; one alone is not chosen from others. */
  heldCount?: number;
  /** The edit this page's composer holds; any other open edit is elsewhere. */
  editId?: string;
  // Page-local classification from a withdrawal-specific error, never inferred
  // from the public unconfirmed marker (which also covers admission/resume).
  withdrawalRetries?: Pick<ReadonlySet<string>, "has">;
  pendingActions?: Pick<ReadonlySet<string>, "has">;
  // Shared disclosure state; omitted by callers without compact presentation.
  compactOpen?: boolean;
};

export const STEER_MODEL_NOTE = "Steers run with the conversation's model and mode as they stand when delivered.";

export function pendingSteerReplacementNote(queued: readonly QueuedMessage[]): string {
  const steers = queued.filter(entry => entry.delivery === "steer");
  if (!steers.length) return "";
  return `${steers.length} pending steer${steers.length === 1 ? "" : "s"} will be delivered together with your replacement.`;
}

// What a paused list waits for, said once for all of it. The next message
// wakes the queue: without steering it joins the end, so the held messages go
// first; with steering the order depends on how that message is delivered, so
// none is promised.
function pausedQueueLine(count: number, steering: boolean): string {
  return steering ? "Resumes when you send a message" : `Your next message sends ${count === 1 ? "this first" : "these first, in this order"}`;
}

function queuedTag(entry: QueuedMessage, context: QueueDockContext, heldAdmissionBlocked: boolean, last: boolean): string {
  if (entry.paused && heldAdmissionBlocked) return "Blocked by unconfirmed admission";
  if (entry.editId) return [entry.editId === context.editId ? "" : "On another screen", last ? "" : "Later messages wait for it"].filter(Boolean).join(". ");
  return entry.paused ? context.pauseExplained ? "" : pausedQueueLine(1, context.steering) : entry.delivery === "steer" ? "Next step" : "After this turn";
}

// The entry's own actions, in rail order (switch or send first, then edit,
// then remove), as `[attribute, label]` pairs — a pure decision the renderer
// and the tests share.
export function queuedActions(entry: QueuedMessage, context: QueueDockContext): Array<[string, string]> {
  const actions: Array<[string, string]> = [];
  // While it is edited it goes nowhere. Here, the composer saves or cancels;
  // elsewhere, Edit takes the edit over.
  if (entry.editId && entry.editId === context.editId) return [];
  const send = context.pausedSteers ? "Send now + paused steers" : (context.heldCount ?? 0) > 1 ? "Send only this" : "Send now";
  if (entry.editId) {
    // Edit and Remove alone.
  } else if (entry.delivery === "steer") {
    actions.push(["data-queue-queue", "Queue"]);
  } else if (context.steering) {
    // On a steering agent, Send now IS the switch to steer (D8); a command
    // cannot go to the agent's inbox either way.
    if (!context.isCommand(entry.text)) actions.push(context.running ? ["data-queue-steer", context.pausedSteers ? "Steer + paused steers" : "Steer"] : ["data-queue-send-now", send]);
  } else if (context.sendNow && !context.running) {
    actions.push(["data-queue-send-now", send]);
  }
  actions.push(["data-queue-edit", "Edit"], ["data-queue-remove", "Remove"]);
  return actions;
}

// A pending message is not a timeline item: it renders in the dock above the
// composer with its delivery label and its actions, and only becomes a
// transcript entry when the agent delivers it.
function renderQueued(entry: QueuedMessage, context: QueueDockContext, discriminator?: number, heldAdmissionBlocked = false, last = true): string {
  const id = escapeHtmlAttribute(entry.id);
  const classes = `chat-queued-message ${entry.delivery === "steer" ? "is-steer" : "is-held"}`;
  const message = quotedMessageName(entry.text) || "Image attachment";
  const actions: Array<[string, string]> = entry.unconfirmed
    ? context.withdrawalRetries?.has(entry.id) ? [["data-queue-remove", "Retry withdrawal"]]
      : entry.admissionUncertaintyId ? [["data-queue-discard", "Discard local record"]] : []
    : queuedActions(entry, context);
  const buttons = actions.map(([attribute, label]) => `<button type="button" class="chat-queued-action${attribute === "data-queue-remove" ? " chat-queued-remove" : ""}" aria-label="${escapeHtmlAttribute(`${label} “${message}”${discriminator === undefined ? "" : `, pending message ${discriminator}`}`)}" ${attribute}="${id}"${context.pendingActions?.has(entry.id) ? " disabled" : ""}>${escapeHtml(label)}</button>`).join("");
  return `<article class="${classes}" role="listitem" data-chat-queued-id="${id}" data-delivery="${entry.delivery}"${entry.paused ? " data-paused" : ""}${entry.editId ? " data-editing" : ""}><div class="chat-queued-heading"><strong class="chat-queued-badge">${entry.delivery === "steer" ? "Steer" : "Queue"}</strong>${entry.unconfirmed ? '<span class="chat-queued-paused">Outcome unconfirmed</span>' : entry.editId ? '<span class="chat-queued-paused">Being edited</span>' : entry.paused ? '<span class="chat-queued-paused">Paused</span>' : ""}<small class="chat-queued-tag">${entry.unconfirmed ? "Do not repeat this pending message" : escapeHtml(queuedTag(entry, context, heldAdmissionBlocked, last))}</small></div>${renderMessageAttachments(entry.attachments)}${quotedMessageMarkup(entry.text, "p")}<footer class="chat-queued-row"><span class="chat-queued-actions">${buttons}</span></footer></article>`;
}

// Only pending-card shapes belong here. In particular, never move a live
// control through the detached template: pointer gestures and focus belong
// to the existing node, even when its accessible name changes.
function patchQueuedCard(node: HTMLElement, next: HTMLElement, previousHtml: string): void {
  const previous = buildNode(previousHtml);
  node.className = next.className;
  node.dataset.delivery = next.dataset.delivery;
  node.toggleAttribute("data-paused", next.hasAttribute("data-paused"));
  node.toggleAttribute("data-editing", next.hasAttribute("data-editing"));
  const heading = node.querySelector<HTMLElement>(".chat-queued-heading")!;
  const nextHeading = next.querySelector<HTMLElement>(".chat-queued-heading")!;
  if (heading.innerHTML !== nextHeading.innerHTML) heading.innerHTML = nextHeading.innerHTML;
  // Compare undecorated markup, not the live thumbnail: image error handling
  // may already have replaced it with a disabled, missing-image placeholder.
  const attachments = ".chat-message-attachments";
  if (previous.querySelector(attachments)?.outerHTML !== next.querySelector(attachments)?.outerHTML) {
    node.querySelector(attachments)?.remove();
    const images = next.querySelector<HTMLElement>(attachments);
    if (images) { heading.after(images); decorateAttachmentImages(images); }
  }
  const footer = node.querySelector("footer")!;
  const quotes = ":scope > .chat-message-quotes";
  if (previous.querySelector(quotes)?.outerHTML !== next.querySelector(quotes)?.outerHTML) {
    node.querySelector(quotes)?.remove();
    const chips = next.querySelector(quotes);
    if (chips) footer.before(chips);
  }
  const text = node.querySelector(":scope > p");
  const nextText = next.querySelector(":scope > p");
  if (text?.textContent !== nextText?.textContent) {
    if (text && nextText) text.textContent = nextText.textContent;
    // The typed words come before the quotes, as renderQueued orders them.
    else if (nextText) (node.querySelector(quotes) ?? footer).before(nextText);
    else text?.remove();
  }
  const actions = node.querySelector<HTMLElement>(".chat-queued-actions")!;
  const key = (button: Element) => [...button.attributes].find(attribute => attribute.name.startsWith("data-queue-"));
  const oldButtons = [...actions.querySelectorAll<HTMLButtonElement>("button")];
  const ordered = [...next.querySelectorAll<HTMLButtonElement>(".chat-queued-actions button")].map(candidate => {
    const action = key(candidate)!;
    const existing = oldButtons.find(button => button.getAttribute(action.name) === action.value);
    if (!existing) return candidate;
    const previouslyDisabled = previous.querySelector<HTMLButtonElement>(`[${action.name}]`)?.disabled;
    const disabled = candidate.disabled || existing.disabled && !previouslyDisabled;
    existing.className = candidate.className;
    existing.setAttribute("aria-label", candidate.getAttribute("aria-label")!);
    existing.textContent = candidate.textContent;
    existing.disabled = disabled;
    return existing;
  });
  // Action order is fixed; insert only new actions, leaving surviving nodes
  // connected even when an earlier action disappears.
  for (const button of oldButtons) if (!ordered.includes(button)) button.remove();
  let cursor = actions.firstElementChild;
  for (const button of ordered) {
    if (button === cursor) cursor = cursor.nextElementSibling;
    else actions.insertBefore(button, cursor);
  }
}

/**
 * Reconciles the queue dock — the strip docked to the composer that shows
 * what is pending: steers first, then the workspace's held queue (D5).
 * Deliberately outside the timeline scroll: a pending message must sit
 * against the composer whatever length the transcript is and wherever the
 * reader has scrolled it.
 */
export class QueueDockRenderer {
  private readonly entries = new Map<string, { node: HTMLElement; html: string; number: number; disambiguated: boolean }>();
  // Live identities plus at most 64 recently absent submissions bridge the
  // empty snapshot between withdrawal and re-holding. No DOM is retained for
  // absent entries; reset ends this conversation's numbering lifetime.
  private readonly pendingNumbers = new Map<string, { number: number; disambiguated: boolean }>();
  private conversationId: string | null | undefined;
  private nextPendingNumber = 0;
  private replacementWarningShown = false;

  render(target: HTMLElement, queued: readonly QueuedMessage[], context: QueueDockContext = { steering: false, sendNow: false, running: true, isCommand: () => false }): void {
    if (context.conversationId !== this.conversationId) {
      this.reset();
      this.conversationId = context.conversationId;
    }
    target.dataset.expanded = String(context.compactOpen !== false);
    context = { ...context, pausedSteers: queued.filter(entry => entry.delivery === "steer" && entry.paused).length, heldCount: queued.filter(entry => entry.delivery === "queue").length };
    let header = target.querySelector<HTMLElement>(":scope > .chat-queue-header");
    if (!header) {
      header = target.ownerDocument.createElement("div");
      header.className = "chat-queue-header";
      target.prepend(header);
    }
    const steers = queued.filter(entry => entry.delivery === "steer").length;
    const paused = queued.some(entry => entry.unconfirmed) ? undefined : queued.find(entry => entry.delivery === "steer" && entry.paused);
    const breakdown = [steers > 0 && `${steers} steer${steers === 1 ? "" : "s"}`, queued.length > steers && `${queued.length - steers} queued`].filter(Boolean).join(" · ");
    // Open or closed, one line says that the list is paused and what the next message does.
    const held = queued.filter(entry => entry.paused && !entry.unconfirmed);
    const pausedLine = held.length > 0 && !queued.some(entry => entry.unconfirmed)
      ? `<span class="chat-queued-paused">Paused</span><span class="chat-pending-paused">${escapeHtml(pausedQueueLine(held.length, context.steering))}</span>` : "";
    context.pauseExplained = pausedLine !== "";
    const counts = context.compactOpen === undefined
      ? `<span>${queued.length} pending</span><span class="chat-queue-breakdown">${breakdown ? ` · ${breakdown}` : ""}</span>${pausedLine}`
      : `<span>${breakdown || "No pending messages"}</span>${pausedLine}`;
    const heading = context.compactOpen === undefined ? `<strong>${counts}</strong>` : `<button type="button" class="chat-pending-toggle" data-pending-toggle aria-expanded="${context.compactOpen}" aria-controls="chat-queue-items">${counts}</button>`;
    const headerHtml = heading;
    if (header.innerHTML !== headerHtml) {
      // Counts/expansion can change between pointerdown and click. Keep the
      // actual action nodes, not merely a replacement's restored focus.
      const next = target.ownerDocument.createElement("div");
      next.innerHTML = headerHtml;
      const previous = [...header.children];
      const ordered = [...next.children].map(candidate => {
        const existing = previous.find(node => node.tagName === candidate.tagName
          && ["data-pending-toggle", "data-queue-send-now"].every(key => node.getAttribute(key) === candidate.getAttribute(key)));
        if (!existing) return candidate;
        for (const attribute of [...existing.attributes]) {
          // The request handler owns this transient lock until its finally;
          // a count repaint must not admit the same batch action twice.
          if (attribute.name === "disabled" && existing.tagName === "BUTTON") continue;
          if (!candidate.hasAttribute(attribute.name)) existing.removeAttribute(attribute.name);
        }
        for (const attribute of [...candidate.attributes]) existing.setAttribute(attribute.name, attribute.value);
        if (existing.innerHTML !== candidate.innerHTML) existing.innerHTML = candidate.innerHTML;
        return existing;
      });
      let cursor = header.firstElementChild;
      for (const node of ordered) {
        if (node === cursor) cursor = cursor.nextElementSibling;
        else header.insertBefore(node, cursor);
      }
      for (const node of previous) if (!ordered.includes(node)) node.remove();
    }
    // Only this content pane scrolls. Counts stay outside it; batch safety and
    // notes stay outside the list's accessible list semantics.
    let content = target.querySelector<HTMLElement>(":scope > .chat-queue-content");
    if (!content) {
      content = target.ownerDocument.createElement("div");
      content.id = "chat-queue-content";
      content.className = "chat-queue-content";
      header.after(content);
      const initialList = target.querySelector<HTMLElement>(":scope > .chat-queue-items");
      if (initialList) content.append(initialList);
    }
    let batch = content.querySelector<HTMLElement>(":scope > .chat-queue-batch");
    if (!batch) {
      batch = target.ownerDocument.createElement("div");
      batch.className = "chat-queue-batch";
      content.prepend(batch);
    }
    batch.hidden = !paused;
    if (paused) {
      let action = batch.querySelector<HTMLButtonElement>("button");
      if (action?.dataset.queueSendNow !== paused.id) {
        action = target.ownerDocument.createElement("button");
        action.type = "button";
        action.className = "chat-queued-action";
        action.dataset.queueSendNow = paused.id;
        batch.replaceChildren(action);
      }
      action.textContent = `Send ${context.pausedSteers} paused steer${context.pausedSteers === 1 ? "" : "s"} now`;
    } else batch.replaceChildren();
    let list = content.querySelector<HTMLElement>(":scope > .chat-queue-items");
    if (!list) {
      list = target.ownerDocument.createElement("div");
      list.className = "chat-queue-items";
      list.id = "chat-queue-items";
      list.setAttribute("role", "list");
      content.append(list);
    }
    list.hidden = context.compactOpen === false;
    const active = target.ownerDocument.activeElement as HTMLElement | null;
    const focusedCard = active?.closest<HTMLElement>("[data-chat-queued-id]");
    const focusedIndex = focusedCard ? [...list.children].indexOf(focusedCard) : -1;
    const ordered: HTMLElement[] = [];
    const textCounts = new Map<string, number>();
    const submissionCounts = new Map<string, number>();
    // The name the actions read out (quotedMessageName), so two messages
    // whose names match get numbers even when their quotes differ.
    const accessibleText = (text: string) => quotedMessageName(text).trim().replace(/\s+/g, " ");
    for (const entry of queued) {
      const text = accessibleText(entry.text);
      textCounts.set(text, (textCounts.get(text) ?? 0) + 1);
      if (entry.submissionId) submissionCounts.set(entry.submissionId, (submissionCounts.get(entry.submissionId) ?? 0) + 1);
    }
    const liveIdentities = new Set<string>();
    const reservedNumbers = new Map(queued.flatMap(entry => {
      const existing = this.entries.get(entry.id);
      return existing ? [[existing.number, entry.id] as const] : [];
    }));
    const usedNumbers = new Set<number>();
    let heldAdmissionBlocked = false;
    for (const entry of queued) {
      // Only an uncertain held admission blocks its held suffix. Native
      // pending steers are a separate lane and do not imply this barrier.
      if (entry.delivery === "queue" && entry.unconfirmed) heldAdmissionBlocked = true;
      // Native handles key cards and actions; logical submission identity
      // below is only for numbering across an actual delivery conversion.
      const existing = this.entries.get(entry.id);
      // Client correlation IDs and timestamps are not identity. Older frames
      // use their native handle; malformed duplicate logical IDs also fall
      // back to distinct native handles instead of aliasing concurrent rows.
      const identity = entry.submissionId && submissionCounts.get(entry.submissionId) === 1
        ? JSON.stringify(["submission", entry.submissionId]) : JSON.stringify(["native", entry.id]);
      liveIdentities.add(identity);
      const remembered = this.pendingNumbers.get(identity);
      let number = remembered?.number ?? existing?.number;
      if (number === undefined || usedNumbers.has(number) || reservedNumbers.has(number) && reservedNumbers.get(number) !== entry.id) number = ++this.nextPendingNumber;
      usedNumbers.add(number);
      const text = accessibleText(entry.text);
      const disambiguated = existing?.disambiguated === true || remembered?.disambiguated === true || !text || (textCounts.get(text) ?? 0) > 1;
      this.pendingNumbers.delete(identity);
      this.pendingNumbers.set(identity, { number, disambiguated });
      if (existing) { existing.number = number; existing.disambiguated = disambiguated; }
      const html = renderQueued(entry, context, disambiguated ? number : undefined, entry.delivery === "queue" && heldAdmissionBlocked, entry === queued.at(-1));
      if (existing && existing.html === html) {
        ordered.push(existing.node);
        continue;
      }
      const node = existing?.node ?? buildNode(html);
      if (existing) patchQueuedCard(node, buildNode(html), existing.html);
      else decorateAttachmentImages(node);
      this.entries.set(entry.id, { node, html, number, disambiguated });
      ordered.push(node);
    }
    const live = new Set(queued.map(entry => entry.id));
    for (const [id, entry] of this.entries) {
      if (!live.has(id)) {
        entry.node.remove();
        this.entries.delete(id);
      }
    }
    let recent = this.pendingNumbers.size - liveIdentities.size;
    for (const identity of this.pendingNumbers.keys()) {
      if (recent <= 64) break;
      if (!liveIdentities.has(identity)) { this.pendingNumbers.delete(identity); recent--; }
    }
    // Reorder siblings around the focused article, never detach its subtree.
    // insertBefore on that article itself drops focus in browser engines.
    const anchor = focusedCard && ordered.includes(focusedCard) ? focusedCard : null;
    const anchorIndex = anchor ? ordered.indexOf(anchor) : -1;
    if (anchor) {
      let before = anchor;
      for (let index = anchorIndex - 1; index >= 0; index--) {
        const node = ordered[index]!;
        if (node.nextElementSibling !== before) list.insertBefore(node, before);
        before = node;
      }
    }
    let cursor = anchor ? anchor.nextElementSibling : list.firstElementChild;
    for (const node of ordered.slice(anchorIndex + 1)) {
      if (node === cursor) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      list.insertBefore(node, cursor);
    }
    if (focusedIndex >= 0 && active && !active.isConnected) {
      const fallback = anchor ?? ordered[Math.min(focusedIndex, ordered.length - 1)];
      (fallback?.querySelector<HTMLButtonElement>("button:not(:disabled)")
        ?? header.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
    }
    target.hidden = queued.length === 0;
    if (context.note) {
      if (context.note.parentElement !== content) content.append(context.note);
      const steering = queued.some(entry => entry.delivery === "steer");
      context.note.hidden = !steering;
      const replacementNote = context.replacement ? pendingSteerReplacementNote(queued) : "";
      context.note.classList.toggle("is-replacement", Boolean(replacementNote));
      // Compare owned text, not escaped HTML against browser serialization
      // (for example, &#39; serializes as '). Keep a warning being read attached
      // through unrelated repaints and update real count changes in place.
      let warning = context.note.querySelector<HTMLElement>(":scope > .chat-queue-replacement");
      if (replacementNote) {
        if (!warning) {
          warning = target.ownerDocument.createElement("span");
          warning.className = "chat-queue-replacement";
          context.note.prepend(warning);
        }
        const text = `${replacementNote} `;
        if (warning.textContent !== text) warning.textContent = text;
      } else warning?.remove();
      if (steering) {
        let model = context.note.querySelector<HTMLElement>(":scope > .chat-queue-model-note");
        if (!model) {
          model = target.ownerDocument.createElement("span");
          model.className = "chat-queue-model-note";
          context.note.append(model);
        }
        if (model.textContent !== STEER_MODEL_NOTE) model.textContent = STEER_MODEL_NOTE;
      }
      // The replacement warning must be visible before the user submits,
      // not buried below the entries in the dock's scrollable list.
      if (replacementNote) {
        if (context.note.nextElementSibling !== list) list.before(context.note);
        // Moving the note before the list alone leaves it clipped when the
        // reader was at the bottom. Reveal once on entry into this state;
        // subsequent queue updates must respect the reader's own scrolling.
        if (!this.replacementWarningShown) {
          content.scrollTop = 0;
          // Revealing safety information must not move the sibling workers or
          // transcript. A constrained desktop can still reveal its work sheet.
          const reveal = () => {
            if (!target.isConnected || !this.replacementWarningShown) return;
            const dock = target.parentElement;
            if (dock?.classList.contains("chat-work-dock")) dock.dataset.workActive = "queue";
            dock?.dispatchEvent(new Event("chat-work-reveal"));
            content.scrollTop = 0;
          };
          // Undo also restores text into the composer, changing the aggregate
          // space after this renderer returns. Measure that final layout.
          if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(reveal));
        }
      } else if (list.nextElementSibling !== context.note) list.after(context.note);
      this.replacementWarningShown = Boolean(replacementNote);
    }
  }

  reset(): void {
    for (const entry of this.entries.values()) entry.node.remove();
    this.entries.clear();
    this.pendingNumbers.clear();
    this.conversationId = undefined;
    this.nextPendingNumber = 0;
    this.replacementWarningShown = false;
  }
}

function renderReverted(message: RevertedUserMessage): string {
  const id = escapeHtmlAttribute(message.id);
  return `<article class="chat-reverted-message" role="listitem" data-chat-reverted-id="${id}"><p>${escapeHtml(message.text)}</p><button type="button" class="chat-reverted-restore" data-history-restore="${id}">Restore message</button></article>`;
}

export class RevertedMessagesDockRenderer {
  private readonly entries = new Map<string, { node: HTMLElement; message: RevertedUserMessage }>();

  constructor(
    private readonly shell: HTMLDetailsElement,
    private readonly label: HTMLElement,
    private readonly target: HTMLElement,
  ) {}

  render(messages: readonly RevertedUserMessage[]): void {
    const ordered: HTMLElement[] = [];
    for (const message of messages) {
      const entry = this.entries.get(message.id);
      if (entry?.message.text === message.text) {
        ordered.push(entry.node);
        continue;
      }
      const node = buildNode(renderReverted(message));
      entry?.node.remove();
      this.entries.set(message.id, { node, message });
      ordered.push(node);
    }
    const live = new Set(messages.map(message => message.id));
    for (const [id, entry] of this.entries) {
      if (live.has(id)) continue;
      entry.node.remove();
      this.entries.delete(id);
    }
    let cursor = this.target.firstElementChild;
    for (const node of ordered) {
      if (node === cursor) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      this.target.insertBefore(node, cursor);
    }
    const label = `${messages.length} reverted ${messages.length === 1 ? "message" : "messages"}`;
    // Rewriting the same words on every render would cost a layout each time.
    if (this.label.textContent !== label) this.label.textContent = label;
    this.shell.hidden = messages.length === 0;
  }

  reset(): void {
    this.entries.clear();
    this.target.replaceChildren();
    this.shell.hidden = true;
  }
}

type RequestOrigin = { conversationId: string; label: string };

export function renderItem(item: ConversationItem, open: boolean, activeRequest: boolean, todo?: TodoSummary, durationMs?: number, origin?: RequestOrigin, readerClosed = false, allowSubagents = true, completedAssistant = false, allowRevert = false, permissionScopeNote?: string, deferClosed = false, confirming = false, linkedTool?: ToolItem, loginAction?: LoginAction, surfaceId = "", worker?: BackgroundTaskItem): string {
  const id = escapeHtmlAttribute(item.id);
  const stamp = timestampAttribute(item.createdAt);
  // A prompt a scheduled wakeup submitted opens that wakeup's turn. It is
  // not the user's message, so it is never drawn as their bubble: a header
  // names the wakeup and the prompt it carried, and points back at the
  // wakeup's row when the turn is attributed to one (spec).
  if (item.type === "user_message" && item.origin === "wakeup") {
    const back = item.wakeupId ? ` <button type="button" class="chat-wakeup-link" data-chat-jump="${escapeHtmlAttribute(`wakeup:${item.wakeupId}`)}">Show schedule</button>` : "";
    return `<div class="chat-item chat-wakeup-turn" data-chat-item-id="${id}"${stamp} role="note" aria-label="Wakeup turn"><div class="chat-wakeup-turn-head">${WAKEUP_ICON}<span class="chat-wakeup-turn-label">Wakeup</span>${back}</div>${item.text ? `<div class="chat-wakeup-turn-prompt">${escapeHtml(item.text)}</div>` : ""}</div>`;
  }
  if (item.type === "user_message") {
    const action = allowRevert
      ? `<footer class="chat-message-actions"><button type="button" class="chat-message-revert" data-history-revert="${id}" aria-label="Revert message" title="Revert message"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M6 4 2.5 7.5 6 11M3 7.5h6a4 4 0 0 1 4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button></footer>`
      : "";
    return `<article class="chat-item chat-user-message" data-chat-item-id="${id}"${stamp}>${renderMessageAttachments(item.attachments)}${quotedMessageMarkup(item.text, "div")}${action}</article>`;
  }
  if (item.type === "assistant_message") return `<article class="chat-item chat-assistant-message" data-chat-item-id="${id}" data-complete="${completedAssistant}"${stamp}><div class="chat-assistant-content markdown-body">${renderChatMarkdown(item.markdown, { streaming: !completedAssistant, visuals: item.visuals })}</div></article>`;
  if (item.type === "turn_status") {
    const worked = durationMs === undefined ? "" : formatWorked(durationMs);
    return `<footer class="chat-item chat-turn-status is-${item.status}" data-chat-item-id="${id}"${stamp} role="status">${escapeHtml(statusLabel(item.status))}${item.message ? `: ${escapeHtml(item.message)}` : ""}${worked ? ` <span class="chat-turn-worked">· worked ${worked}</span>` : ""}</footer>`;
  }
  // A turn that failed on the login: named as a login failure, the agent's
  // own words as the detail, and the way to log in.
  if (item.type === "notice" && item.code === LOGIN_FAILED_NOTICE_CODE) {
    const title = loginAction ? `${loginAction.agentName} login failed` : "Login failed";
    const action = loginAction ? `<p class="chat-login-failed-action">${loginActionMarkup(loginAction)}</p>` : "";
    return `<aside class="chat-item chat-notice is-error chat-login-failed" data-chat-item-id="${id}"${stamp} data-notice-code="${escapeHtmlAttribute(item.code)}" role="alert"><p class="chat-login-failed-title">${escapeHtml(title)}</p><p class="chat-login-failed-detail">${escapeHtml(item.message)}</p>${action}</aside>`;
  }
  if (item.type === "notice") {
    // A reset time is formatted here, in the reader's zone, never on the server.
    // Weekday and clock, never relative: the notice stays in the transcript
    // and is not re-rendered as time passes, so "in 2h" or a bare "14:00"
    // would be wrong the moment it is read later or replayed. The day marker
    // above it gives the date.
    const resets = item.resetsAt === undefined ? "" : ` Resets ${weekdayClock(item.resetsAt)}.`;
    return `<aside class="chat-item chat-notice is-${item.level}" data-chat-item-id="${id}"${stamp}${item.code ? ` data-notice-code="${escapeHtmlAttribute(item.code)}"` : ""} role="${item.level === "error" ? "alert" : "status"}">${escapeHtml(item.message + resets)}</aside>`;
  }
  // Compaction is a boundary, not a step: a quiet rule across the timeline
  // stating that the agent summarized what came before, with the agent's
  // own figures when it reported them. Earlier content stays above it.
  if (item.type === "compaction") return `<div class="chat-item chat-compaction" data-chat-item-id="${id}"${stamp} role="status"><span class="chat-compaction-label">${escapeHtml(compactionLabel(item))}</span></div>`;
  // Never reached: reports are filtered before rendering. Kept exhaustive so
  // a new kind fails loudly here rather than falling into the activity shell.
  if (item.type === "context_report" || item.type === "context_window") return "";
  // A settled background task: its outcome and the agent's summary, in
  // place. (Running ones are filtered out above and listed by the composer.)
  if (item.type === "background_task") {
    const outcome = item.status === "completed" ? "completed" : item.status === "failed" ? "failed" : item.status === "stopped" ? "cancelled" : "running";
    const body = deferClosed && !open ? "" : `${item.summary ? `<pre class="chat-task-summary">${escapeHtml(item.summary)}</pre>` : ""}${item.toolUseId ? `<p class="chat-tool-meta"><button type="button" data-chat-jump="tool:${escapeHtmlAttribute(item.toolUseId)}">Go to launch</button></p>` : ""}${allowSubagents && item.childConversationId ? `<button type="button" data-open-conversation="${escapeHtmlAttribute(item.childConversationId)}">Open transcript</button>` : ""}`;
    return activityShell(id, outcome, backgroundTaskLabel(item), item.description, body, open, false, readerClosed, stamp, workerStateLabel(item.status, item.stateUncertain));
  }
  // A wakeup the agent scheduled for itself, drawn at every point of its
  // life: pending with its fire time, fired with a link to the turn it
  // started, cancelled, or lost with the reason. Pending rows show here as
  // well as in the composer's list — the timeline is where it was set.
  if (item.type === "scheduled_wakeup") {
    const turn = item.status === "fired" && item.firedTurnId ? ` <button type="button" class="chat-wakeup-link" data-chat-jump="${escapeHtmlAttribute(item.firedTurnId)}">Go to its turn</button>` : "";
    const why = item.message ? `<p class="chat-wakeup-message">${escapeHtml(item.message)}</p>` : "";
    return `<aside class="chat-item chat-wakeup is-${item.status}" data-chat-item-id="${id}"${stamp} role="status"><div class="chat-wakeup-head">${WAKEUP_ICON}<span class="chat-wakeup-label">${escapeHtml(wakeupRowLabel(item))}</span>${turn}</div>${item.prompt ? `<div class="chat-wakeup-subject">${escapeHtml(item.prompt)}</div>` : ""}${why}</aside>`;
  }
  // The row says the word its group summary counts it under ("Updated"),
  // from the same table, so the two cannot drift.
  if (item.type === "file_change") {
    return `<article class="chat-item chat-file-change" data-chat-item-id="${id}"${stamp}><span>${escapeHtml(FILE_CHANGE_LABELS[item.operation])}</span> <button type="button" data-file-ref="${escapeHtmlAttribute(item.path)}">${escapeHtml(item.path)}</button>${counts(item.additions, item.deletions)}</article>`;
  }
  if (item.type === "task_progress") {
    // One presentation, updated in place: the same item id re-renders this
    // element rather than appending an entry per update (D9).
    const done = item.entries.filter(entry => entry.status === "completed").length;
    const rows = item.entries.map(entry => {
      const label = entry.status === "in_progress" && entry.activeText ? entry.activeText : entry.text;
      return `<li class="chat-task is-${entry.status}"><span class="chat-task-marker" aria-hidden="true"></span><span class="chat-task-text">${escapeHtml(label)}</span></li>`;
    }).join("");
    return `<section class="chat-item chat-task-progress" data-chat-item-id="${id}"${stamp} aria-label="Task progress"><header class="chat-task-progress-header">Tasks <span class="chat-task-progress-count">${done}/${item.entries.length}</span></header><ol class="chat-task-list">${rows}</ol></section>`;
  }
  if (item.type === "permission") return renderPermission(item, open, activeRequest, origin, allowSubagents, permissionScopeNote, confirming, linkedTool);
  if (item.type === "question") return renderQuestion(item, open, activeRequest, origin, allowSubagents, surfaceId);
  if (item.type === "tool") return renderTool(item, open, readerClosed, todo, allowSubagents, deferClosed, worker);
  // A command's text is the subject, not the label. As a label it lands in the
  // summary's non-shrinking slot, so a long pipeline overruns the row instead
  // of truncating; "Shell" names the step and the command ellipsizes beside it.
  if (item.type === "command") {
    const auto = autoOpen(item.status, item.output) && !readerClosed;
    return activityShell(id, item.status, "Shell", item.command, deferClosed && !open && !auto ? "" : renderActivityOutput(item.output, item.status, true), open, auto, readerClosed, stamp);
  }
  // Reasoning has no streamed output to auto-open for; it opens only when the
  // reader says so.
  return activityShell(id, item.status, reasoningLabel(item), undefined, deferClosed && !open ? "" : `<pre>${escapeHtml(item.text)}</pre>`, open, false, readerClosed, stamp);
}

function assistantMessageComplete(items: readonly ConversationItem[], index: number, status: ConversationStatus): boolean {
  const item = items[index];
  if (!item || item.type !== "assistant_message") return false;
  if (item.completedAt !== undefined) return true;
  if (items.slice(index + 1).some(candidate => candidate.type === "turn_status")) return true;
  // A retry or a compaction is still the same turn: the response may go on.
  return !isLiveConversationStatus(status);
}

// Whether Chat's code blocks wrap their long lines: one choice for all of
// them, also while they stream. On until the reader turns it off, since a chat
// pane is seldom as wide as code. The root carries it for the stylesheet.
const CODE_NOWRAP_ATTRIBUTE = "data-chat-code-nowrap";

export function codeWrapped(): boolean {
  return !document.documentElement.hasAttribute(CODE_NOWRAP_ATTRIBUTE);
}

export function setCodeWrap(wrapped: boolean): void {
  document.documentElement.toggleAttribute(CODE_NOWRAP_ATTRIBUTE, !wrapped);
  for (const button of document.querySelectorAll("[data-chat-wrap]")) button.setAttribute("aria-pressed", String(wrapped));
}

/** Adds Wrap and Copy to a complete message's code blocks. The stylesheet keeps their row free from the first streamed line. */
export function decorateCodeBlocks(container: HTMLElement): void {
  const article = container.matches(".chat-assistant-message")
    ? container
    : container.querySelector<HTMLElement>(".chat-assistant-message");
  const content = article?.querySelector<HTMLElement>(".chat-assistant-content");
  if (!article || !content) return;
  if (article.dataset.complete !== "true") return;
  for (const pre of content.querySelectorAll<HTMLPreElement>("pre")) {
    if (pre.closest(".chat-visual") || !pre.querySelector(":scope > code") || pre.querySelector(":scope > [data-chat-copy='code']")) continue;
    const wrap = document.createElement("button");
    wrap.type = "button";
    wrap.className = "chat-copy-action chat-code-copy chat-code-wrap";
    wrap.dataset.chatWrap = "";
    wrap.setAttribute("aria-label", "Wrap lines");
    wrap.title = "Wrap long lines in every code block";
    wrap.setAttribute("aria-pressed", String(codeWrapped()));
    pre.append(wrap);
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "chat-copy-action chat-code-copy";
    copy.dataset.chatCopy = "code";
    copy.setAttribute("aria-label", "Copy code block");
    copy.title = "Copy code block";
    pre.append(copy);
  }
}

// How much of a tool's output to show before it becomes a show-more (finished)
// or an elided tail (running). Chosen to keep a chatty tool from taking over
// the transcript while still showing enough to read what it did.
const OUTPUT_LINE_LIMIT = 12;

// A running tool's row opens itself once it has output, so its live tail is
// visible without the reader hunting for it — the way OpenCode's own client
// shows a command working. A finished tool follows the normal collapse rules,
// which is what `autoOpen` exists to make possible: the row has to be able to
// say the stream opened it, or reading its DOM state back on the next render
// would keep it open forever once the tool finished (the same trap the
// force-open rule for requests documents above).
function autoOpen(status: ActivityStatus, output: string | undefined): boolean {
  return status === "running" && !!output;
}

/**
 * A row the reader deliberately closed. Held in the DOM for the same reason
 * the auto-open marker is — the next render reads its open state back from
 * there — and needed for the same reason in mirror image: the auto-open rule
 * is recomputed from status and output on every render, so a chatty tool would
 * shoulder the row back open on its very next chunk. Closing it has to mean
 * something for the rest of the run, not until the next line of output.
 */
export const READER_CLOSED = "data-reader-closed";

// One rendering for a tool or command's output. While it runs, only the tail
// is shown (and rendered) so progress is visible without the transcript
// carrying the whole log; once finished, a long output is bounded to a preview
// with a native show-more that reveals the rest — from then on the full text
// is present in the DOM.
//
// The text is terminal text: escape sequences are interpreted (colour, weight,
// a progress line redrawn in place) rather than shown, for every tool —
// anything that relays a process's output carries them. `terminal` adds the
// terminal pane's own look, which the shell command row asks for.
function renderActivityOutput(output: string | undefined, status: ActivityStatus, terminal = false): string {
  if (!output) return "";
  if (terminal) return `<pre class="chat-tool-output chat-tool-terminal chat-shell-viewport">${terminalTextToHtml(output)}</pre>`;
  const look = terminal ? " chat-tool-terminal" : "";
  if (status === "running") {
    // Search backward only as far as the visible tail. This runs for every
    // cumulative chunk, so counting every newline would make a long stream
    // quadratic even though only twelve lines are rendered. The cut is on
    // the raw text, the tail is then interpreted: a redrawn progress line
    // counts once, and a colour opened before the cut is lost to the tail —
    // accepted while the command runs; the finished render sees it whole.
    // A control string the cut landed inside is not: its remainder would
    // read as text, so the tail starts after it (`tailStart`).
    let cut = output.length;
    for (let index = 0; index < OUTPUT_LINE_LIMIT; index += 1) {
      cut = output.lastIndexOf("\n", cut - 1);
      if (cut === -1) return `<pre class="chat-tool-stream${look}">${terminalTextToHtml(output)}</pre>`;
    }
    return `<p class="chat-output-elided">Earlier output omitted</p><pre class="chat-tool-stream${look}">${terminalTextToHtml(output.slice(tailStart(output, cut + 1)))}</pre>`;
  }
  const block = terminal ? ' class="chat-tool-terminal"' : "";
  const lines = renderTerminalText(output);
  if (lines.length <= OUTPUT_LINE_LIMIT) return `<pre${block}>${terminalLinesToHtml(lines)}</pre>`;
  const preview = terminalLinesToHtml(lines.slice(0, OUTPUT_LINE_LIMIT));
  const rest = terminalLinesToHtml(lines.slice(OUTPUT_LINE_LIMIT));
  const more = lines.length - OUTPUT_LINE_LIMIT;
  return `<pre${block}>${preview}</pre><details class="chat-output-more"><summary>Show ${more} more ${more === 1 ? "line" : "lines"}</summary><pre${block}>${rest}</pre></details>`;
}

function renderTool(item: ToolItem, open: boolean, readerClosed: boolean, todo: TodoSummary | undefined, allowSubagents: boolean, deferClosed = false, worker?: BackgroundTaskItem): string {
  const detail = describeToolDetail(item);
  // A row with a screenshot (or its placeholder) opens itself so the
  // thumbnail is in view, unless the reader closed it.
  const auto = autoOpen(item.status, item.output) || hasToolImages(item);
  const body = deferClosed && !open && !(auto && !readerClosed) ? "" : `${toolBody(detail, item, allowSubagents, worker)}${renderToolImages(item)}`;
  // A todo update stays collapsed, but its summary reports what moved and to
  // which task — every todowrite call carries the whole list, so showing the
  // list each time reprints it verbatim on every tool call.
  const label = detail.kind === "todo" && todo ? todo.label : detail.label;
  // A subagent's row states what its child session cost, in context, once
  // the child has reported a price.
  const subagentCost = detail.kind === "agent" && hasPrice(item.usage?.costUsd) ? " · " + formatCost(item.usage.costUsd, item.usage.costEstimated) : "";
  const costNote = subagentCost && item.usage?.costEstimated ? ESTIMATE_LABEL.toLowerCase() : undefined;
  const subject = detail.kind === "todo" ? todo?.task : `${toolSubject(detail) ?? ""}${subagentCost}` || undefined;
  const outcome = worker ? workerActivityStatus(worker) : item.status;
  const state = worker ? workerStateLabel(worker.status, worker.stateUncertain, worker.activity) : undefined;
  // Uatu's own tools show a friendly name; the agent's raw tool name stays
  // on the label for debugging. Every other tool renders as before.
  const rawName = uatuToolDisplayName(item.name) ? item.name : undefined;
  return activityShell(escapeHtmlAttribute(item.id), outcome, label, subject, body, open, auto && !readerClosed, readerClosed, timestampAttribute(item.createdAt), state ?? activityStatusText(item.status, item.elapsedMs), rawName, costNote);
}

function hasToolImages(item: ToolItem): boolean {
  return !!item.images?.length || item.imagesOmitted === true;
}

/**
 * A tool row's images as thumbnails that open in the shared media viewer,
 * through the same attachment-view contract as message attachments (the
 * viewer only accepts `blob:` or same-origin sources, so the bytes become a
 * `blob:` URL), and a "Screenshot not retained" placeholder where the
 * agent's history dropped an image. Base64 never appears as text.
 */
function renderToolImages(item: ToolItem): string {
  if (!hasToolImages(item)) return "";
  const thumbnails = (item.images ?? []).map((image, index) => {
    const source = toolImageUrl(image);
    if (!source) return "";
    const name = `${uatuToolDisplayName(item.name) ?? item.name} image ${index + 1}`;
    return `<button type="button" class="chat-attachment-view chat-tool-image" role="listitem" ${attachmentViewAttributes({ source, name, type: image.mimeType })} aria-label="${escapeHtmlAttribute(`View ${name} full size`)}"><img class="chat-tool-image-thumb" src="${escapeHtmlAttribute(source)}" alt="${escapeHtmlAttribute(name)}"></button>`;
  }).join("");
  const missing = item.imagesOmitted ? `<span class="chat-tool-image-missing" role="listitem">Screenshot not retained</span>` : "";
  return `<div class="chat-tool-images" role="list" aria-label="Tool images">${thumbnails}${missing}</div>`;
}

// One `blob:` URL per image's bytes, reused across re-renders of its row. A
// bounded set: once more than this many are held, the oldest ones nothing
// shows any more are revoked, and a row that renders one again mints a fresh
// one. A URL still in use (a thumbnail or viewer on the page, or markup built
// in this task and not yet inserted) is kept and revoked on a later pass.
const TOOL_IMAGE_URLS_HELD = 32;
const toolImageUrls = new Map<string, string>();
const toolImageUrlsIssued = new Set<string>();

function toolImageUrlInUse(url: string): boolean {
  if (toolImageUrlsIssued.has(url)) return true;
  if (typeof document === "undefined") return false;
  return document.querySelector(`[src="${CSS.escape(url)}"], ${attachmentViewSelectorFor(url)}`) !== null;
}

function evictToolImageUrls(): void {
  for (const [key, url] of toolImageUrls) {
    if (toolImageUrls.size <= TOOL_IMAGE_URLS_HELD) return;
    if (toolImageUrlInUse(url)) continue;
    toolImageUrls.delete(key);
    URL.revokeObjectURL(url);
  }
}

function issueToolImageUrl(url: string): string {
  if (toolImageUrlsIssued.size === 0) queueMicrotask(() => toolImageUrlsIssued.clear());
  toolImageUrlsIssued.add(url);
  return url;
}

function toolImageUrl(image: ToolImage): string | null {
  const key = `${image.mimeType};${image.data}`;
  const held = toolImageUrls.get(key);
  if (held) {
    toolImageUrls.delete(key);
    toolImageUrls.set(key, held);
    return issueToolImageUrl(held);
  }
  let url: string;
  try {
    const binary = atob(image.data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    url = URL.createObjectURL(new Blob([bytes], { type: image.mimeType }));
  } catch {
    return null;
  }
  toolImageUrls.set(key, issueToolImageUrl(url));
  evictToolImageUrls();
  return url;
}

// One rendering for every diff the chat shows — a tool's edit, a patch, and a
// permission's pending change all read the same way.
function chatDiffMarkup(diff: DiffLine[]): string {
  return `<pre class="chat-diff">${diff.map(line => `<span class="chat-diff-line is-${line.sign === "-" ? "del" : "add"}">${escapeHtml(`${line.sign} ${line.text}`)}</span>`).join("\n")}</pre>`;
}

function toolBody(detail: ToolDetail, item: ToolItem, allowSubagents: boolean, worker?: BackgroundTaskItem): string {
  // An error is a process's stderr as often as not, escapes included.
  const errorBlock = (terminal: boolean) => (item.error ? `<pre class="chat-tool-error${terminal ? " chat-tool-terminal" : ""}">${terminalTextToHtml(item.error)}</pre>` : "");
  const error = errorBlock(false);
  // Every branch has to surface `item.output` somehow, because the auto-open
  // rule keys on output alone: a row that opens itself to show its live tail
  // and then renders a body without it is a row that opened for nothing. The
  // branches below that omit `outputBlock` surface it in their own words
  // instead — `question` as the answer it parsed, `agent` as the subagent's
  // report — which is why they are not bare.
  switch (detail.kind) {
    case "edit":
      return `${fileButton(detail.path)}${chatDiffMarkup(detail.diff)}${outputBlock(item)}${error}`;
    case "write":
      return `${fileButton(detail.path)}<pre>${escapeHtml(detail.content)}</pre>${outputBlock(item)}${error}`;
    case "read":
      return `${fileButton(detail.startLine ? `${detail.path}:${detail.startLine}` : detail.path)}${outputBlock(item)}${error}`;
    case "search":
      return `<p class="chat-tool-meta"><code>${escapeHtml(detail.query)}</code>${detail.where ? ` in <code>${escapeHtml(detail.where)}</code>` : ""}</p>${outputBlock(item)}${error}`;
    case "fetch":
      return `<p class="chat-tool-meta"><code>${escapeHtml(detail.url)}</code></p>${outputBlock(item)}${error}`;
    case "todo":
      return `<ul class="chat-todo">${detail.entries.map(entry => `<li class="is-${entry.state}">${escapeHtml(entry.text)}</li>`).join("")}</ul>${outputBlock(item)}${error}`;
    case "patch":
      return `${detail.files.map(file => fileButton(file)).join("")}${chatDiffMarkup(detail.diff)}${outputBlock(item)}${error}`;
    case "question":
      return `${detail.asked.map(entry => `<p class="chat-tool-meta"><strong>${escapeHtml(entry.header)}</strong></p><p>${escapeHtml(entry.prompt)}</p>`).join("")}${detail.answer ? `<p class="chat-request-outcome">${escapeHtml(detail.answer)}</p>` : ""}${error}`;
    case "agent":
      // The result is the subagent's report — prose, rendered like assistant
      // markdown rather than dumped as the raw task envelope.
      return `<p class="chat-tool-meta">${detail.subagent ? `<code>${escapeHtml(detail.subagent)}</code> ` : ""}${escapeHtml(detail.description)}${allowSubagents && (worker?.childConversationId ?? detail.conversationId) ? ` <button type="button" data-open-conversation="${escapeHtmlAttribute((worker?.childConversationId ?? detail.conversationId)!)}">Open transcript</button>` : ""}</p><pre>${escapeHtml(detail.prompt)}</pre>${worker ? worker.status === "running" ? `<p>${escapeHtml(workerStateLabel(worker.status, worker.stateUncertain, worker.activity))}</p>` : `<button type="button" data-chat-jump="${escapeHtmlAttribute(worker.id)}">View ${escapeHtml(worker.status)} worker result</button>` : detail.result ? renderSubagentResult(detail.result) : ""}${error}`;
    case "skill":
      // A skill Claude Code ran as a fork is a conversation of its own. The
      // subagents track lists the fork too (as a fork entry, beside the agent
      // launches), so this row is one of two ways into its transcript — the
      // one that sits where the skill ran.
      return `${allowSubagents && detail.conversationId ? `<p class="chat-tool-meta"><button type="button" data-open-conversation="${escapeHtmlAttribute(detail.conversationId)}">Open transcript</button></p>` : ""}${outputBlock(item)}${error}`;
    case "bash":
      // The command in full (the summary showed its first line), what the
      // agent said it was for, then the bounded output.
      return `<pre class="chat-tool-command">${escapeHtml(detail.command)}</pre>${detail.description || detail.background ? `<p class="chat-tool-meta">${detail.description ? escapeHtml(detail.description) : ""}${detail.background ? `${detail.description ? " · " : ""}<span class="chat-tool-background">started in the background</span>` : ""}</p>` : ""}${outputBlock(item, true)}${errorBlock(true)}`;
    case "schedule": {
      // The prompt the agent will be woken with, then what kind of schedule
      // it is, in words; the CLI's own confirmation follows as output.
      const kind = detail.action === "create"
        ? `${detail.recurring ? "Repeats" : "Runs once"}${detail.cron ? ` on <code>${escapeHtml(detail.cron)}</code>` : ""}`
        : detail.action === "wakeup" && detail.reason ? escapeHtml(detail.reason)
          : detail.action === "end-loop" ? "Ends the self-paced loop: no further wakeups."
            : "";
      return `${detail.prompt ? `<pre class="chat-tool-command">${escapeHtml(detail.prompt)}</pre>` : ""}${kind ? `<p class="chat-tool-meta">${kind}</p>` : ""}${outputBlock(item)}${error}`;
    }
    default:
      // An unknown tool: show its input, then bound its output like any other.
      return `${item.input ? `<pre>${escapeHtml(item.input)}</pre>` : ""}${outputBlock(item)}${error}`;
  }
}

/** Activity owns the glyph; a retained running job is not necessarily executing. */
function workerActivityStatus(worker: BackgroundTaskItem): string {
  const state = workerState(worker.status, worker.stateUncertain, worker.activity);
  return state === "working" ? workerExecutionClockRuns(worker) ? "running" : "unknown"
    : state === "stopped" ? "cancelled" : state;
}

function outputBlock(item: ToolItem, terminal = false): string {
  return renderActivityOutput(item.output, item.status, terminal);
}

// Task output is prose rather than a raw log, but it obeys the same finished
// output bound. Both preview and remainder stay Markdown-rendered.
function renderSubagentResult(result: string): string {
  const lines = result.split("\n");
  if (lines.length <= OUTPUT_LINE_LIMIT) return `<div class="chat-subagent-result markdown-body">${renderChatMarkdown(result)}</div>`;
  // Render once so a fence, list, or table crossing the visual cutoff keeps
  // its structure. The closed details element is a native state toggle; CSS
  // uses it to clip or reveal this same content rather than rendering halves.
  return `<div class="chat-subagent-result is-bounded"><div class="chat-subagent-result-content markdown-body">${renderChatMarkdown(result)}</div><details class="chat-output-more"><summary><span class="chat-report-expand">Show full report</span><span class="chat-report-collapse">Collapse report</span></summary></details></div>`;
}

function fileButton(reference: string): string {
  return `<p class="chat-tool-meta"><button type="button" data-file-ref="${escapeHtmlAttribute(reference)}">${escapeHtml(workspaceRelative(reference))}</button></p>`;
}

/**
 * Tools report absolute paths. The reference keeps the absolute form so
 * navigation still resolves; only the label is shortened to the workspace-
 * relative path, which is what the reader recognizes.
 */
export function workspaceRelative(reference: string): string {
  const normalized = reference.replaceAll("\\", "/");
  for (const root of appState.roots) {
    const rootPath = root.path.replaceAll("\\", "/").replace(/\/$/, "");
    if (rootPath && normalized.startsWith(`${rootPath}/`)) return normalized.slice(rootPath.length + 1);
  }
  return reference;
}

// `auto` marks a row the stream opened rather than the reader. It is carried in
// the DOM because that is where the next render reads the open state back from,
// and the two have to stay distinguishable there.
function activityShell(id: string, status: string, label: string, subject: string | undefined, body: string, open: boolean, auto: boolean, readerClosed: boolean, stamp: string, statusText = status, rawName?: string, spokenNote?: string): string {
  // `spokenNote` is said by assistive technology only (a figure's "list-price estimate").
  const note = spokenNote ? '<span class="sr-only">, ' + escapeHtml(spokenNote) + "</span>" : "";
  const subjectHtml = subject ? `<span class="chat-activity-subject">${escapeHtml(workspaceRelative(subject))}${note}</span>` : "";
  // Both markers ride on the rebuilt node, because a rebuild is how this row
  // survives streaming and neither state is recoverable from the item itself.
  const markers = `${!open && auto ? " data-auto-open" : ""}${readerClosed ? ` ${READER_CLOSED}` : ""}`;
  return `<details class="chat-item chat-activity is-${status}" data-chat-item-id="${id}"${stamp}${open || auto ? " open" : ""}${markers}><summary><span${rawName ? ` title="${escapeHtmlAttribute(rawName)}" data-tool-name="${escapeHtmlAttribute(rawName)}"` : ""}>${escapeHtml(label)}</span>${subjectHtml}<span class="chat-activity-status">${escapeHtml(statusText)}</span></summary>${body}</details>`;
}

/** "Background task finished" / "failed" / "stopped", or "Background task" while it runs. */
export function backgroundTaskLabel(item: Extract<ConversationItem, { type: "background_task" }>): string {
  const noun = item.taskType === "local_agent" ? "Background agent" : item.taskType === "local_workflow" ? "Background workflow" : "Background task";
  return item.status === "running" ? noun : `${noun} ${workerStateLabel(item.status, item.stateUncertain)}`;
}

/** "running · 12s" for a tool the agent reports elapsed time for, else the bare status. */
function activityStatusText(status: ActivityStatus, elapsedMs: number | undefined): string {
  // The wire says cancelled for every step that did not get to finish.
  if (status === "cancelled") return "stopped";
  if (status !== "running" || elapsedMs === undefined) return status;
  const worked = formatWorked(elapsedMs);
  return worked ? `running · ${worked}` : status;
}

// A request's state, as data rather than something CSS has to re-derive: the
// card styling, the badge, and the outstanding count all read this one value.
// "queued" is a request that will need an answer once the active one is
// resolved — calling it superseded told users to ignore work they had to
// return to.
export type RequestState = "needs-answer" | "queued" | "resolved";

export function requestState(status: "pending" | "resolved", active: boolean): RequestState {
  if (status !== "pending") return "resolved";
  return active ? "needs-answer" : "queued";
}

// Text, not only colour. A colour-only signal disappears for colour-blind
// users, in high-contrast mode, and in a greyscale screenshot — and this is
// the one signal a user must not miss.
function requestBadge(state: RequestState): string {
  if (state === "needs-answer") return `<span class="chat-request-badge">Needs your answer</span>`;
  if (state === "queued") return `<span class="chat-request-badge is-queued">Waiting its turn</span>`;
  return "";
}

function requestAttributes(state: RequestState): string {
  return ` data-request-state="${state}"`;
}

// A request surfaced from a subagent looks identical to one the conversation
// raised itself, which undercuts the reason for surfacing it: the user is being
// asked to make a decision — one that reaches their other conversations — and
// needs to know who is asking.
function requestOrigin(origin: RequestOrigin | undefined, allowSubagents: boolean): string {
  if (!origin) return "";
  if (!allowSubagents) return `<p class="chat-request-origin">Requested by a subagent of this conversation.</p>`;
  return `<p class="chat-request-origin">Requested by ${escapeHtml(origin.label)}. <button type="button" data-open-conversation="${escapeHtmlAttribute(origin.conversationId)}">Open transcript</button></p>`;
}

function renderPermission(item: Extract<ConversationItem, { type: "permission" }>, open: boolean, active: boolean, origin?: RequestOrigin, allowSubagents = true, permissionScopeNote?: string, confirming = false, linkedTool?: ToolItem): string {
  const pending = item.status === "pending";
  // `approved-session` is the transported value and stays; "Allow always" is
  // the human-facing text, because under every agent that offers it the
  // reply carries past the single request on the card.
  // What "Allow always" actually covers is the owning agent's own statement
  // (`ChatAgent.permissionScopeNote`): OpenCode's reaches later conversations
  // until its server restarts, Claude Code's lasts one live session — two
  // different lifetimes, two different sentences, neither written here. An
  // agent that declares none gets no scope line rather than another agent's.
  // A resolved request recedes: the outcome moves into the summary so it stays
  // legible at a glance, the choices and their scope note fall away, and the
  // resources it named stay in the collapsed body for a user auditing what was
  // granted. Only a pending request keeps its full footprint.
  // Agent-provided approval intents replace the generic pair: each choice is
  // one approve button carrying its id, and Reject stays universal. The
  // always/session scope note applies only to the generic pair.
  // "Allow always" does not reply: it opens the confirmation stage, which
  // shows the rule the agent will actually install, its own patterns
  // apart from the resources above, and the lifetime sentence, then asks
  // again. Only Confirm sends the persistent reply. A card with agent
  // intents has no generic pair and so no stage.
  const body = pending && active
    ? renderPermissionActions(item, permissionScopeNote, confirming)
    : pending ? `<p class="chat-request-outcome">Answer the first request before this one.</p>` : "";
  const state = requestState(item.status, active);
  // Answered, the row still says what was decided about: the command or the
  // first resource, cut to the row, and how many more there are.
  const [first, ...rest] = item.resources.filter(resource => resource.trim() !== "*");
  const subject = state === "resolved" && first ? ` <code class="chat-request-subject">${escapeHtml(first.trim().split("\n", 1)[0]!)}</code>${rest.length ? ` <span class="chat-request-more">+${rest.length} more</span>` : ""}` : "";
  const summaryTrace = state === "resolved" ? `${subject} <span class="chat-request-trace">${escapeHtml(permissionOutcomeLabel(item.outcome, item))}</span>` : requestBadge(state);
  // What "Allow" would apply, shown where the choice is made. Only while the
  // request is still open — a receded, resolved card does not re-show the diff.
  const changePreview = pending && item.diff ? `<div class="chat-request-change">${chatDiffMarkup(patchDiffLines(item.diff))}</div>` : "";
  // The plan the approval would put into effect, rendered while the request
  // is open — the user approves what they can read, not a summary line.
  const planPreview = pending && item.plan ? `<div class="chat-request-plan">${renderChatMarkdown(item.plan)}</div>` : "";
  // A request that names no resource of its own (OpenCode's ask for an MCP
  // tool carries the tool's name and a `*`) shows the arguments of the call
  // it would allow instead, read from the tool row it belongs to. Only while
  // open, like the diff: once answered the call is on its own row. Without a
  // row to read, the card is exactly what OpenCode sent.
  const callArguments = pending && linkedTool ? permissionCallArguments(linkedTool.input) : undefined;
  const argumentsPreview = callArguments
    ? `<p class="chat-tool-meta chat-request-arguments-lead">Would run with these arguments</p><pre class="chat-request-arguments">${escapeHtml(callArguments)}</pre>`
    : "";
  const resources = callArguments ? [] : item.resources;
  return `<details class="chat-item chat-request" data-chat-item-id="${escapeHtmlAttribute(item.id)}"${requestAttributes(state)}${timestampAttribute(item.createdAt)}${open || pending ? " open" : ""}><summary><span>Permission: ${escapeHtml(permissionTitle(item))}</span>${summaryTrace}</summary>${requestOrigin(origin, allowSubagents)}${resources.length ? `<ul class="chat-request-resources">${resources.map(resource => `<li><code>${escapeHtml(resource)}</code></li>`).join("")}</ul>` : ""}${argumentsPreview}${planPreview}${changePreview}${body}</details>`;
}

/**
 * What the summary calls the request: an MCP tool by its server and tool,
 * as the owning agent resolved them (`MCP github › create_issue`), else the
 * action as sent. The Allow-always confirmation keeps the raw action in
 * both cases, since that string is the rule the agent installs.
 */
export function permissionTitle(item: Pick<Extract<ConversationItem, { type: "permission" }>, "action" | "mcp">): string {
  return item.mcp ? `MCP ${item.mcp.server} › ${item.mcp.tool}` : item.action;
}

/**
 * Whether a permission says nothing specific about what it would allow: no
 * resource, or only wildcards, and neither a diff nor a plan to show. Such
 * a request is what OpenCode raises for an MCP tool call, and its card has
 * nothing to show unless it reads the call itself.
 */
export function isWildcardPermission(item: Pick<Extract<ConversationItem, { type: "permission" }>, "resources" | "diff" | "plan">): boolean {
  return item.diff === undefined && item.plan === undefined && item.resources.every(resource => resource.trim() === "*");
}

type ToolRowIndex = { byId: Map<string, ToolItem>; openByName: Map<string, ToolItem> };

/**
 * The conversation's tool rows, by id, and the newest row per tool name
 * that has not yet finished, for the fallback when a request does not name
 * its call. OpenCode asks at execution, so the row asking is the one still
 * running under the request's action name.
 */
export function toolRowIndex(items: readonly ConversationItem[]): ToolRowIndex {
  const byId = new Map<string, ToolItem>();
  const openByName = new Map<string, ToolItem>();
  for (const item of items) {
    if (item.type !== "tool") continue;
    byId.set(item.id, item);
    if (item.status === "pending" || item.status === "running") openByName.set(item.name, item);
  }
  return { byId, openByName };
}

/**
 * The tool row a wildcard permission would read its arguments from: the row
 * the agent named (2.x `source`, the 1.x classic `tool.callID`), else the
 * open row under the request's action name. A request that names specific
 * resources, a diff, or a plan reads nothing; it already shows what it
 * would allow. A named row that is not in the conversation yet yields
 * nothing rather than a guess by name.
 */
export function linkedToolRow(item: Extract<ConversationItem, { type: "permission" }>, index: ToolRowIndex): ToolItem | undefined {
  if (item.status !== "pending" || !isWildcardPermission(item)) return undefined;
  if (item.sourceToolId !== undefined) return index.byId.get(item.sourceToolId);
  return index.openByName.get(item.action);
}

/**
 * A tool row's input as the lines a permission card shows: one `key: value`
 * per argument, a multi-line string value (code-mode's `code`) on lines of
 * its own so the call reads as it was written. Input that is not a JSON
 * object is shown as it is. Nothing is summarized or reordered.
 */
export function permissionCallArguments(input: string | undefined): string | undefined {
  if (input === undefined || input.trim() === "") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(input); } catch { return input; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return input;
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) return "(no arguments)";
  return entries.map(([key, value]) => {
    if (typeof value === "string" && value.includes("\n")) return `${key}:\n${value}`;
    return `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`;
  }).join("\n");
}

// The three shapes a pending card's choices take. Agent intents replace the
// generic pair and carry no scope sentence (each intent says what it does);
// the confirmation stage carries the sentence beside the pattern list; the
// generic pair carries it underneath.
function renderPermissionActions(item: Extract<ConversationItem, { type: "permission" }>, permissionScopeNote: string | undefined, confirming: boolean): string {
  const scope = permissionScopeNote ? `<p class="chat-request-scope">${escapeHtml(permissionScopeNote)}</p>` : "";
  if (item.choices?.length) {
    return `<div class="chat-request-actions">${item.choices.map(choice => `<button type="button" data-permission-choice="${escapeHtmlAttribute(choice.id)}"${choice.description ? ` title="${escapeHtmlAttribute(choice.description)}"` : ""}>${escapeHtml(choice.label)}</button>`).join("")}<button type="button" data-permission-outcome="rejected">Reject</button></div>`;
  }
  if (confirming) return renderAlwaysConfirmation(item, scope);
  return `<div class="chat-request-actions"><button type="button" data-permission-outcome="approved-once" class="chat-primary-button">Allow once</button><button type="button" data-permission-outcome="rejected">Reject</button><button type="button" data-permission-outcome="approved-session">Allow always</button></div>${scope}`;
}

// The confirmation stage. What it lists is the agent's own future-approval
// scope, verbatim: a `git status --short` request whose agent installs
// `git status *` shows `git status *`, and nothing here shortens the command
// to guess at it. The lead line calls the entries standing permissions, not
// match patterns, because under Claude Code an entry can be a mode switch
// or a withdrawn directory as well as a rule. A sole wildcard is the whole
// permission, said so; no pattern at all is said plainly rather than
// implied to be the command.
// The action is named on the title line, not woven into the sentence: under
// OpenCode it is a category noun ("bash") but under Claude Code it is a
// whole title ("Claude wants to edit hello.sh"), and only a label slot reads
// well for both.
// With nothing reusable to install, the reply is worth exactly one request,
// so the lifetime sentence (which describes a standing rule) is left out
// rather than contradicting the line above it. Under Claude Code this is the
// common case: most "don't ask again" suggestions are bound for a settings
// file and are never forwarded.
function renderAlwaysConfirmation(item: Extract<ConversationItem, { type: "permission" }>, scope: string): string {
  const patterns = item.alwaysPatterns;
  // Absent is not empty: the agent did not say what a standing approval
  // covers (an item from before this field, a provider that does not speak
  // to it), so the reply may well install something. Say that, and keep the
  // lifetime sentence, rather than promise "only this request".
  if (patterns === undefined) {
    return confirmationShell(item, `<p class="chat-request-confirm-lead">The agent did not report which patterns this would allow.</p>${scope}`);
  }
  if (patterns.length === 0) {
    return confirmationShell(item, `<p class="chat-request-confirm-lead">The agent reported no reusable pattern. Confirming allows only this request.</p>`);
  }
  const body = patterns.length === 1 && patterns[0] === "*"
    ? `<p class="chat-request-confirm-lead">Confirming allows <em>every</em> request under this permission, not only this one.</p>`
    : `<p class="chat-request-confirm-lead">Confirming allows this request and installs these standing permissions:</p><ul class="chat-request-always">${patterns.map(pattern => `<li><code>${escapeHtml(pattern)}</code></li>`).join("")}</ul>`;
  return confirmationShell(item, `${body}${scope}`);
}

function confirmationShell(item: Extract<ConversationItem, { type: "permission" }>, body: string): string {
  return `<div class="chat-request-confirm" data-permission-confirming><p class="chat-request-confirm-title">Allow always? <strong class="chat-request-confirm-action">${escapeHtml(item.action)}</strong></p>${body}<div class="chat-request-actions"><button type="button" data-permission-confirm>Confirm</button><button type="button" data-permission-cancel>Cancel</button></div></div>`;
}

// The receded form's label — what was decided, in words, since the summary no
// longer sits beside the choices that produced it.
function permissionOutcomeLabel(outcome: PermissionOutcome | undefined, item?: Extract<ConversationItem, { type: "permission" }>): string {
  const chosen = item?.choiceId ? item.choices?.find(choice => choice.id === item.choiceId) : undefined;
  if (chosen) return chosen.label;
  if (outcome === "approved-once") return "Allowed once";
  if (outcome === "approved-session") return "Allowed always";
  if (outcome === "rejected") return "Rejected";
  return "Resolved";
}

// A step is named by whichever of the two strings a provider mapping puts
// the short label in; the longer one is the question stated in full. One
// provider family (GitHub #520) splits them the other way round from the
// obvious one, so the pill renders the *label* — four pills printing one
// identical ellipsised sentence told the reader nothing about which step
// was which — and the legend states the question whole. The header wins
// ties: both normal mappings name the label in the header, so equal
// lengths must not collapse every pill onto the prompt again. A missing
// header hands the name to the prompt — an empty pill names nothing, and
// the step's announcements and validation would all read empty too.
// Shared, so every name a step earns — the pill, the panel eyebrow, the
// owed-answer line's steps — is one selection, never two algorithms
// drifting apart on the same question.
export function questionStepLabel(question: StructuredQuestion): string {
  return question.header === "" ? question.prompt : question.prompt.length < question.header.length ? question.prompt : question.header;
}

function renderQuestion(item: QuestionRequest, open: boolean, active: boolean, origin?: RequestOrigin, allowSubagents = true, surfaceId = ""): string {
  const pending = item.status === "pending";
  // Questions are stepped through one at a time behind a tab strip, the way
  // OpenCode's own client presents them. Stacking every question at once buries
  // the later ones and makes a partly-filled form look broken.
  const stepped = item.questions.length > 1;
  // A step's name comes from the shared selection above (comment there);
  // the legend pairs that label with the question stated in full.
  const statement = (question: StructuredQuestion) => questionStepLabel(question) === question.prompt ? question.header : question.prompt;
  // A mirrored pending question renders in both the parent and the child
  // transcript (ChatAdapter.mirrorToParent), sharing item.id — the panel id
  // carries the rendering surface's conversation too, so the document never
  // holds duplicate ids and each form's tabs point at their own fieldset.
  const panelId = (index: number) => `question-${surfaceId.replace(/[^a-z0-9_-]+/gi, "-")}-${item.id.replace(/[^a-z0-9_-]+/gi, "-")}-${index}`;
  const tabs = stepped
    ? `<div class="chat-question-tabs" role="tablist">${item.questions.map((question, index) => `<button type="button" role="tab" class="chat-question-tab${index === 0 ? " is-active" : ""}" data-question-tab="${index}" aria-selected="${index === 0}" aria-controls="${escapeHtmlAttribute(panelId(index))}">${escapeHtml(questionStepLabel(question))}<span class="sr-only chat-question-tab-answered">, answered</span></button>`).join("")}</div>`
    : "";
  // A checkbox and a radio read almost identically inside a styled row, so the
  // legend says which it is — otherwise there is nothing telling you more than
  // one answer is allowed.
  const questions = item.questions.map((question, index) => {
    const type = question.multiple ? "checkbox" : "radio";
    const customInputId = `question-${item.id}-${index}-custom`;
    const options = question.options.map(option => `<label class="chat-question-option"><input type="${type}" name="q-${index}" value="${escapeHtmlAttribute(option.label)}" data-question-provider-option><span class="chat-question-option-text"><span class="chat-question-option-label">${escapeHtml(option.label)}</span>${option.description ? `<small>${escapeHtml(option.description)}</small>` : ""}</span></label>`).join("");
    const custom = question.allowFreeForm
      ? `<label class="chat-question-option chat-question-custom-option"><input type="${type}" name="${question.multiple ? `q-${index}-custom-choice` : `q-${index}`}" data-question-custom-toggle aria-controls="${escapeHtmlAttribute(customInputId)}" aria-expanded="false"><span class="chat-question-option-text"><span class="chat-question-option-label">Type your own answer</span></span></label><label class="chat-question-custom-editor" data-question-custom-editor for="${escapeHtmlAttribute(customInputId)}" hidden><span class="sr-only">Type your own answer</span><input id="${escapeHtmlAttribute(customInputId)}" name="q-${index}-custom-text" type="text" data-question-custom-input autocomplete="off"></label>`
      : "";
    const hints = [question.multiple ? "choose one or more" : "", question.optional ? "optional" : ""].filter(Boolean);
    // The legend carries the step's label with its hints, then the question
    // stated in full: whichever mapping put the length in the header or the
    // prompt, the panel shows the whole question wrapped — a screen-reader-
    // only legend left it readable nowhere but a one-line ellipsised tab
    // (GitHub #520). Fieldset legends must be the first element child, so
    // the label leads inside the legend rather than below the question.
    const stepLine = `<span class="chat-question-step">${escapeHtml(questionStepLabel(question))}${hints.length ? ` <span class="chat-question-hint">${escapeHtml(hints.join(" · "))}</span>` : ""}</span>`;
    const statementLine = statement(question) === questionStepLabel(question) ? "" : `<span class="chat-question-statement">${escapeHtml(statement(question))}</span>`;
    return `<fieldset class="chat-question-panel" data-question-panel="${index}" id="${escapeHtmlAttribute(panelId(index))}"${question.optional ? ` data-question-optional="true"` : ""}${index === 0 ? "" : " hidden"}><legend>${stepLine}${statementLine}</legend>${options}${custom}</fieldset>`;
  }).join("");
  // Same receding as a permission: a resolved question carries its outcome in
  // the summary and drops the answered form. Its prompts stay in the collapsed
  // body so what was asked remains reachable.
  const answers = item.outcome?.kind === "answered" ? item.outcome.answers : [];
  const answerText = (index: number) => answers[index]?.length ? answers[index]!.join(", ") : "No answer";
  const resolvedBody = item.questions.map((question, index) => `<p class="chat-request-asked">${escapeHtml(question.prompt)}${answers.length ? `<span class="chat-request-answer">${escapeHtml(answerText(index))}</span>` : ""}</p>`).join("");
  // What it will ask is read before its turn comes: the answer to the request
  // in front of it can depend on it.
  const upcoming = pending && !active ? item.questions.map(question => {
    const choices = [...question.options.map(option => `${escapeHtml(option.label)}${option.description ? ` <small>${escapeHtml(option.description)}</small>` : ""}`), ...question.allowFreeForm ? ["Your own answer"] : []];
    return `<div class="chat-question-upcoming"><p>${escapeHtml(question.prompt || question.header)}</p>${choices.length ? `<ul>${choices.map(choice => `<li>${choice}</li>`).join("")}</ul>` : ""}</div>`;
  }).join("") : "";
  const body = pending && active ? `<form data-question-form>${tabs}${questions}<div class="chat-request-actions"><button type="submit" data-question-primary class="chat-primary-button">${stepped ? "Next" : "Answer"}</button><button type="button" data-question-reject title="Decline to answer; the agent is told">Decline</button><span class="chat-question-needs" data-question-needs id="${escapeHtmlAttribute(panelId(0))}-needs"></span></div></form>` : pending ? `${upcoming}<p class="chat-request-outcome">Answer the first request before this one.</p>` : resolvedBody;
  const state = requestState(item.status, active);
  // What was chosen, not only that something was; a set of questions names each.
  const answered = answers.length === 0 ? "Answered"
    : `Answered: ${item.questions.map((question, index) => stepped ? `${questionStepLabel(question)}: ${answerText(index)}` : answerText(index)).join(" · ")}`;
  const summaryTrace = state === "resolved" ? ` <span class="chat-request-trace">${item.outcome?.kind === "rejected" ? "Declined" : escapeHtml(answered)}</span>` : requestBadge(state);
  // A dialog or elicitation says who is asking above the form, offers the
  // link it wants opened as a real link, and keeps the request as received
  // behind a collapsed "Raw request" for a reader auditing what an MCP
  // server or a tool asked for.
  const heading = item.source === "dialog" ? "Dialog" : item.source === "elicitation" ? "Input requested" : "Question";
  const intro = item.intro ? `<p class="chat-request-intro">${escapeHtml(item.intro)}</p>` : "";
  const link = item.link ? `<p class="chat-request-link"><a href="${escapeHtmlAttribute(item.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.link)}</a></p>` : "";
  const raw = item.schema && pending ? `<details class="chat-request-raw"><summary>Raw request</summary><pre>${escapeHtml(JSON.stringify(item.schema, null, 1))}</pre></details>` : "";
  return `<details class="chat-item chat-request" data-chat-item-id="${escapeHtmlAttribute(item.id)}"${requestAttributes(state)}${timestampAttribute(item.createdAt)}${open || pending ? " open" : ""}${item.source ? ` data-question-source="${escapeHtmlAttribute(item.source)}"` : ""}><summary><span>${heading}</span>${summaryTrace}</summary>${requestOrigin(origin, allowSubagents)}${intro}${link}${body}${raw}</details>`;
}

/** A path written as inline code. Read only once a reply is complete: its
 *  code is rebuilt with every streamed token. */
function decorateCodeFileLinks(container: HTMLElement): void {
  if (container.matches('[data-complete="false"]')) return;
  for (const code of container.querySelectorAll<HTMLElement>(".markdown-body code")) {
    if (code.childElementCount > 0 || code.closest("a, button, pre, summary, .chat-visual")) continue;
    const candidate = code.textContent ?? "";
    if (candidate.length > 512 || !/^[^\s]*[./][^\s]*$/.test(candidate) || !resolveWorkspaceFileReference(candidate, appState.roots)) continue;
    code.replaceChildren(fileReferenceButton(candidate));
  }
}

function fileReferenceButton(reference: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "chat-inline-file-ref";
  button.dataset.fileRef = reference;
  // Label with the workspace-relative path (the reference keeps the
  // absolute form so navigation still resolves), matching fileButton.
  // An absolute path as link text overruns a phone-width line on its own.
  button.textContent = workspaceRelative(reference);
  button.title = `Open ${reference} in Preview`;
  return button;
}

export function decorateFileLinks(container: HTMLElement): void {
  decorateCodeFileLinks(container);
  for (const anchor of container.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    let candidate: string;
    try { candidate = decodeURIComponent(anchor.getAttribute("href") ?? "").replace(/^\.\//, ""); }
    catch { continue; }
    const reference = resolveWorkspaceFileReference(candidate, appState.roots);
    if (!reference) continue;
    anchor.removeAttribute("href");
    anchor.removeAttribute("target");
    anchor.removeAttribute("rel");
    anchor.setAttribute("role", "button");
    anchor.tabIndex = 0;
    anchor.dataset.fileRef = candidate;
  }
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    // A summary is one target already: it opens the row that holds the link.
    if (!node.parentElement?.closest("a, button, code, pre, summary, textarea")) textNodes.push(node);
  }
  const pattern = /(?:\/|\.\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+(?::\d+)?/g;
  for (const node of textNodes) {
    const text = node.data;
    const matches = [...text.matchAll(pattern)].filter(match => resolveWorkspaceFileReference(match[0], appState.roots));
    if (matches.length === 0) continue;
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of matches) {
      fragment.append(text.slice(offset, match.index));
      fragment.append(fileReferenceButton(match[0]));
      offset = match.index! + match[0].length;
    }
    fragment.append(text.slice(offset));
    node.replaceWith(fragment);
  }
}

/** "Context compacted · 180,000 → 40,000 tokens", or as much as was reported. */
export function compactionLabel(item: Extract<ConversationItem, { type: "compaction" }>): string {
  const figures = item.preTokens !== undefined && item.postTokens !== undefined
    ? `${item.preTokens.toLocaleString()} → ${item.postTokens.toLocaleString()} tokens`
    : item.postTokens !== undefined
      ? `now ${item.postTokens.toLocaleString()} tokens`
      : item.preTokens !== undefined
        ? `was ${item.preTokens.toLocaleString()} tokens`
        : "";
  const trigger = item.trigger === "manual" ? "Context compacted on request" : "Context compacted";
  return figures ? `${trigger} · ${figures}` : trigger;
}

// A clock, drawn rather than a glyph: the text clock renders a few pixels
// tall in most UI fonts. Decoration — the label beside it says the words.
const WAKEUP_ICON = `<svg class="chat-wakeup-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.75V8l2.25 1.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export function statusLabel(status: ConversationStatus): string {
  return ({ idle: "Ready", sending: "Sending", running: "Working", completed: "Completed", interrupted: "Stopped", failed: "Failed", background: "Background work running", retrying: "Retrying", compacting: "Compacting context", scheduled: "Wakeup scheduled" })[status];
}

function counts(additions?: number, deletions?: number): string {
  return additions === undefined && deletions === undefined ? "" : ` <span class="chat-change-counts">+${additions ?? 0} -${deletions ?? 0}</span>`;
}

// The locale's long date, which reads better aloud than the ISO label;
// "Today, Friday 25 September" keeps the relative word as well.
function daySeparatorAriaLabel(at: number, now: number): string {
  const days = localDaysBetween(at, now);
  const full = fullDate(at, now);
  return days === 0 || days === 1 ? `${dayLabel(at, now)}, ${full}` : full;
}

// Not an item: no data-chat-item-id, so anchoring, item actions, copy, and
// find-reveal pass over it. Not searchable either (data-find-skip): ⌘F finds
// what was said, and "Today" relabelling to "Yesterday" at midnight must not
// shift the match count under an open find bar. Sticky in the scroller (styles), so the day being
// read stays named while scrolling back through it.
function renderDaySeparator(key: string, at: number, now: number): string {
  return `<div class="chat-day-separator" data-find-skip data-chat-day="${escapeHtmlAttribute(key)}" role="separator" aria-label="${escapeHtmlAttribute(daySeparatorAriaLabel(at, now))}"><time datetime="${escapeHtmlAttribute(key)}">${escapeHtml(dayLabel(at, now))}</time></div>`;
}

function labelDaySeparator(node: HTMLElement, at: number, now: number): void {
  const label = dayLabel(at, now);
  const time = node.querySelector("time");
  if (time && time.textContent !== label) time.textContent = label;
  const aria = daySeparatorAriaLabel(at, now);
  if (node.getAttribute("aria-label") !== aria) node.setAttribute("aria-label", aria);
}

function timestampAttribute(createdAt: number): string {
  if (!createdAt) return "";
  return ` title="${escapeHtmlAttribute(dateTime(createdAt))}"`;
}
