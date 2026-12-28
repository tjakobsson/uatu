// The preview's view chooser has two presentations: the segmented control, and
// at 640px and narrower one corner icon button with a menu. These helpers let
// a suite that runs at both sizes pick a view without knowing which it is on.

import type { Page } from "@playwright/test";

import { expect } from "./fixtures";

export type ViewName = "rendered" | "source" | "diff";

const LABELS: Record<ViewName, string> = { rendered: "Rendered", source: "Source", diff: "Diff" };

export async function chooseView(page: Page, view: ViewName): Promise<void> {
  if (await page.locator("#view-control").isVisible()) {
    await page.locator(`#view-${view}`).click();
    return;
  }
  await page.locator("#view-menu-button").click();
  await page.locator(".view-menu").getByRole("menuitemradio", { name: LABELS[view] }).click();
}

export async function expectView(page: Page, view: ViewName): Promise<void> {
  if (await page.locator("#view-control").isVisible()) {
    await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
    return;
  }
  await expect(page.locator("#view-menu-button")).toHaveAccessibleName(`View: ${LABELS[view]}`);
}

export async function expectViewOffered(page: Page, view: ViewName): Promise<void> {
  if (await page.locator("#view-control").isVisible()) {
    await expect(page.locator(`#view-${view}`)).toBeVisible();
    return;
  }
  await page.locator("#view-menu-button").click();
  await expect(page.locator(".view-menu").getByRole("menuitemradio", { name: LABELS[view] })).toBeVisible();
  await page.keyboard.press("Escape");
}
