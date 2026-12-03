import type { TokenUsage, WorkerSessionReport } from "./types";
import { hasPrice } from "./usage";

export type WorkerMessageModel = { model: string; createdAt: number; effort?: string };

/** Only a provider's authoritative session aggregate can price a session.
 * Message sums can omit compaction, reverted history and truncated pages.
 * The steps OpenCode reported as costing 0 and Uatu priced at list prices
 * (`opencode/v2/list-prices.ts`) are not in that aggregate, so they are added
 * to it: OpenCode's figure stands. `listed` holds those steps' figures for the
 * session's lifetime (`listPricedSteps`).
 */
export function workerSessionReport(costUsd: number | null | undefined, models: ReadonlyMap<string, WorkerMessageModel> | undefined, listed?: ReadonlyMap<string, number>): WorkerSessionReport {
  let latest: { id: string; value: WorkerMessageModel } | undefined;
  for (const [id, value] of models ?? []) {
    if (!latest || value.createdAt > latest.value.createdAt || value.createdAt === latest.value.createdAt && id > latest.id) latest = { id, value };
  }
  return { ...(latest ? { model: latest.value.model } : {}), effort: latest?.value.effort ?? null, costUsd: sessionCost(costUsd, listed) };
}

/**
 * A session's list-priced step figures by message, updated from its current
 * per-message usage. A step that leaves the usage, as a revert removes it,
 * stays counted, as OpenCode's own total keeps reverted spend, and so does
 * one read again with OpenCode's zero; a step now carrying OpenCode's own
 * price is no longer a list price.
 */
export function listPricedSteps(previous: ReadonlyMap<string, number> | undefined, steps: ReadonlyMap<string, TokenUsage>): Map<string, number> {
  const listed = new Map(previous);
  for (const [messageId, usage] of steps) {
    if (usage.listPriced && usage.costUsd !== undefined) listed.set(messageId, usage.costUsd);
    // Only OpenCode's own price replaces a list price; reading the step again
    // with its zero, as while the catalog is unavailable, changes nothing.
    else if (hasPrice(usage.costUsd)) listed.delete(messageId);
  }
  return listed;
}

function sessionCost(costUsd: number | null | undefined, listed: ReadonlyMap<string, number> | undefined): number | null {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return null;
  let total = costUsd;
  for (const figure of listed?.values() ?? []) total += figure;
  return total;
}

/** A dash for an unreported or unpriced session; the label says which. */
export function formatWorkerCost(costUsd: number | null | undefined): string {
  if (!hasPrice(costUsd)) return "—";
  if (costUsd < 0.0001) return "<$0.0001";
  return `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}`;
}
