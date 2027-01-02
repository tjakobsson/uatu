// The context meter: how full the model's window is, in the composer's chip,
// its breakdown and the inline line. It owns those elements and what it last
// painted; the coordinator calls `sync` when the projection, the models or the
// configuration moved, and `applyCapability` when an agent declared itself.
// context-readout.ts reads the figures out of the timeline.

import { createCapabilityControl } from "./capability-control";
import type { ChatContext } from "./chat-context";
import { contextReadout } from "./context-readout";
import type { ChatModel, ConversationItem, ModelSelection } from "./types";
import { formatTokens } from "./usage";

export interface ContextMeterContext extends ChatContext {
  /** The model the next turn runs, staged or stored. */
  selectedModel(): ModelSelection | undefined;
  /** Whether the agent states its window as a total, not a prompt limit. */
  readsTotal(): boolean;
}

export interface ContextMeter {
  sync(): void;
  applyCapability(): void;
}

export function createContextMeter(context: ContextMeterContext): ContextMeter {
  const contextUsage = document.querySelector<HTMLDetailsElement>("#chat-context-usage");
  const contextUsageFill = document.querySelector<HTMLElement>("#chat-context-usage-meter .chat-context-meter-fill");
  const contextUsageLabel = document.querySelector<HTMLElement>("#chat-context-usage-label");
  const contextUsageBreakdown = document.querySelector<HTMLElement>("#chat-context-usage-breakdown");
  const contextExplanation = document.querySelector<HTMLElement>("#chat-context-explanation");
  // The meter's own renderer governs `hidden` while it is present.
  const presentContext = createCapabilityControl(contextUsage, false);

  // What the meter last painted, by identity — items are immutable, so the
  // same source item means the same figures. This sync runs on every rendered
  // frame of a streaming turn, and text deltas must not pay for meter and
  // breakdown rebuilds that would come out identical.
  let paintedSource: ConversationItem | undefined;
  let paintedUsageModel: string | undefined;
  let paintedWindowKey: string | undefined;
  let paintedModels: readonly ChatModel[] | undefined;
  const syncContextIndicator = () => {
    if (!contextUsage?.isConnected || !contextUsageFill || !contextUsageLabel || !contextUsageBreakdown) return;
    const projection = context.projection();
    const models = context.models();
    // The newest report or carrier, scanned from the tail — it is almost
    // always right at the end of a long timeline (see context-readout.ts).
    const meter = context.readsTotal() ? "total" : "prompt";
    const limitLabel = meter === "total" ? "Model capacity" : "Limit";
    const readout = contextReadout(projection?.items ?? [], models, context.selectedModel(), meter);
    const inlineContext = document.querySelector<HTMLElement>("#chat-inline-context");
    if (inlineContext) {
      const qualifier = readout?.window?.source === "estimate" ? "~" : "";
      const unknownLimit = `${limitLabel.toLowerCase()} unknown`;
      const reported = context.declares("context") ? readout : undefined;
      inlineContext.hidden = !reported;
      const text = !reported ? ""
        : reported.limit === undefined ? `${formatTokens(reported.used)} context · ${unknownLimit}`
        : `${qualifier}${Math.round((reported.fraction ?? 0) * 100)}% · ${formatTokens(reported.used)}/${formatTokens(reported.limit)} context`;
      if (inlineContext.textContent !== text) inlineContext.textContent = text;
      inlineContext.title = !reported ? ""
        : `${reported.used.toLocaleString()} tokens in context; ${reported.limit === undefined ? unknownLimit : `${reported.limit.toLocaleString()} ${reported.window?.source ?? "reported"} limit`}${reported.window?.freshness === "cached" ? " (cached)" : ""}`;
    }
    const reportingModel = readout?.model ? JSON.stringify([readout.model.providerId, readout.model.modelId]) : "";
    const windowKey = JSON.stringify([meter, readout?.limit, readout?.window]);
    if (readout?.source === paintedSource && reportingModel === paintedUsageModel && windowKey === paintedWindowKey && paintedModels === models) return;
    paintedModels = models;
    paintedSource = readout?.source;
    paintedUsageModel = reportingModel;
    paintedWindowKey = windowKey;
    if (!readout || !context.declares("context")) {
      contextUsage.hidden = true;
      contextUsage.open = false;
      return;
    }
    const { used, limit, fraction } = readout;
    const fillPercent = Math.min(100, Math.round((fraction ?? 0) * 100));
    contextUsageFill.style.setProperty("--context-fill", `${fillPercent}%`);
    // Keep the unfilled wedge centred on the right, so partial usage reads as
    // a right-facing Pac-Man rather than a clock with an arbitrary start edge.
    const startAngle = Math.round((90 + (100 - fillPercent) * 1.8) * 10) / 10;
    contextUsageFill.style.setProperty("--context-start", `${startAngle}deg`);
    // The figure states the fill in words as well as in width, so the tier
    // colouring below is emphasis on something already legible rather than
    // the only signal.
    const estimated = readout.window?.source === "estimate";
    contextUsageLabel.textContent = fraction === undefined ? formatTokens(used) : `${estimated ? "~" : ""}${Math.round(fraction * 100)}%`;
    contextUsage.dataset.fill = fraction === undefined ? "unknown" : fraction >= 0.9 ? "full" : fraction >= 0.75 ? "high" : "normal";
    contextUsage.dataset.source = readout.source.type === "context_report" ? "report" : "usage";
    contextUsage.dataset.windowSource = readout.window?.source ?? (limit === undefined ? "unknown" : "legacy");
    contextUsage.dataset.windowFreshness = readout.window?.freshness ?? "current";
    contextUsage.title = fraction === undefined
      ? `${used.toLocaleString()} tokens used · ${limitLabel} unavailable`
      : `${used.toLocaleString()} of ${limit!.toLocaleString()} tokens in the context window${estimated ? " · Estimated limit" : readout.window?.freshness === "cached" ? " · Cached limit" : ""}`;
    contextUsageBreakdown.replaceChildren(...readout.rows.flatMap(([label, value]) => {
      const term = document.createElement("dt");
      term.textContent = label;
      const detail = document.createElement("dd");
      detail.textContent = value.toLocaleString();
      return [term, detail];
    }));
    if (limit === undefined) {
      const term = document.createElement("dt");
      term.textContent = limitLabel;
      const detail = document.createElement("dd");
      detail.textContent = meter === "total" ? "Unavailable" : "Limit unavailable";
      contextUsageBreakdown.append(term, detail);
    }
    if (contextExplanation) {
      contextExplanation.textContent = readout.explanation ?? "";
      contextExplanation.hidden = !readout.explanation;
    }
    contextUsage.hidden = false;
  };

  const applyCapability = () => {
    // An agent that does not report usage leaves no readout behind — the
    // meter comes out of the DOM and returns with a declaring agent; its
    // own renderer governs hidden/open while present.
    if (contextUsage && !context.declares("context")) contextUsage.open = false;
    presentContext(context.declares("context"));
  };

  return { sync: syncContextIndicator, applyCapability };
}
