// The preview's view chooser has two presentations: the segmented control, and
// at 640px and narrower one corner icon button with a menu. These helpers let
// a suite that runs at both sizes pick a view without knowing which it is on.

import type { Page } from "@playwright/test";

import type { ViewLayout } from "../../src/shared/types";
import { expect } from "./fixtures";

export type ViewName = "rendered" | "both" | "source" | "diff";

const LABELS: Record<ViewName, string> = { rendered: "Rendered", both: "Both", source: "Source", diff: "Diff" };

/** Whether the segmented control shows, once either presentation does. */
async function segmented(page: Page): Promise<boolean> {
  await expect(page.locator("#view-control, #view-menu-button").filter({ visible: true }).first()).toBeVisible();
  return page.locator("#view-control").isVisible();
}

export async function chooseView(page: Page, view: ViewName): Promise<void> {
  if (await segmented(page)) {
    await page.locator(`#view-${view}`).click();
    return;
  }
  await page.locator("#view-menu-button").click();
  await page.locator(".view-menu").getByRole("menuitemradio", { name: LABELS[view] }).click();
}

export async function expectView(page: Page, view: ViewName): Promise<void> {
  if (await segmented(page)) {
    await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
    return;
  }
  await expect(page.locator("#view-menu-button")).toHaveAccessibleName(`View: ${LABELS[view]}`);
}

export async function expectViewOffered(page: Page, view: ViewName): Promise<void> {
  if (await segmented(page)) {
    await expect(page.locator(`#view-${view}`)).toBeVisible();
    return;
  }
  await page.locator("#view-menu-button").click();
  await expect(page.locator(".view-menu").getByRole("menuitemradio", { name: LABELS[view] })).toBeVisible();
  await page.keyboard.press("Escape");
}

export async function toggleWrap(page: Page): Promise<void> {
  if (await segmented(page)) {
    await page.locator("#wrap-toggle").click();
    return;
  }
  await page.locator("#view-menu-button").click();
  await page.locator(".view-menu").getByRole("menuitemcheckbox", { name: "Wrap long lines" }).click();
}

/** Show Rendered alone, or both views arranged as asked. */
export async function chooseLayout(page: Page, layout: ViewLayout): Promise<void> {
  if (layout === "single") {
    await chooseView(page, "rendered");
    return;
  }
  await chooseView(page, "both");
  await expectView(page, "both");
  const arrangement = page.locator(`.uatu-layout-toolbar [data-layout-value='${layout}']`);
  // Where the preview has no room for two columns there is nothing to arrange.
  if (await arrangement.isVisible()) await arrangement.click();
}
