import type { TokenUsage, WorkerSessionReport } from "./types";
import { hasPrice } from "./usage";

export type WorkerMessageModel = { model: string; createdAt: number; effort?: string };

/** Only a provider's authoritative session aggregate can price a session.
 * Message sums can omit compaction, reverted history and truncated pages.
 * The steps OpenCode reported as costing 0 and Uatu priced at list prices
 * (`opencode/v2/list-prices.ts`) are not in that aggregate, so they are added
 * to it: OpenCode's figure stands. `listed` holds those steps' figures for the
 * session's lifetime (`estimatedSteps`). Before any step has ended (`ended`)
 * OpenCode's total is 0 for every model, so it states no cost yet rather than
 * an unpriced one.
 */
export function workerSessionReport(costUsd: number | null | undefined, models: ReadonlyMap<string, WorkerMessageModel> | undefined, listed?: ReadonlyMap<string, number>, ended = true): WorkerSessionReport {
  let latest: { id: string; value: WorkerMessageModel } | undefined;
  for (const [id, value] of models ?? []) {
    if (!latest || value.createdAt > latest.value.createdAt || value.createdAt === latest.value.createdAt && id > latest.id) latest = { id, value };
  }
  // A kept list-priced step (even one a revert hid) is a step that ended.
  const cost = costUsd === 0 && !ended && !listed?.size ? null : sessionCost(costUsd, listed);
  const estimated = cost !== null && [...listed?.values() ?? []].some(figure => figure > 0);
  return { ...(latest ? { model: latest.value.model } : {}), effort: latest?.value.effort ?? null, costUsd: cost, ...(estimated ? { costEstimated: true as const } : {}) };
}

/**
 * A session's list-priced step figures by message, updated from its current
 * per-message usage. A visible step follows its current read, so the worker
 * row and the receipt agree: a new catalog rate reprices it, and a read with
 * OpenCode's zero (the catalog unavailable or expired) or OpenCode's own price
 * leaves it no list price. A step that leaves the usage, as a revert removes
 * it, stays counted, as OpenCode's own total keeps reverted spend.
 */
export function estimatedSteps(previous: ReadonlyMap<string, number> | undefined, steps: ReadonlyMap<string, TokenUsage>): Map<string, number> {
  const listed = new Map(previous);
  for (const [messageId, usage] of steps) {
    // A visible step follows its current read, as the receipt does.
    if (usage.costEstimated && usage.costUsd !== undefined) listed.set(messageId, usage.costUsd);
    else listed.delete(messageId);
  }
  return listed;
}

function sessionCost(costUsd: number | null | undefined, listed: ReadonlyMap<string, number> | undefined): number | null {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return null;
  let total = costUsd;
  for (const figure of listed?.values() ?? []) total += figure;
  return total;
}

/** A dash for an unreported or unpriced session; the label says which. `≈` marks an estimate. */
export function formatWorkerCost(costUsd: number | null | undefined, estimated?: boolean): string {
  if (!hasPrice(costUsd)) return "—";
  const figure = costUsd < 0.0001 ? "<$0.0001" : "$" + costUsd.toFixed(costUsd < 0.01 ? 4 : 2);
  return (estimated ? "≈ " : "") + figure;
}
