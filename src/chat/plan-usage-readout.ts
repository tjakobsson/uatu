// The composer's plan-usage chip and its readout: the login's plan windows, a
// rate limit in force, and the conversation's cost receipt. It owns those
// elements, what they last painted, the spoken rate-limit transitions and the
// chip's place in either layout; the coordinator calls `sync` with every
// status paint. composer-status.ts and receipt-view.ts hold the rules,
// usage-pane.ts the workspace's last-known report.

import { appState } from "../shell/state";
import { boundedSet } from "../shared/bounded-map";
import type { ChatContext } from "./chat-context";
import { latestPlanReport, latestRateLimit, planChip, planHasRows, planName, planReadoutRows, rateLimitBadgeLabel, sessionTotalsTitle, standingClearedSentence, standingSentence, usageAsOf, usagePill, usagePillLabel, usageStale, type RateLimitStanding } from "./composer-status";
import { resolveSessionTotals, type ConversationTotals } from "./conversation-totals";
import { buildReceiptRows, buildReceiptTotal, parseReceiptView, receiptHeading, type ReceiptView } from "./receipt-view";
import type { ChatModel, ContextReportItem, ConversationItem } from "./types";
import { buildPlanRowNodes, currentUsageReport, initUsagePaneControls, noteUsageReport, onUsageChange, readStatusText, readUsageNow, refreshUsageIfStale, revealUsagePane, usageReadState, usageReadable } from "./usage-pane";
import { ESTIMATE_LABEL, formatCost } from "./usage";

export interface PlanUsageContext extends ChatContext {
  /** The reader's remembered itemization of the cost receipt, if any. */
  receiptView(): ReceiptView | undefined;
  chooseReceiptView(view: ReceiptView): void;
}

