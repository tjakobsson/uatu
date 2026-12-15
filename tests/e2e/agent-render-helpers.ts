// Shared pieces of the agent render tests (add-html-view-and-agent-render
// D7): fixture pages and a scripted render tool call, which stands in for
// an agent by invoking the `uatu-render` group's handler in the harness
// (`POST /__e2e/render-tool`).

import type { APIRequestContext, Page } from "@playwright/test";

import type { UatuToolResult } from "../../src/chat/uatu-tools/registry";
import { openChatPanel } from "./chat-helpers";
import { expect } from "./fixtures";

// A conversation id no test opens in the chat panel: render work does not
// depend on which conversation a tab shows.
export const RENDER_CONVERSATION = "opencode:render-scripted";

// Line numbers matter: the snapshot names #buy's source lines (11-11).
export const RENDER_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Render fixture</title>
<style>body{font:16px/1.4 system-ui,sans-serif;margin:0;padding:24px}.card{width:300px;height:180px;padding:16px;border:2px solid #333;background:#ffe9a8}</style>
</head>
<body>
<header><h1 id="heading">Pricing</h1></header>
<main>
<article class="card" id="card" aria-label="Pro plan">
<p>Pro plan for teams</p>
<button id="buy" type="button">Buy</button>
</article>
<label>Name <input id="name" type="text"></label>
<p id="greeting">Nobody greeted</p>
<p id="clicks">Clicks: 0</p>
<p><a id="other" href="other.html">Other page</a> · <a id="away" href="https://example.invalid/away">Away</a></p>
</main>
<script>
let clicks = 0;
document.getElementById("buy").addEventListener("click", event => { event.target.textContent = "Bought"; });
document.getElementById("name").addEventListener("keydown", event => {
  if (event.key === "Enter") document.getElementById("greeting").textContent = "Hello, " + event.target.value;
});
document.addEventListener("click", () => { clicks += 1; document.getElementById("clicks").textContent = "Clicks: " + clicks; });
document.getElementById("heading").dataset.script = "ran";
document.getElementById("heading").textContent = "Pricing (script ran)";
</script>
</body>
</html>
`;

export const OTHER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Other fixture</title></head>
<body><h1>Another page</h1><p>Reached by a link.</p></body></html>
`;

export const TALL_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Tall fixture</title></head>
<body style="margin:0"><div style="height:6000px;background:linear-gradient(#08f,#f80)"><h1>Tall</h1></div></body></html>
`;

export const GUIDE_MD = `# Render guide

Some *Markdown* text.

## Second section

- one
- two
`;

export const FLOW_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120" viewBox="0 0 200 120">
<rect width="200" height="120" fill="#4a9"/><text x="20" y="60">Flow</text>
<script>document.querySelector("text").textContent = "script ran";</script>
</svg>
`;

export const RENDER_FIXTURES = {
  "site/render.html": RENDER_PAGE,
  "site/other.html": OTHER_PAGE,
  "site/tall.html": TALL_PAGE,
  "docs/guide.md": GUIDE_MD,
  "diagrams/flow.svg": FLOW_SVG,
};

// Render claims and results take the workspace credential, which the Hub
// proxy brokers in production. The direct-child harness has no Hub, so the
// page promotes the session token to its cookie itself (as html-preview does).
export async function brokerWorkspaceCookie(page: Page, request: APIRequestContext): Promise<void> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  expect(await page.evaluate(async token => (await fetch("/api/auth", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }),
  })).ok, token)).toBe(true);
}

// Shows the chat surface: the Chat tab in touch mode, the panel on desktop.
export async function showChat(page: Page): Promise<void> {
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") {
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
  } else await openChatPanel(page);
}

// A connected tab with the workspace cookie and the chat surface shown.
export async function openRenderTab(page: Page, request: APIRequestContext): Promise<void> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await brokerWorkspaceCookie(page, request);
  await showChat(page);
}

export async function newConversation(page: Page): Promise<string> {
  const select = page.locator("#chat-conversation-select");
  const previous = await select.inputValue();
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(select).not.toHaveValue(previous);
  return select.inputValue();
}

// The composer's "Agent is viewing <path>" indicator.
export const renderChip = (page: Page) => page.locator("#chat-render-page");

export async function renderTool(
  request: APIRequestContext,
  tool: string,
  args: Record<string, unknown> = {},
  conversationId = RENDER_CONVERSATION,
  base = "",
): Promise<UatuToolResult> {
  const response = await request.post(`${base}/__e2e/render-tool`, { data: { tool, args, conversationId }, timeout: 60_000 });
  expect(response.ok()).toBe(true);
  return await response.json() as UatuToolResult;
}

export function resultText(result: UatuToolResult): string {
  return result.content.flatMap(entry => (entry.type === "text" ? [entry.text] : [])).join("\n");
}

export function resultImage(result: UatuToolResult): string | null {
  const image = result.content.find(entry => entry.type === "image");
  return image?.type === "image" ? image.data : null;
}

// A PNG's pixel size, from its IHDR chunk.
export function pngSize(base64: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// The ref a snapshot outline gives the first line matching `pattern`.
export function refFor(outline: string, pattern: RegExp): string {
  const line = outline.split("\n").find(candidate => pattern.test(candidate));
  const ref = line && /\[ref=([a-z0-9]+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no ref for ${pattern} in:\n${outline}`);
  return ref;
}
