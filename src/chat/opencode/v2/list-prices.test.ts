import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ListPrices, catalogLoader, priceTable, ratesFor, stepCost, type CatalogLoad } from "./list-prices";

// The shape of models.opencode.ai's v2 catalog, trimmed to what pricing reads.
// gpt-6.1-sol's figures are the public list prices on the day this was written.
const CATALOG = {
  openai: {
    id: "openai", name: "OpenAI", env: [],
    models: {
      "gpt-6.1-sol": {
        id: "gpt-6.1-sol", type: "chat",
        cost: {
          text: {
            input: { price: 2, cache: { read: 0.1, write: { "30m": 2.5, "12h": 5 } }, overrides: [{ when: { context: { gt: 272_000 } }, price: 4, cache: { read: 0.2, write: { "30m": 5, "12h": 10 } } }] },
            output: { price: 10, overrides: [{ when: { context: { gt: 272_000 } }, price: 15 }] },
          },
          multipliers: [
            { when: { service_tier: { equals: "priority" } }, factor: { text: 2 } },
            { when: { service_tier: { equals: "flex" } }, factor: { text: { input: 0.5, output: 0.25 } } },
            { when: { not: { region: { equals: "global" } } }, factor: { text: 1.1 } },
          ],
        },
        experimental: { modes: {
          fast: { service_tier: "priority", body: { service_tier: "priority" } },
          flex: { body: { service_tier: "flex" } },
          pro: { body: { reasoning: { mode: "pro" } } },
          own: { cost: { text: { input: { price: 7 }, output: { price: 8 } } } },
        } },
      },
      "per-image": { id: "per-image", type: "image", cost: { text: { input: { unit: "image", price: 1 }, output: { price: 1 } } } },
      "explicit-cache": { id: "explicit-cache", type: "chat", cost: { text: { input: { price: 1, cache: { explicit: { write: 3 } } }, output: { price: 2 } } } },
    },
  },
  reseller: {
    id: "reseller", name: "Reseller", env: [],
    models: { "gpt-6.1-sol": { id: "gpt-6.1-sol", type: "chat", cost: { text: { input: { price: 9 }, output: { price: 9 } } } } },
  },
};

const SOL = { providerId: "openai", modelId: "gpt-6.1-sol" };
const usage = { input: 1_000_000, output: 100_000, reasoning: 50_000, cacheRead: 200_000, cacheWrite: 0, costUsd: 0 };

describe("priceTable and stepCost replicate OpenCode's catalog pricing", () => {
  const table = priceTable(CATALOG);

  test("a step below the context tier is priced at the base rates, reasoning at the output rate", () => {
    const small = { input: 10_000, output: 1_000, reasoning: 500, cacheRead: 2_000, cacheWrite: 1_000 };
    // 10k×$2 + 1.5k×$10 + 2k×$0.1 + 1k×$2.5 (the first cache-write TTL), per million.
    expect(stepCost(ratesFor(table, "openai", "gpt-6.1-sol")!, small)).toBeCloseTo((10_000 * 2 + 1_500 * 10 + 2_000 * 0.1 + 1_000 * 2.5) / 1e6, 12);
  });

  test("context — input plus cache read and write — above the tier size takes the tier's rates", () => {
    expect(stepCost(ratesFor(table, "openai", "gpt-6.1-sol")!, usage)).toBeCloseTo((1_000_000 * 4 + 150_000 * 15 + 200_000 * 0.2) / 1e6, 12);
    // Exactly at the size is not above it.
    expect(stepCost(ratesFor(table, "openai", "gpt-6.1-sol")!, { input: 272_000 })).toBeCloseTo(272_000 * 2 / 1e6, 12);
    // Nor for a `gte` size: OpenCode compares both kinds with `>`, and the estimate is its arithmetic.
    const gte = priceTable({ openai: { id: "openai", models: { m: { id: "m", cost: { text: { input: { price: 2, overrides: [{ when: { context: { gte: 272_000 } }, price: 4 }] }, output: { price: 10 } } } } } } });
    expect(stepCost(ratesFor(gte, "openai", "m")!, { input: 272_000 })).toBeCloseTo(272_000 * 2 / 1e6, 12);
    expect(stepCost(ratesFor(gte, "openai", "m")!, { input: 272_001 })).toBeCloseTo(272_001 * 4 / 1e6, 12);
    expect(stepCost(ratesFor(table, "openai", "gpt-6.1-sol")!, { input: 271_000, cacheWrite: 1_001 })).toBeCloseTo((271_000 * 4 + 1_001 * 5) / 1e6, 12);
  });

  test("catalog modes and service-tier speeds stay unpriced: OpenCode derives their prices differently across 2.x", () => {
    for (const model of ["gpt-6.1-sol-fast", "gpt-6.1-sol-flex", "gpt-6.1-sol-pro", "gpt-6.1-sol-own", "gpt-6.1-sol-priority"]) expect(ratesFor(table, "openai", model)).toBeUndefined();
  });

  test("provider and model ids stay separate: a model id with a slash cannot price another provider's model", () => {
    const ambiguous = priceTable({ openai: { id: "openai", models: { "b/c": { id: "b/c", cost: { text: { input: { price: 1 }, output: { price: 1 } } } } } } });
    expect(ratesFor(ambiguous, "openai", "b/c")).toBeDefined();
    expect(ratesFor(ambiguous, "openai/b", "c")).toBeUndefined();
  });

  test("only OpenAI's own models are priced: on protocols that keep its arithmetic exact", () => {
    // OpenCode 2.4 resizes recorded tokens on Anthropic and Google protocols, so another provider's figure could differ.
    expect(ratesFor(table, "reseller", "gpt-6.1-sol")).toBeUndefined();
    expect(table.size).toBe(2);
  });

  test("a malformed catalog prices nothing", () => {
    for (const value of [undefined, null, [], "catalog", { openai: { id: "openai", models: { x: { id: "x", cost: { text: { input: { price: "2" }, output: { price: 1 } } } } } } }]) {
      expect(priceTable(value).size).toBe(0);
    }
  });
});

