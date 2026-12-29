// What OpenCode usage costs at pay-per-token list prices, for the steps
// OpenCode itself reports as costing 0.
//
// Signed in with a ChatGPT plan, OpenCode 2.x clears the price of the `openai`
// models the plan covers (anomalyco/opencode v2.6.7, matching the
// @opencode/client Uatu pins; packages/core/src/plugin/provider/openai.ts and
// chatgpt.ts), so every step reports cost 0 and no OpenCode API exposes the
// list price it cleared. Uatu prices those steps itself from the catalog
// OpenCode reads, with OpenCode's arithmetic, so a subscription conversation
// shows a cost the way Claude Code's estimate does on a Pro/Max plan. A reported
// nonzero cost is never touched; a model the catalog does not list stays
// unpriced.
//
// Only the `openai` provider is priced. Its protocols (Responses, Chat
// Completions) report no context size, so the tokens a step records are the
// tokens OpenCode bills and this arithmetic is OpenCode's exactly. From 2.4 the
// Anthropic and Google protocols resize recorded tokens to the reported context
// (packages/core/src/session/usage.ts `record`), where it would not be. So the
// other subscription OpenCode zeroes, a Google AI plan
// (packages/core/src/plugin/provider/google-ai-plan.ts), stays unpriced.
//
// The catalog is fetched lazily, the first time a zero needs pricing, and
// never waited for: until it arrives, and whenever it cannot be had, usage
// keeps OpenCode's zero. It follows OpenCode's own catalog settings
// (`OPENCODE_MODELS_URL`, `OPENCODE_MODELS_PATH`,
// `OPENCODE_DISABLE_MODELS_FETCH`; packages/cli/src/server-process.ts).

import path from "node:path";

import type { TokenUsage } from "../../types";
import type { UsagePricer } from "../normalization";
import { totalTokens } from "../../usage";

/** USD per million tokens, and the context size above which a tier applies. */
type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number; above?: number };

/** Each model's base rates and context tiers, keyed by the exact provider and model pair (`ratesFor`). */
export type PriceTable = ReadonlyMap<string, readonly Rates[]>;

// The one provider whose zeroed subscription usage can be priced exactly (see above).
const PRICED_PROVIDER = "openai";

// A tuple, not `<provider>/<model>`: ids may themselves contain a slash.
const key = (providerId: string, modelId: string) => JSON.stringify([providerId, modelId]);

/** The rates for exactly this provider and model, if the table has them. */
export function ratesFor(table: PriceTable, providerId: string, modelId: string): readonly Rates[] | undefined {
  return table.get(key(providerId, modelId));
}

/** A fresh table and its ETag, or "unchanged" for a 304. Throws when the catalog cannot be had. */
export type CatalogLoad = (etag: string | undefined) => Promise<{ table: PriceTable; etag?: string } | "unchanged">;

export type ModelRef = { providerId: string; modelId: string };

// The catalog's own Cache-Control is an hour.
const TTL_MS = 60 * 60 * 1000;
// A catalog no fetch has validated for a day is too old to price from.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// A download that delivers nothing for this long has stalled. The whole of it
// has no limit: the catalog is about 12 MB, minutes on a slow link.
const STALL_MS = 30_000;
// After a failed load the next attempt waits a minute, doubling toward the TTL.
const RETRY_MS = 60 * 1000;
const DEFAULT_SOURCE = "https://models.opencode.ai";
// OpenCode's v2 catalog (packages/core/src/models-dev.ts `catalogPath`); chat models are the ones sessions run.
const CATALOG_PATH = "/experimental/v2.0/api.json?type=chat";

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const price = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

// OpenCode keeps one cache-write price: the first TTL listed, else the explicit cache's (models-dev.ts `cacheWrite`).
function cacheWrite(cache: Json | undefined): number | undefined {
  const first = (write: unknown) => object(write) ? price(Object.values(write as Json)[0]) : price(write);
  return first(cache?.write) ?? first(object(cache?.explicit)?.write);
}

// A `when` that names only a context size is a tier; any other condition is left out (models-dev.ts `cost`).
// OpenCode keeps `gt` and `gte` as one size and compares both with `>`, so the estimate does too.
function tierSize(when: unknown): number | undefined {
  const condition = object(when);
  if (!condition || Object.keys(condition).length !== 1) return undefined;
  const context = object(condition.context);
  return price(context?.gt) ?? price(context?.gte);
}

