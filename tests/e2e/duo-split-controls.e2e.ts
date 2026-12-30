import { emulateDuoDevice } from "./duo-device";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO } from "./foldable-helpers";
import { treeRow } from "./tree-helpers";

// WCAG relative luminance for opaque RGB colours.
function contrast(a: string, b: string): number {
  const luminance = (rgb: string) => {
    const [r, g, blue] = rgb.match(/\d+/g)!.map(value => Number(value) / 255)
      .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * blue!;
  };
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test.use({ hasTouch: true, isMobile: true });

for (const display of ["unfoldedLandscape", "unfoldedPortrait"] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`split controls and secondary labels: ${display}, ${colorScheme}`, async ({ page, request }, testInfo) => {
      await request.post("/__e2e/reset", { data: { extras: { "release.md": "# Release checklist\n\nReview the rollout plan." } } });
      await request.post("/__e2e/chat", { data: { action: "seed", title: "Review the rollout plan", items: [
        { id: "message:first", type: "user_message", createdAt: 1, text: "When should we roll back?" },
        { id: "message:reply", type: "assistant_message", createdAt: 2, markdown: "Pause the rollout if the error rate exceeds **0.5%**." },
      ], older: [] } });
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize(DUO[display].viewport);
      await emulateDuoDevice(page);
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await page.locator("#touch-tab-files").tap();
      await treeRow(page, "release.md").tap();
      await page.locator("#touch-tab-chat").tap();
      const side = display === "unfoldedLandscape";
      if (!side) await page.locator("#split-toggle").tap();
      await expect(page.locator("html")).toHaveAttribute("data-split", side ? "side" : "stacked");
      await expect(page.locator("#preview-path")).toHaveText("release.md");
      await expect(page.locator("#file-facts-strip")).toBeVisible();
      await expect(page.locator("#chat-input")).toBeVisible();
      await expect(page.getByRole("tab", { selected: true })).toHaveId("touch-tab-chat");
      await expect(page.locator("#touch-tab-preview")).toHaveAccessibleDescription("Shown with Chat");
      const accent = await page.locator("#touch-tab-chat").evaluate(el => getComputedStyle(el).color);
      await expect(page.locator("#touch-tab-preview")).toHaveCSS("color", accent);
      await expect(page.locator("#touch-tab-files")).not.toHaveCSS("color", accent);
      await captureScreenshot(page, testInfo, `duo-split-${display}-${colorScheme}`);

      const labels = ["touch-tab-files", "touch-tab-preview", "touch-tab-chat", "split-toggle", "preview-path", "file-facts-strip"];
      // The compact header can omit the type in a narrow pane.
      if (await page.locator("#preview-type").isVisible()) labels.push("preview-type");
      for (const id of labels) {
        const element = page.locator(`#${id}`);
        await expect(element).toBeVisible();
        const { width, height } = (await element.boundingBox())!;
        const control = id.startsWith("touch") || id === "split-toggle";
        // Resolve the tab's translucent fill over the bar, or the page
        // showing through a transparent rail. Evidence capture stays opt-in.
        const ground = await element.evaluate(el => {
          if (el.id === "preview-type") return getComputedStyle(el).backgroundColor;
          const preview = getComputedStyle(document.querySelector(".preview-header")!, "::before").backgroundColor;
          if (el.closest(".preview-header")) return preview;
          const ctx = document.createElement("canvas").getContext("2d")!;
          for (const colour of [preview, getComputedStyle(el.closest(".touch-tab-bar")!).backgroundColor, getComputedStyle(el, "::after").backgroundColor]) {
            ctx.fillStyle = colour;
            ctx.fillRect(0, 0, 1, 1);
          }
          return `rgb(${ctx.getImageData(0, 0, 1, 1).data.slice(0, 3).join(", ")})`;
        });
        const text = await element.evaluate(el => getComputedStyle(el.querySelector(".preview-path-name, .touch-tab-label, .touch-split-label") ?? el).color);
        const secondary = !control || id === "touch-tab-files";
        expect(contrast(text, ground), `${id}: ${text} on ${ground}`).toBeGreaterThanOrEqual(secondary && colorScheme === "dark" ? 7 : 4.5);
        if (control) expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
      }

      const divider = page.locator("#split-divider");
      const { x, y, width, height } = (await divider.boundingBox())!;
      expect(side ? width : height).toBe(28);
      const centreX = Math.round(x + width / 2), centreY = Math.round(y + height / 2);
      const grip = await divider.evaluate(el => getComputedStyle(el, "::after").backgroundColor);
      await expect(divider).toBeVisible();
      const gripSize = await divider.evaluate(el => {
        const style = getComputedStyle(el, "::after");
        return [style.width, style.height];
      });
      expect(gripSize).toEqual(side ? ["8px", "56px"] : ["56px", "8px"]);
      for (const selector of [".preview-shell", "#chat-surface"]) {
        const pane = await page.locator(selector).evaluate(el => getComputedStyle(el).backgroundColor);
        expect(contrast(grip, pane), `grip: ${grip} on ${pane}`).toBeGreaterThanOrEqual(3);
      }
      await page.mouse.move(centreX, centreY);
      await page.mouse.down();
      await page.mouse.move(centreX - (side ? 60 : 0), centreY - (side ? 0 : 60));
      await page.mouse.up();
      await expect.poll(async () => (await divider.boundingBox())![side ? "x" : "y"]).toBeLessThan((side ? x : y) - 40);
    });
  }
}
