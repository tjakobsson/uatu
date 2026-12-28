// Ten permissions in one turn left a user unable to tell which still needed
// them. These assert the two things that answer "did I miss one?" — a count
// that does not scroll away, and a way to reach the one you can act on.
import type { APIRequestContext, Page } from "@playwright/test";

import type { ConversationItem } from "../../src/chat/types";
import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import type { FakeE2EChatService } from "./chat-service";
import { expect, test as base } from "./fixtures";
import { withEngineBrowsers } from "./page-diagnostics";

const test = withEngineBrowsers(base);

// Where the confirm-always-allow-scope change keeps its evidence.

test("outstanding requests are counted, reachable, and clear at zero", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Batch", items: [] } })
    .then(r => r.json()) as { conversation: { id: string } };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await openChatPanel(page);
  const id = seeded.conversation.id;
  const jump = page.locator("#chat-requests-jump");
  const timeline = page.locator("#chat-timeline");
  const target = page.locator('[data-chat-item-id="permission:p0"]');
  // How much of the answerable card the timeline is actually showing. The
  // pill's rule is about that band, not about the window, so a card clipped
  // by the scroller is measured here rather than with toBeInViewport.
  const shownHeight = () => timeline.evaluate(element => {
    const card = element.querySelector('[data-chat-item-id="permission:p0"]')?.getBoundingClientRect();
    if (!card) return -1;
    const band = element.getBoundingClientRect();
    return Math.max(0, Math.min(card.bottom, band.bottom) - Math.max(card.top, band.top));
  });
  await expect(jump).toBeHidden();

  // Transcript above the requests, so the first one can be scrolled out of
  // the band. Without it the conversation never scrolls and the two halves of
  // the rule below cannot be told apart.
  for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const filler: ConversationItem = {
      id: `part:filler-${i}`, type: "assistant_message", createdAt: i,
      markdown: `Filler ${i}\n\n${"The renderer walked the tree and reported what it found. ".repeat(12)}`,
    };
    await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: filler } });
  }

  for (const i of [0, 1, 2]) {
    const item: ConversationItem = {
      id: `permission:p${i}`, type: "permission", createdAt: 10 + i, requestId: `p${i}`,
      action: "bash", resources: [`cmd-${i}`], status: "pending",
    };
    await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item } });
  }

  // The answerable request is on screen, so the pill has nothing to offer and
  // yields — but it is still counting, which is the half of the report that
  // answers "did I miss one?".
  await expect(jump).toHaveText("3 requests need your answer");
  await expect.poll(shownHeight).toBeGreaterThan(0);
  await expect(jump).toBeHidden();
  await expect(jump).toHaveText("3 requests need your answer");

  // Scrolled off the card, the count is unchanged and the pill comes back as
  // the way to reach it.
  await expect.poll(() => timeline.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(200);
  await timeline.evaluate(element => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(shownHeight).toBe(0);
  await expect(jump).toBeVisible();
  await expect(jump).toHaveText("3 requests need your answer");

  await jump.click();
  await expect(target).toBeInViewport();
  await expect.poll(shownHeight).toBeGreaterThan(0);

  for (const i of [0, 1, 2]) {
    await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: {
      id: `permission:p${i}`, type: "permission", createdAt: 10 + i, requestId: `p${i}`,
      action: "bash", resources: [`cmd-${i}`], status: "resolved", outcome: "approved-once",
    } } });
  }
  // Zero is reported by the pill going away with nothing left to say — not by
  // the same hiding the yield rule performs while a count still stands.
  await expect(jump).toBeHidden();
  await expect(jump).toHaveText("");

  // Recovered requests can share a timestamp and arrive in provider order.
  // Queue metadata wins over lexical ids and the transcript's timestamp sort.
  for (const [requestId, queueOrder] of [["z", 2], ["a", 1]] as const) {
    await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: {
      id: `permission:${requestId}`, type: "permission", createdAt: 20, requestId, queueOrder,
      action: "bash", resources: [`cmd-${requestId}`], status: "pending",
    } } });
  }
  await expect(jump).toHaveAttribute("data-request-target", "permission:a");
  await expect(page.locator('[data-chat-item-id="permission:a"]')).toHaveAttribute("data-request-state", "needs-answer");
  await expect(page.locator('[data-chat-item-id="permission:z"]')).toHaveAttribute("data-request-state", "queued");
});

async function visitVariantWorkspace(page: Page, token: string, onNavigated?: () => void): Promise<void> {
  // Navigation does not await the URL token's fire-and-forget promotion.
  // page.request needs the shared cookie, not just the loaded document.
  const promoted = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/auth" && response.request().method() === "POST");
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  onNavigated?.();
  const response = await promoted;
  expect(response.status()).toBe(200);
  expect(await response.finished()).toBeNull();
}

