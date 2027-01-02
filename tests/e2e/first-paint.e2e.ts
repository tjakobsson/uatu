// What a Hub's workspace page paints before its scripts have run is what stays:
// nothing in the sidebar, the rail or the tab bar moves when the server answers.

import { expect, test } from "./hub-fixtures";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas"] });

const WATCHED = [".sidebar", "#hub-control", "#follow-toggle", "#sidebar-search", ".sidebar-terminal-row", "#sidebar-chat-toggle", '[data-pane-id="change-overview"]', '[data-pane-id="files"] > .pane-header', '[data-pane-id="git-log"]', ".sidebar-rail", "#rail-switcher", "#rail-follow-toggle", "#rail-chat-toggle", "#touch-tab-files", "#touch-tab-terminal", "#switcher-button"];

for (const [name, options, stored] of [
  ["the default sidebar", { viewport: { width: 1440, height: 900 } }, {}],
  ["a wide sidebar with folded panes", { viewport: { width: 1440, height: 900 } }, { "uatu:sidebar-width": "480", "uatu:sidebar-panes": JSON.stringify({ "change-overview": { visible: true, collapsed: true, height: null }, files: { visible: true, collapsed: false, height: null } }) }],
  ["a collapsed sidebar", { viewport: { width: 1440, height: 900 } }, { "uatu:sidebar-collapsed": "1" }],
  ["a narrow window's rail", { viewport: { width: 800, height: 700 } }, {}],
  ["a phone's Files tab", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, { "uatu:active-tab": "files", "uatu:touch-expanded-pane": "change-overview" }],
] as const) {
  test.describe(name, () => {
    test.use(options);
    test("is there at the first paint and does not move", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await page.goto(`${hub.origin}/s/atlas/`);
      await expect(page.locator("#connection-state")).toHaveClass(/is-live/);
      await page.evaluate(values => {
        const prefix = `uatu:presentation:v1:${encodeURIComponent(document.querySelector('meta[name="uatu-base-path"]')!.getAttribute("content")!)}:`;
        for (const [key, value] of Object.entries(values)) localStorage.setItem(prefix + key, value);
      }, stored);
      const layout = () => page.evaluate(selectors => Object.fromEntries(selectors.map(selector => {
        const box = document.querySelector(selector)?.getBoundingClientRect();
        return [selector, box ? [box.x, box.y, box.width, box.height].map(Math.round).join(" ") : ""];
      })), WATCHED as unknown as string[]);
      // The page's scripts wait until its first paint has been measured.
      let release = (): void => {};
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route(url => url.pathname.endsWith(".js"), async route => { await held; await route.continue(); });
      await page.reload({ waitUntil: "commit" });
      await expect(page.locator("#hub-menu")).toBeAttached();
      await page.evaluate(() => document.fonts.ready);
      const first = await layout();
      release();
      await expect(page.locator("#connection-state")).toHaveClass(/is-live/);
      await expect(page.locator("html")).not.toHaveAttribute("data-hub-pending");
      await expect(page.locator("html")).not.toHaveAttribute("data-terminal-pending");
      await expect(page.locator("#document-count")).not.toHaveText("0");
      const settled = await layout();
      // The two panes share what is below the controls once their content is known.
      expect(settled).toEqual(first);
    });
  });
}