export function createPlanUsageReadout(context: PlanUsageContext): { sync(): void } {
  const { declares } = context;
  const rateLimitLive = document.querySelector<HTMLElement>("#chat-rate-limit-live");
  const planUsage = document.querySelector<HTMLDetailsElement>("#chat-plan-usage");
  const planUsageSummary = document.querySelector<HTMLElement>("#chat-plan-usage-summary");
  const planReadout = document.querySelector<HTMLElement>("#chat-plan-readout");
  const planReadoutHead = document.querySelector<HTMLElement>("#chat-plan-readout-head");
  const planReadoutName = document.querySelector<HTMLElement>("#chat-plan-readout-name");
  const planReadoutAge = document.querySelector<HTMLElement>("#chat-plan-readout-age");
  const planRead = document.querySelector<HTMLButtonElement>("#chat-plan-read");
  const planReadoutStatus = document.querySelector<HTMLElement>("#chat-plan-readout-status");
  const planReadoutRowsElement = document.querySelector<HTMLElement>("#chat-plan-readout-rows");
  const planReadoutStanding = document.querySelector<HTMLElement>("#chat-plan-readout-standing");
  const planPin = document.querySelector<HTMLButtonElement>("#chat-plan-pin");
  const planSession = document.querySelector<HTMLElement>("#chat-plan-readout-session");
  const planSessionTitle = document.querySelector<HTMLElement>("#chat-plan-session-title");
  const planSessionCost = document.querySelector<HTMLElement>("#chat-plan-session-cost");
  const planSessionModels = document.querySelector<HTMLElement>("#chat-plan-session-models");
  const planSessionViews = document.querySelector<HTMLElement>("#chat-plan-session-views");
  const planSessionHeading = document.querySelector<HTMLElement>("#chat-plan-session-heading");
  const planSessionTotal = document.querySelector<HTMLElement>("#chat-plan-session-total");
  const composerChips = document.querySelector<HTMLElement>("#chat-composer-chips");

  /**
   * The plan summary and its readout. The summary is the newest plan the
   * timeline holds, in Claude Code's own words; opening it shows every
   * window the login reported, the plan's name, and what this conversation
   * has cost. Painted only when the report behind it changes — this runs on
   * every rendered frame of a streaming turn, like the context meter — and
   * the rows alone are re-painted once a minute while open so the relative
   * resets keep pace with the clock.
   */
  let paintedPlanReport: ContextReportItem | undefined;
  let paintedTotalsKey: string | undefined;
  // The standing the chip and readout were last painted for, so a rate
  // limit that begins or ends without a new plan report still repaints.
  let paintedStanding: RateLimitStanding | undefined;
  // The standing last spoken, per conversation. Per conversation because a
  // selection change blanks the projection before the incoming snapshot
  // lands: read as one conversation's history, that blank says "the standing
  // ended" and the reader is told a limit cleared that is still in force.
  // A conversation's own entry only moves when its own standing does.
  //
  // The level, not the words. The login restates a warning on every request
  // with its utilization ticking up, and the message carries that figure —
  // keyed on the spoken text, the warning would be read aloud again on each
  // one, moving the noise this change takes out of the timeline into the
  // reader's ear instead. The transitions worth speaking are the ones the
  // spec names: beginning, changing level, and retirement.
  const announcedStandings = new Map<string, RateLimitStanding["level"] | undefined>();
  // Which conversation the live region is currently describing, so a change
  // of selection can stop it describing the one the reader has left.
  let liveStandingConversation: string | undefined;
  const ANNOUNCED_STANDING_LIMIT = 256;
  let planTick: ReturnType<typeof setInterval> | undefined;
  const paintPlanRows = () => {
    if (planReadoutRowsElement && paintedPlanReport?.plan) planReadoutRowsElement.replaceChildren(...buildPlanRowNodes(document, planReadoutRows(paintedPlanReport.plan)));
    // The standing's reset reads relative to now, like the rows: ticked with them.
    if (planReadoutStanding && paintedStanding) planReadoutStanding.textContent = standingSentence(paintedStanding);
    paintPlanAge();
    paintPlanReadControls();
  };
  // The pin makes sense only where the sidebar sits beside the chat: on the
  // desktop layout with the sidebar expanded, and while the pane is not
  // already showing. Touch mode reaches the pane through the panels menu on
  // the Files tab, where the sidebar actually renders.
  const syncPlanPin = () => {
    if (!planPin) return;
    const pane = appState.panes.usage;
    const desktop = document.documentElement.dataset.uiMode === "desktop";
    const sidebarShown = !document.querySelector(".app-shell")?.classList.contains("is-sidebar-collapsed");
    planPin.hidden = !desktop || !sidebarShown || (pane.visible && !pane.collapsed);
  };
  // A session tally is keyed by the wire id ("claude-opus-5[1m]"); the
  // catalog knows it by selection or resolved id, with or without the
  // window marker, and a live catalog may carry only the family ("opus[1m]")
  // where the wire id carries family and version. An exact id wins, the
  // family stands in — skipping the default row, which names no model of
  // its own — and anything the catalog cannot name is shown as reported.
  const sessionModelName = (id: string): string => {
    const strip = (value: string) => value.replace(/\[[^\]]*\]$/, "");
    const bare = strip(id);
    const ids = (model: ChatModel) => [model.selection.modelId, model.resolvesTo?.modelId].filter((candidate): candidate is string => candidate !== undefined);
    const models = context.models();
    const exact = models.find(model => ids(model).some(candidate => candidate === id || strip(candidate) === bare));
    const family = exact ?? models.find(model => !model.default && ids(model).some(candidate => bare.includes(strip(candidate))));
    return family?.name ?? id;
  };
  // The conversation block is a receipt: lines that sum to a total, itemized
  // by agent, by kind of agent, or by model — one at a time, the reader's
  // choice, remembered. Totals the agent tallies itself (Claude Code) come per
  // model only: no control, no total line, the block as it has always read.
  let paintedSession: { session: ConversationTotals; items: readonly ConversationItem[] } | undefined;
  const receiptView = (session: ConversationTotals): ReceiptView => session.receipt ? context.receiptView() ?? "agents" : "models";
  const paintPlanSession = (session: ConversationTotals | undefined, items: readonly ConversationItem[]) => {
    if (!planSession || !planSessionCost || !planSessionModels) return;
    paintedSession = session ? { session, items } : undefined;
    planSession.hidden = !session;
    if (!session) return;
    // "This conversation", or "since HH:MM" when the tally began after the
    // conversation's first message (a workspace restarted mid-conversation).
    const title = sessionTotalsTitle(session, items);
    if (planSessionTitle) planSessionTitle.textContent = title;
    planSession.setAttribute("aria-label", title);
    const parts = [formatCost(session.costUsd, session.costEstimated)];
    if (session.apiDurationMs > 0) parts.push(`${formatApiTime(session.apiDurationMs)} of API time`);
    if (session.linesAdded > 0 || session.linesRemoved > 0) parts.push(`+${session.linesAdded} −${session.linesRemoved} lines`);
    planSessionCost.textContent = parts.join(" · ");
    planSessionCost.title = session.costEstimated ? ESTIMATE_LABEL : "";
    const view = receiptView(session);
    if (planSessionViews) {
      planSessionViews.hidden = !session.receipt;
      for (const button of planSessionViews.querySelectorAll<HTMLElement>("[data-receipt-view]")) {
        const active = button.dataset.receiptView === view;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-checked", String(active));
        button.tabIndex = active ? 0 : -1;
      }
    }
    if (planSessionHeading) planSessionHeading.textContent = receiptHeading(view);
    planSessionModels.replaceChildren(...buildReceiptRows(document, session, view, sessionModelName));
    if (planSessionTotal) {
      planSessionTotal.hidden = !session.receipt;
      planSessionTotal.replaceChildren(...(session.receipt ? [buildReceiptTotal(document, session.receipt.total)] : []));
    }
  };
  const chooseReceiptView = (view: ReceiptView, focus: boolean) => {
    context.chooseReceiptView(view);
    if (paintedSession) paintPlanSession(paintedSession.session, paintedSession.items);
    if (focus) planSessionViews?.querySelector<HTMLElement>(`[data-receipt-view="${view}"]`)?.focus();
  };
  planSessionViews?.addEventListener("click", event => {
    const view = parseReceiptView((event.target as Element).closest<HTMLElement>("[data-receipt-view]")?.dataset.receiptView);
    if (view) chooseReceiptView(view, false);
  });
  // A radiogroup moves its selection with the arrow keys, not Tab.
  planSessionViews?.addEventListener("keydown", event => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step === 0 || !paintedSession) return;
    event.preventDefault();
    const views: readonly ReceiptView[] = ["agents", "types", "models"];
    chooseReceiptView(views[(views.indexOf(receiptView(paintedSession.session)) + step + views.length) % views.length]!, true);
  });
  // A login without plan limits (API key, Bedrock, Vertex) reports an empty
  // plan beside real session totals. The chip then carries the conversation's
  // cost — the figure that login budgets by — and the readout is only the
  // "This conversation" block: no plan name, no meters, no pin, since there
  // is no plan to name or keep in the sidebar. The pane still hears the
  // empty plan and says the login reports none. "Empty" is the readout's
  // own test — no row to draw — not the chip's base summary: a plan of only
  // a model-scoped bucket, or of reset-only base windows, has rows to show.
  // The workspace's last-known report, shaped as the report a conversation
  // would carry, so a conversation without one of its own reads the same
  // path. Cached per held report: the repaint check keys on identity.
  let knownAsReport: { source: ReturnType<typeof currentUsageReport>; item: ContextReportItem } | undefined;
  const lastKnownPlanReport = (): ContextReportItem | undefined => {
    const known = currentUsageReport();
    if (!known) return undefined;
    if (knownAsReport?.source !== known) knownAsReport = { source: known, item: { id: "context:last-known", type: "context_report", createdAt: known.reportedAt, total: 0, plan: known.plan } };
    return knownAsReport.item;
  };
  // Touch shows usage at the right end of the workspace line; desktop keeps
  // it in the composer. A short band (landscape, or a keyboard band under
  // the short line) hides that line, so there it shows on the composer's
  // action row instead (and a standing in the composer summary).
  const usageHome = composerChips ? { parent: composerChips.parentElement, next: composerChips.nextSibling } : null;
  const identityLine = document.querySelector<HTMLElement>(".chat-header .chat-identity");
  // What waits stands on that line too, so that the picker's row is the
  // title's, and in a short desktop panel so does context use.
  const contextUsage = document.querySelector<HTMLElement>("#chat-context-usage");
  const unseenButton = document.querySelector<HTMLElement>("#chat-conversation-unseen-count");
  const waitingButton = document.querySelector<HTMLElement>("#chat-conversation-waiting");
  const place = (element: HTMLElement | null, away: boolean) => {
    if (!element || !identityLine) return;
    const home = homes.get(element) ?? { parent: element.parentElement!, next: element.nextElementSibling };
    homes.set(element, home);
    if (away ? element.parentElement === identityLine : element.parentElement === home.parent) return;
    if (away) identityLine.append(element);
    else home.parent.insertBefore(element, home.next?.parentElement === home.parent ? home.next : null);
  };
  const homes = new Map<HTMLElement, { parent: HTMLElement; next: Element | null }>();
  const placeUsageIndicator = () => {
    if (!composerChips || !usageHome?.parent || !identityLine) return;
    const root = document.documentElement;
    const touch = root.dataset.uiMode === "touch";
    const header = touch && !root.hasAttribute("data-chat-short");
    place(contextUsage, !touch && root.hasAttribute("data-chat-tight"));
    // Back in reverse: each goes before the one that followed it.
    const out = header && !root.hasAttribute("data-chat-low");
    for (const badge of out ? [unseenButton, waitingButton] : [waitingButton, unseenButton]) place(badge, out);
    if (header && composerChips.parentElement !== identityLine) identityLine.append(composerChips);
    else if (!header && composerChips.parentElement !== usageHome.parent) usageHome.parent.insertBefore(composerChips, usageHome.next?.parentNode === usageHome.parent ? usageHome.next : null);
  };
  new MutationObserver(placeUsageIndicator).observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui-mode", "data-chat-short", "data-chat-low", "data-chat-tight"] });
  placeUsageIndicator();
  // The accessible name follows the layout the reader sees.
  const applyPlanUsageLabel = () => {
    if (!planUsageSummary) return;
    const label = document.documentElement.dataset.uiMode === "touch" ? planUsageSummary.dataset.labelTouch : planUsageSummary.dataset.labelDesktop;
    if (label && planUsageSummary.getAttribute("aria-label") !== label) planUsageSummary.setAttribute("aria-label", label);
  };
  const syncPlanUsage = (standing: RateLimitStanding | undefined) => {
    if (!planUsage || !planUsageSummary) return;
    const projection = context.projection();
    const own = projection && declares("context") ? latestPlanReport(projection.items) : undefined;
    // The newer of the conversation's own report and the workspace's
    // last-known one: a reopened conversation, or one with only a standing,
    // still shows the windows (spec), and a read that went through another
    // session still answers the conversation that asked. The totals stay
    // the conversation's own.
    const known = declares("usage") ? lastKnownPlanReport() : undefined;
    const report = own && (!known || own.createdAt >= known.createdAt) ? own : known ?? own;
    const plan = report?.plan;
    // The conversation's totals: the report's own where the agent tallies
    // them (Claude Code), else folded from the priced usage carriers
    // (OpenCode). Either way the chip and the block below read one figure.
    const totals = projection && declares("context") ? resolveSessionTotals(projection.items) : undefined;
    // One chip for the plan and the standing together. It can be shown for
    // a standing alone, so a login with no plan is not left with nowhere to
    // say it is rate limited.
    const summary = report || totals ? { ...(plan ? { plan } : {}), ...(totals ? { session: totals } : {}) } : undefined;
    const chip = planChip(summary, standing);
    planUsage.hidden = !chip;
    if (!chip) {
      planUsage.open = false;
      paintedPlanReport = undefined;
      paintedTotalsKey = undefined;
      paintedStanding = undefined;
      // An empty plan still tells the pane something: this login has none.
      if (report?.plan) noteUsageReport({ plan: report.plan, reportedAt: report.createdAt });
      return;
    }
    const hasWindows = Boolean(plan && planHasRows(plan));
    planUsageSummary.textContent = chip.text;
    planUsage.dataset.level = chip.level;
    planUsage.dataset.summary = chip.kind;
    // Touch shows the chip as a one-line indicator in the Chat header (short
    // window name and figure). Each layout's name starts with what it shows:
    // desktop the chip's words, touch the indicator's ("Plan usage: Fable
    // 83%"); either adds a standing with its reset where its words omit it.
    const standingName = standing && chip.kind !== "rate-limit" ? ` · ${rateLimitBadgeLabel(standing)}` : "";
    const estimateName = chip.kind === "cost" && totals?.costEstimated ? ` · ${ESTIMATE_LABEL.toLowerCase()}` : "";
    const desktopLabel = chip.kind === "rate-limit" ? chip.text : `${chip.kind === "plan" ? "Plan usage" : "Conversation cost"}: ${chip.text}${estimateName}${standingName}`;
    const pill = usagePill(summary, standing, chip.level);
    planUsageSummary.dataset.labelDesktop = desktopLabel;
    planUsageSummary.dataset.labelTouch = pill ? usagePillLabel(pill, summary, standing) : desktopLabel;
    applyPlanUsageLabel();
    planUsageSummary.dataset.pillName = pill?.name ?? "";
    planUsageSummary.dataset.pillValue = pill?.value ?? "";
    planUsage.dataset.band = pill?.band ?? "normal";
    placeUsageIndicator();
    // The standing is repainted on its own, not only when the report moves:
    // a rate limit can begin and end without the login reporting a window.
    // The reset is part of the key, not just the message and level: a
    // rolling window restates one standing with a later reset, and the chip
    // above already shows it — an early return here would leave the opened
    // readout contradicting the chip that opened it.
    const sameStanding = standing?.message === paintedStanding?.message
      && standing?.level === paintedStanding?.level
      && standing?.resetsAt === paintedStanding?.resetsAt;
    // Folded totals are a fresh object per fold, so they are keyed by what
    // they say: a restated carrier that moved the cost repaints, one that
    // did not is a no-op.
    const totalsKey = totals ? JSON.stringify([totals.costUsd, totals.costEstimated, totals.models, totals.receipt?.lines]) : undefined;
    if (report === paintedPlanReport && totalsKey === paintedTotalsKey && sameStanding) return;
    paintedPlanReport = report;
    paintedTotalsKey = totalsKey;
    paintedStanding = standing;
    if (planReadoutStanding) {
      planReadoutStanding.hidden = !standing;
      planReadoutStanding.textContent = standing ? standingSentence(standing) : "";
    }
    const name = plan ? planName(plan) : undefined;
    if (planReadoutHead) planReadoutHead.hidden = !hasWindows;
    if (planReadoutRowsElement) planReadoutRowsElement.hidden = !hasWindows;
    planReadout?.setAttribute("aria-label", hasWindows ? "Plan usage" : standing ? "Rate limit" : "This conversation's usage");
    if (planReadoutName) planReadoutName.textContent = name ?? "Plan usage";
    planSummaryBaseTitle = hasWindows
      ? `${name ?? "Plan usage"} · open for every window and its reset`
      : standing
        ? "Open for what the login reported and when it resets"
        : "This login reports no plan limits · open for this conversation's cost and per-model usage" + (totals?.costEstimated ? " · " + ESTIMATE_LABEL.toLowerCase() : "");
    planUsageSummary.title = planSummaryBaseTitle;
    paintPlanRows();
    paintPlanSession(totals, projection?.items ?? []);
    if (own?.plan) noteUsageReport({ plan: own.plan, reportedAt: own.createdAt });
  };
  // The read time and its age beside the plan name, and the stale mark on
  // the readout and the chip; repainted with the rows so the age moves.
  const paintPlanAge = () => {
    const readAt = paintedPlanReport?.createdAt;
    const hasPlan = Boolean(paintedPlanReport?.plan && planHasRows(paintedPlanReport.plan));
    if (planReadoutAge) planReadoutAge.textContent = hasPlan && readAt !== undefined ? usageAsOf(readAt) : "";
    const stale = hasPlan && readAt !== undefined && usageStale(readAt);
    if (planUsage) {
      if (stale) planUsage.dataset.stale = "true"; else delete planUsage.dataset.stale;
      if (planUsageSummary) planUsageSummary.title = stale && readAt !== undefined ? `${planSummaryBaseTitle} · read ${usageAsOf(readAt).replace(/^as of /, "")}` : planSummaryBaseTitle;
    }
  };
  let planSummaryBaseTitle = "";
  // "Read now" and the read's state line: shown only for an agent that
  // reports plan usage, disabled and relabelled while a read is out.
  const paintPlanReadControls = () => {
    const state = usageReadState();
    if (planRead) {
      planRead.hidden = !declares("usage") || !usageReadable();
      planRead.disabled = state.reading;
      planRead.textContent = state.reading ? "Reading…" : "Read now";
    }
    if (planReadoutStatus) {
      const text = declares("usage") ? readStatusText(state) : undefined;
      planReadoutStatus.hidden = !text;
      planReadoutStatus.textContent = text ?? "";
    }
  };
  onUsageChange(() => {
    paintPlanReadControls();
    // A fresh report from the read (or from any conversation) is a new
    // last-known plan: a conversation reading through it repaints.
    syncPlanUsage(paintedStanding);
  });
  planRead?.addEventListener("click", () => { void readUsageNow("start"); });
  initUsagePaneControls();
  planUsage?.addEventListener("toggle", () => {
    if (planUsage.open) {
      syncPlanPin();
      paintPlanRows();
      // A stale report refreshes through a session that is already up;
      // nothing is started for an unasked read (spec).
      if (declares("usage")) refreshUsageIfStale();
      if (planTick === undefined) planTick = setInterval(paintPlanRows, 60_000);
    } else if (planTick !== undefined) {
      clearInterval(planTick);
      planTick = undefined;
    }
  });
  planPin?.addEventListener("click", () => {
    if (revealUsagePane()) syncPlanPin();
  });
  // The pin's conditions move under an open readout: the sidebar collapses
  // or expands, the layout flips to touch and back, the pane is hidden or
  // shown from its own chrome or the panels menu. Each is a DOM stamp its
  // owner writes (sidebar/shell, shell/ui-mode, sidebar/panes), so the pin
  // watches the stamps rather than subscribing to three owners.
  const planPinObserver = new MutationObserver(() => {
    applyPlanUsageLabel();
    if (planUsage?.open) syncPlanPin();
  });
  planPinObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui-mode"] });
  const appShell = document.querySelector(".app-shell");
  if (appShell) planPinObserver.observe(appShell, { attributes: true, attributeFilter: ["class"] });
  const usagePaneSection = document.querySelector('.sidebar-pane[data-pane-id="usage"]');
  if (usagePaneSection) planPinObserver.observe(usagePaneSection, { attributes: true, attributeFilter: ["hidden", "class"] });

  const sync = () => {
    const projection = context.projection();
    // The rate-limit standing and plan utilization ride beside the status as
    // one chip, from the standing / report the timeline holds (D11, spec).
    const limit = projection ? latestRateLimit(projection.items) : undefined;
    syncPlanUsage(limit);
    // Spoken only on a transition of THIS conversation's standing:
    // beginning, hardening, or being retired. With no conversation in hand
    // there is no standing to have changed, so nothing is said.
    if (rateLimitLive) {
      // The region describes one conversation. When the selection moves it
      // is emptied, so it cannot go on stating the standing of the
      // conversation the reader has left — an unlimited conversation would
      // otherwise carry the previous one's warning in the accessibility
      // tree. Emptying is not the same as clearing: it announces nothing
      // and claims nothing about the incoming conversation, which is why it
      // is not routed through the transition below.
      if (liveStandingConversation !== projection?.conversationId) {
        liveStandingConversation = projection?.conversationId;
        rateLimitLive.textContent = "";
      }
    }
    if (rateLimitLive && projection) {
      const previous = announcedStandings.get(projection.conversationId);
      if (limit?.level !== previous) {
        // What is spoken is still the full standing with its reset — the
        // figure is worth hearing when the level moves, just not on every
        // request. A standing that ended is worth saying too: the reader
        // was told it began, and the chip is about to go quiet.
        rateLimitLive.textContent = limit
          ? standingSentence(limit)
          : previous ? standingClearedSentence(previous) : "";
        boundedSet(announcedStandings, projection.conversationId, limit?.level, ANNOUNCED_STANDING_LIMIT);
      }
    }
    if (composerChips) composerChips.hidden = planUsage?.hidden ?? true;
  };

  return { sync };
}

/** "42s", "3m 12s", "1h 04m": API time as the reader waited for it. */
function formatApiTime(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