async function postBareVariant(page: Page, conversationId: string) {
  return page.request.post(`/api/chat/conversations/${conversationId}/prompts`, {
    // The browser sends these itself; the request context must state them.
    headers: { origin: new URL(page.url()).origin },
    data: { requestId: "r-variant-alone", text: "think hard", variant: "high" },
  });
}

test("a variant without a model is refused at the boundary", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Variant pairing", items: [] } })
    .then(r => r.json()) as { conversation: { id: string } };
  // The browser context carries the workspace session; page.request shares it.
  await visitVariantWorkspace(page, token.token);
  // A variant names an effort OF a model; accepting a bare one would tie its
  // validity to server-side memory of the conversation's current model, which
  // an adapter restart empties while the session keeps its model.
  const response = await postBareVariant(page, seeded.conversation.id);
  expect(response.status()).toBe(400);
  expect(await response.json()).toMatchObject({ error: "variant requires a model selection" });
});

test("a variant boundary check waits for delayed workspace cookie promotion", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Delayed variant pairing", items: [] } })
    .then(r => r.json()) as { conversation: { id: string } };
  let releasePromotion!: () => void;
  const released = new Promise<void>(resolve => { releasePromotion = resolve; });
  let markPromotionHeld!: () => void;
  const promotionHeld = new Promise<void>(resolve => { markPromotionHeld = resolve; });
  await page.route("**/api/auth", async route => {
    if (route.request().method() !== "POST") return route.continue();
    markPromotionHeld();
    await released;
    await route.continue();
  });
  const promoted = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/auth" && response.request().method() === "POST");
  let markNavigated!: () => void;
  const navigated = new Promise<void>(resolve => { markNavigated = resolve; });
  let setupComplete = false;
  // Run the same setup and boundary request as the original case. Capture
  // rejection immediately so an early 401 cannot become an unhandled promise.
  const boundaryCheck = (async () => {
    await visitVariantWorkspace(page, token.token, markNavigated);
    setupComplete = true;
    const response = await postBareVariant(page, seeded.conversation.id);
    expect(response.status()).toBe(400);
    expect(await response.json()).toMatchObject({ error: "variant requires a model selection" });
  })().then(() => null, error => error);
  let heldCheckFailure: unknown;
  try {
    await promotionHeld;
    await navigated;
    // Navigation alone cannot authenticate page.request. While the actual
    // promotion is held, the unchanged prompt must still hit the auth gate.
    const beforePromotion = await postBareVariant(page, seeded.conversation.id);
    expect(beforePromotion.status()).toBe(401);
    expect(await beforePromotion.json()).toMatchObject({ error: "authentication required" });
    // The real goto has returned and a round trip has completed, but setup
    // must still be waiting for the shared cookie, not merely navigation.
    expect(setupComplete, "workspace setup must wait for cookie promotion after navigation").toBe(false);
  } catch (error) {
    // Finish the released request before surfacing an assertion failure, so
    // its pending response waiter cannot obscure the original failure.
    heldCheckFailure = error;
  } finally {
    releasePromotion();
  }
  const promotion = await promoted;
  expect(promotion.status()).toBe(200);
  expect(await promotion.finished()).toBeNull();
  const afterPromotion = await postBareVariant(page, seeded.conversation.id);
  expect(afterPromotion.status()).toBe(400);
  expect(await afterPromotion.json()).toMatchObject({ error: "variant requires a model selection" });
  const failure = await boundaryCheck;
  if (heldCheckFailure) throw heldCheckFailure;
  if (failure) throw failure;
});

test("a pending edit permission shows its diff, and a resolved one recedes", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Review", items: [] } })
    .then(r => r.json()) as { conversation: { id: string } };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await openChatPanel(page);
  const id = seeded.conversation.id;

  // A pending edit permission shows the change it would apply, beside its choices.
  const edit: ConversationItem = {
    id: "permission:edit", type: "permission", createdAt: 20, requestId: "edit",
    action: "edit", resources: ["src/app.ts"], status: "pending",
    diff: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;",
  };
  await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: edit } });
  const card = page.locator('[data-chat-item-id="permission:edit"]');
  await expect(card.locator(".chat-request-change .chat-diff")).toContainText("const a = 2;");
  await expect(card.locator('[data-permission-outcome="approved-once"]')).toBeVisible();

  // Resolve it: the card recedes to a one-line trace, its diff gone, its resource
  // still reachable in the collapsed body.
  await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: {
    ...edit, status: "resolved", outcome: "approved-once",
  } } });
  await expect(card.locator(".chat-request-trace")).toHaveText("Allowed once");
  await expect(card.locator(".chat-request-change")).toHaveCount(0);
  await expect(card).not.toHaveAttribute("open", /.*/);
  await expect(card.locator("ul code")).toContainText("src/app.ts");
});