/** A model's rates, as OpenCode builds them from the catalog (models-dev.ts `cost`). */
function modelRates(cost: unknown): Rates[] | undefined {
  const text = object(object(cost)?.text);
  const input = object(text?.input), output = object(text?.output);
  const perToken = (side: Json) => side.unit === undefined || side.unit === "token";
  if (!input || !output || !perToken(input) || !perToken(output)) return undefined;
  const inputPrice = price(input.price), outputPrice = price(output.price);
  if (inputPrice === undefined || outputPrice === undefined) return undefined;
  const cache = object(input.cache);
  const base: Rates = { input: inputPrice, output: outputPrice, cacheRead: price(cache?.read) ?? 0, cacheWrite: cacheWrite(cache) ?? 0 };
  // An override merges field by field, so a tier keeps every base price it does not set.
  const tiers = new Map<number, Rates>();
  const tier = (when: unknown) => {
    const size = tierSize(when);
    return size === undefined ? undefined : tiers.get(size) ?? { ...base, above: size };
  };
  for (const value of Array.isArray(input.overrides) ? input.overrides : []) {
    const override = object(value), entry = tier(override?.when);
    if (!override || !entry) continue;
    const overrideCache = object(override.cache);
    tiers.set(entry.above!, { ...entry, input: price(override.price) ?? entry.input, cacheRead: price(overrideCache?.read) ?? entry.cacheRead, cacheWrite: cacheWrite(overrideCache) ?? entry.cacheWrite });
  }
  for (const value of Array.isArray(output.overrides) ? output.overrides : []) {
    const override = object(value), entry = tier(override?.when);
    if (override && entry) tiers.set(entry.above!, { ...entry, output: price(override.price) ?? entry.output });
  }
  return [base, ...tiers.values()];
}

/**
 * The base models a v2 catalog prices. Modes and service-tier speeds
 * (`<model>-fast` and the like) are left out, so they stay unpriced: OpenCode
 * 2.3 derives their prices from `experimental.modes`, while 2.4 also reads
 * the model's service tiers, dated multipliers and per-tier overrides, and
 * the server here may be either.
 */
export function priceTable(catalog: unknown): PriceTable {
  const table = new Map<string, Rates[]>();
  for (const value of Object.values(object(catalog) ?? {})) {
    const provider = object(value);
    if (provider?.id !== PRICED_PROVIDER) continue;
    for (const entry of Object.values(object(provider.models) ?? {})) {
      const model = object(entry);
      const rates = typeof model?.id === "string" ? modelRates(model.cost) : undefined;
      if (rates) table.set(key(provider.id, model!.id as string), rates);
    }
  }
  return table;
}

/**
 * One step's cost, as OpenCode computes it (v2.6.7
 * packages/core/src/session/usage.ts `calculateCost`, with no reported
 * context size, as on OpenAI's protocols): the step's context — input plus
 * cache read and write — picks the largest tier it exceeds, and reasoning is
 * priced as output.
 */
export function stepCost(rates: readonly Rates[], usage: TokenUsage): number {
  const input = usage.input ?? 0, cacheRead = usage.cacheRead ?? 0, cacheWrite = usage.cacheWrite ?? 0;
  const context = input + cacheRead + cacheWrite;
  const tier = rates.filter(rate => rate.above !== undefined && context > rate.above).sort((a, b) => b.above! - a.above!)[0];
  const rate = tier ?? rates.find(candidate => candidate.above === undefined);
  if (!rate) return 0;
  return (input * rate.input + ((usage.output ?? 0) + (usage.reasoning ?? 0)) * rate.output + cacheRead * rate.cacheRead + cacheWrite * rate.cacheWrite) / 1_000_000;
}

/** The list prices one process holds: loaded lazily, refreshed after the TTL, never waited for. */
export class ListPrices {
  private table: PriceTable | undefined;
  private etag: string | undefined;
  private attemptedAt = Number.NEGATIVE_INFINITY;
  // Consecutive failed loads; each doubles the wait before the next attempt.
  private failures = 0;
  private validatedAt = Number.NEGATIVE_INFINITY;
  private loading: Promise<void> | undefined;
  // The next attempt after a failure, while someone waits for a catalog.
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly ttlMs: number;
  private readonly maxAgeMs: number;
  private readonly retryMs: number;
  private readonly now: () => number;

