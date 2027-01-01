// Fixture-driven coverage for the polish-claude-code-chat change: every
// scenario the delta specs added that the shared surface can show without a
// real model — the context readout's sources, compaction, versioned model
// names and the app-only set, typed model ids, Bash rows naming their
// commands, agent-specific permission copy, and dialog cards. Each test that
// changes what the user sees ends by capturing a screenshot as evidence
// (see evidence.ts), so review reads the shots instead of running a session.

import type { APIRequestContext, Page } from "@playwright/test";

import { withMoreModels } from "../../src/chat/claude/models";
import type { ChatModel, ConversationItem } from "../../src/chat/types";
import { openChatConfiguration, openChatPanel, openChatWorkers } from "./chat-helpers";
import { captureScreenshot as capture } from "./evidence";
import { expect, test } from "./fixtures";
import { expectWorkControlVisible } from "./work-panel-assertions";

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<any> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

// The catalog as Claude Code 2.1.258 answered it on 2026-09-02, after the
// provider's own naming and the app-only set (chat/claude/models) — with the
// `sonnet` alias as it resolves since (Sonnet 5.5, 2026-10-01) and every
// window as Claude Code states it on the probe.
const claudeModels: ChatModel[] = withMoreModels([
  { selection: { providerId: "anthropic", modelId: "default" }, provider: "Anthropic", name: "Default (recommended)", default: true, detail: "Opus 5 with 1M context · Best for everyday, complex tasks", variants: ["low", "medium", "high", "xhigh", "max"], contextLimit: 1_000_000, imageInput: true, resolvesTo: { providerId: "anthropic", modelId: "opus[1m]" } },
  { selection: { providerId: "anthropic", modelId: "opus[1m]" }, provider: "Anthropic", name: "Opus 5 (1M context)", detail: "Opus 5 with 1M context · Best for everyday, complex tasks", variants: ["low", "medium", "high", "xhigh", "max"], contextLimit: 1_000_000, imageInput: true },
  { selection: { providerId: "anthropic", modelId: "fable[1m]" }, provider: "Anthropic", name: "Fable 5.1", detail: "Fable 5.1 · Most capable for your hardest and longest-running tasks", variants: ["low", "medium", "high", "xhigh", "max"], contextLimit: 1_000_000, imageInput: true },
  { selection: { providerId: "anthropic", modelId: "sonnet" }, provider: "Anthropic", name: "Sonnet 5.5", detail: "Most efficient for simpler tasks", variants: ["low", "medium", "high", "xhigh", "max"], contextLimit: 1_000_000, imageInput: true, resolvesTo: { providerId: "anthropic", modelId: "claude-sonnet-5-5" } },
  { selection: { providerId: "anthropic", modelId: "haiku" }, provider: "Anthropic", name: "Haiku 4.5", detail: "Haiku 4.5 · Fastest for quick answers", contextLimit: 200_000, imageInput: true },
]);

const bash = (id: string, createdAt: number, command: string, status: "running" | "completed", output?: string): ConversationItem => ({
  id, type: "tool", createdAt, name: "Bash", status, input: JSON.stringify({ command, description: `Run ${command.split(" ")[0]}` }), ...(output === undefined ? {} : { output }),
});
const carrier = (id: string, createdAt: number, modelId: string, input: number, cacheRead: number): ConversationItem => ({
  id, type: "assistant_message", createdAt, markdown: "", usage: { input, cacheRead, output: 40 }, model: { providerId: "anthropic", modelId },
});

/** A Max login's `/usage` as the provider normalises it, with the Fable bucket at the given fill. */
const fullPlan = (now: number, fable: number) => {
  const week = now + 4 * 86_400_000 + 11 * 3_600_000;
  return {
    subscription: "max",
    fiveHour: { utilization: 9, resetsAt: now + 35 * 60_000 },
    sevenDay: { utilization: 25, resetsAt: week },
    sevenDayOpus: { utilization: 61, resetsAt: week },
    sevenDaySonnet: { utilization: 4, resetsAt: week },
    modelScoped: [{ label: "Fable", utilization: fable, resetsAt: week }],
    extraUsage: { enabled: true, usedCredits: 12.5, monthlyLimit: 100, utilization: 12.5, currency: "USD" },
  };
};
const sessionTotals = {
  costUsd: 1.2345, apiDurationMs: 42_000, durationMs: 90_000, linesAdded: 12, linesRemoved: 3,
  models: [
    { id: "claude-opus-5[1m]", input: 1_000, output: 200, cacheRead: 50_000, cacheWrite: 4_000, costUsd: 1.1 },
    { id: "claude-haiku-4-5-20251001", input: 300, output: 40, cacheRead: 0, cacheWrite: 0, costUsd: 0.1345 },
  ],
};

/**
 * A running background task as Claude Code reports one mid-flight (design
 * D6): `createdAt` is what the elapsed clock counts from, so it is stamped
 * relative to now rather than to the fixture's ordinal timeline.
 */
type BackgroundTask = Extract<ConversationItem, { type: "background_task" }>;
const runningTask = (taskId: string, description: string, rest: Partial<BackgroundTask> = {}): BackgroundTask => ({
  id: `task:${taskId}`, type: "background_task", createdAt: Date.now() - 5_000, taskId, description, status: "running", ...rest,
});
/** The `task` tool call a subagent run is launched by, still running. */
const agentTool = (id: string, description: string, subagent: string): ConversationItem => ({
  id, type: "tool", createdAt: 2, name: "task", status: "running",
  input: JSON.stringify({ description, subagent_type: subagent, prompt: "go" }),
});
/**
 * The `Skill` tool call a forked skill runs under (design D10, spike Q3).
 * A fork emits no task edge at all: its frames stream under this tool use
 * and only its result names the run, so `childConversationId` arrives with
 * the completed row and never before it.
 */
const skillTool = (id: string, createdAt: number, skill: string, status: "running" | "completed", childConversationId?: string, output?: string): ConversationItem => ({
  id, type: "tool", createdAt, name: "Skill", status,
  input: JSON.stringify({ skill }),
  ...(childConversationId === undefined ? {} : { childConversationId }),
  ...(output === undefined ? {} : { output }),
});
/** Deliberately open the shared card without changing any worker lifecycle. */
async function openTaskList(page: Page) {
  await openChatWorkers(page);
  return page.locator("#chat-compact-workers");
}

const workerNamed = (page: Page, name: string) => page.locator(".chat-worker-row").filter({ has: page.getByText(name, { exact: true }) });

/** Boots the dual-agent workspace and opens a seeded Claude conversation. */
async function bootClaude(page: Page, request: APIRequestContext, title: string, items: ConversationItem[] = [], configuration: Record<string, unknown> = {}, touch = false, models: ChatModel[] = claudeModels): Promise<string> {
  await request.post("/__e2e/reset");
  await control(request, { action: "agents", count: 2 });
  await control(request, { action: "models", agent: "claude", models });
  const seeded = await control(request, { action: "seed", agent: "claude", title, items, configuration }) as { conversation: { id: string } };
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  if (touch) {
    // The same conversation on the phone chrome, where the chat is a tab and
    // the drill-down takes the whole surface.
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
  } else {
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await openChatPanel(page);
  }
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
  await page.locator("#chat-conversation-select").selectOption(seeded.conversation.id);
  await expect(page.locator("#chat-context")).toContainText("Claude Code");
  return seeded.conversation.id;
}

for (const touch of [false, true]) test.describe(`Claude plan recovery on ${touch ? "touch" : "desktop"}`, () => {
  test.use(touch ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1400, height: 1000 } });

  test("an incomplete refresh retains old windows, shows new cost and recovers after reload", async ({ page, request }) => {
    const now = Date.now();
    const id = await bootClaude(page, request, "Plan recovery", [
      { id: "prompt", type: "user_message", createdAt: 1, text: "Check usage" },
      { id: "before", type: "context_report", createdAt: now - 12 * 60_000, total: 30_000, max: 200_000, plan: fullPlan(now, 47) },
      { id: "notice:rate-limit", type: "notice", createdAt: now - 5, level: "warning", code: "rate-limit-warning", message: "Approaching your 5-hour rate limit (91% used)." },
    ], {}, touch);
    const summary = page.locator("#chat-plan-usage-summary");
    const status = page.locator("#chat-plan-readout-status");
    const cost = page.locator("#chat-plan-session-cost");
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await control(request, { action: "item", conversationId: id, item: {
      id: "incomplete", type: "context_report", createdAt: now, session: sessionTotals, planFailure: "unavailable",
    } });
    await summary.click();
    await expect(status).toContainText("Couldn't read usage");
    await expect(cost).toContainText("$1.23");
    await expect(page.locator("#chat-plan-readout-age")).toContainText("12 min ago");
    await expect(page.locator("#chat-plan-readout-standing")).toContainText("Approaching");
    await expect(page.locator("#usage-pane .usage-pane-status")).toContainText("Couldn't read usage");
    await expect(page.locator("#usage-pane .plan-row")).toHaveCount(6);
    await page.reload();
    if (touch) await page.locator("#touch-tab-chat").click();
    else await openChatPanel(page);
    await page.locator("#chat-conversation-select").selectOption(id);
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await summary.click();
    await expect(status).toContainText("Couldn't read usage");
    await control(request, { action: "usageRead", agent: "claude", outcome: { outcome: "ok", plan: { fiveHour: { utilization: 42 } } } });
    await page.locator("#chat-plan-read").click();
    await expect(summary).toHaveText("Session 42%");
    await expect(status).toBeHidden();
    await expect(page.locator("#usage-pane .plan-row-figure")).toHaveText(["42%"]);
    await expect(page.locator("#usage-pane .usage-pane-status")).toHaveCount(0);
    await expect(cost).toContainText("$1.23");
  });
});