test("a surfaced subagent request opens its transcript without changing the parent selection", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  const child = await request.post("/__e2e/chat", { data: { action: "seed", title: "Child transcript", child: true, items: [
    { id: "part:child", type: "assistant_message", createdAt: 1, markdown: "child findings" },
  ] } }).then(response => response.json()) as { conversation: { id: string } };
  const requestItem: ConversationItem = {
    id: "permission:surfaced", type: "permission", createdAt: 3, requestId: "surfaced",
    conversationId: child.conversation.id, action: "bash", resources: ["bun test"], status: "pending",
  };
  const parent = await request.post("/__e2e/chat", { data: { action: "seed", title: "Parent", items: [
    {
      id: "tool:agent", type: "tool", createdAt: 2, name: "task", status: "completed",
      input: JSON.stringify({ description: "Review renderer", subagent_type: "explore", prompt: "go" }),
      childConversationId: child.conversation.id,
    },
    requestItem,
  ] } }).then(response => response.json()) as { conversation: { id: string } };
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await openChatPanel(page);

  const card = page.locator('[data-chat-item-id="permission:surfaced"]');
  await expect(card.locator(".chat-request-origin")).toContainText("Requested by explore · Review renderer.");
  await card.getByRole("button", { name: "Open transcript" }).click();
  await expect(page.locator("#chat-drilldown-items")).toContainText("child findings");
  await expect(page.locator("#chat-conversation-select")).toHaveValue(parent.conversation.id);

  await page.locator("#chat-drilldown-back").click();
  await expect(page.locator("#chat-drilldown")).toBeHidden();
  await expect(page.locator("#chat-conversation-select")).toHaveValue(parent.conversation.id);
  await expect(card).toBeVisible();
});