  constructor(private readonly load: CatalogLoad | undefined, options: { ttlMs?: number; maxAgeMs?: number; retryMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? TTL_MS;
    this.maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Starts a load when there is none yet or it is older than the TTL. After a
   * failure the next attempt waits a minute, doubling toward the TTL; a failure
   * keeps the catalog in use until it is a day past its last validation. With
   * no usable catalog, the next attempt starts by itself while anyone listens:
   * the usage that wanted a price may never be read again.
   */
  warm(): void {
    if (this.now() - this.attemptedAt >= this.wait()) this.start();
    else if (!this.loading) this.scheduleRetry();
  }

  /** How long after one attempt the next may start. */
  private wait(): number {
    return this.failures === 0 ? this.ttlMs : Math.min(this.ttlMs, this.retryMs * 2 ** (this.failures - 1));
  }

  private start(): void {
    if (!this.load || this.loading) return;
    this.cancelRetry();
    this.attemptedAt = this.now();
    const started = this.attemptedAt;
    this.loading = this.load(this.etag).then(result => {
      this.failures = 0;
      const wasAvailable = this.available();
      this.validatedAt = started;
      if (result !== "unchanged") {
        this.table = result.table;
        this.etag = result.etag;
      }
      // Only a catalog that was not usable and now is: the first, or an expired
      // one this load revived. A refresh of one in use reaches the next reads.
      if (wasAvailable) return;
      for (const listener of this.listeners) listener();
    }, () => {
      this.failures += 1;
      this.scheduleRetry();
    }).finally(() => { this.loading = undefined; });
  }

  private scheduleRetry(): void {
    if (this.retry !== undefined || this.failures === 0 || this.available() || this.listeners.size === 0) return;
    this.retry = setTimeout(() => this.start(), Math.max(0, this.attemptedAt + this.wait() - this.now()));
    this.retry.unref?.();
  }

  private cancelRetry(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
  }

  /** Whether a catalog can ever load: not where OpenCode's settings disable it. */
  loads(): boolean {
    return this.load !== undefined;
  }

  /** Whether a current catalog is held: without one, a zero stays unpriced only for now. */
  available(): boolean {
    return this.table !== undefined && this.now() - this.validatedAt < this.maxAgeMs;
  }

  /** Calls `listener` whenever a load makes a catalog usable that was not; returns the unsubscribe. */
  onCatalog(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.cancelRetry();
    };
  }

  /** Whether this model's zero is one a list price can replace: only the `openai` provider's (see above). */
  covers(model: ModelRef | undefined): boolean {
    return model?.providerId === PRICED_PROVIDER;
  }

  /** Settles when the load in flight has. */
  settled(): Promise<void> {
    return this.loading ?? Promise.resolve();
  }

  /** `usage` with OpenCode's zero replaced by its list price, where the exact model has one; otherwise `usage` itself. */
  price(usage: TokenUsage, model: ModelRef | undefined): TokenUsage {
    return this.priceWith(this.available() ? this.table : undefined, usage, model);
  }

  /**
   * A pricer fixed to the catalog as it is now, current or absent, so one
   * history read prices every step alike, for the receipt and the worker row,
   * however long it takes.
   */
  snapshot(): Pricer {
    const table = this.available() ? this.table : undefined;
    return { price: (usage, model) => this.priceWith(table, usage, model) };
  }

  private priceWith(table: PriceTable | undefined, usage: TokenUsage, model: ModelRef | undefined): TokenUsage {
    if (usage.costUsd !== 0 || !this.covers(model) || totalTokens(usage) === 0) return usage;
    this.warm();
    const rates = table && ratesFor(table, model!.providerId, model!.modelId);
    const costUsd = rates ? stepCost(rates, usage) : 0;
    return costUsd > 0 ? { ...usage, costUsd, costEstimated: true } : usage;
  }
}

/** What prices a step: the live list prices, or a snapshot of them for one read. */
export type Pricer = UsagePricer;

/** Loads the catalog the way OpenCode's settings say to; undefined when they disable it. */
export function catalogLoader(env: NodeJS.ProcessEnv = process.env, fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch, cwd?: string, stallMs = STALL_MS): CatalogLoad | undefined {
  const file = env.OPENCODE_MODELS_PATH;
  if (file) {
    const resolved = cwd ? path.resolve(cwd, file) : file;
    return async () => ({ table: priceTable(await Bun.file(resolved).json()) });
  }
  const disabled = env.OPENCODE_DISABLE_MODELS_FETCH;
  if (disabled === "1" || disabled?.toLowerCase() === "true") return undefined;
  // Joined as OpenCode joins it (models-dev.ts `fetchApi`), so a mirror is asked at the same address.
  const url = `${env.OPENCODE_MODELS_URL || DEFAULT_SOURCE}${CATALOG_PATH}`;
  return async etag => {
    const stall = new AbortController();
    const stalled = () => stall.abort(new Error("OpenCode's model catalog download stalled"));
    let timer = setTimeout(stalled, stallMs);
    try {
      const response = await fetchImpl(url, { headers: etag ? { "If-None-Match": etag } : {}, signal: stall.signal });
      if (etag && response.status === 304) return "unchanged";
      if (!response.ok) throw new Error(`OpenCode's model catalog answered ${response.status}`);
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of response.body ?? []) {
        clearTimeout(timer);
        timer = setTimeout(stalled, stallMs);
        text += decoder.decode(chunk, { stream: true });
      }
      const table = priceTable(JSON.parse(text + decoder.decode()));
      const tag = response.headers.get("etag");
      return { table, ...(tag ? { etag: tag } : {}) };
    } finally { clearTimeout(timer); }
  };
}

const shared = new Map<string, ListPrices>();

/** The process's list prices, from OpenCode's catalog settings in its environment. */
export function sharedListPrices(cwd?: string): ListPrices {
  const file = process.env.OPENCODE_MODELS_PATH;
  const cacheKey = file ? (cwd ? path.resolve(cwd, file) : path.resolve(file)) : "";
  let prices = shared.get(cacheKey);
  if (!prices) {
    prices = new ListPrices(catalogLoader(process.env, fetch, cwd));
    shared.set(cacheKey, prices);
  }
  return prices;
}
