import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { announceLevelChange, announceSettledLevel, createZoomStatus } from "./announce";

describe("announcing the level a control or a key sets", () => {
  function status() {
    const { document } = parseHTML("<html><body></body></html>");
    return createZoomStatus(document as unknown as Document, "test-status");
  }

  test("a change of the scale is announced, even where the rounded level reads the same (100.4% to Fit's 100%)", () => {
    const region = status();
    let level = 1.004;
    announceLevelChange(region, () => level, () => { level = 1; });
    expect(region.textContent).toBe("Zoom 100%");
  });

  test("an action that leaves the scale as it was (a step at a limit, Fit at fit) says nothing", () => {
    const region = status();
    let level = 1;
    announceLevelChange(region, () => level, () => { level = 1 + 1e-9; });
    expect(region.textContent).toBe("");
  });

  test("a size change says the level it left once it has settled, and nothing where the level stayed", async () => {
    const region = status();
    let shown = "125%";
    const resized = announceSettledLevel(region, () => shown, 1);
    resized(() => { shown = "150%"; });
    resized(() => { shown = "183%"; });
    expect(region.textContent).toBe("");
    await Bun.sleep(20);
    expect(region.textContent).toBe("Zoom 183%");

    region.textContent = "";
    resized(() => {});
    await Bun.sleep(20);
    expect(region.textContent).toBe("");
  });
});
