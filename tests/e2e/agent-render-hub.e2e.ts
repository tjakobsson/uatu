// Render work belongs to the prompting Hub user (add-html-view-and-agent-
// render, task 7.9): the Hub records who sent the conversation's latest
// prompt from its signed policy, and delivers render requests only to that
// user's tabs. Another user's open tab never sees or performs one.

import type { BrowserContext, Page } from "@playwright/test";

import type { ConversationSnapshot } from "../../src/chat/types";
import { childChatControl, expect, openSessionTab, signIn, test, type HubE2EWorkspace } from "./hub-fixtures";
import { renderTool, resultText } from "./agent-render-helpers";

test.use({ hubChatPolicy: true, hubChatPolicyTrust: true, hubWorkspaces: ["render-users"] });

// Counts the render requests the page's live stream delivers on the `render` topic.
async function countRenderFrames(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const Native = window.EventSource;
    const state = { renderFrames: 0 };
    (window as unknown as { renderFrameCount: typeof state }).renderFrameCount = state;
    const Wrapped = function (url: string | URL, init?: EventSourceInit) {
      const source = new Native(url, init);
      source.addEventListener("live", event => {
        const frame = JSON.parse((event as MessageEvent).data) as { topic?: string; event?: { kind?: string; data?: { type?: string } } };
        // Render requests only: the topic also tells a user's tabs when
        // their render pages change (`render.page`).
        if (frame.topic === "render" && frame.event?.kind === "data" && frame.event.data?.type === "render.request") state.renderFrames += 1;
      });
      return source;
    } as unknown as typeof EventSource;
    Wrapped.prototype = Native.prototype;
    for (const name of ["CONNECTING", "OPEN", "CLOSED"] as const) Object.defineProperty(Wrapped, name, { value: Native[name] });
    window.EventSource = Wrapped;
  });
}

const renderFrames = (page: Page) => page.evaluate(() => (window as unknown as { renderFrameCount: { renderFrames: number } }).renderFrameCount.renderFrames);
const childBase = (workspace: HubE2EWorkspace) => `${workspace.childOrigin}/s/${encodeURIComponent(workspace.id)}`;

test("render requests reach only the prompting user's tab; another user's tab never performs them", async ({ hub, hubContext, browser, request }) => {
  test.setTimeout(90_000);
  const workspace = hub.workspaces[0]!;
  const snapshot = await childChatControl(workspace, { action: "seed", title: "Render users" }) as ConversationSnapshot;
  const conversationId = snapshot.conversation.id;

  // The first user prompts the conversation: the Hub's signed policy names
  // them as its latest prompter.
  const prompt = await hubContext.request.post(`${workspace.sessionUrl}api/chat/conversations/${encodeURIComponent(conversationId)}/prompts`, {
    data: { requestId: "render-users-prompt", text: "Please look at the page", delivery: "steer" },
    headers: { origin: hub.origin },
  });
  expect(prompt.status(), await prompt.text()).toBeLessThan(300);

  // Only the other user has the workspace open.
  const otherContext = await browser.newContext();
  try {
    await countRenderFrames(otherContext);
    const login = await otherContext.newPage();
    await signIn(login, { ...hub, user: hub.otherUser! });
    await login.close();
    const otherTab = await openSessionTab(otherContext, workspace);
    const started = Date.now();
    const refused = await renderTool(request, "render_open", { path: "README.md" }, conversationId, childBase(workspace));
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain("No Uatu tab took the render request");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await renderFrames(otherTab)).toBe(0);
    await expect(otherTab.locator("#render-frames iframe")).toHaveCount(0);

    // The prompting user's tab performs it; the other user's still sees nothing.
    await countRenderFrames(hubContext);
    const ownTab = await openSessionTab(hubContext, workspace);
    const opened = await renderTool(request, "render_open", { path: "README.md" }, conversationId, childBase(workspace));
    expect(opened.isError, resultText(opened)).toBeUndefined();
    expect(resultText(opened)).toContain("Opened README.md");
    expect(await renderFrames(ownTab)).toBe(1);
    await expect(ownTab.locator("#render-frames iframe.uatu-render-frame")).toHaveCount(1);
    expect(await renderFrames(otherTab)).toBe(0);
    await expect(otherTab.locator("#render-frames iframe")).toHaveCount(0);
  } finally {
    await otherContext.close();
  }
});
