// The desktop pane stack, measured: each expanded pane's height, its minimum
// (its chrome plus 120px of content, as src/sidebar/pane-stack.ts says, or a
// Change Overview's whole content when that is less) and
// the heights the page stores for it.

import { expect, type Locator, type Page } from "@playwright/test";

export type PaneMeasure = { height: number; minimum: number };

export function measurePanes(page: Page): Promise<Record<string, PaneMeasure>> {
  return page.evaluate(() => {
    const measures: Record<string, { height: number; minimum: number }> = {};
    for (const pane of document.querySelectorAll<HTMLElement>(".sidebar-pane:not([hidden]):not(.is-collapsed)")) {
      const chrome = Array.from(pane.querySelectorAll<HTMLElement>(":scope > .pane-header, .pane-toolbar, .search-controls, .search-scope, .search-notice"))
        .reduce((sum, element) => sum + element.getBoundingClientRect().height, 0);
      const overview = pane.querySelector<HTMLElement>("#change-overview");
      const content = overview ? Math.min(120, overview.scrollHeight) : 120;
      measures[pane.dataset.paneId!] = { height: pane.getBoundingClientRect().height, minimum: Math.ceil(chrome) + content };
    }
    return measures;
  });
}

// The stored pane state (presentation storage namespaces the key).
export function storedPaneHeights(page: Page): Promise<Record<string, number | null>> {
  return page.evaluate(() => {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)!;
      if (!key.endsWith("uatu:sidebar-panes")) continue;
      const panes = JSON.parse(window.localStorage.getItem(key)!) as Record<string, { height?: number | null }>;
      return Object.fromEntries(Object.entries(panes).map(([id, pane]) => [id, pane.height ?? null]));
    }
    return {};
  });
}

// Drags from the centre-left of `handle` by `dy`, holding the pointer still
// at the end so the caller can measure mid-gesture before `release()`.
export async function startDrag(page: Page, handle: Locator, dy: number): Promise<{ release: () => Promise<void> }> {
  const box = (await handle.boundingBox())!;
  const x = box.x + Math.min(60, box.width / 2);
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 8 });
  return { release: () => page.mouse.up() };
}

// Every pane but `moved` kept its height, within a pixel.
export function expectOthersUnchanged(before: Record<string, PaneMeasure>, after: Record<string, PaneMeasure>, moved: string[]): void {
  for (const [id, pane] of Object.entries(before)) {
    if (moved.includes(id)) continue;
    expect(Math.abs(after[id]!.height - pane.height), `${id} keeps its fitted height`).toBeLessThanOrEqual(1);
  }
}

// Every expanded pane is at least its minimum.
export function expectMinimums(panes: Record<string, PaneMeasure>): void {
  for (const [id, pane] of Object.entries(panes)) {
    expect(pane.height, `${id} stays at or above its minimum`).toBeGreaterThanOrEqual(pane.minimum - 1);
  }
}