test.describe("Claude Code chat polish (fixture-driven)", () => {
  test.use({ viewport: { width: 1400, height: 1000 } });

  test("a corrected catalog limit repaints an unchanged usage message", async ({ page, request }) => {
    const models = claudeModels.map(model => model.selection.modelId === "sonnet" ? { ...model, contextLimit: 200_000 } : model);
    await bootClaude(page, request, "Late window discovery", [carrier("usage:unchanged", 2, "sonnet", 100, 149_900)], {}, false, models);
    const label = page.locator("#chat-context-usage-label");
    await expect(label).toHaveText("75%");
    await control(request, { action: "models", agent: "claude", models: claudeModels });
    await expect(label).toHaveText("15%");
  });

  test("catalog revisions received before the first model response are applied after bootstrap", async ({ page, request }) => {
    await page.addInitScript(() => {
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          this.addEventListener("live", event => {
            const envelope = JSON.parse((event as MessageEvent<string>).data);
            if (envelope.topic === "inventory" && envelope.event?.kind === "data") Reflect.set(window, "__e2eCatalogs", envelope.event.data.catalogs ?? {});
          });
        }
      };
    });
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    await page.route(/\/api\/chat\/models\?agent=claude$/, async route => {
      if (++reads > 1) { await route.continue(); return; }
      const response = await route.fetch();
      captured.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      const staleModels = claudeModels.map(model => model.selection.modelId === "sonnet" ? { ...model, contextLimit: 200_000 } : model);
      await bootClaude(page, request, "Bootstrap window discovery", [carrier("usage:bootstrap", 2, "sonnet", 100, 149_900)], {}, false, staleModels);
      await captured.promise;
      const revision = () => page.evaluate(() => Reflect.get(window, "__e2eCatalogs")?.claude);
      await expect.poll(revision).toBe("e2e:1");
      await control(request, { action: "models", agent: "claude", models: claudeModels });
      await expect.poll(revision).toBe("e2e:2");
      expect(reads).toBe(1);
      release.resolve();
      await expect(page.locator("#chat-context-usage-label")).toHaveText("15%");
      expect(reads).toBe(2);
    } finally { release.resolve(); }
  });

  test("confirming an estimated window updates the source without another usage message", async ({ page, request }) => {
    const models = claudeModels.map(model => ({ ...model, contextWindow: { source: "estimate" as const, freshness: "current" as const } }));
    await bootClaude(page, request, "Confirm window", [carrier("usage:same", 2, "sonnet", 100, 149_900)], {}, false, models);
    await expect(page.locator("#chat-context-usage-label")).toHaveText("~15%");
    await control(request, { action: "models", agent: "claude", models: models.map(model => ({ ...model, contextWindow: { source: "catalog", freshness: "current" } })) });
    await expect(page.locator("#chat-context-usage-label")).toHaveText("15%");
    await expect(page.locator("#chat-context-usage")).toHaveAttribute("data-window-source", "catalog");
  });

  test("the context readout prefers the session's own report and expands to its categories", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Context report", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Summarize the repo" },
      carrier("usage:a1", 2, "opus[1m]", 200, 149_800),
      { id: "message:a1", type: "assistant_message", createdAt: 3, markdown: "Here is the summary.", completedAt: 3 },
      { id: "status:1", type: "turn_status", createdAt: 4, status: "completed" },
    ]);
    const label = page.locator("#chat-context-usage-label");
    // The carrier alone: one call's occupancy against the 1M window.
    await expect(label).toHaveText("15%");
    await expect(page.locator("#chat-context-usage")).toHaveAttribute("data-source", "usage");

    const report: ConversationItem = {
      id: "context:report:1", type: "context_report", createdAt: 5, total: 300_000, max: 1_000_000,
      model: { providerId: "anthropic", modelId: "opus[1m]" },
      categories: [
        { name: "System prompt", tokens: 12_000, kind: "used" },
        { name: "System tools", tokens: 18_000, kind: "used" },
        { name: "System tools (deferred)", tokens: 13_000, kind: "deferred" },
        { name: "Memory files", tokens: 4_000, kind: "used" },
        { name: "Messages", tokens: 266_000, kind: "used" },
        { name: "Free space", tokens: 700_000, kind: "free" },
      ],
    };
    await control(request, { action: "item", conversationId: id, item: report });
    await expect(label).toHaveText("30%");
    await expect(page.locator("#chat-context-usage")).toHaveAttribute("data-source", "report");
    await page.locator("#chat-context-usage > summary").click();
    const rows = page.locator("#chat-context-usage-breakdown dt");
    await expect(rows).toHaveText(["In context", "Limit", "System prompt", "System tools", "Memory files", "Messages"]);
    await expect(page.locator("#chat-context-usage-breakdown")).not.toContainText("Free space");
    await capture(page, testInfo, "phase1-meter-and-breakdown");
  });

  test("the session's reported window beats the catalog's figure, and an occupancy beyond that figure is not a full window (#347)", async ({ page, request }, testInfo) => {
    // The catalog's figure for Opus 4.6 is the 200k fallback (no window was
    // stated for it); the first call already occupies 212k, so the figure is
    // wrong for this session and nothing is painted as full.
    const id = await bootClaude(page, request, "Window from the session", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Read the whole tree" },
      carrier("usage:a1", 2, "claude-opus-4-6", 2, 212_895),
    ], { model: { providerId: "anthropic", modelId: "claude-opus-4-6" } });
    const label = page.locator("#chat-context-usage-label");
    const meter = page.locator("#chat-context-usage");
    await expect(label).toHaveText("213k");
    await expect(meter).toHaveAttribute("data-fill", "unknown");
    await expect(meter).toHaveAttribute("title", "212,897 tokens used · Limit unavailable");
    // The session states its window: 1M. The report and every later call
    // measure against it, not the catalog.
    await control(request, { action: "item", conversationId: id, item: { id: "context:report:1", type: "context_report", createdAt: 3, total: 213_000, max: 1_000_000, model: { providerId: "anthropic", modelId: "claude-opus-4-6" } } });
    await expect(label).toHaveText("21%");
    await control(request, { action: "item", conversationId: id, item: carrier("usage:a2", 4, "claude-opus-4-6", 2, 262_895) });
    await expect(label).toHaveText("26%");
    await expect(meter).toHaveAttribute("data-fill", "normal");
    await expect(meter).toHaveAttribute("data-source", "usage");
    await page.locator("#chat-context-usage > summary").click();
    await expect(page.locator("#chat-context-usage-breakdown dd").nth(1)).toHaveText("1,000,000");
    await capture(page, testInfo, "window-from-the-session");
  });

  test("a compaction marker sits between two activity runs and the readout drops after it", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Compaction", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Audit the scripts" },
    ], { model: { providerId: "anthropic", modelId: "haiku" } });
    await control(request, { action: "status", conversationId: id, status: "running" });
    for (const [index, command] of ["./hello.sh", "ls -la", "cat README.md"].entries()) {
      await control(request, { action: "item", conversationId: id, item: bash(`tool:a${index}`, 10 + index, command, "completed", "ok") });
    }
    await control(request, { action: "item", conversationId: id, item: carrier("usage:a1", 20, "haiku", 200, 179_800) });
    const label = page.locator("#chat-context-usage-label");
    await expect(label).toHaveText("90%");

    await control(request, { action: "item", conversationId: id, item: { id: "compaction:1", type: "compaction", createdAt: 21, trigger: "auto", preTokens: 180_000, postTokens: 40_000 } });
    await control(request, { action: "item", conversationId: id, item: { id: "context:compaction:1", type: "context_report", createdAt: 22, total: 40_000, model: { providerId: "anthropic", modelId: "haiku" } } });
    await expect(label).toHaveText("20%");
    for (const [index, command] of ["date", "whoami", "uname -a"].entries()) {
      await control(request, { action: "item", conversationId: id, item: bash(`tool:b${index}`, 30 + index, command, "completed", "ok") });
    }
    await control(request, { action: "item", conversationId: id, item: { id: "message:a1", type: "assistant_message", createdAt: 40, markdown: "Done after compaction.", completedAt: 40 } });
    await control(request, { action: "status", conversationId: id, status: "completed" });

    const marker = page.locator(".chat-compaction");
    await expect(marker).toHaveText("Context compacted · 180,000 → 40,000 tokens");
    // Both finished runs collapse behind their group lines before the
    // order is read; the marker sits between them.
    await expect(page.locator('[data-chat-item-id="group:tool:a0"]')).toBeVisible();
    await expect(page.locator('[data-chat-item-id="group:tool:b0"]')).toBeVisible();
    const order = await page.locator("#chat-items > [data-chat-item-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-chat-item-id")));
    expect(order.indexOf("compaction:1")).toBeGreaterThan(order.indexOf("group:tool:a0"));
    expect(order.indexOf("compaction:1")).toBeLessThan(order.indexOf("group:tool:b0"));
    await capture(page, testInfo, "phase1-compaction-marker");
  });

  test("the picker names every model with its version and offers the app-only set after the catalog", async ({ page, request }, testInfo) => {
    await bootClaude(page, request, "Versioned names");
    await expect(page.locator("#chat-configuration-summary")).toHaveText("Default · Opus 5 (1M context)");
    await capture(page, testInfo, "phase1-composer-model-button");
    await openChatConfiguration(page);
    const names = page.locator("#chat-configuration-models .chat-configuration-model-name");
    await expect(names).toHaveText(["Default (recommended)", "Opus 5 (1M context)", "Fable 5.1", "Sonnet 5.5", "Haiku 4.5", "Fable 5", "Opus 4.8", "Opus 4.7", "Opus 4.6", "Sonnet 4.6"]);
    const groups = page.locator("#chat-configuration-models .chat-configuration-provider h3");
    await expect(groups).toHaveText(["Anthropic", "More models"]);
    await capture(page, testInfo, "phase1-picker-versioned-names");
  });

  test("a reopened conversation is measured against the window Claude Code stated for its model", async ({ page, request }, testInfo) => {
    // Reopened from history: no session report, only the last call's usage.
    // Sonnet 5.5 runs under an alias with no window marker; the window the
    // catalog serves is the 1M Claude Code stated before any turn, so 250k
    // reads as a quarter full, not as an over-full 200k guess.
    await bootClaude(page, request, "Reopened on Sonnet 5.5", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Summarise the repository" },
      carrier("usage:a1", 2, "sonnet", 2, 249_998),
      { id: "message:a1", type: "assistant_message", createdAt: 3, markdown: "Here is the summary.", completedAt: 3 },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const label = page.locator("#chat-context-usage-label");
    const meter = page.locator("#chat-context-usage");
    await expect(label).toHaveText("25%");
    await expect(meter).toHaveAttribute("data-fill", "normal");
    await page.locator("#chat-context-usage > summary").click();
    await expect(page.locator("#chat-context-usage-breakdown dd").nth(1)).toHaveText("1,000,000");
    await capture(page, testInfo, "reopened-sonnet-5-5-stated-window");
  });

  test("a default the workspace's settings resolve to Fable 5.1 is presented as Fable 5.1", async ({ page, request }, testInfo) => {
    // The catalog's own default resolves to Sonnet 5.5 (the account
    // default); `"model": "fable[1m]"` in the settings makes an unpinned
    // session run Fable 5.1, and the provider presents the default as that.
    const settingsResolved = claudeModels.map(model => model.default
      ? { ...model, detail: "Fable 5.1 · Most capable for your hardest and longest-running tasks", resolvesTo: { providerId: "anthropic", modelId: "fable[1m]" } }
      : model);
    await bootClaude(page, request, "Default from settings", [], {}, false, settingsResolved);
    await expect(page.locator("#chat-configuration-summary")).toHaveText("Default · Fable 5.1");
    await openChatConfiguration(page);
    const defaultRow = page.locator('#chat-configuration-models button[data-model-value="anthropic/default"]');
    await expect(defaultRow.locator(".chat-configuration-model-name")).toHaveText("Default (recommended)");
    await expect(defaultRow.locator(".chat-configuration-model-identity")).toHaveText("Fable 5.1 · Most capable for your hardest and longest-running tasks");
    await expect(defaultRow).toHaveAttribute("aria-pressed", "true");
    // The catalog's Sonnet 5.5 entry is still offered on its own.
    await expect(page.locator('#chat-configuration-models button[data-model-value="anthropic/sonnet"] .chat-configuration-model-name')).toHaveText("Sonnet 5.5");
    await capture(page, testInfo, "default-resolved-from-settings");
  });

  test("a default running a model no entry offers is named by its id", async ({ page, request }) => {
    const unlisted = claudeModels.map(model => model.default
      ? { ...model, detail: "Runs claude-experimental-9 · Claude Code's own model choice", resolvesTo: { providerId: "anthropic", modelId: "claude-experimental-9" } }
      : model);
    await bootClaude(page, request, "Default unlisted", [], {}, false, unlisted);
    await expect(page.locator("#chat-configuration-summary")).toHaveText("Default · claude-experimental-9");
  });

  test("a typed model id reaches the prompt verbatim and the readout shows an unknown window", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Typed id");
    await openChatConfiguration(page);
    const form = page.locator("[data-custom-model-form]");
    await form.scrollIntoViewIfNeeded();
    await form.locator("[data-custom-model-input]").fill("claude-opus-4-9");
    await capture(page, testInfo, "phase1-more-models-and-typed-id");
    await form.locator("[data-custom-model-submit]").click();
    await expect(page.locator('#chat-configuration-models button[data-model-value="anthropic/claude-opus-4-9"]')).toContainText("Typed model id");
    await page.locator("#chat-configuration-done").click();
    await expect(page.locator("#chat-configuration-trigger")).toHaveAttribute("aria-label", /claude-opus-4-9/);

    await page.locator("#chat-input").fill("run under the typed id");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-send").click();
    expect((await accepted).request().postDataJSON()).toMatchObject({ model: { providerId: "anthropic", modelId: "claude-opus-4-9" } });
    const stats = await control(request, { action: "stats" });
    // The fixture's stats cover the primary agent; the configuration event
    // proves the typed id reached the conversation configuration.
    expect(stats).toBeTruthy();
    await control(request, { action: "item", conversationId: id, item: carrier("usage:t1", 50, "claude-opus-4-9", 100, 900) });
    await expect(page.locator("#chat-context-usage-label")).toHaveText("1.0k");
    await expect(page.locator("#chat-context-usage")).toHaveAttribute("data-fill", "unknown");
  });

  test("Bash rows name their commands live and in the collapsed group line", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Bash rows", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Run hello.sh, list the folder, then read the notes" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: bash("tool:1", 10, "./hello.sh", "completed", "Hello from hello.sh") });
    await control(request, { action: "item", conversationId: id, item: bash("tool:2", 11, "ls -la", "completed", "total 3\ndocs\nhello.sh\nREADME.md") });
    await control(request, { action: "item", conversationId: id, item: { id: "tool:3", type: "tool", createdAt: 12, name: "Read", status: "completed", input: JSON.stringify({ file_path: "docs/notes.md" }), output: "# Notes" } });
    await control(request, { action: "item", conversationId: id, item: bash("tool:4", 13, "sleep 20 && echo done", "running") });
    // The live tail collapses behind the working line, which names the step
    // in flight; every member row still names its command once opened.
    const working = page.locator(".chat-activity-group");
    await expect(working).toHaveCount(1);
    await expect(working).toHaveAttribute("data-outcome", "live");
    // The fixture's prompt sits at createdAt 1, so the clock here reads
    // decades; the chat-panels suite covers the figure with a real timestamp.
    await expect(working.locator("> summary .chat-group-count")).toHaveText(/^Working · /);
    await expect(working.locator("> summary .chat-activity-subject")).toHaveText("Bash sleep 20 && echo done");
    await expect(page.locator('[data-chat-item-id="tool:1"]')).toBeHidden();
    await working.locator("> summary").click();
    await expect(page.locator('[data-chat-item-id="tool:1"] .chat-activity-subject')).toHaveText("./hello.sh");
    await expect(page.locator('[data-chat-item-id="tool:4"] .chat-activity-subject')).toHaveText("sleep 20 && echo done");
    await capture(page, testInfo, "phase1-live-tail");
    await working.locator("> summary").click();

    await control(request, { action: "item", conversationId: id, item: bash("tool:4", 13, "sleep 20 && echo done", "completed", "done") });
    await control(request, { action: "item", conversationId: id, item: { id: "message:a1", type: "assistant_message", createdAt: 20, markdown: "All three ran.", completedAt: 20 } });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await expect(page.locator(".chat-activity-group > summary .chat-activity-subject")).toHaveText("Bash ./hello.sh · Bash ls -la · Read docs/notes.md · Bash");
    await capture(page, testInfo, "phase1-bash-rows-with-commands");
  });

  test("a dialog card is answered and the turn continues", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Dialog", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Write the release notes" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    const dialog: ConversationItem = {
      id: "question:dl-1", type: "question", createdAt: 10, requestId: "dl-1", status: "pending",
      source: "dialog",
      intro: "Claude Code asks how to continue after claude-opus-5 declined this request.",
      schema: { dialogKind: "refusal_fallback_prompt", payload: { originalModel: "claude-opus-5", fallbackModel: "claude-sonnet-5" } },
      questions: [{ prompt: "claude-opus-5 declined to continue. The turn can be retried on claude-sonnet-5.", header: "Refusal", options: [{ label: "Retry on claude-sonnet-5", description: "Rerun this turn on the fallback model" }, { label: "Edit the prompt", description: "Stop this turn so the request can be changed" }], multiple: false, allowFreeForm: false }],
    };
    await control(request, { action: "item", conversationId: id, item: dialog });
    const card = page.locator('[data-chat-item-id="question:dl-1"]');
    await expect(card).toHaveAttribute("data-question-source", "dialog");
    await expect(card).toContainText("Claude Code asks how to continue");
    await capture(page, testInfo, "phase1-dialog-card");
    await card.getByRole("radio", { name: /Retry on claude-sonnet-5/ }).check();
    await card.getByRole("button", { name: "Answer", exact: true }).click();
    await expect(card).toContainText("Answered");
    await control(request, { action: "item", conversationId: id, item: { id: "message:a1", type: "assistant_message", createdAt: 20, markdown: "Retried on Sonnet: here are the notes.", completedAt: 20 } });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await expect(page.locator('[data-chat-item-id="message:a1"]')).toContainText("Retried on Sonnet");
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "ready");
  });

  test("background work is a state of its own: the composer names the running task, lists it with a stop, and the settled row lands in place", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Background work", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Run sleep 20 && echo done in the background, then tell me when it finishes" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: { id: "tool:bg", type: "tool", createdAt: 10, name: "Bash", status: "completed", input: JSON.stringify({ command: "sleep 20 && echo done", description: "Sleep then report", run_in_background: true }), output: "Command running in background with ID: b2f6" } });
    const task: ConversationItem = { id: "task:b2f6", type: "background_task", createdAt: 11, taskId: "b2f6", description: "Sleep then report", taskType: "local_bash", toolUseId: "tool:bg", status: "running" };
    await control(request, { action: "item", conversationId: id, item: task });
    await control(request, { action: "item", conversationId: id, item: { id: "message:a1", type: "assistant_message", createdAt: 12, markdown: "Started; I will report when it finishes.", completedAt: 12 } });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await control(request, { action: "status", conversationId: id, status: "background" });

    // The composer: a background state, named, with the conversation still
    // accepting a prompt; the live list names the task with a stop.
    const status = page.locator("#chat-composer-status");
    await expect(status).toHaveAttribute("data-state", "background");
    await expect(status).toHaveAttribute("aria-label", "1 background task running · Sleep then report");
    // Prompting stays possible: the composer takes text and offers Send,
    // not Cancel, while the task runs.
    await page.locator("#chat-input").fill("still there?");
    await expect(page.locator("#chat-send")).toBeEnabled();
    await expect(page.locator("#chat-stop")).toBeDisabled();
    await page.locator("#chat-input").fill("");
    const list = page.locator("#chat-compact-workers");
    await expect(list).toBeVisible();
    await expect(list.locator("#chat-compact-workers-label")).toHaveText("1 working");
    await expect(workerNamed(page, "Sleep then report")).toHaveCount(1);
    await expect(page.locator('[data-chat-item-id="task:b2f6"]')).toHaveCount(0);
    await capture(page, testInfo, "phase2-background-state-composer");
    await control(request, { action: "item", conversationId: id, item: { ...task, progress: "Using Bash" } });
    await openTaskList(page);
    await expect(list.locator("li")).toHaveCount(1);
    await list.locator('[data-inspect-task="b2f6"]').click();
    await expect(page.locator("#chat-drilldown-task .chat-drilldown-task-progress")).toHaveText("Using Bash");
    await page.locator("#chat-drilldown-back").click();
    await capture(page, testInfo, "phase2-task-list-stop");

    // Stop: the request reaches the agent, which settles the row as stopped;
    // history remains until Dismiss, and the timeline records the outcome.
    const stop = list.getByRole("button", { name: "Stop worker: Sleep then report", exact: true });
    const stopRequest = page.waitForResponse(response => response.url().includes("/tasks/b2f6/stop"));
    await stop.click();
    expect((await stopRequest).status()).toBe(200);
    await control(request, { action: "status", conversationId: id, status: "idle" });
    await expect(list.locator('[data-background-task="b2f6"]')).toHaveAttribute("data-state", "stopped");
    await expect(list.locator('[data-background-task="b2f6"] [data-stop-task]')).toHaveCount(0);
    const row = page.locator('[data-chat-item-id="task:b2f6"]');
    await expect(row).toContainText("Background task stopped");
    await expect(row.locator(".chat-activity-subject")).toHaveText("Sleep then report");
    await expect(status).toHaveAttribute("data-state", "ready");

    // A second task settles on its own: completed, with the agent's summary.
    const second: ConversationItem = { id: "task:c1", type: "background_task", createdAt: 20, taskId: "c1", description: "Build the docs", taskType: "local_bash", status: "running" };
    await control(request, { action: "item", conversationId: id, item: second });
    await control(request, { action: "status", conversationId: id, status: "background" });
    await expect(status).toHaveAttribute("data-state", "background");
    await control(request, { action: "item", conversationId: id, item: { ...second, status: "completed", summary: "done\n[exited with code 0]" } });
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: { id: "message:a2", type: "assistant_message", createdAt: 21, markdown: "The build finished: done.", completedAt: 21 } });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    const settled = page.locator('[data-chat-item-id="task:c1"]');
    await expect(settled).toContainText("Background task finished");
    await settled.locator("summary").click();
    await expect(settled.locator(".chat-task-summary")).toContainText("exited with code 0");
    await expect(list.locator("#chat-compact-workers-label")).toHaveText("2 finished");
    await expect(list.locator("li")).toHaveCount(2);
    await list.getByRole("button", { name: "Dismiss finished", exact: true }).click();
    await expect(list).toBeHidden();
    await expect(row).toContainText("Background task stopped");
    await expect(settled).toContainText("Background task finished");
    await capture(page, testInfo, "phase2-settled-task-row");
  });

  test("a reopened conversation shows its live background work from the agent's own report", async ({ page, request }) => {
    const id = await bootClaude(page, request, "Reopen with background work", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep the watcher running" },
      { id: "task:w1", type: "background_task", createdAt: 2, taskId: "w1", description: "Watch the build", taskType: "local_bash", status: "running" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "background" });
    await page.reload();
    await openChatPanel(page);
    await page.locator("#chat-conversation-select").selectOption(id);
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "background");
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("1 working");
    await openTaskList(page);
    await expect(workerNamed(page, "Watch the build")).toBeVisible();
  });

  test("running work opens one desktop disclosure and a user collapse survives new work", async ({ page, request }) => {
    const id = await bootClaude(page, request, "Reachable running work", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Run the suite and have an explorer read the tree" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "background" });
    const focusedBefore = await page.evaluate(() => document.activeElement?.id ?? "");
    await control(request, { action: "item", conversationId: id, item: runningTask("bgjpa", "bun test", { taskType: "local_bash", toolUseId: "toolu_2", outputFile: "/tmp/tasks/bgjpa.output" }) });
    await control(request, { action: "item", conversationId: id, item: agentTool("tool:toolu_1", "Read the tree", "explore") });

    const track = page.locator("#chat-compact-workers");
    await expect(track.locator("summary")).toContainText("2 working");
    await expect(track).toHaveAttribute("open", "");
    // New desktop work opens without moving focus.
    expect(await page.evaluate(() => document.activeElement?.id ?? "")).toBe(focusedBefore);
    await openTaskList(page);
    await expect(track.locator('[data-inspect-task="bgjpa"]')).toBeVisible();
    await expect(track.getByRole("button", { name: "Stop worker: bun test", exact: true })).toBeVisible();
    await expect(workerNamed(page, "Read the tree").locator(".chat-worker-meta")).toContainText("explore");

    // The single collapse controls agent and shell rows together.
    await track.locator("summary").click();
    await expect(track).not.toHaveAttribute("open", "");
    await control(request, { action: "item", conversationId: id, item: runningTask("c1", "Build the docs", { taskType: "local_bash", toolUseId: "toolu_3" }) });
    await control(request, { action: "item", conversationId: id, item: agentTool("tool:toolu_4", "Audit the links", "explore") });
    await expect(track.locator("summary")).toContainText("4 working");
    await expect(track.locator("li")).toHaveCount(4);
    await expect(track).not.toHaveAttribute("open", "");
    await expect(track.locator('[data-inspect-task="c1"]')).toBeHidden();
    await expect(workerNamed(page, "Audit the links")).toBeHidden();
  });

  test("work that starts mid-turn is listed while the turn is still running", async ({ page, request }) => {
    // Spec: a task and a subagent launched by a running turn are listed at
    // once, not only once the turn ends. The composer is still `working`.
    const id = await bootClaude(page, request, "Mid-turn work", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Build the docs in the background while an explorer reads the tree" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "working");
    await control(request, { action: "item", conversationId: id, item: agentTool("tool:toolu_1", "Read the tree", "explore") });
    await control(request, { action: "item", conversationId: id, item: runningTask("ada2b", "Read the tree", {
      taskType: "local_agent", toolUseId: "toolu_1", subagentType: "explore", progress: "Listing src/",
    }) });
    await control(request, { action: "item", conversationId: id, item: runningTask("bgjpa", "Build the docs", {
      taskType: "local_bash", toolUseId: "toolu_2", outputFile: "/tmp/tasks/bgjpa.output",
    }) });

    // The turn has not ended and both are already listed.
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "working");
    const list = await openTaskList(page);
    await expect(list.locator("li")).toHaveCount(2);
    await expect(list.locator('li[data-background-task="bgjpa"]')).toContainText("Build the docs");
    const track = page.locator("#chat-compact-workers");
    await expect(track).toBeVisible();
    await expect(track).toHaveAttribute("open", "");
    // The launcher and task are one occurrence. Before its child id arrives,
    // inspection still exposes its live progress in the task output view.
    await expect(workerNamed(page, "Read the tree")).toHaveCount(1);
    await track.locator('[data-inspect-task="ada2b"]').click();
    await expect(page.locator("#chat-drilldown-task .chat-drilldown-task-type")).toHaveText("explore");
    await expect(page.locator("#chat-drilldown-task .chat-drilldown-task-progress")).toHaveText("Listing src/");
  });

  test("a running agent task opens its subagent's transcript, live, under a strip stating the task's facts", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Inspect a running agent", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Have an explorer review the renderer" },
    ]);
    // Seeded after the boot: the boot resets the workspace.
    const child = await control(request, {
      action: "seed", agent: "claude", title: "Review renderer", child: true,
      items: [{ id: "part:child-1", type: "assistant_message", createdAt: 3, markdown: "Reading timeline-renderer.ts" }],
    }) as { conversation: { id: string } };
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: agentTool("tool:toolu_1", "Review renderer", "explore") });
    const task = runningTask("ada2b", "Review renderer", {
      taskType: "local_agent", toolUseId: "toolu_1", childConversationId: child.conversation.id,
      subagentType: "explore", progress: "Reading the tests", usage: { totalTokens: 13_122, toolUses: 1, durationMs: 4_000 },
    });
    await control(request, { action: "item", conversationId: id, item: task });

    const list = await openTaskList(page);
    const inspect = list.locator('[data-inspect-task="ada2b"]');
    await expect(inspect).toHaveAttribute("data-worker-item", "task:ada2b");
    await expect(inspect).toHaveAttribute("data-inspect-view", "transcript");
    await inspect.click();

    // The child's transcript, with the strip naming the task, its type, the
    // elapsed clock, the progress note and what it has consumed.
    const drilldown = page.locator("#chat-drilldown");
    await expect(drilldown).toBeVisible();
    await expect(page.locator("#chat-drilldown-output")).toBeHidden();
    const strip = page.locator("#chat-drilldown-task");
    await expect(strip).toHaveAttribute("data-task-id", "ada2b");
    await expect(strip).toHaveAttribute("data-task-state", "running");
    await expect(strip.locator(".chat-drilldown-task-description")).toHaveText("Review renderer");
    await expect(strip.locator(".chat-drilldown-task-type")).toHaveText("explore");
    await expect(strip.locator(".chat-drilldown-task-progress")).toHaveText("Reading the tests");
    await expect(strip.locator(".chat-drilldown-task-usage")).toHaveText("13k tokens · 1 tool use");
    await expect(strip.locator("[data-task-elapsed]")).toHaveText(/^\d+:\d\d$/);
    await expect(strip.locator("[data-stop-task]")).toBeVisible();
    await expect(page.locator("#chat-drilldown-items")).toContainText("Reading timeline-renderer.ts");

    // It keeps updating while it stays open: the run's own new activity, and
    // the facts the strip states.
    await control(request, { action: "item", conversationId: child.conversation.id, item: { id: "part:child-2", type: "assistant_message", createdAt: 4, markdown: "The renderer groups by turn." } });
    await expect(page.locator("#chat-drilldown-items")).toContainText("The renderer groups by turn.");
    await control(request, { action: "item", conversationId: id, item: { ...task, progress: "Writing the findings", usage: { totalTokens: 42_000, toolUses: 3, durationMs: 9_000 } } });
    await expect(strip.locator(".chat-drilldown-task-progress")).toHaveText("Writing the findings");
    await expect(strip.locator(".chat-drilldown-task-usage")).toHaveText("42k tokens · 3 tool uses");
    await capture(page, testInfo, "phase5-running-agent-task-strip");

    // The same run from the subagents track: one way in, one transcript.
    await page.locator("#chat-drilldown-back").click();
    await expect(drilldown).toBeHidden();
    const track = page.locator("#chat-compact-workers");
    await expect(track).toHaveAttribute("open", "");
    await track.locator('[data-inspect-task="ada2b"]').click();
    await expect(drilldown).toBeVisible();
    await expect(strip.locator(".chat-drilldown-task-progress")).toHaveText("Writing the findings");
    await expect(strip).toHaveAttribute("data-task-id", "ada2b");
    await expect(page.locator("#chat-drilldown-items")).toContainText("The renderer groups by turn.");

    // The run ending is reflected in the open transcript and on the row.
    await control(request, { action: "item", conversationId: child.conversation.id, item: { id: "part:child-3", type: "assistant_message", createdAt: 5, markdown: "Findings filed." } });
    await control(request, { action: "item", conversationId: id, item: { ...task, status: "completed", summary: "Reviewed 4 files." } });
    await expect(page.locator("#chat-drilldown-items")).toContainText("Findings filed.");
    await expect(strip).toHaveAttribute("data-task-state", "settled");
    await expect(strip.locator(".chat-drilldown-task-settled")).toHaveText("finished");
    await expect(strip).not.toContainText("Reviewed 4 files.");
    await strip.getByRole("button", { name: "View worker result" }).click();
    await expect(drilldown).toBeHidden();
    await expect(page.locator('[data-chat-item-id="task:ada2b"] .chat-task-summary')).toHaveText("Reviewed 4 files.");
  });

  test("a running shell task opens an output view whose pane follows the output as it is written", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Inspect a running command", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Run the suite in the background" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "background" });
    const task = runningTask("bgjpa", "bun test", { taskType: "local_bash", toolUseId: "toolu_2", outputFile: "/tmp/tasks/bgjpa.output" });
    await control(request, { action: "item", conversationId: id, item: task });

    const list = await openTaskList(page);
    const inspect = list.locator('[data-inspect-task="bgjpa"]');
    await expect(inspect).toHaveAttribute("data-inspect-view", "output");
    await inspect.click();

    // The task's own view: no transcript, the command named, the clock
    // running, and — until the agent has written anything — the honest note.
    await expect(page.locator("#chat-drilldown")).toBeVisible();
    await expect(page.locator("#chat-drilldown-timeline")).toBeHidden();
    const output = page.locator("#chat-drilldown-output");
    await expect(output).toBeVisible();
    await expect(page.locator("#chat-drilldown-title")).toHaveText("bun test");
    const strip = page.locator("#chat-drilldown-task");
    await expect(strip.locator(".chat-drilldown-task-description")).toHaveText("bun test");
    await expect(strip.locator("[data-task-elapsed]")).toHaveText(/^\d+:\d\d$/);
    await expect(page.locator("#chat-drilldown-output-note")).toHaveText("Output not yet available");

    // The output as it is written: the pane picks up what the file holds on
    // its own poll (2 s), so the expectation is what waits, not a sleep.
    const text = page.locator("#chat-drilldown-output-text");
    await control(request, { action: "taskOutput", agent: "claude", taskId: "bgjpa", text: "bun test v1.3.0\n" });
    await expect(text).toContainText("bun test v1.3.0", { timeout: 10_000 });
    await expect(page.locator("#chat-drilldown-output-note")).toBeHidden();
    await control(request, { action: "taskOutput", agent: "claude", taskId: "bgjpa", text: " 41 pass\n 0 fail\n", append: true });
    await expect(text).toContainText("41 pass", { timeout: 10_000 });
    await expect(text).toContainText("0 fail");
    await capture(page, testInfo, "phase5-running-shell-task-output");

    // The last write lands even when it arrives with the settle: the view
    // reads once more when the task stops running.
    await control(request, { action: "taskOutput", agent: "claude", taskId: "bgjpa", text: "[exited with code 0]\n", append: true });
    await control(request, { action: "item", conversationId: id, item: { ...task, status: "completed", summary: "41 pass, 0 fail" } });
    await expect(text).toContainText("[exited with code 0]", { timeout: 10_000 });
    await expect(strip).toHaveAttribute("data-task-state", "settled");
  });

  test("stopping a running task from the inspection view settles the row in place", async ({ page, request }) => {
    const id = await bootClaude(page, request, "Stop from the view", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Tail the log in the background" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "background" });
    await control(request, { action: "taskOutput", agent: "claude", taskId: "tailer", text: "waiting for the first line\n" });
    const task = runningTask("tailer", "tail -f build.log", { taskType: "local_bash", toolUseId: "toolu_3", outputFile: "/tmp/tasks/tailer.output" });
    await control(request, { action: "item", conversationId: id, item: task });
    const list = await openTaskList(page);
    await list.locator('[data-inspect-task="tailer"]').click();
    const strip = page.locator("#chat-drilldown-task");
    await expect(strip).toHaveAttribute("data-task-state", "running");
    await expect(page.locator("#chat-drilldown-output-text")).toContainText("waiting for the first line", { timeout: 10_000 });

    // Stop is offered by the view itself; the agent reports the stop as the
    // task settling, and the strip states the outcome in place.
    const stopped = page.waitForResponse(response => response.url().includes("/tasks/tailer/stop"));
    await strip.getByRole("button", { name: "Stop tail -f build.log" }).click();
    expect((await stopped).status()).toBe(200);
    await expect(strip).toHaveAttribute("data-task-state", "settled");
    await expect(strip).toHaveClass(/is-settled/);
    await expect(strip.locator(".chat-drilldown-task-settled")).toHaveText("stopped");
    await expect(strip).not.toContainText("Stopped by the user.");
    await expect(strip.locator("[data-stop-task]")).toHaveCount(0);

    // Behind the view the settled history stays until Dismiss, while its
    // canonical timeline result remains independently readable.
    await strip.getByRole("button", { name: "View worker result" }).click();
    await expect(page.locator("#chat-drilldown")).toBeHidden();
    await expect(list.locator('[data-background-task="tailer"]')).toHaveAttribute("data-state", "stopped");
    await expect(list.locator('[data-background-task="tailer"] [data-stop-task]')).toHaveCount(0);
    await expect(page.locator('[data-chat-item-id="task:tailer"]')).toContainText("Background task stopped");
    await expect(page.locator('[data-chat-item-id="task:tailer"] .chat-task-summary')).toHaveText("Stopped by the user.");
  });

  test("a running fork is named in the track and opens a complete transcript once its result names it", async ({ page, request }, testInfo) => {
    // Spec: "A running fork is not silent" and "A forked skill's transcript
    // is complete when it opens". The surface is driven with the items the
    // provider produces for a fork (design D10): a Skill row that runs while
    // its work streams into the parent timeline, then completes carrying the
    // child it forked into — which by then holds the whole run.
    const id = await bootClaude(page, request, "Forked skill", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Review the diff" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: skillTool("tool:toolu_skill", 10, "code-review", "running") });

    // Listed as work in progress; inspection can reveal its launcher before
    // the provider has supplied a separate child transcript.
    const track = await openTaskList(page);
    await expect(track).toBeVisible();
    await expect(track.locator("summary")).toContainText("1 working");
    await expect(track).toHaveAttribute("open", "");
    await expect(track.locator("li")).toHaveCount(1);
    await expect(track.locator(".chat-worker-name")).toHaveText("code-review");
    await expect(track.locator("[data-inspect-task]")).toHaveCount(0);

    // The fork's tool activity streams into the parent timeline under the
    // Skill row, and the track reads its latest step off exactly that.
    await control(request, { action: "item", conversationId: id, item: bash("tool:fork-bash", 11, "git diff HEAD", "completed", "diff --git a/README.md b/README.md") });
    await expect(track.locator(".chat-worker-meta")).toHaveAttribute("title", /Bash · git diff HEAD/);
    await page.locator(".chat-activity-group > summary").first().click();
    await expect(page.locator('[data-chat-item-id="tool:fork-bash"] .chat-activity-subject')).toHaveText("git diff HEAD");
    await expect(page.locator('[data-chat-item-id="tool:fork-bash"] .chat-activity-subject')).toBeVisible();
    await capture(page, testInfo, "phase5-running-fork-in-the-track");

    // The result names the run. The child it names holds what the fork
    // streamed while it was still nameless — the provider's buffer, replayed
    // — as well as what it said at the end.
    const child = await control(request, {
      action: "seed", agent: "claude", title: "code-review", child: true,
      items: [
        { id: "part:fork-1", type: "assistant_message", createdAt: 3, markdown: "Reading the diff before it had a name." },
        { id: "tool:fork-child-bash", type: "tool", createdAt: 4, name: "Bash", status: "completed", input: JSON.stringify({ command: "git diff HEAD" }), output: "diff --git a/README.md b/README.md" },
        { id: "part:fork-2", type: "assistant_message", createdAt: 5, markdown: "One high finding in README.md." },
      ],
    }) as { conversation: { id: string } };
    await control(request, { action: "item", conversationId: id, item: skillTool("tool:toolu_skill", 10, "code-review", "completed", child.conversation.id, "Based on my analysis …") });
    await control(request, { action: "status", conversationId: id, status: "completed" });

    // The same entry, in place, now openable.
    await expect(track.locator("li")).toHaveCount(1);
    const open = track.locator(".chat-worker-inspect");
    await expect(open).toHaveAttribute("data-worker-item", "tool:toolu_skill");
    const childRead = page.waitForResponse(response => response.url().includes(encodeURIComponent(child.conversation.id)) && response.request().method() === "GET");
    await open.click();
    expect((await childRead).ok()).toBe(true);
    const drilldown = page.locator("#chat-drilldown");
    const items = page.locator("#chat-drilldown-items");
    await expect(drilldown).toBeVisible();
    await expect(page.locator("#chat-drilldown-title")).toHaveText("Skill · code-review");
    await expect(items).toContainText("Reading the diff before it had a name.");
    await expect(items).toContainText("git diff HEAD");
    await expect(items).toContainText("One high finding in README.md.");
    // A drill-down, not a conversation switch: the picker never moves and
    // never lists the fork.
    await expect(page.locator("#chat-conversation-select")).toHaveValue(id);
    await expect(page.locator(`#chat-conversation-select option[value="${child.conversation.id}"]`)).toHaveCount(0);
    await capture(page, testInfo, "phase5-forked-skill-transcript");

    // And the same transcript from the row that launched it: one run, one
    // child, two ways in.
    await page.locator("#chat-drilldown-back").click();
    await expect(drilldown).toBeHidden();
    const row = page.locator('[data-chat-item-id="tool:toolu_skill"]');
    await expect(row.locator(".chat-activity-subject")).toHaveText("code-review");
    await row.locator(":scope > summary").click();
    await row.getByRole("button", { name: "Open transcript" }).click();
    await expect(drilldown).toBeVisible();
    await expect(items).toContainText("Reading the diff before it had a name.");
    await expect(items).toContainText("One high finding in README.md.");
  });

  test("a skill that names no child was no fork and leaves nothing in the track", async ({ page, request }) => {
    const id = await bootClaude(page, request, "Plain skill", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Load the run skill" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: skillTool("tool:toolu_skill", 10, "run", "running") });
    const track = await openTaskList(page);
    await expect(track.locator(".chat-worker-name")).toHaveText("run");

    // It settles without ever naming a child: an ordinary skill load, a
    // moment's work, no run to follow. The track drops it rather than
    // keeping a finished entry for a fork that never was, and the row itself
    // offers no transcript.
    await control(request, { action: "item", conversationId: id, item: skillTool("tool:toolu_skill", 10, "run", "completed", undefined, "Loaded.") });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await expect(track).toBeHidden();
    const row = page.locator('[data-chat-item-id="tool:toolu_skill"]');
    await row.locator(":scope > summary").click();
    await expect(row.getByRole("button", { name: "Open transcript" })).toHaveCount(0);
  });

  test("assistant text grows in place as it streams and the completed block matches it", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Streaming", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Two sentences about autumn" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    const streamed = "message:stream:msg_1:0";
    await control(request, { action: "item", conversationId: id, item: { id: streamed, type: "assistant_message", createdAt: 10, markdown: "" } });
    await control(request, { action: "delta", conversationId: id, itemId: streamed, delta: "Autumn brings a crisp chill to the air" });
    const node = page.locator(`[data-chat-item-id="${streamed}"]`);
    await expect(node).toContainText("Autumn brings a crisp chill to the air");
    await control(request, { action: "delta", conversationId: id, itemId: streamed, delta: " and turns the leaves gold." });
    await expect(node).toHaveText("Autumn brings a crisp chill to the air and turns the leaves gold.");
    await expect(page.locator("#chat-items .chat-assistant-message")).toHaveCount(1);
    await capture(page, testInfo, "phase3-streaming-text");
    await control(request, { action: "delta", conversationId: id, itemId: streamed, delta: "\n\nHarvest fills the markets." });
    await expect(node).toContainText("Harvest fills the markets.");
    // The completed block replaces the streamed item: same text, one bubble.
    await control(request, { action: "item", conversationId: id, item: { id: "message:a1", type: "assistant_message", createdAt: 10, markdown: "Autumn brings a crisp chill to the air and turns the leaves gold.\n\nHarvest fills the markets.", completedAt: 12 } });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    const final = page.locator('[data-chat-item-id="message:a1"]');
    await expect(final).toContainText("Harvest fills the markets.");
    await expect(final.locator(".chat-assistant-content")).toHaveText("Autumn brings a crisp chill to the air and turns the leaves gold.\n\nHarvest fills the markets.");
  });

  test("retries, compaction, and rate limits are named states, not silence", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Session signals", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Summarize everything" },
    ]);
    const status = page.locator("#chat-composer-status");
    await control(request, { action: "status", conversationId: id, status: "running" });
    await expect(status).toHaveAttribute("data-state", "working");
    await control(request, { action: "status", conversationId: id, status: "retrying", message: "attempt 2 of 10, HTTP 529" });
    await expect(status).toHaveAttribute("data-state", "retrying");
    await expect(status).toHaveAttribute("aria-label", "Retrying (attempt 2 of 10, HTTP 529)");
    // Still a live turn: the primary action is Cancel, not Send.
    await expect(page.locator("#chat-stop")).toBeEnabled();
    // The standing is the composer's, not the timeline's: one chip, opened
    // for the detail, and no row anywhere.
    await control(request, { action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 5, level: "error", message: "Rate limit reached for your 5-hour window.", code: "rate-limit-rejected", resetsAt: Date.now() + 3_600_000 } });
    const chip = page.locator("#chat-plan-usage");
    const chipSummary = page.locator("#chat-plan-usage-summary");
    await expect(chipSummary).toBeVisible();
    await expect(chipSummary).toHaveText(/^Rate limited · resets /);
    await expect(chip).toHaveAttribute("data-level", "rejected");
    await expect(page.locator('[data-chat-item-id="notice:rate-limit"]')).toHaveCount(0);
    await expect(page.locator("#chat-rate-limit-live")).toHaveText(/^Rate limit reached for your 5-hour window\. Resets /);
    // It opens — the thing the badge could never do.
    await chipSummary.click();
    await expect(page.locator("#chat-plan-readout-standing")).toBeVisible();
    await expect(page.locator("#chat-plan-readout-standing")).toHaveText(/^Rate limit reached for your 5-hour window\. Resets /);
    await chipSummary.click();
    await capture(page, testInfo, "phase3-status-retrying-compacting-ratelimit");
    await control(request, { action: "status", conversationId: id, status: "running" });
    await expect(status).toHaveAttribute("data-state", "working");
    await control(request, { action: "status", conversationId: id, status: "compacting" });
    await expect(status).toHaveAttribute("data-state", "compacting");
    await expect(status).toHaveAttribute("aria-label", "Compacting context");
    // Retired, not restated: the agent removes the standing it reported.
    await control(request, { action: "removeItem", conversationId: id, itemId: "notice:rate-limit" });
    await expect(chipSummary).toBeHidden();
    await expect(page.locator("#chat-rate-limit-live")).toHaveText("Rate limit cleared; requests are allowed again.");
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await expect(status).toHaveAttribute("data-state", "ready");
    // Reduced motion: the named states keep their marks without animating.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await control(request, { action: "status", conversationId: id, status: "compacting" });
    await expect(status).toHaveAttribute("data-state", "compacting");
    const animation = await status.evaluate(node => getComputedStyle(node, "::before").animationName);
    expect(animation).toBe("none");
    await page.emulateMedia({ reducedMotion: null });
    await control(request, { action: "status", conversationId: id, status: "completed" });
  });

  test("recalled memories show inline as recalled context and plan utilization sits beside the meter", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Memory and plan", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "What did we decide about merges?" },
      { id: "memory:1", type: "reasoning", createdAt: 2, text: "[personal] squash-merge-clean-message.md\nSquash merges use a curated message.", status: "completed", label: "Recalled from memory" },
      { id: "message:a1", type: "assistant_message", createdAt: 3, markdown: "Squash merges use a curated message.", completedAt: 3 },
      { id: "context:report:1", type: "context_report", createdAt: 4, total: 24_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: { fiveHour: { utilization: 37, resetsAt: Date.now() + 3_600_000 }, sevenDay: { utilization: 12 } } },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const row = page.locator('[data-chat-item-id="memory:1"]');
    await expect(row.locator("summary > span").first()).toHaveText("Recalled from memory");
    await row.locator("summary").click();
    await expect(row.locator("pre")).toContainText("Squash merges use a curated message.");
    await capture(page, testInfo, "phase3-memory-recall-row");
    const plan = page.locator("#chat-plan-usage");
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(plan).toBeVisible();
    await expect(summary).toHaveText("Session 37% · Week 12%");
    await expect(page.locator("#chat-context-usage-label")).toHaveText("12%");
    await capture(page, testInfo, "phase3-plan-utilization");
    // A compaction's post-count report says nothing about the plan: the
    // chip stands. An API-key session's report states an empty plan: hidden.
    await control(request, { action: "item", conversationId: id, item: { id: "context:report:2", type: "context_report", createdAt: 5, total: 25_000, max: 200_000 } });
    await expect(summary).toHaveText("Session 37% · Week 12%");
    await control(request, { action: "item", conversationId: id, item: { id: "context:report:3", type: "context_report", createdAt: 6, total: 25_000, max: 200_000, plan: {} } });
    await expect(plan).toBeHidden();
  });

  test("a rate-limit standing folds into the plan chip, with and without a plan to fold into", async ({ page, request }, testInfo) => {
    const resetsAt = Date.now() + 3_600_000;
    const standing = (code: "rate-limit-warning" | "rate-limit-rejected", message: string) =>
      ({ id: "notice:rate-limit", type: "notice" as const, createdAt: 5, level: code === "rate-limit-rejected" ? "error" as const : "warning" as const, message, code, resetsAt });
    const id = await bootClaude(page, request, "Rate limit", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
      { id: "context:report:1", type: "context_report", createdAt: 2, total: 24_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: { fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 25, resetsAt } } },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const chip = page.locator("#chat-plan-usage");
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await expect(chip).toHaveAttribute("data-level", "normal");

    // A warning keeps the figures and raises the level — here for a window
    // the summary does not even name.
    await control(request, { action: "item", conversationId: id, item: standing("rate-limit-warning", "Approaching your 7-day (overage included) rate limit (77% used).") });
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await expect(chip).toHaveAttribute("data-level", "warning");
    await expect(page.locator('[data-chat-item-id="notice:rate-limit"]')).toHaveCount(0);
    await expect(page.locator(".chat-notice")).toHaveCount(0);
    await summary.click();
    await expect(page.locator("#chat-plan-readout-standing")).toHaveText(/^Approaching your 7-day \(overage included\) rate limit \(77% used\)\. Resets /);
    // The windows are still there to read beneath it.
    await expect(page.locator("#chat-plan-readout-rows")).toBeVisible();
    await capture(page, testInfo, "rate-limit-warning-folded-into-plan-chip");
    await summary.click();

    // A rejection displaces the figures: blocked is the fact that matters.
    await control(request, { action: "item", conversationId: id, item: standing("rate-limit-rejected", "Rate limit reached for your 7-day window.") });
    await expect(summary).toHaveText(/^Rate limited · resets /);
    await expect(chip).toHaveAttribute("data-level", "rejected");
    await capture(page, testInfo, "rate-limit-rejected-folded-into-plan-chip");

    // Retired: the chip returns to the plan it was showing all along.
    await control(request, { action: "removeItem", conversationId: id, itemId: "notice:rate-limit" });
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await expect(chip).toHaveAttribute("data-level", "normal");
  });

  test("a standing without a report of its own shows beside the last-known plan; the readout refreshes when opened and reads on demand", async ({ page, request }, testInfo) => {
    const resetsAt = Date.now() + 3_600_000;
    // bootClaude's reset would wipe the seeded report, so the boot is inlined
    // with the workspace's last-known report seeded after the reset.
    await request.post("/__e2e/reset");
    await control(request, { action: "agents", count: 2 });
    await control(request, { action: "models", agent: "claude", models: claudeModels });
    await control(request, { action: "usageReport", agent: "claude", report: { plan: { subscription: "pro", fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 25, resetsAt } }, readAt: Date.now() - 12 * 60_000 } });
    // Opening the readout may only refresh through a live session: none is.
    await control(request, { action: "usageRead", agent: "claude", outcome: { outcome: "no-live-session" } });
    const seeded = await control(request, { action: "seed", agent: "claude", title: "Standing only", items: [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
      { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "warning", message: "Approaching your 5-hour rate limit (91% used).", code: "rate-limit-warning", resetsAt },
    ], configuration: { model: { providerId: "anthropic", modelId: "sonnet" } } }) as { conversation: { id: string } };
    const id = seeded.conversation.id;
    const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await openChatPanel(page);
    await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
    await page.locator("#chat-conversation-select").selectOption(id);
    await expect(page.locator("#chat-context")).toContainText("Claude Code");
    const chip = page.locator("#chat-plan-usage");
    const summary = page.locator("#chat-plan-usage-summary");
    // The standing and the last-known windows, together — not the standing alone (#389).
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await expect(chip).toHaveAttribute("data-level", "warning");
    await expect(chip).toHaveAttribute("data-stale", "true");
    await summary.click();
    await expect(page.locator("#chat-plan-readout-standing")).toHaveText(/^Approaching your 5-hour rate limit \(91% used\)\. Resets /);
    await expect(page.locator("#chat-plan-readout-head")).toBeVisible();
    await expect(page.locator("#chat-plan-readout-name")).toHaveText("Pro plan");
    await expect(page.locator("#chat-plan-readout-age")).toHaveText(/^as of \d{2}:\d{2} · 12 min ago$/);
    await expect(page.locator("#chat-plan-readout-rows .plan-row-label")).toHaveText(["Session", "Week"]);
    await capture(page, testInfo, "standing-beside-last-known-plan");
    // No session was live: the stale figures stand, nothing was started, nothing is called a failure.
    await expect.poll(async () => ((await control(request, { action: "stats" })) as { usageReads: string[] }).usageReads).toEqual(["live-only"]);
    await expect(page.locator("#chat-plan-readout-status")).toBeHidden();
    await expect(chip).toHaveAttribute("data-stale", "true");

    // "Read now" starts a session if it must; the read lands this
    // conversation's own report, so the readout and the context meter follow it.
    await control(request, { action: "usageRead", agent: "claude", outcome: { outcome: "ok", delayMs: 600, conversationId: id, contextTotal: 40_000, plan: { subscription: "pro", fiveHour: { utilization: 14, resetsAt }, sevenDay: { utilization: 25, resetsAt } } } });
    const read = page.locator("#chat-plan-read");
    await expect(read).toBeVisible();
    await read.click();
    await expect(read).toHaveText("Reading…");
    await expect(page.locator("#chat-plan-readout-status")).toHaveText("Reading…");
    await expect(summary).toHaveText("Session 14% · Week 25%");
    await expect(page.locator("#chat-plan-readout-age")).toHaveText(/· just now$/);
    await expect(chip).not.toHaveAttribute("data-stale", "true");
    await expect(page.locator("#chat-plan-readout-status")).toBeHidden();
    await expect(read).toHaveText("Read now");
    await expect(page.locator("#chat-context-usage-label")).toHaveText("20%");
    await capture(page, testInfo, "readout-after-read-now");
    await expect.poll(async () => ((await control(request, { action: "stats" })) as { usageReads: string[] }).usageReads).toEqual(["live-only", "start"]);
  });

  test("a stale readout opened while a session is live refreshes without a click", async ({ page, request }) => {
    const resetsAt = Date.now() + 3_600_000;
    await request.post("/__e2e/reset");
    await control(request, { action: "agents", count: 2 });
    await control(request, { action: "models", agent: "claude", models: claudeModels });
    await control(request, { action: "usageReport", agent: "claude", report: { plan: { subscription: "pro", fiveHour: { utilization: 14, resetsAt }, sevenDay: { utilization: 25, resetsAt } }, readAt: Date.now() - 20 * 60_000 } });
    // A session is live: a live-only read answers.
    await control(request, { action: "usageRead", agent: "claude", outcome: { outcome: "ok", plan: { subscription: "pro", fiveHour: { utilization: 16, resetsAt }, sevenDay: { utilization: 25, resetsAt } } } });
    const seeded = await control(request, { action: "seed", agent: "claude", title: "Reportless", items: [{ id: "message:u1", type: "user_message", createdAt: 1, text: "hello" }] }) as { conversation: { id: string } };
    const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await openChatPanel(page);
    await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
    await page.locator("#chat-conversation-select").selectOption(seeded.conversation.id);
    const chip = page.locator("#chat-plan-usage");
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(summary).toHaveText("Session 14% · Week 25%");
    await expect(chip).toHaveAttribute("data-stale", "true");
    await summary.click();
    await expect(summary).toHaveText("Session 16% · Week 25%");
    await expect(chip).not.toHaveAttribute("data-stale", "true");
    await expect(page.locator("#chat-plan-readout-age")).toHaveText(/· just now$/);
    await expect.poll(async () => ((await control(request, { action: "stats" })) as { usageReads: string[] }).usageReads).toEqual(["live-only"]);
  });

  test("switching conversations does not announce a clear the limited conversation never had", async ({ page, request }) => {
    // The selection change blanks the projection before the incoming
    // snapshot lands. Read as one conversation's history that blank looks
    // like the standing ending, and the reader is told a limit cleared that
    // is still in force.
    const resetsAt = Date.now() + 3_600_000;
    const limited = await bootClaude(page, request, "Limited", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const other = await control(request, { action: "seed", agent: "claude", title: "Unlimited", items: [{ id: "message:u2", type: "user_message", createdAt: 1, text: "Something else" }] }) as { conversation: { id: string } };
    const live = page.locator("#chat-rate-limit-live");
    const chooser = page.locator("#chat-conversation-select");

    await control(request, { action: "item", conversationId: limited, item: { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "error", message: "Rate limit reached for your 5-hour window.", code: "rate-limit-rejected", resetsAt } });
    await expect(live).toHaveText(/^Rate limit reached /);

    // Away: the other conversation has no standing, and none is claimed to
    // have ended — the limited one's standing never moved. The region stops
    // describing the conversation left behind rather than carrying its
    // warning into an unlimited one.
    await chooser.selectOption(other.conversation.id);
    await expect(page.locator("#chat-plan-usage-summary")).toBeHidden();
    await expect(live).toHaveText("");
    await expect(live).not.toHaveText(/cleared/);

    // Back: still limited, still the same standing, so nothing is re-said.
    await chooser.selectOption(limited);
    await expect(page.locator("#chat-plan-usage-summary")).toHaveText(/^Rate limited · resets /);
    await expect(live).not.toHaveText(/cleared/);

    // A real clear still speaks.
    await control(request, { action: "removeItem", conversationId: limited, itemId: "notice:rate-limit" });
    await expect(live).toHaveText("Rate limit cleared; requests are allowed again.");
  });

  test("a rising warning is not read aloud again on every request", async ({ page, request }) => {
    // The login restates a warning per request with its utilization ticking
    // up, and the message carries the figure. Keyed on the spoken words,
    // the warning would be re-read on every one — the timeline's chattiness
    // moved into the reader's ear.
    const resetsAt = Date.now() + 3_600_000;
    const id = await bootClaude(page, request, "Rising warning", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const warn = (used: number) => ({ action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "warning" as const, message: `Approaching your 5-hour rate limit (${used}% used).`, code: "rate-limit-warning", resetsAt } });
    const live = page.locator("#chat-rate-limit-live");
    const summary = page.locator("#chat-plan-usage-summary");

    await control(request, warn(87));
    await expect(live).toHaveText(/87% used/);
    await summary.click();

    // Same level, higher figure: the readout follows, the live region holds.
    for (const used of [88, 89, 90]) await control(request, warn(used));
    await expect(page.locator("#chat-plan-readout-standing")).toContainText("(90% used)");
    await expect(live).toHaveText(/87% used/);

    // A level change is a transition, and is spoken — with the figure.
    await control(request, { action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "error", message: "Rate limit reached for your 5-hour window.", code: "rate-limit-rejected", resetsAt } });
    await expect(live).toHaveText(/^Rate limit reached /);
  });

  test("a cleared warning is not announced as requests allowed again", async ({ page, request }) => {
    // A warning never blocked a request, so its retirement says only that
    // the warning cleared.
    const id = await bootClaude(page, request, "Eased warning", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const live = page.locator("#chat-rate-limit-live");
    await control(request, { action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "warning", message: "Approaching your 7-day rate limit (85% used).", code: "rate-limit-warning", resetsAt: Date.now() + 3_600_000 } });
    await expect(live).toHaveText(/85% used/);
    await control(request, { action: "removeItem", conversationId: id, itemId: "notice:rate-limit" });
    await expect(page.locator("#chat-plan-usage-summary")).toBeHidden();
    await expect(live).toHaveText("Rate-limit warning cleared.");
  });

  test("a rolling reset repaints the opened readout, not only the chip", async ({ page, request }) => {
    // One standing restated with a later reset: the chip is painted before
    // the readout's repaint guard, so a guard blind to the reset would
    // leave the open readout contradicting the chip that opened it.
    const id = await bootClaude(page, request, "Rolling reset", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const rejection = (resetsAt: number) => ({ action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "error" as const, message: "Rate limit reached for your 5-hour window.", code: "rate-limit-rejected", resetsAt } });
    const at = (hour: number) => new Date(2026, 8, 12, hour, 0, 0).getTime();
    await control(request, rejection(at(18)));
    const summary = page.locator("#chat-plan-usage-summary");
    await summary.click();
    const standing = page.locator("#chat-plan-readout-standing");
    // The day is named whenever the reset is not today, so the fixed date
    // may carry one: only the clock is asserted here.
    await expect(standing).toContainText(/Resets (?:[^·]+ )?18:00 · /);

    // Same message, same level, later reset.
    await control(request, rejection(at(19)));
    await expect(summary).toHaveText(/resets (?:.+ )?19:00$/);
    await expect(standing).toContainText(/Resets (?:[^·]+ )?19:00 · /);
  });

  test("a reset on a later day names its weekday and the time remaining", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Weekly reset", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    // Three local days out, at 23:00, computed in the page's own zone; the
    // weekday name is the locale's, the clock always 24-hour.
    const expected = await page.evaluate(() => {
      const today = new Date();
      const reset = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 3, 23, 0);
      return {
        resetsAt: reset.getTime(),
        clock: `${reset.toLocaleDateString([], { weekday: "short" })} 23:00`,
      };
    });
    await control(request, { action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 2, level: "warning", message: "Approaching your 7-day (overage included) rate limit (81% used).", code: "rate-limit-warning", resetsAt: expected.resetsAt } });
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(summary).toHaveText(`Near rate limit · resets ${expected.clock}`);
    await expect(page.locator("#chat-rate-limit-live")).toHaveText(new RegExp(`Resets ${expected.clock} · in [23]d \\d+h\\.$`));
    await summary.click();
    await expect(page.locator("#chat-plan-readout-standing")).toHaveText(new RegExp(`^Approaching your 7-day \\(overage included\\) rate limit \\(81% used\\)\\. Resets ${expected.clock} · in [23]d \\d+h\\.$`));
    await capture(page, testInfo, "rate-limit-reset-names-its-day");
  });

  test("a rate limit on a login with no plan still has a chip to live in", async ({ page, request }, testInfo) => {
    // An API-key login reports an empty plan and no cost: before this the
    // standing had nowhere to go, because there was no chip at all.
    const id = await bootClaude(page, request, "Rate limit, no plan", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
      { id: "context:report:1", type: "context_report", createdAt: 2, total: 24_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: {} },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(page.locator("#chat-plan-usage")).toBeHidden();
    await control(request, { action: "item", conversationId: id, item: { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "warning", message: "Approaching your 5-hour rate limit (91% used).", code: "rate-limit-warning", resetsAt: Date.now() + 1_800_000 } });
    await expect(summary).toBeVisible();
    await expect(summary).toHaveText(/^Near rate limit · resets /);
    // It opens, and the standing is the whole readout: no windows to draw.
    await summary.click();
    await expect(page.locator("#chat-plan-readout-standing")).toHaveText(/^Approaching your 5-hour rate limit \(91% used\)\. Resets /);
    await expect(page.locator("#chat-plan-readout-rows")).toBeHidden();
    await capture(page, testInfo, "rate-limit-without-a-plan");
  });

  test("a login without plan limits keeps the conversation's cost reachable: the chip states it and the readout is this conversation alone", async ({ page, request }, testInfo) => {
    // API-key, Bedrock, and Vertex logins: the provider reports an empty
    // plan beside real session totals.
    const id = await bootClaude(page, request, "API-key cost", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "What has this cost so far?" },
      { id: "message:a1", type: "assistant_message", createdAt: 2, markdown: "Open the chip under the composer.", completedAt: 2 },
      { id: "context:report:1", type: "context_report", createdAt: 3, total: 24_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: {}, session: sessionTotals },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const plan = page.locator("#chat-plan-usage");
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(plan).toBeVisible();
    await expect(summary).toHaveText("$1.23 this conversation");
    await expect(plan).toHaveAttribute("data-summary", "cost");
    await expect(plan).toHaveAttribute("data-level", "normal");
    await summary.click();
    const readout = page.locator("#chat-plan-readout");
    await expect(readout).toBeVisible();
    // No plan to name, meter, or keep in the sidebar: only this conversation.
    await expect(page.locator("#chat-plan-readout-head")).toBeHidden();
    await expect(page.locator("#chat-plan-readout-rows")).toBeHidden();
    await expect(page.locator("#chat-plan-pin")).toBeHidden();
    await expect(readout.locator(".plan-row")).toHaveCount(0);
    await expect(page.locator("#chat-plan-readout-session")).toBeVisible();
    await expect(page.locator("#chat-plan-session-cost")).toHaveText("$1.23 · 42s of API time · +12 −3 lines");
    const modelRows = page.locator("#chat-plan-session-models tr");
    await expect(modelRows).toHaveCount(2);
    await expect(modelRows.nth(0).locator("td")).toHaveText(["Opus 5 (1M context)", "55k", "200", "$1.10"]);
    await capture(page, testInfo, "after-cost-chip-readout-desktop");
    // The pane hears the empty plan and says so, rather than waiting.
    await page.locator("#panels-toggle").click();
    await page.locator('#panels-menu label:has-text("Usage") input').check();
    await expect(page.locator('[data-pane-id="usage"] .pane-empty')).toHaveText("This login reports no plan limits.");
    await page.locator("#panels-toggle").click();
    // A later report with windows restores the plan summary and its header.
    await control(request, { action: "item", conversationId: id, item: { id: "context:report:2", type: "context_report", createdAt: 4, total: 25_000, max: 200_000, plan: { subscription: "pro", fiveHour: { utilization: 9 }, sevenDay: { utilization: 25 } }, session: sessionTotals } });
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await expect(plan).toHaveAttribute("data-summary", "plan");
    await expect(page.locator("#chat-plan-readout-head")).toBeVisible();
    await expect(page.locator("#chat-plan-readout-name")).toHaveText("Pro plan");
    await expect(readout.locator(".plan-row-label")).toHaveText(["Session", "Week"]);
    await expect(page.locator('[data-pane-id="usage"] .plan-row')).toHaveCount(2);
  });

  test("plan usage reads in Claude Code's words, warns at 80%, and opens a readout of every window and the conversation's cost", async ({ page, request }, testInfo) => {
    // Keep the 35-minute reset on the same local day, even near midnight.
    // Fix Date only; Playwright leaves timers running normally.
    const now = await page.evaluate(() => {
      const date = new Date();
      date.setHours(12, 0, 0, 0);
      return date.getTime();
    });
    await page.clock.setFixedTime(now);
    const id = await bootClaude(page, request, "Plan readout", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "How much of my plan is left?" },
      { id: "message:a1", type: "assistant_message", createdAt: 2, markdown: "Open the plan summary under the composer.", completedAt: 2 },
      { id: "context:report:1", type: "context_report", createdAt: 3, total: 24_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: fullPlan(now, 47), session: sessionTotals },
    ], { model: { providerId: "anthropic", modelId: "sonnet" } });
    const plan = page.locator("#chat-plan-usage");
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await expect(plan).toHaveAttribute("data-level", "normal");
    await capture(page, testInfo, "after-plan-chip-desktop");

    await summary.click();
    const readout = page.locator("#chat-plan-readout");
    await expect(readout).toBeVisible();
    await expect(page.locator("#chat-plan-readout-name")).toHaveText("Max plan");
    const rows = readout.locator(".plan-row");
    await expect(rows.locator(".plan-row-label")).toHaveText(["Session", "Week", "Week · Opus", "Week · Sonnet", "Week · Fable", "Extra usage"]);
    await expect(rows.locator(".plan-row-figure")).toHaveText(["9%", "25%", "61%", "4%", "47%", "13%"]);
    await expect(rows.nth(0).locator(".plan-row-reset")).toHaveText(/^resets \d{2}:\d{2} · in 35m$/);
    await expect(rows.nth(1).locator(".plan-row-reset")).toHaveText(/^resets \w{3} \d{2}:\d{2} · in 4d 11h$/);
    await expect(rows.nth(5).locator(".plan-row-reset")).toHaveText("$12.50 of $100.00");
    // This conversation: the total, then each model with its own cost, the
    // catalog's name where the wire id resolves to one.
    const session = page.locator("#chat-plan-readout-session");
    await expect(session).toBeVisible();
    await expect(page.locator("#chat-plan-session-cost")).toHaveText("$1.23 · 42s of API time · +12 −3 lines");
    const modelRows = page.locator("#chat-plan-session-models tr");
    await expect(modelRows).toHaveCount(2);
    await expect(modelRows.nth(0).locator("td")).toHaveText(["Opus 5 (1M context)", "55k", "200", "$1.10"]);
    await expect(modelRows.nth(1).locator("td")).toHaveText(["Haiku 4.5", "300", "40", "$0.13"]);
    await capture(page, testInfo, "after-plan-readout-desktop");

    // A later report with a bucket at 83% turns the summary to a warning
    // and repaints the open readout in place.
    await control(request, { action: "item", conversationId: id, item: { id: "context:report:2", type: "context_report", createdAt: 4, total: 26_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: fullPlan(now, 83), session: sessionTotals } });
    await expect(plan).toHaveAttribute("data-level", "warning");
    await expect(rows.nth(4).locator(".plan-row-figure")).toHaveText("83%");
    await expect(rows.nth(4)).toHaveAttribute("data-level", "warning");
    await capture(page, testInfo, "after-plan-readout-warning-desktop");

    // The pin reveals the Usage pane beside the chat and then retires,
    // leaving the other panes' arrangement alone.
    const pin = page.locator("#chat-plan-pin");
    await expect(pin).toBeVisible();
    const usagePane = page.locator('[data-pane-id="usage"]');
    await expect(usagePane).toBeHidden();
    // The pin follows the sidebar while the readout stays open: collapsing
    // the sidebar retires it, expanding brings it back.
    await page.locator("#sidebar-collapse").click();
    await expect(pin).toBeHidden();
    await page.locator("#sidebar-expand").click();
    await expect(pin).toBeVisible();
    await pin.click();
    await expect(usagePane).toBeVisible();
    await expect(usagePane.locator(".usage-pane-head")).toHaveText(/^Max plan · as of /);
    await expect(usagePane.locator(".plan-row-label")).toHaveText(["Session", "Week", "Week · Opus", "Week · Sonnet", "Week · Fable", "Extra usage"]);
    await expect(pin).toBeHidden();
    await expect(page.locator('[data-pane-id="git-log"]')).toBeHidden();
    await capture(page, testInfo, "after-usage-pane-desktop");
    // Hiding the pane from its own chrome brings the pin back; pinning
    // again reveals the pane once more.
    await usagePane.getByRole("button", { name: "Hide Usage" }).click();
    await expect(usagePane).toBeHidden();
    await expect(pin).toBeVisible();
    await pin.click();
    await expect(usagePane).toBeVisible();
    await expect(pin).toBeHidden();

    // A minimal report degrades to its two rows, unnamed and without totals.
    await control(request, { action: "item", conversationId: id, item: { id: "context:report:3", type: "context_report", createdAt: 5, total: 26_000, max: 200_000, plan: { fiveHour: { utilization: 9 }, sevenDay: { utilization: 25 } } } });
    await expect(plan).toHaveAttribute("data-level", "normal");
    await expect(rows.locator(".plan-row-label")).toHaveText(["Session", "Week"]);
    await expect(page.locator("#chat-plan-readout-name")).toHaveText("Plan usage");
    await expect(session).toBeHidden();
    await expect(usagePane.locator(".plan-row")).toHaveCount(2);
  });

  test("an elicitation card asks for the server's fields and a running tool states its elapsed time", async ({ page, request }) => {
    const id = await bootClaude(page, request, "Elicitation", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Connect to GitHub" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "running" });
    const elicitation: ConversationItem = {
      id: "question:el-1", type: "question", createdAt: 10, requestId: "el-1", status: "pending", source: "elicitation",
      intro: "github asks: Sign in to continue", link: "https://example.com/auth",
      schema: { type: "object", properties: { username: { type: "string" }, verbose: { type: "boolean" } } },
      questions: [
        { prompt: "Your login", header: "GitHub username", options: [], multiple: false, allowFreeForm: true },
        { prompt: "Log everything?", header: "verbose", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiple: false, allowFreeForm: false },
      ],
    };
    await control(request, { action: "item", conversationId: id, item: elicitation });
    const card = page.locator('[data-chat-item-id="question:el-1"]');
    await expect(card).toHaveAttribute("data-question-source", "elicitation");
    await expect(card.locator(".chat-request-link a")).toHaveAttribute("href", "https://example.com/auth");
    await card.getByRole("radio", { name: "Type your own answer" }).check();
    await card.locator("[data-question-custom-input]").fill("octocat");
    await card.getByRole("button", { name: "Next" }).click();
    await card.getByRole("radio", { name: "No" }).check();
    await card.getByRole("button", { name: "Answer", exact: true }).click();
    await expect(card).toContainText("Answered");

    const tool: ConversationItem = { id: "tool:slow", type: "tool", createdAt: 20, name: "Bash", status: "running", input: JSON.stringify({ command: "sleep 30" }) };
    await control(request, { action: "item", conversationId: id, item: tool });
    const rowStatus = page.locator('[data-chat-item-id="tool:slow"] .chat-activity-status');
    await expect(rowStatus).toHaveText("running");
    await control(request, { action: "item", conversationId: id, item: { ...tool, elapsedMs: 12_400 } });
    await expect(rowStatus).toHaveText("running · 12s");
    await control(request, { action: "item", conversationId: id, item: { ...tool, elapsedMs: 31_000 } });
    await expect(rowStatus).toHaveText("running · 31s");
    await control(request, { action: "item", conversationId: id, item: { ...tool, status: "completed", output: "done" } });
    await expect(rowStatus).toHaveText("completed");
    await control(request, { action: "status", conversationId: id, status: "completed" });
  });

  test("the chooser follows the title Claude Code assigns after the first turn", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Investigate the flaky build on CI and report what you find about it", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Investigate the flaky build on CI and report what you find about it" },
      { id: "message:a1", type: "assistant_message", createdAt: 2, markdown: "Looking.", completedAt: 2 },
    ]);
    const option = page.locator("#chat-conversation-select option:checked");
    await expect(option).toContainText("Investigate the flaky build");
    // The provider announces the generated title as a session update; the
    // chooser and the header follow it.
    await control(request, { action: "externalRename", conversationId: id, title: "Flaky CI build investigation" });
    await expect(option).toContainText("Flaky CI build investigation");
    await expect(page.locator("#chat-title")).toHaveText("Flaky CI build investigation");
    await capture(page, testInfo, "phase3-generated-title-in-chooser");
  });
});

