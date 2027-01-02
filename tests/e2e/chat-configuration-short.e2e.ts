// The configuration dialog over a Chat that a tall terminal leaves little of.
import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";

for (const [width, height] of [[800, 700], [1024, 768], [1440, 900]] as const) {
  test(`the models can be read and searched above a tall terminal, ${width}x${height}`, async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Models", items: [], configuration: { model: { providerId: "openai", modelId: "gpt-5" } } } });
    expect(seeded.ok()).toBe(true);
    await page.setViewportSize({ width, height });
    const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await openChatPanel(page);
    await page.keyboard.press("Control+`");
    const divider = page.locator("#terminal-resizer");
    await expect(divider).toBeVisible();
    await divider.focus();
    await page.keyboard.press("End");

    const trigger = page.locator("#chat-configuration-trigger");
    await trigger.click();
    const dialog = page.locator("#chat-configuration-dialog");
    const list = page.locator("#chat-configuration-models");
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    expect((await list.boundingBox())!.height).toBeGreaterThanOrEqual(90);
    await page.locator("#chat-configuration-search").fill("Sonnet");
    await expect(page.locator(".chat-configuration-model", { hasText: "Claude Sonnet" })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });
}