describe("ListPrices", () => {
  const loaded = (table = priceTable(CATALOG)): CatalogLoad => async () => ({ table, etag: '"v1"' });

  test("replaces OpenCode's zero with the list price of the exact provider and model, once the catalog has loaded", async () => {
    const prices = new ListPrices(loaded());
    // The first zero starts the load; nothing waits for it.
    expect(prices.price(usage, SOL)).toBe(usage);
    await prices.settled();
    const priced = prices.price(usage, SOL);
    expect(priced.costUsd).toBeCloseTo((1_000_000 * 4 + 150_000 * 15 + 200_000 * 0.2) / 1e6, 12);
    // Marked, so a session total can add it to what OpenCode reported.
    expect(priced.costEstimated).toBe(true);
  });

  test("another provider's zero neither starts a catalog load nor is priced", () => {
    let loads = 0;
    const prices = new ListPrices(async () => { loads += 1; return { table: priceTable(CATALOG) }; });
    expect(prices.price(usage, { providerId: "anthropic", modelId: "claude-opus-5-5" })).toBe(usage);
    expect(loads).toBe(0);
    expect(prices.covers({ providerId: "anthropic", modelId: "claude-opus-5-5" })).toBe(false);
    expect(prices.covers(SOL)).toBe(true);
  });

  test("never overrides a reported price, and leaves usage without tokens, model or catalog match unpriced", async () => {
    const prices = new ListPrices(loaded());
    prices.warm();
    await prices.settled();
    const priced = { ...usage, costUsd: 0.5 };
    expect(prices.price(priced, SOL)).toBe(priced);
    const missing = { input: 10 };
    expect(prices.price(missing, SOL)).toBe(missing);
    const empty = { input: 0, output: 0, costUsd: 0 };
    expect(prices.price(empty, SOL)).toBe(empty);
    expect(prices.price(usage, undefined)).toBe(usage);
    // No fallback to another provider's price for the same model id.
    expect(prices.price(usage, { providerId: "chatgpt", modelId: "gpt-6.1-sol" })).toBe(usage);
    expect(prices.price(usage, { providerId: "openai", modelId: "gpt-6.1-sol-turbo" })).toBe(usage);
  });

  test("a zero list price stays unpriced", async () => {
    const prices = new ListPrices(loaded(priceTable({ openai: { id: "openai", models: { m: { id: "m", cost: { text: { input: { price: 0 }, output: { price: 0 } } } } } } })));
    prices.warm();
    await prices.settled();
    expect(prices.price(usage, { providerId: "openai", modelId: "m" })).toBe(usage);
  });

  test("a failed load prices nothing and is retried only after the TTL, revalidating with the stored ETag", async () => {
    let clock = 0;
    const calls: (string | undefined)[] = [];
    const results: (Awaited<ReturnType<CatalogLoad>> | Error)[] = [new Error("offline"), { table: priceTable(CATALOG), etag: '"v1"' }, "unchanged"];
    const prices = new ListPrices(async etag => {
      calls.push(etag);
      const next = results.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }, { ttlMs: 1_000, now: () => clock });
    prices.price(usage, SOL);
    await prices.settled();
    expect(prices.price(usage, SOL)).toBe(usage);
    clock = 999;
    prices.warm();
    expect(calls).toEqual([undefined]);
    clock = 1_000;
    prices.warm();
    await prices.settled();
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
    clock = 2_000;
    prices.warm();
    await prices.settled();
    expect(calls).toEqual([undefined, undefined, '"v1"']);
    // An unchanged catalog keeps the table it has.
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
  });

  test("a catalog not validated for 24 hours is no longer used; a 304 validates it again", async () => {
    let clock = 0;
    const results: (Awaited<ReturnType<CatalogLoad>> | Error)[] = [{ table: priceTable(CATALOG), etag: '"v1"' }, new Error("offline"), "unchanged"];
    const prices = new ListPrices(async () => {
      const next = results.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }, { ttlMs: 1_000, maxAgeMs: 10_000, now: () => clock });
    prices.warm();
    await prices.settled();
    clock = 5_000;
    prices.warm();
    await prices.settled();
    // A failed refresh keeps a still-valid catalog in use.
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
    clock = 9_999;
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
    clock = 10_000;
    // Expired: unpriced, and this lookup starts the next validation.
    expect(prices.price(usage, SOL)).toBe(usage);
    await prices.settled();
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
  });

  test("subscribers hear only when a catalog becomes usable: the first, or an expired one revived, not a refresh of one in use", async () => {
    let clock = 0, heard = 0;
    const results: Awaited<ReturnType<CatalogLoad>>[] = [{ table: priceTable(CATALOG), etag: '"v1"' }, "unchanged", { table: priceTable(CATALOG), etag: '"v2"' }, "unchanged"];
    const prices = new ListPrices(async () => results.shift()!, { ttlMs: 1_000, maxAgeMs: 10_000, now: () => clock });
    prices.onCatalog(() => { heard += 1; });
    prices.warm();
    await prices.settled();
    expect(heard).toBe(1);
    // A 304 for a catalog still in use changes nothing anyone holds.
    clock = 2_000;
    prices.warm();
    await prices.settled();
    expect(heard).toBe(1);
    // Nor does a fresh copy replacing one still in use: the next reads use it.
    clock = 4_000;
    prices.warm();
    await prices.settled();
    expect(heard).toBe(1);
    clock = 20_000;
    expect(prices.available()).toBe(false);
    prices.warm();
    await prices.settled();
    expect(prices.available()).toBe(true);
    expect(heard).toBe(2);
  });

  test("a snapshot prices with the catalog as it was when taken, so one read prices every step alike", async () => {
    let clock = 0;
    const prices = new ListPrices(async () => ({ table: priceTable(CATALOG) }), { ttlMs: 1_000, maxAgeMs: 10_000, now: () => clock });
    const before = prices.snapshot();
    prices.warm();
    await prices.settled();
    // Taken before the catalog arrived: unpriced for its whole read.
    expect(before.price(usage, SOL)).toBe(usage);
    const during = prices.snapshot();
    clock = 20_000;
    // Taken while it was current: priced for its whole read, though it has since expired.
    expect(hasCost(during.price(usage, SOL))).toBe(true);
    expect(prices.price(usage, SOL)).toBe(usage);
  });

  test("a failed load is retried after about a minute, backing off toward the TTL, and a success resets it", async () => {
    let clock = 0;
    const attempts: number[] = [];
    let fail = true;
    const prices = new ListPrices(async () => {
      attempts.push(clock);
      if (fail) throw new Error("offline");
      return { table: priceTable(CATALOG) };
    }, { ttlMs: 60 * 60_000, now: () => clock });
    const tryAt = async (at: number) => { clock = at; prices.warm(); await prices.settled(); };
    await tryAt(0);
    await tryAt(59_999);
    await tryAt(60_000);
    await tryAt(60_000 + 119_999);
    await tryAt(60_000 + 120_000);
    // 0, +1 min, +2 min: the gap doubles from a minute.
    expect(attempts).toEqual([0, 60_000, 180_000]);
    // Never longer than the TTL between attempts.
    for (let at = 180_000; attempts.length < 10; at += 60 * 60_000) await tryAt(at);
    expect(attempts.slice(-2)[1]! - attempts.slice(-2)[0]!).toBe(60 * 60_000);
    // A success is current for the full TTL, and a later failure starts again from a minute.
    fail = false;
    await tryAt(attempts.at(-1)! + 60 * 60_000);
    const loadedAt = attempts.at(-1)!;
    await tryAt(loadedAt + 60 * 60_000 - 1);
    expect(attempts.at(-1)).toBe(loadedAt);
    fail = true;
    await tryAt(loadedAt + 60 * 60_000);
    await tryAt(loadedAt + 60 * 60_000 + 60_000);
    expect(attempts.slice(-2)).toEqual([loadedAt + 60 * 60_000, loadedAt + 60 * 60_000 + 60_000]);
  });

  test("while no catalog is usable, a failed load retries by itself until one loads or nobody listens", async () => {
    let fail = true, loads = 0;
    let attempted = () => {};
    const attempt = () => new Promise<void>(resolve => { attempted = resolve; });
    const prices = new ListPrices(async () => {
      loads += 1;
      attempted();
      if (fail) throw new Error("offline");
      return { table: priceTable(CATALOG) };
    }, { retryMs: 1 });
    const pending = () => (prices as unknown as { retry?: unknown }).retry !== undefined;
    // Nobody waits for it: only the next lookup tries again.
    prices.warm();
    await prices.settled();
    expect(pending()).toBe(false);

    const stopped = new ListPrices(async () => { throw new Error("offline"); });
    const stop = stopped.onCatalog(() => {});
    stopped.warm();
    await stopped.settled();
    expect((stopped as unknown as { retry?: unknown }).retry).toBeDefined();
    stop();
    expect((stopped as unknown as { retry?: unknown }).retry).toBeUndefined();

    // One lookup, then none: the retries alone reach the catalog.
    let announced = () => {};
    const usable = new Promise<void>(resolve => { announced = resolve; });
    prices.onCatalog(() => announced());
    await new Promise(resolve => setTimeout(resolve, 2));
    const second = attempt();
    prices.price(usage, SOL);
    await second;
    const third = attempt();
    await third;
    fail = false;
    await usable;
    expect(loads).toBeGreaterThanOrEqual(4);
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
    await prices.settled();
    expect(pending()).toBe(false);
  });

  test("a lookup during the wait after a failure starts the retry for whoever listens now", async () => {
    let loads = 0;
    const prices = new ListPrices(async () => {
      if (++loads === 1) throw new Error("offline");
      return { table: priceTable(CATALOG) };
    }, { retryMs: 50 });
    // The load fails for a provider that is then replaced, as a chat retry does.
    const stop = prices.onCatalog(() => {});
    prices.warm();
    await prices.settled();
    stop();
    const usable = new Promise<void>(resolve => { prices.onCatalog(resolve); });
    // Its successor reads once, before the next attempt is due.
    expect(prices.price(usage, SOL)).toBe(usage);
    expect(loads).toBe(1);
    await usable;
    expect(loads).toBe(2);
    expect(hasCost(prices.price(usage, SOL))).toBe(true);
  });

  test("one load runs at a time", async () => {
    let count = 0;
    let release!: () => void;
    const prices = new ListPrices(() => { count += 1; return new Promise(resolve => { release = () => resolve({ table: priceTable(CATALOG) }); }); });
    prices.warm(); prices.warm(); prices.price(usage, SOL);
    expect(count).toBe(1);
    release();
    await prices.settled();
    expect(count).toBe(1);
  });

  test("without a loader nothing is fetched or priced", () => {
    const prices = new ListPrices(undefined);
    prices.warm();
    expect(prices.price(usage, SOL)).toBe(usage);
  });
});