for (const touch of [false, true]) {
  test.describe(`Claude live window discovery on ${touch ? "touch" : "desktop"}`, () => {
    test.use(touch ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1400, height: 1000 } });
    test("a running turn recovers its window past an estimate and after reconnect", async ({ page, request }, testInfo) => {
      const model = { providerId: "anthropic", modelId: "claude-opus-4-6" };
      const id = await bootClaude(page, request, "Live window discovery", [carrier("usage:held", 2, model.modelId, 2, 212_895)], { model }, touch);
      await control(request, { action: "status", conversationId: id, status: "running" });
      const label = page.locator("#chat-context-usage-label");
      await expect(label).toHaveText("213k");
      await expect(page.locator("#chat-context-usage")).toHaveAttribute("data-fill", "unknown");
      if (touch) {
        await expect(page.locator("#chat-inline-context")).toContainText("limit unknown");
        await expect(page.locator("#chat-context-usage")).toBeHidden();
      } else {
        await page.locator("#chat-context-usage > summary").click();
        await expect(page.locator("#chat-context-usage-breakdown")).toContainText("Limit unavailable");
      }
      await capture(page, testInfo, "context-limit-unavailable");
      await control(request, { action: "item", conversationId: id, item: {
        id: "window:live", type: "context_window", createdAt: 3, model, limit: 1_000_000,
        window: { source: "session", freshness: "current", observedAt: 3 },
      } });
      await expect(label).toHaveText("21%");
      await expect(page.locator("#chat-context-usage")).toHaveAttribute("title", "212,897 of 1,000,000 tokens in the context window");
      await expect(page.locator('[data-chat-item-id="window:live"]')).toHaveCount(0);
      await capture(page, testInfo, "context-limit-confirmed-during-turn");
      await page.reload();
      if (touch) await page.locator("#touch-tab-chat").click();
      else await openChatPanel(page);
      await expect(label).toHaveText("21%");
      await expect(page.locator("#chat-context-usage")).toHaveAttribute("data-window-source", "session");
    });
  });
}

