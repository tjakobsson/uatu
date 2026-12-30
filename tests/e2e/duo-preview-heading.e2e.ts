import { emulateDuoDevice } from "./duo-device";
import { expect, test } from "./fixtures";
import { DUO } from "./foldable-helpers";
import { chooseView } from "./view-helpers";

test.use({ hasTouch: true, isMobile: true });

const guide = "# Release checklist\n\n## Rollout\n\n" + "Check the canary.\n\n".repeat(80);

for (const [name, display] of Object.entries(DUO)) {
  test(`Duo ${name}: the document owns its heading and the compact toolbar keeps the filename`, async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { extras: { "release.md": guide } } });
    await page.setViewportSize(display.viewport);
    await emulateDuoDevice(page);
    await page.goto("/release.md");
    const header = page.locator(".preview-header"), file = page.locator("#preview-path");
    const title = page.locator("#preview-title");
    await expect(page.locator("#preview > h1")).toHaveText("Release checklist");
    await expect(page.getByRole("heading", { name: "Release checklist", exact: true })).toHaveCount(1);
    await expect(title).toBeHidden();
    await expect(file).toBeInViewport();
    await expect(page.locator("#file-facts-strip")).toBeVisible();
    expect((await header.boundingBox())!.height).toBeLessThan(110);
    const top = (await file.boundingBox())!.y;
    await page.locator("#outline-toggle").tap();
    await expect(page.locator(".uatu-outline-link", { hasText: "Release checklist" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.evaluate(() => { document.body.scrollTop = 500; });
    await expect.poll(() => page.evaluate(() => document.body.scrollTop)).toBeGreaterThan(300);
    expect((await file.boundingBox())!.y).toBeCloseTo(top, 0);
    await chooseView(page, "source");
    await expect(title).toBeVisible();
    await chooseView(page, "rendered");
    await expect(title).toBeHidden();
    await expect(file).toHaveText("release.md");
  });
}

test("a Duo keeps a distinct document title and the heading in the body", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "release.md": guide } } });
  await page.route("**/api/document?*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), title: "Guide" } });
  });
  await page.setViewportSize(DUO.folded.viewport);
  await emulateDuoDevice(page);
  await page.goto("/release.md");
  await expect(page.locator("#preview h1")).toHaveText("Release checklist");
  await expect(page.locator("#preview-title")).toHaveText("Guide");
  await expect(page.locator("#preview-title")).toBeVisible();
});

test("resizing a Duo split through the View menu breakpoint keeps the action row clear", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "release.md": guide } } });
  await page.setViewportSize(DUO.unfoldedLandscape.viewport);
  await emulateDuoDevice(page);
  await page.goto("/release.md");
  await expect(page.locator("#preview > h1")).toHaveText("Release checklist");
  await page.locator("#touch-tab-files").tap();
  await expect(page.locator("html")).toHaveAttribute("data-split", "side");
  const shell = page.locator(".preview-shell"), header = page.locator(".preview-header");
  for (const width of [650, 625, 690]) {
    const handle = (await page.locator("#split-divider").boundingBox())!;
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (await shell.boundingBox())!.width - width, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await shell.boundingBox())!.width)).toBe(width);
    await expect(page.locator(width <= 640 ? "#view-menu-button" : "#view-control")).toBeVisible();
    const actions = page.locator("#preview-action-bar");
    await expect(actions).toBeVisible();
    const facts = (await page.locator("#file-facts-strip").boundingBox())!;
    for (const button of await actions.locator("button:visible").all()) {
      const box = (await button.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual((await header.boundingBox())!.y);
      expect(box.y + box.height).toBeLessThanOrEqual(facts.y);
    }
  }
});