describe("catalogLoader follows OpenCode's own catalog settings", () => {
  const response = (status: number, body?: unknown, etag?: string) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: etag ? { etag } : {} });

  test("fetches OpenCode's v2 catalog once per call, sending the stored ETag", async () => {
    const requests: { url: string; etag: string | null }[] = [];
    const load = catalogLoader({}, async (input, init) => {
      requests.push({ url: String(input), etag: new Headers(init?.headers).get("if-none-match") });
      return requests.length === 1 ? response(200, CATALOG, '"v1"') : response(304);
    })!;
    const first = await load(undefined);
    expect(first !== "unchanged" && first.etag).toBe('"v1"');
    expect(first !== "unchanged" && ratesFor(first.table, "openai", "gpt-6.1-sol") !== undefined).toBe(true);
    expect(await load('"v1"')).toBe("unchanged");
    expect(requests).toEqual([
      { url: "https://models.opencode.ai/experimental/v2.0/api.json?type=chat", etag: null },
      { url: "https://models.opencode.ai/experimental/v2.0/api.json?type=chat", etag: '"v1"' },
    ]);
  });

  test("uses OPENCODE_MODELS_URL, and a failed response is an error", async () => {
    const urls: string[] = [];
    const load = catalogLoader({ OPENCODE_MODELS_URL: "https://mirror.example" }, async input => { urls.push(String(input)); return response(503); })!;
    await expect(load(undefined)).rejects.toThrow();
    expect(urls).toEqual(["https://mirror.example/experimental/v2.0/api.json?type=chat"]);
  });

  // A catalog body that arrives in `chunks` pieces, `gapMs` apart, and stops for good when `stalls`.
  const trickle = (chunks: number, gapMs: number, stalls = false) => async (_url: string, init: RequestInit): Promise<Response> => {
    const bytes = new TextEncoder().encode(JSON.stringify(CATALOG));
    const size = Math.ceil(bytes.length / chunks);
    let sent = 0;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true }); },
      async pull(controller) {
        if (stalls && sent > 0) return new Promise(() => {});
        await Bun.sleep(gapMs);
        if (init.signal?.aborted) return;
        controller.enqueue(bytes.slice(sent, sent += size));
        if (sent >= bytes.length) controller.close();
      },
    }), { status: 200, headers: { etag: '"v1"' } });
  };

  test("a slow link that keeps delivering loads the catalog, however long the whole download takes (#591)", async () => {
    // Twelve pieces 50 ms apart: well past the 400 ms limit in all, never near it between two pieces.
    const loaded = await catalogLoader({}, trickle(12, 50), undefined, 400)!(undefined);
    expect(loaded !== "unchanged" && ratesFor(loaded.table, "openai", "gpt-6.1-sol") !== undefined).toBe(true);
    expect(loaded !== "unchanged" && loaded.etag).toBe('"v1"');
  });

  test("a download that stops delivering, before or after its headers, fails instead of holding the load open (#591)", async () => {
    await expect(catalogLoader({}, trickle(4, 0, true), undefined, 20)!(undefined)).rejects.toThrow(/stalled/);
    const silent = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => { init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }); });
    await expect(catalogLoader({}, silent, undefined, 20)!(undefined)).rejects.toThrow(/stalled/);
  });

  test("OPENCODE_DISABLE_MODELS_FETCH disables it, and OPENCODE_MODELS_PATH reads a file instead of the network", async () => {
    const refuse = async (): Promise<Response> => { throw new Error("no network in this test"); };
    for (const value of ["1", "true", "TRUE"]) expect(catalogLoader({ OPENCODE_DISABLE_MODELS_FETCH: value }, refuse)).toBeUndefined();
    expect(catalogLoader({ OPENCODE_DISABLE_MODELS_FETCH: "0" }, refuse)).toBeDefined();
    const directory = mkdtempSync(path.join(tmpdir(), "uatu-list-prices-"));
    try {
      const file = path.join(directory, "models.json");
      writeFileSync(file, JSON.stringify(CATALOG));
      const loaded = await catalogLoader({ OPENCODE_MODELS_PATH: file, OPENCODE_DISABLE_MODELS_FETCH: "1" }, refuse)!(undefined);
      expect(loaded !== "unchanged" && ratesFor(loaded.table, "openai", "gpt-6.1-sol") !== undefined).toBe(true);
      // A relative OPENCODE_MODELS_PATH resolves against the OpenCode workspace directory, not the Hub's cwd.
      const relative = await catalogLoader({ OPENCODE_MODELS_PATH: "models.json", OPENCODE_DISABLE_MODELS_FETCH: "1" }, refuse, directory)!(undefined);
      expect(relative !== "unchanged" && ratesFor(relative.table, "openai", "gpt-6.1-sol") !== undefined).toBe(true);
      // An absolute path keeps its own target even when a workspace cwd is supplied.
      const absolute = await catalogLoader({ OPENCODE_MODELS_PATH: file, OPENCODE_DISABLE_MODELS_FETCH: "1" }, refuse, "/nonexistent-workspace")!(undefined);
      expect(absolute !== "unchanged" && ratesFor(absolute.table, "openai", "gpt-6.1-sol") !== undefined).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

function hasCost(value: { costUsd?: number }): boolean {
  return (value.costUsd ?? 0) > 0;
}