test.describe("Claude Code plan readout at phone width", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the readout spans the composer and offers no pin where the sidebar is a tab", async ({ page, request }, testInfo) => {
    const now = Date.now();
    await request.post("/__e2e/reset");
    await control(request, { action: "agents", count: 2 });
    await control(request, { action: "models", agent: "claude", models: claudeModels });
    const seeded = await control(request, {
      action: "seed", agent: "claude", title: "Plan readout",
      items: [
        { id: "message:u1", type: "user_message", createdAt: 1, text: "How much of my plan is left?" },
        { id: "message:a1", type: "assistant_message", createdAt: 2, markdown: "Open the plan summary under the composer.", completedAt: 2 },
        { id: "context:report:1", type: "context_report", createdAt: 3, total: 24_000, max: 200_000, model: { providerId: "anthropic", modelId: "sonnet" }, plan: fullPlan(now, 47), session: sessionTotals },
      ],
      configuration: { model: { providerId: "anthropic", modelId: "sonnet" } },
    }) as { conversation: { id: string } };
    const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
    await page.locator("#chat-conversation-select").selectOption(seeded.conversation.id);
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(summary).toHaveText("Session 9% · Week 25%");
    await summary.click();
    const readout = page.locator("#chat-plan-readout");
    await expect(readout).toBeVisible();
    await expect(readout.locator(".plan-row-label")).toHaveText(["Session", "Week", "Week · Opus", "Week · Sonnet", "Week · Fable", "Extra usage"]);
    await expect(page.locator("#chat-plan-pin")).toBeHidden();
    // The readout floats: the composer's textarea did not move to make room.
    const composerTop = await page.locator("#chat-composer").evaluate(element => element.getBoundingClientRect().top);
    const readoutBottom = await readout.evaluate(element => element.getBoundingClientRect().bottom);
    expect(readoutBottom).toBeLessThanOrEqual(composerTop + 8);
    await capture(page, testInfo, "after-plan-readout-phone");

    // A live switch to the desktop layout puts the sidebar beside the chat
    // and the still-open readout gains its pin; switching back retires it.
    await page.locator("#touch-tab-files").click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await openChatPanel(page);
    await expect(readout).toBeVisible();
    await expect(page.locator("#chat-plan-pin")).toBeVisible();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("#chat-plan-pin")).toBeHidden();
  });
});