// "Allow always" is the one choice that outlives the request, and OpenCode's
// rule is not the command on the card: `git status --short` installs
// `git status *`. These prove the reply waits for a confirmation that shows
// the agent's own pattern, and that nothing else about the card changed.
test.describe("Allow always asks for confirmation", () => {
  type Replies = { permissionChoices: FakeE2EChatService["permissionChoices"] };
  const replies = async (request: APIRequestContext) => (await request.post("/__e2e/chat", { data: { action: "stats" } }).then(r => r.json()) as Replies).permissionChoices;
  const publish = (request: APIRequestContext, conversationId: string, item: ConversationItem) =>
    request.post("/__e2e/chat", { data: { action: "item", conversationId, item } });
  const shell = (requestId: string, createdAt: number, alwaysPatterns?: string[], action = "bash", resources = ["git status --short"]): ConversationItem => ({
    id: `permission:${requestId}`, type: "permission", createdAt, requestId, action, resources, status: "pending",
    ...(alwaysPatterns ? { alwaysPatterns } : {}),
  });

  // Desktop opens the side panel; touch mode reaches chat through its tab.
  async function boot(page: Page, request: APIRequestContext, open: (page: Page, conversationId: string) => Promise<void> = openChatPanel): Promise<string> {
    await request.post("/__e2e/reset");
    const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
    const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Status check", items: [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Is the tree clean?" },
    ] } }).then(r => r.json()) as { conversation: { id: string } };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await open(page, seeded.conversation.id);
    return seeded.conversation.id;
  }
  const openTouchChat = async (page: Page, conversationId: string) => {
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
  };

  test("the answers stand inside the confirmation's box, on its own background", async ({ page, request }) => {
    const id = await boot(page, request);
    await publish(request, id, shell("shell", 20, ["git status *"]));
    const card = page.locator('[data-chat-item-id="permission:shell"]');
    await card.getByRole("button", { name: "Allow always" }).click();
    const box = await card.locator(".chat-request-confirm").evaluate(node => {
      const row = node.querySelector<HTMLElement>(".chat-request-actions")!;
      const outer = node.getBoundingClientRect(), inner = row.getBoundingClientRect(), style = getComputedStyle(node);
      return {
        below: outer.bottom - parseFloat(style.borderBottomWidth) - inner.bottom,
        beside: inner.left - outer.left - parseFloat(style.borderLeftWidth),
        own: style.backgroundColor, row: getComputedStyle(row).backgroundColor,
      };
    });
    expect(box.below).toBeGreaterThanOrEqual(-0.05);
    expect(box.beside).toBeGreaterThanOrEqual(-0.05);
    expect(box.row).toBe(box.own);
  });

  test("shows the agent's pattern apart from the command, and replies only on Confirm", async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    const id = await boot(page, request);
    await publish(request, id, shell("shell", 20, ["git status *"]));
    const card = page.locator('[data-chat-item-id="permission:shell"]');
    const always = card.getByRole("button", { name: "Allow always" });
    const stage = card.locator("[data-permission-confirming]");
    await expect(always).toBeVisible();

    // Allow always opens the stage and sends nothing.
    await always.click();
    await expect(stage).toBeVisible();
    await expect(always).toBeHidden();
    // The agent's pattern is what will be allowed; the command stays above,
    // apart from it, so the reader sees where the two differ.
    await expect(stage.locator(".chat-request-always code")).toHaveText(["git status *"]);
    await expect(card.locator(":scope > ul > li code")).toHaveText(["git status --short"]);
    await expect(stage.locator(".chat-request-confirm-action")).toHaveText("bash");
    await expect(stage.locator(".chat-request-scope")).toContainText("until OpenCode restarts");
    await expect(stage.getByRole("button", { name: "Cancel" })).toBeFocused();
    expect(await replies(request)).toEqual([]);
    await captureScreenshot(page, testInfo, "after-confirmation-prefix-desktop");

    // Cancel returns to the pending choices; still nothing sent.
    await stage.getByRole("button", { name: "Cancel" }).click();
    await expect(stage).toBeHidden();
    await expect(always).toBeVisible();
    await expect(always).toBeFocused();
    expect(await replies(request)).toEqual([]);

    // Escape inside the stage is Cancel.
    await always.click();
    await expect(stage).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(stage).toBeHidden();
    await expect(always).toBeVisible();
    expect(await replies(request)).toEqual([]);

    // Confirm sends the persistent reply once, and the card records it as before.
    await always.click();
    await stage.getByRole("button", { name: "Confirm" }).click();
    await expect(card.locator(".chat-request-trace")).toHaveText("Allowed always");
    await expect(card).toHaveAttribute("data-request-state", "resolved");
    expect(await replies(request)).toEqual([{ interactionId: "shell", outcome: "approved-session" }]);
  });

  test("a sole wildcard names the whole action, and no pattern is said plainly", async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    const id = await boot(page, request);
    await publish(request, id, shell("fetch", 20, ["*"], "webfetch", ["https://example.com/docs"]));
    const fetchCard = page.locator('[data-chat-item-id="permission:fetch"]');
    await fetchCard.getByRole("button", { name: "Allow always" }).click();
    const wildcard = fetchCard.locator("[data-permission-confirming]");
    await expect(wildcard.locator(".chat-request-confirm-lead")).toContainText("every");
    await expect(wildcard.locator(".chat-request-confirm-action")).toHaveText("webfetch");
    await expect(wildcard.locator(".chat-request-always")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "after-confirmation-wildcard-desktop");
    await wildcard.getByRole("button", { name: "Cancel" }).click();

    // The newer request waits until the current permission has been answered.
    await publish(request, id, shell("bare", 21, [], "skill", ["review-code"]));
    const bareCard = page.locator('[data-chat-item-id="permission:bare"]');
    await expect(bareCard).toHaveAttribute("data-request-state", "queued");
    await fetchCard.getByRole("button", { name: "Allow once" }).click();
    await bareCard.getByRole("button", { name: "Allow always" }).click();
    const bare = bareCard.locator("[data-permission-confirming]");
    await expect(bare.locator(".chat-request-confirm-lead")).toContainText("no reusable pattern");
    await expect(bare.locator(".chat-request-confirm-lead")).toContainText("only this request");
    await expect(bare.locator(".chat-request-always")).toHaveCount(0);
    await expect(bare.locator(".chat-request-scope")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "after-confirmation-no-pattern-desktop");
    expect(await replies(request)).toEqual([{ interactionId: "fetch", outcome: "approved-once" }]);
  });

  test("a request resolved elsewhere closes its confirmation; once and reject still reply on one click", async ({ page, request }) => {
    const id = await boot(page, request);
    await publish(request, id, shell("shell", 20, ["git status *"]));
    const card = page.locator('[data-chat-item-id="permission:shell"]');
    await card.getByRole("button", { name: "Allow always" }).click();
    await expect(card.locator("[data-permission-confirming]")).toBeVisible();
    // Answered from another client: the card recedes as any resolved one.
    await publish(request, id, { ...shell("shell", 20, ["git status *"]), status: "resolved", outcome: "approved-once" });
    await expect(card.locator(".chat-request-trace")).toHaveText("Allowed once");
    await expect(card.locator("[data-permission-confirming]")).toHaveCount(0);
    await expect(card.getByRole("button")).toHaveCount(0);
    expect(await replies(request)).toEqual([]);

    await publish(request, id, shell("once", 21, ["git status *"]));
    await page.locator('[data-chat-item-id="permission:once"]').getByRole("button", { name: "Allow once" }).click();
    await expect(page.locator('[data-chat-item-id="permission:once"] .chat-request-trace')).toHaveText("Allowed once");
    await publish(request, id, shell("reject", 22, ["git status *"]));
    await page.locator('[data-chat-item-id="permission:reject"]').getByRole("button", { name: "Reject" }).click();
    await expect(page.locator('[data-chat-item-id="permission:reject"] .chat-request-trace')).toHaveText("Rejected");
    expect(await replies(request)).toEqual([
      { interactionId: "once", outcome: "approved-once" },
      { interactionId: "reject", outcome: "rejected" },
    ]);
  });

  test.describe("at phone width", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("the stage fits the card in touch mode", async ({ page, request }, testInfo) => {
      const id = await boot(page, request, openTouchChat);
      await publish(request, id, shell("shell", 20, ["git status *"]));
      const card = page.locator('[data-chat-item-id="permission:shell"]');
      await card.getByRole("button", { name: "Allow always" }).click();
      const stage = card.locator("[data-permission-confirming]");
      await expect(stage.locator(".chat-request-always code")).toHaveText(["git status *"]);
      await expect(stage.getByRole("button", { name: "Confirm" })).toBeVisible();
      await captureScreenshot(page, testInfo, "after-confirmation-phone");
      expect(await replies(request)).toEqual([]);
    });
  });
});

