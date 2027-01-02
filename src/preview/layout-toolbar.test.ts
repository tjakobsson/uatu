import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import type { ViewLayout } from "../shared/types";
import { ensureLayoutToolbar, syncLayoutToolbar } from "./layout-toolbar";

function previewChrome() {
  const { document } = parseHTML(
    `<html><body><div class="preview-bar"><div id="view-options"><div id="link"></div></div><div id="preview"></div></div></body></html>`,
  );
  const doc = document as unknown as Document;
  const bar = doc.querySelector<HTMLElement>("#view-options")!;
  const selected: ViewLayout[] = [];
  const onSelect = (next: ViewLayout) => selected.push(next);
  return { bar, selected, onSelect };
}

function checkedValues(bar: HTMLElement): string[] {
  return [...bar.querySelectorAll<HTMLElement>(".uatu-layout-toolbar-segment")]
    .filter(button => button.getAttribute("aria-checked") === "true")
    .map(button => button.getAttribute("data-layout-value") ?? "");
}

describe("ensureLayoutToolbar", () => {
  test("mounts one radiogroup at the start of the bar with the current layout checked", () => {
    const { bar, onSelect } = previewChrome();
    ensureLayoutToolbar(bar, true, "split-v", onSelect);

    const toolbar = bar.querySelector<HTMLElement>(".uatu-layout-toolbar");
    expect(toolbar).not.toBeNull();
    expect(toolbar!.getAttribute("role")).toBe("radiogroup");
    expect(bar.firstElementChild).toBe(toolbar);
    expect(toolbar!.hasAttribute("hidden")).toBe(false);
    const values = [...toolbar!.querySelectorAll("[data-layout-value]")].map(b => b.getAttribute("data-layout-value"));
    expect(values).toEqual(["split-h", "split-v"]);
    expect(checkedValues(bar)).toEqual(["split-v"]);
    expect(bar.querySelector(".uatu-layout-toolbar-segment.is-active")?.getAttribute("data-layout-value")).toBe("split-v");
  });

  test("a change of width never brings it into a view other than Both", () => {
    const { bar, onSelect } = previewChrome();
    ensureLayoutToolbar(bar, true, "split-h", onSelect);
    const toolbar = bar.querySelector<HTMLElement>(".uatu-layout-toolbar")!;
    // Source is chosen, then Chat opens and is collapsed again.
    ensureLayoutToolbar(bar, false, "single", onSelect);
    for (const fits of [false, true]) {
      syncLayoutToolbar(toolbar, "single", fits);
      expect(toolbar.hasAttribute("hidden")).toBe(true);
    }
    ensureLayoutToolbar(bar, true, "split-h", onSelect);
    expect(toolbar.hasAttribute("hidden")).toBe(false);
  });

  test("a later render updates the same toolbar and buttons in place instead of rebuilding them", () => {
    const { bar, onSelect } = previewChrome();
    ensureLayoutToolbar(bar, true, "split-v", onSelect);
    const toolbar = bar.querySelector<HTMLElement>(".uatu-layout-toolbar")!;
    const stackedButton = toolbar.querySelector<HTMLElement>("[data-layout-value='split-v']")!;
    const splitButton = toolbar.querySelector<HTMLElement>("[data-layout-value='split-h']")!;

    // The render that completes a switch into side-by-side (or a live reload
    // of the open document) must not detach the button under the pointer: a
    // click whose mousedown and mouseup land on different elements is lost.
    ensureLayoutToolbar(bar, true, "split-h", onSelect);

    expect(bar.querySelectorAll(".uatu-layout-toolbar")).toHaveLength(1);
    expect(bar.querySelector(".uatu-layout-toolbar")).toBe(toolbar);
    expect(toolbar.querySelector("[data-layout-value='split-v']")).toBe(stackedButton);
    expect(stackedButton.isConnected).toBe(true);
    expect(checkedValues(bar)).toEqual(["split-h"]);
    expect(splitButton.classList.contains("is-active")).toBe(true);
    expect(stackedButton.classList.contains("is-active")).toBe(false);
  });

  test("buttons keep dispatching their layout after in-place updates", () => {
    const { bar, selected, onSelect } = previewChrome();
    ensureLayoutToolbar(bar, true, "split-v", onSelect);
    ensureLayoutToolbar(bar, true, "split-h", onSelect);
    ensureLayoutToolbar(bar, true, "split-v", onSelect);

    bar.querySelector<HTMLElement>("[data-layout-value='split-v']")!.click();
    expect(selected).toEqual(["split-v"]);
  });

  test("hiding hides the toolbar, and showing again updates the toolbar", () => {
    const { bar, onSelect } = previewChrome();
    ensureLayoutToolbar(bar, true, "split-h", onSelect);
    ensureLayoutToolbar(bar, false, "single", onSelect);
    const toolbar = bar.querySelector(".uatu-layout-toolbar")!;
    expect(toolbar.hasAttribute("hidden")).toBe(true);

    ensureLayoutToolbar(bar, true, "split-v", onSelect);
    expect(toolbar.hasAttribute("hidden")).toBe(false);
    expect(bar.querySelectorAll(".uatu-layout-toolbar")).toHaveLength(1);
    expect(checkedValues(bar)).toEqual(["split-v"]);
  });

  test("without room for two columns there is nothing to arrange", () => {
    const { bar, onSelect } = previewChrome();
    ensureLayoutToolbar(bar, true, "split-h", onSelect, false);
    expect(bar.querySelector(".uatu-layout-toolbar")!.hasAttribute("hidden")).toBe(true);
    expect(checkedValues(bar)).toEqual(["split-v"]);

    ensureLayoutToolbar(bar, true, "split-h", onSelect, true);
    expect(bar.querySelector(".uatu-layout-toolbar")!.hasAttribute("hidden")).toBe(false);
    expect(checkedValues(bar)).toEqual(["split-h"]);
  });
});