// claude-scheduled-wakeups: a wakeup the agent scheduled holds the session in
// a named state, fires as a wakeup turn (never a user bubble), and the user
// can release the session to end every wakeup in it.
test.describe("Claude Code scheduled wakeups (fixture-driven)", () => {
  test.use({ viewport: { width: 1400, height: 1000 } });

  // 24-hour and zero-padded in every locale.
  const clock = (time: number) => `${String(new Date(time).getHours()).padStart(2, "0")}:${String(new Date(time).getMinutes()).padStart(2, "0")}`;

  test("schedule → scheduled state → fire → wakeup turn → release", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Scheduled wakeups", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Check the build in a minute and tell me whether it is green" },
    ]);
    // The turn that schedules: the tool call, the agent's reply, the pending
    // wakeup the session reports, and the scheduled state after the result.
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: { id: "tool:wake", type: "tool", createdAt: 10, name: "ScheduleWakeup", status: "completed", input: JSON.stringify({ delaySeconds: 60, reason: "check the build", prompt: "Check whether the build is green and report" }), output: "Next wakeup scheduled." } });
    await control(request, { action: "item", conversationId: id, item: { id: "message:a1", type: "assistant_message", createdAt: 11, markdown: "I'll look again in a minute.", completedAt: 11 } });
    const fireAt = Date.now() + 60_000;
    const oneShot: ConversationItem = { id: "wakeup:w1", type: "scheduled_wakeup", createdAt: 12, wakeupId: "w1", prompt: "Check whether the build is green and report", recurring: false, schedule: "3 20 * * *", nextFireAt: fireAt, status: "pending" };
    await control(request, { action: "item", conversationId: id, item: oneShot });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await control(request, { action: "status", conversationId: id, status: "scheduled" });

    const status = page.locator("#chat-composer-status");
    await expect(status).toHaveAttribute("data-state", "scheduled");
    await expect(status).toHaveAttribute("aria-label", `1 wakeup scheduled · next about ${clock(fireAt)}`);
    const panel = page.locator("#chat-scheduled-wakeups");
    await expect(panel).toBeVisible();
    await panel.locator("summary").click();
    await expect(panel.locator("li .chat-wakeup-prompt")).toHaveText("Check whether the build is green and report");
    await expect(panel.locator("li .chat-wakeup-when")).toHaveText(`about ${clock(fireAt)}`);
    await expect(panel.locator("#chat-wakeups-release-note")).toHaveText("Releasing cancels every wakeup and ends the agent's session.");
    await expect(page.locator('[data-chat-item-id="wakeup:w1"]')).toContainText(`Wakeup scheduled · about ${clock(fireAt)}`);
    // Prompting stays possible: Send, not Cancel.
    await page.locator("#chat-input").fill("anything new?");
    await expect(page.locator("#chat-send")).toBeEnabled();
    await expect(page.locator("#chat-stop")).toBeDisabled();
    await page.locator("#chat-input").fill("");
    await capture(page, testInfo, "scheduled-composer");

    // The wakeup fires: the CLI starts a turn by itself. It opens with a
    // wakeup header attributed to the wakeup, and the one-shot's row links it.
    await control(request, { action: "status", conversationId: id, status: "running" });
    await control(request, { action: "item", conversationId: id, item: { id: "message:wakeup:p1", type: "user_message", createdAt: 20, text: "Check whether the build is green and report", origin: "wakeup", wakeupId: "w1" } });
    await control(request, { action: "item", conversationId: id, item: { id: "message:a2", type: "assistant_message", createdAt: 21, markdown: "The build is green.", completedAt: 21 } });
    const { nextFireAt: _fire, ...firedRow } = oneShot as Extract<ConversationItem, { type: "scheduled_wakeup" }>;
    await control(request, { action: "item", conversationId: id, item: { ...firedRow, status: "fired", firedTurnId: "message:wakeup:p1" } });
    await control(request, { action: "status", conversationId: id, status: "completed" });
    const header = page.locator('[data-chat-item-id="message:wakeup:p1"]');
    await expect(header).toHaveClass(/chat-wakeup-turn/);
    await expect(header.locator(".chat-wakeup-turn-label")).toHaveText("Wakeup");
    await expect(page.locator(".chat-user-message")).toHaveCount(1);
    const row = page.locator('[data-chat-item-id="wakeup:w1"]');
    await expect(row.locator(".chat-wakeup-label")).toHaveText("Wakeup fired");
    await expect(panel).toBeHidden();
    await expect(status).toHaveAttribute("data-state", "ready");
    await row.getByRole("button", { name: "Go to its turn" }).click();
    await expect(header).toBeFocused();
    await capture(page, testInfo, "wakeup-fired-turn");

    // Two recurring crons the agent created: one cancelled on its own — the
    // session stays scheduled for the other — then the rest released.
    const recurring: ConversationItem = { id: "wakeup:c1", type: "scheduled_wakeup", createdAt: 30, wakeupId: "c1", prompt: "Poll the deploy queue", recurring: true, schedule: "*/5 * * * *", nextFireAt: Date.now() + 5 * 60_000, status: "pending" };
    const digest: ConversationItem = { id: "wakeup:c2", type: "scheduled_wakeup", createdAt: 31, wakeupId: "c2", prompt: "Summarise new issues", recurring: true, schedule: "0 * * * *", nextFireAt: Date.now() + 30 * 60_000, status: "pending" };
    await control(request, { action: "item", conversationId: id, item: recurring });
    await control(request, { action: "item", conversationId: id, item: digest });
    await control(request, { action: "status", conversationId: id, status: "scheduled" });
    await expect(status).toHaveAttribute("data-state", "scheduled");
    await expect(panel.locator("li")).toHaveCount(2);
    const cancelRequest = page.waitForResponse(response => response.url().includes("/wakeups/c2/cancel"));
    await panel.getByRole("button", { name: "Cancel wakeup: Summarise new issues" }).click();
    expect((await cancelRequest).status()).toBe(200);
    await expect(panel.locator("li")).toHaveCount(1);
    await expect(page.locator('[data-chat-item-id="wakeup:c2"] .chat-wakeup-label')).toHaveText("Recurring wakeup cancelled");
    await expect(status).toHaveAttribute("data-state", "scheduled");
    await expect(panel.locator("li .chat-wakeup-recurring")).toHaveText("Repeats");
    await capture(page, testInfo, "scheduled-recurring-before-release");
    const releaseRequest = page.waitForResponse(response => response.url().includes(`/release`));
    await panel.getByRole("button", { name: "Release session" }).click();
    expect((await releaseRequest).status()).toBe(200);
    await expect(panel).toBeHidden();
    await expect(page.locator('[data-chat-item-id="wakeup:c1"] .chat-wakeup-label')).toHaveText("Recurring wakeup cancelled");
    await expect(status).toHaveAttribute("data-state", "ready");
    await capture(page, testInfo, "wakeup-released");
  });

  test("a reopened conversation lists its paused cron, idle, with a Cancel that ends it for good", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Paused cron", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Check the deploy every five minutes" },
      { id: "message:a1", type: "assistant_message", createdAt: 2, markdown: "Polling every five minutes.", completedAt: 2 },
      { id: "wakeup:c1", type: "scheduled_wakeup", createdAt: 3, wakeupId: "c1", prompt: "Poll the deploy queue and report anything stuck", recurring: true, schedule: "*/5 * * * *", status: "paused", message: "Paused: the agent's session ended. Claude Code restores this schedule when the conversation runs again." },
    ]);
    const panel = page.locator("#chat-scheduled-wakeups");
    await expect(panel).toBeVisible();
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "ready");
    await expect(panel.locator("#chat-scheduled-wakeups-label")).toHaveText("1 schedule paused · fires again when this conversation runs");
    await panel.locator("summary").click();
    await expect(panel.locator("li .chat-wakeup-when")).toHaveText("Paused");
    await expect(panel.locator(".chat-wakeups-release")).toBeHidden();
    const row = page.locator('[data-chat-item-id="wakeup:c1"]');
    await expect(row.locator(".chat-wakeup-label")).toHaveText("Recurring wakeup paused");
    await expect(row.locator(".chat-wakeup-message")).toContainText("restores this schedule");
    await capture(page, testInfo, "paused-cron-reopened");
    const cancel = panel.getByRole("button", { name: /Cancel wakeup/ });
    await cancel.scrollIntoViewIfNeeded();
    await expectWorkControlVisible(cancel);
    const cancelRequest = page.waitForResponse(response => response.url().includes("/wakeups/c1/cancel"));
    await panel.getByRole("button", { name: /Cancel wakeup/ }).click();
    expect((await cancelRequest).status()).toBe(200);
    await expect(panel).toBeHidden();
    await expect(row.locator(".chat-wakeup-label")).toHaveText("Recurring wakeup cancelled");
    await capture(page, testInfo, "paused-cron-cancelled");
  });

  test("a schedule that did not survive its session reads as lost, with the reason", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Lost wakeup", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Remind me in ten minutes" },
      { id: "wakeup:w1", type: "scheduled_wakeup", createdAt: 2, wakeupId: "w1", prompt: "Remind the user", recurring: false, schedule: "10 20 * * *", nextFireAt: Date.now() + 600_000, status: "pending" },
    ]);
    await control(request, { action: "status", conversationId: id, status: "scheduled" });
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "scheduled");
    await control(request, { action: "item", conversationId: id, item: { id: "wakeup:w1", type: "scheduled_wakeup", createdAt: 2, wakeupId: "w1", prompt: "Remind the user", recurring: false, schedule: "10 20 * * *", status: "lost", message: "The agent's schedule did not survive its session: Claude Code keeps scheduled wakeups only while its process runs." } });
    await control(request, { action: "status", conversationId: id, status: "idle" });
    const row = page.locator('[data-chat-item-id="wakeup:w1"]');
    await expect(row.locator(".chat-wakeup-label")).toHaveText("Wakeup lost");
    await expect(row.locator(".chat-wakeup-message")).toContainText("did not survive its session");
    await expect(page.locator("#chat-scheduled-wakeups")).toBeHidden();
    await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "ready");
    await capture(page, testInfo, "wakeup-lost");
  });
});