// GitHub #476: OpenCode's ask for an MCP tool carries the tool's name and a
// `*`, nothing about the call. The card reads the arguments from the tool
// row the request belongs to (named by the request, as 2.x does, or the
// open row under the action name), shows them while the request is open,
// and recedes without them. A request with no row to read is today's card,
// which is also the "before" picture of this change.
test.describe("an MCP permission shows the call it would allow", () => {
  const publish = (request: APIRequestContext, conversationId: string, item: ConversationItem) =>
    request.post("/__e2e/chat", { data: { action: "item", conversationId, item } });
  const codeRow: ConversationItem = {
    id: "tool:call_function_dh8j80sy7yde_1", type: "tool", createdAt: 2, name: "execute", status: "running",
    input: JSON.stringify({ code: 'const res = await tools.tracker.create_issue({\n  title: "Login fails on Safari",\n  body: "Steps: open /login in Safari 18, submit valid credentials, observe a blank page.",\n  labels: ["bug", "safari"],\n});\nreturn res;' }),
  };
  const mcp = (requestId: string, createdAt: number, overrides: Partial<Extract<ConversationItem, { type: "permission" }>> = {}): ConversationItem => ({
    id: `permission:${requestId}`, type: "permission", createdAt, requestId,
    action: "tracker_create_issue", resources: ["*"], alwaysPatterns: ["*"], status: "pending", ...overrides,
  });

  async function boot(page: Page, request: APIRequestContext, open: (page: Page, conversationId: string) => Promise<void> = openChatPanel): Promise<string> {
    await request.post("/__e2e/reset");
    const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
    const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "File an issue", items: [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "File the Safari login bug in the tracker." },
    ] } }).then(r => r.json()) as { conversation: { id: string } };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await open(page, seeded.conversation.id);
    return seeded.conversation.id;
  }
  const openTouchChat = async (page: Page, conversationId: string) => {
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
  };

  test("the card shows the call's arguments while open and recedes without them", async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    const id = await boot(page, request);

    // Before: the request as OpenCode sends it, with no row to read, a name
    // and a `*`. This is the card the issue is about.
    await publish(request, id, mcp("bare", 20));
    const bare = page.locator('[data-chat-item-id="permission:bare"]');
    await expect(bare.locator("ul code")).toHaveText(["*"]);
    await expect(bare.locator(".chat-request-arguments")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "before-mcp-permission-desktop");
    await publish(request, id, mcp("bare", 20, { status: "resolved", outcome: "rejected" }));

    // After: the row the request names is in the conversation, so the card
    // shows what the call would run with, in place of the wildcard.
    await publish(request, id, codeRow);
    await publish(request, id, mcp("mcp", 21, { sourceToolId: codeRow.id, mcp: { server: "tracker", tool: "create_issue" } }));
    const card = page.locator('[data-chat-item-id="permission:mcp"]');
    await expect(card.locator("summary")).toContainText("Permission: MCP tracker › create_issue");
    await expect(card.locator(".chat-request-arguments")).toContainText('title: "Login fails on Safari"');
    await expect(card.locator(".chat-request-arguments")).toContainText("tools.tracker.create_issue");
    await expect(card.locator("ul li")).toHaveCount(0);
    await expect(card.locator('[data-permission-outcome="approved-once"]')).toBeVisible();
    await captureScreenshot(page, testInfo, "after-mcp-permission-desktop");

    // A command permission beside it is unchanged: its resource, no block.
    await publish(request, id, { id: "tool:call_bash", type: "tool", createdAt: 22, name: "bash", status: "running", input: JSON.stringify({ command: "git status --short" }) });
    await publish(request, id, mcp("cmd", 23, { action: "bash", resources: ["git status --short"], alwaysPatterns: ["git status *"], sourceToolId: "tool:call_bash" }));
    const command = page.locator('[data-chat-item-id="permission:cmd"]');
    await expect(command.locator("ul code")).toHaveText(["git status --short"]);
    await expect(command.locator(".chat-request-arguments")).toHaveCount(0);

    // Answered, the MCP card recedes as any other: outcome in the summary,
    // the wildcard OpenCode sent back in the body, the arguments on the row.
    await publish(request, id, mcp("mcp", 21, { sourceToolId: codeRow.id, mcp: { server: "tracker", tool: "create_issue" }, status: "resolved", outcome: "approved-once" }));
    await expect(card.locator(".chat-request-trace")).toHaveText("Allowed once");
    await expect(card.locator(".chat-request-arguments")).toHaveCount(0);
    await expect(card).not.toHaveAttribute("open", /.*/);
    await expect(card.locator("ul code")).toHaveText(["*"]);
    await expect(card.locator("summary")).toContainText("Permission: MCP tracker › create_issue");
    await publish(request, id, mcp("cmd", 23, { action: "bash", resources: ["git status --short"], alwaysPatterns: ["git status *"], sourceToolId: "tool:call_bash", status: "resolved", outcome: "approved-once" }));
    await captureScreenshot(page, testInfo, "after-mcp-permission-resolved-desktop");
  });

  test("a request naming no row reads the open row under its action name", async ({ page, request }) => {
    const id = await boot(page, request);
    await publish(request, id, { id: "tool:call_direct", type: "tool", createdAt: 2, name: "tracker_create_issue", status: "running", input: JSON.stringify({ title: "Login fails on Safari", labels: ["bug"] }) });
    await publish(request, id, mcp("direct", 20));
    const card = page.locator('[data-chat-item-id="permission:direct"]');
    await expect(card.locator(".chat-request-arguments")).toHaveText('title: Login fails on Safari\nlabels: ["bug"]');
    await expect(card.locator("ul li")).toHaveCount(0);
  });

  test.describe("at phone width", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("the arguments fit the card in touch mode", async ({ page, request }, testInfo) => {
      const id = await boot(page, request, openTouchChat);
      await publish(request, id, mcp("bare", 20));
      await expect(page.locator('[data-chat-item-id="permission:bare"] ul code')).toHaveText(["*"]);
      await captureScreenshot(page, testInfo, "before-mcp-permission-phone");
      await publish(request, id, mcp("bare", 20, { status: "resolved", outcome: "rejected" }));
      await publish(request, id, codeRow);
      await publish(request, id, mcp("mcp", 21, { sourceToolId: codeRow.id, mcp: { server: "tracker", tool: "create_issue" } }));
      const card = page.locator('[data-chat-item-id="permission:mcp"]');
      await expect(card.locator("summary")).toContainText("Permission: MCP tracker › create_issue");
      await expect(card.locator(".chat-request-arguments")).toContainText("Login fails on Safari");
      await expect(card.getByRole("button", { name: "Allow once" })).toBeVisible();
      await captureScreenshot(page, testInfo, "after-mcp-permission-phone");
      await publish(request, id, mcp("mcp", 21, { sourceToolId: codeRow.id, mcp: { server: "tracker", tool: "create_issue" }, status: "resolved", outcome: "approved-once" }));
      await expect(card.locator(".chat-request-trace")).toHaveText("Allowed once");
      await expect(card.locator(".chat-request-arguments")).toHaveCount(0);
      await captureScreenshot(page, testInfo, "after-mcp-permission-resolved-phone");
    });
  });
});

// #599: the pill flickered on opening a conversation already waiting on an
// answer. A new observer had nothing to say until after the next paint, so the
// card counted as off screen for that frame — on load, while the timeline was
// still being placed, and again on every rebuild of the card. Every state the
// pill passes through is recorded from the first paint, not sampled.
async function openRecordingPill(page: Page, request: APIRequestContext, items: ConversationItem[]) {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Waiting", items } })
    .then(r => r.json()) as { conversation: { id: string } };
  await page.addInitScript(() => {
    const states: string[] = [];
    (window as unknown as { pillStates: string[] }).pillStates = states;
    document.addEventListener("DOMContentLoaded", () => {
      const pill = document.querySelector<HTMLElement>("#chat-requests-jump");
      if (!pill) return;
      const record = () => {
        const state = pill.hidden || !pill.textContent ? "hidden" : "shown";
        if (states.at(-1) !== state) states.push(state);
      };
      record();
      new MutationObserver(record).observe(pill, { attributes: true, childList: true, characterData: true, subtree: true });
    });
  });
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await openChatPanel(page);
  await expect(page.locator("#chat-requests-jump")).toHaveText("1 request needs your answer");
  const timeline = page.locator("#chat-timeline");
  await expect.poll(() => timeline.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop < 2)).toBe(true);
  return {
    conversationId: seeded.conversation.id,
    // Two frames: any observer report the last change owed has been delivered.
    states: async () => {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return page.evaluate(() => (window as unknown as { pillStates: string[] }).pillStates);
    },
  };
}
const waitingPermission = (resources: string[], createdAt: number): ConversationItem => ({
  id: "permission:p0", type: "permission", createdAt, requestId: "p0", action: "bash", resources, status: "pending",
});
const fillerRows = (): ConversationItem[] => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => ({
  id: `part:filler-${i}`, type: "assistant_message", createdAt: 1 + i,
  markdown: `Filler ${i}\n\n${"The renderer walked the tree and reported what it found. ".repeat(12)}`,
}));