test.describe("Claude Code scheduled wakeups at phone width", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the scheduled state and its release fit the touch composer", async ({ page, request }, testInfo) => {
    await request.post("/__e2e/reset");
    await control(request, { action: "agents", count: 2 });
    await control(request, { action: "models", agent: "claude", models: claudeModels });
    const seeded = await control(request, {
      action: "seed", agent: "claude", title: "Scheduled on a phone",
      items: [
        { id: "message:u1", type: "user_message", createdAt: 1, text: "Check the deploy every five minutes" },
        { id: "message:a1", type: "assistant_message", createdAt: 2, markdown: "Polling every five minutes.", completedAt: 2 },
        { id: "wakeup:c1", type: "scheduled_wakeup", createdAt: 3, wakeupId: "c1", prompt: "Poll the deploy queue and report anything stuck", recurring: true, schedule: "*/5 * * * *", nextFireAt: Date.now() + 5 * 60_000, status: "pending" },
      ],
    }) as { conversation: { id: string } };
    const id = seeded.conversation.id;
    const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
    await page.locator("#chat-conversation-select").selectOption(id);
    await control(request, { action: "status", conversationId: id, status: "scheduled" });
    const panel = page.locator("#chat-scheduled-wakeups");
    await expect(panel).toBeVisible();
    await panel.locator("summary").click();
    await expect(panel.getByRole("button", { name: "Release session" })).toBeVisible();
    await capture(page, testInfo, "scheduled-composer-phone");
  });
});