test("a waiting request on screen never flashes the pill, on load or when its card rebuilds", async ({ page, request }) => {
  // The answerable card is the latest row, so the timeline opens on it.
  const pill = await openRecordingPill(page, request, [...fillerRows(), waitingPermission(["cmd"], 100)]);
  const card = page.locator('[data-chat-item-id="permission:p0"]');
  await expect(card).toBeInViewport();
  // A republished request rebuilds its card in place.
  for (const extra of ["a", "b", "c"]) {
    const before = await card.elementHandle();
    await request.post("/__e2e/chat", { data: { action: "item", conversationId: pill.conversationId,
      item: waitingPermission(["cmd", extra], 100) } });
    await expect.poll(() => before!.evaluate(node => node.isConnected)).toBe(false);
    await expect(card).toContainText(extra);
  }
  expect(await pill.states()).toEqual(["hidden"]);
});

test("a waiting request off screen shows the pill once on load", async ({ page, request }) => {
  // The card is the first row and the timeline opens at the latest.
  const pill = await openRecordingPill(page, request, [waitingPermission(["cmd"], 0), ...fillerRows()]);
  await expect(page.locator("#chat-requests-jump")).toBeVisible();
  expect(await pill.states()).toEqual(["hidden", "shown"]);
  // Reopened, the transcript arrives before the first paint and the card is
  // briefly on screen until the timeline is placed at the latest.
  for (const _ of [1, 2]) {
    await page.reload();
    await expect(page.locator("#chat-requests-jump")).toBeVisible();
    await expect.poll(() => page.locator("#chat-timeline")
      .evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop < 2)).toBe(true);
    expect(await pill.states()).toEqual(["hidden", "shown"]);
  }
});

test("a request card rebuilt while output streams below it still brings the pill once it leaves the screen", async ({ page, request }) => {
  // Following output scrolls smoothly and, while the stream keeps growing,
  // never comes to rest. Only the placement of a restored or revealed
  // timeline may hold the card's first report back; ordinary following must
  // not, or the pill stays hidden for the whole stream.
  const pill = await openRecordingPill(page, request, [...fillerRows(), waitingPermission(["cmd"], 100)]);
  const card = page.locator('[data-chat-item-id="permission:p0"]');
  await expect(card).toBeInViewport();
  const id = pill.conversationId;
  await request.post("/__e2e/chat", { data: { action: "status", conversationId: id, status: "running" } });
  await request.post("/__e2e/chat", { data: { action: "item", conversationId: id,
    item: { id: "part:stream", type: "assistant_message", createdAt: 200, markdown: "Working\n\n" } satisfies ConversationItem } });
  let streaming = true;
  const stream = (async () => {
    for (let index = 0; index < 120 && streaming; index++) {
      await request.post("/__e2e/chat", { data: { action: "delta", conversationId: id, itemId: "part:stream",
        delta: `Step ${index}: the renderer walked the tree and reported what it found.\n\n` } });
      if (index === 3) {
        // Republished, the card rebuilds and gets a new observer mid-stream.
        await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: waitingPermission(["cmd", "again"], 100) } });
      }
      await page.waitForTimeout(50);
    }
  })();
  try {
    await expect(card).toContainText("again");
    await expect(card).not.toBeInViewport({ timeout: 4_000 });
    await expect(page.locator("#chat-requests-jump")).toBeVisible({ timeout: 2_000 });
    expect(streaming).toBe(true);
  } finally {
    streaming = false;
    await stream;
  }
});

// Leaving Chat hides the timeline, and the observer reports the card as off
// screen. The pill must not act on that: it would be drawn for the first frame
// back, until the next report. `hidden` may change while Chat is out of view,
// so this samples what each frame draws instead of recording the attribute.
// Desktop WebKit is left out: reopening the panel there loses the end of the
// timeline, so the card really is off screen and the pill rightly shows.
for (const [engine, mode] of [["chromium", "desktop"], ["chromium", "touch"], ["webkit", "touch"]] as const) {
  test.describe(`leaving and returning to Chat (${mode}, ${engine})`, () => {
    test.use({ page: async ({ launchBrowser, baseURL }, use) => {
      const browser = await launchBrowser(engine);
      const touch = mode === "touch";
      await use(await browser.newPage({ baseURL, viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: touch, isMobile: touch }));
      await browser.close();
    } });

    const leave = async (page: Page) => {
      await page.locator(mode === "touch" ? "#touch-tab-preview" : "#chat-collapse").click();
      await expect(page.locator("#chat-timeline")).toBeHidden();
      // Two frames: the observer has reported the card as off screen.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    const enter = async (page: Page) => {
      if (mode === "touch") await page.locator("#touch-tab-chat").click();
      else await openChatPanel(page);
      await expect(page.locator("#chat-timeline")).toBeVisible();
    };
    const open = async (page: Page, request: APIRequestContext) => {
      await request.post("/__e2e/reset");
      const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
      const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Waiting",
        items: [...fillerRows(), waitingPermission(["cmd"], 100)] } }).then(r => r.json()) as { conversation: { id: string } };
      await page.goto(`/?t=${encodeURIComponent(token.token)}`);
      await enter(page);
      await expect(page.locator("#chat-requests-jump")).toHaveText("1 request needs your answer");
      await expect(page.locator('[data-chat-item-id="permission:p0"]')).toBeInViewport();
      await expect(page.locator("#chat-requests-jump")).toBeHidden();
      return seeded.conversation.id;
    };

    test("a waiting request on screen never flashes the pill", async ({ page, request }) => {
      await open(page, request);
      await page.evaluate(() => {
        const frames = { chat: 0, pill: 0 };
        (window as unknown as { drawn: typeof frames }).drawn = frames;
        const drawn = (selector: string) => document.querySelector(selector)!.getClientRects().length > 0;
        const sample = () => {
          if (drawn("#chat-timeline")) frames.chat++;
          if (drawn("#chat-requests-jump")) frames.pill++;
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      const drawn = () => page.evaluate(() => ({ ...(window as unknown as { drawn: { chat: number; pill: number } }).drawn }));
      for (let round = 0; round < 3; round++) {
        await leave(page);
        const before = (await drawn()).chat;
        await enter(page);
        await expect.poll(async () => (await drawn()).chat - before).toBeGreaterThan(10);
      }
      expect((await drawn()).pill).toBe(0);
    });

    test("a request pushed off screen meanwhile shows the pill on return", async ({ page, request }) => {
      const id = await open(page, request);
      await leave(page);
      for (const item of fillerRows()) {
        await request.post("/__e2e/chat", { data: { action: "item", conversationId: id,
          item: { ...item, id: `${item.id}-later`, createdAt: item.createdAt + 200 } } });
      }
      await enter(page);
      await expect(page.locator('[data-chat-item-id="part:filler-9-later"]')).toBeInViewport();
      await expect(page.locator('[data-chat-item-id="permission:p0"]')).not.toBeInViewport();
      await expect(page.locator("#chat-requests-jump")).toBeVisible();
    });
  });
}