test.describe("Claude Code running-task inspection at phone width", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("both inspection views fill the phone surface", async ({ page, request }, testInfo) => {
    const id = await bootClaude(page, request, "Inspect on the phone", [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Explore the tree and run the suite in the background" },
    ], {}, true);
    const child = await control(request, {
      action: "seed", agent: "claude", title: "Read the tree", child: true,
      items: [{ id: "part:child-1", type: "assistant_message", createdAt: 3, markdown: "Reading src/chat/." }],
    }) as { conversation: { id: string } };
    await control(request, { action: "status", conversationId: id, status: "background" });
    await control(request, { action: "item", conversationId: id, item: agentTool("tool:toolu_1", "Read the tree", "explore") });
    await control(request, { action: "item", conversationId: id, item: runningTask("ada2b", "Read the tree", {
      taskType: "local_agent", toolUseId: "toolu_1", childConversationId: child.conversation.id,
      subagentType: "explore", progress: "Reading the tests", usage: { totalTokens: 13_122, toolUses: 1, durationMs: 4_000 },
    }) });
    await control(request, { action: "taskOutput", agent: "claude", taskId: "bgjpa", text: "bun test v1.3.0\n 41 pass\n" });
    await control(request, { action: "item", conversationId: id, item: runningTask("bgjpa", "bun test", {
      taskType: "local_bash", toolUseId: "toolu_2", outputFile: "/tmp/tasks/bgjpa.output",
    }) });

    const list = await openTaskList(page);
    const strip = page.locator("#chat-drilldown-task");
    await list.locator('[data-inspect-task="ada2b"]').click();
    await expect(strip).toHaveAttribute("data-task-id", "ada2b");
    await expect(strip.locator(".chat-drilldown-task-type")).toHaveText("explore");
    await expect(page.locator("#chat-drilldown-items")).toContainText("Reading src/chat/.");
    await capture(page, testInfo, "phase5-running-agent-task-strip-phone");

    await page.locator("#chat-drilldown-back").click();
    await (await openTaskList(page)).locator('[data-inspect-task="bgjpa"]').click();
    await expect(page.locator("#chat-drilldown-timeline")).toBeHidden();
    await expect(page.locator("#chat-drilldown-output-text")).toContainText("41 pass", { timeout: 10_000 });
    await capture(page, testInfo, "phase5-running-shell-task-output-phone");
  });
});
