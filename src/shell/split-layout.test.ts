import { describe, expect, test } from "bun:test";

import {
  SPLIT_DEFAULT_CHOICE,
  SPLIT_DEFAULT_RATIOS,
  ratioForDivider,
  readSplitChoice,
  readSplitRatios,
  roomyArrangement,
  segmentsFromVisibleTop,
  splitLayout,
  usableArea,
  type SplitInput,
} from "./split-layout";

const BAR = 56;

/** A touch-mode page with a bottom tab bar, the default choices, and whatever the case changes. */
function page(viewport: { width: number; height: number }, changes: Partial<SplitInput> = {}): SplitInput {
  const insets = { top: 0, right: 0, bottom: 0, left: 0, ...changes.insets };
  return {
    mode: "touch",
    activeTab: "chat",
    viewport,
    restScale: 1,
    choice: { ...SPLIT_DEFAULT_CHOICE },
    ratios: { ...SPLIT_DEFAULT_RATIOS },
    ...changes,
    insets,
    tabBar: changes.tabBar ?? { placement: "bottom", size: BAR + insets.bottom },
  };
}

// The iPhone Duo as the probe measured it in the installed app: CSS pixels on
// a page that rests at 0.75, insets already divided by that scale.
const DUO = {
  unfoldedLandscape: page({ width: 1268, height: 892 }, { restScale: 0.75, insets: { top: 0, right: 112, bottom: 45.33, left: 0 } }),
  unfoldedPortrait: page({ width: 892, height: 1268 }, { restScale: 0.75, insets: { top: 109.33, right: 0, bottom: 45.33, left: 0 } }),
  folded: page({ width: 621, height: 904 }, { restScale: 0.75, insets: { top: 0, right: 112, bottom: 45.33, left: 0 } }),
  foldedLandscape: page({ width: 904, height: 621 }, { restScale: 0.75, insets: { top: 0, right: 112, bottom: 45.33, left: 0 } }),
};

describe("the usable area", () => {
  test("is the viewport minus the insets and a bottom tab bar", () => {
    expect(usableArea(page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 } }))).toEqual({ left: 0, top: 0, width: 867, height: 579 });
  });

  test("a rail sits inside the side inset and takes nothing from the height but the bottom inset", () => {
    const rail = page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 }, tabBar: { placement: "rail-right", size: 84 } });
    expect(usableArea(rail)).toEqual({ left: 0, top: 0, width: 867, height: 635 });
  });
});

describe("which viewports are roomy", () => {
  const arrangement = (input: SplitInput) => splitLayout(input).roomy;

  test("the unfolded iPhone Duo: side by side in landscape, stacked in portrait", () => {
    expect(arrangement(page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 } }))).toBe("side");
    expect(arrangement(page({ width: 669, height: 951 }, { insets: { top: 73, right: 0, bottom: 34, left: 0 } }))).toBe("stacked");
    expect(arrangement(DUO.unfoldedLandscape)).toBe("side");
    expect(arrangement(DUO.unfoldedPortrait)).toBe("stacked");
  });

  test("the same display in a Safari tab", () => {
    expect(arrangement(page({ width: 951, height: 585 }))).toBe("side");
    expect(arrangement(page({ width: 669, height: 867 }, { insets: { top: 0, right: 0, bottom: 34, left: 0 } }))).toBe("stacked");
  });

  test("the folded iPhone Duo stays single, in points and in the pixels of a page resting at 0.75", () => {
    expect(arrangement(page({ width: 466, height: 678 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 } }))).toBeNull();
    expect(arrangement(page({ width: 382, height: 580 }))).toBeNull();
    expect(arrangement(DUO.folded)).toBeNull();
    // 904 px wide, but 678 points of glass: a phone in landscape.
    expect(arrangement(DUO.foldedLandscape)).toBeNull();
  });

  test("a phone in landscape, and two Safari windows on the inner display", () => {
    expect(arrangement(page({ width: 956, height: 440 }, { insets: { top: 0, right: 59, bottom: 21, left: 59 } }))).toBeNull();
    expect(arrangement(page({ width: 385, height: 571 }))).toBeNull();
  });

  test("an iPad in touch mode", () => {
    expect(arrangement(page({ width: 1194, height: 834 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 } }))).toBe("side");
    expect(arrangement(page({ width: 834, height: 1194 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 } }))).toBe("stacked");
  });

  test("an iPhone in both orientations stays single", () => {
    expect(arrangement(page({ width: 390, height: 844 }, { insets: { top: 47, right: 0, bottom: 34, left: 0 } }))).toBeNull();
    expect(arrangement(page({ width: 844, height: 390 }, { insets: { top: 0, right: 47, bottom: 21, left: 47 } }))).toBeNull();
    expect(arrangement(page({ width: 440, height: 956 }, { insets: { top: 62, right: 0, bottom: 34, left: 0 } }))).toBeNull();
  });

  // Every viewport in design.md's three tables of what the device reports.
  test("every viewport the iPhone Duo was seen to report", () => {
    const safe = (top: number, right: number, bottom: number) => ({ insets: { top, right, bottom, left: 0 } });
    const measured = (top: number, right: number, bottom: number) => ({ restScale: 0.75, insets: { top: top / 0.75, right: right / 0.75, bottom: bottom / 0.75, left: 0 } });
    const rows: Array<[string, SplitInput, "side" | "stacked" | null]> = [
      // Safari in the simulator, in points.
      ["outer, portrait", page({ width: 382, height: 580 }), null],
      ["outer, landscape", page({ width: 594, height: 368 }), null],
      ["inner, portrait, small", page({ width: 669, height: 867 }), "stacked"],
      ["inner, portrait, large", page({ width: 669, height: 902 }), "stacked"],
      ["inner, landscape, small", page({ width: 951, height: 585 }), "side"],
      ["inner, landscape, large", page({ width: 951, height: 620 }), "side"],
      ["inner, two windows", page({ width: 385, height: 571 }), null],
      // The installed app as the screenshots gave it, in points.
      ["installed, outer, portrait", page({ width: 466, height: 678 }, safe(0, 84, 34)), null],
      ["installed, inner, portrait", page({ width: 669, height: 951 }, safe(73, 0, 33)), "stacked"],
      ["installed, inner, landscape", page({ width: 951, height: 669 }, safe(0, 84, 33)), "side"],
      // The phone itself, in the pixels of a page that rests at 0.75.
      ["phone, installed, folded, portrait", page({ width: 621, height: 794 }, measured(0, 0, 34)), null],
      ["phone, installed, folded, landscape", page({ width: 904, height: 512 }, measured(0, 84, 34)), null],
      ["phone, installed, unfolded, portrait", page({ width: 892, height: 1159 }, measured(0, 0, 34)), "stacked"],
      ["phone, installed, unfolded, landscape", page({ width: 1268, height: 892 }, measured(0, 84, 34)), "side"],
      ["phone, Safari, folded, portrait", page({ width: 509, height: 786 }, measured(0, 0, 34)), null],
      ["phone, Safari, unfolded, portrait", page({ width: 892, height: 1092 }, measured(0, 0, 34)), "stacked"],
      // 537 points tall under Safari's bars. The tab bar and the home
      // indicator leave 461 of them, just enough for the split.
      ["phone, Safari, unfolded, landscape", page({ width: 1268, height: 716 }, measured(0, 0, 34)), "side"],
    ];
    for (const [name, input, expected] of rows) expect(arrangement(input), name).toBe(expected);
  });

  test("desktop mode never splits this way", () => {
    expect(splitLayout(page({ width: 1440, height: 900 }, { mode: "desktop" }))).toMatchObject({ roomy: null, arrangement: "off", preview: null });
  });

  test("the keyboard does not change whether a viewport is roomy", () => {
    expect(arrangement(page({ width: 951, height: 669 }, { keyboardTop: 389 }))).toBe("side");
    expect(arrangement(page({ width: 669, height: 951 }, { keyboardTop: 516 }))).toBe("stacked");
  });

  test("a tab bar hidden for a focused input does not change it either", () => {
    // 454 px of usable height, under the 460 a side-by-side split asks for.
    const window = { width: 950, height: 510 };
    expect(arrangement(page(window))).toBeNull();
    // Chat hides the bar while its input has focus. The window is judged with the bar in place.
    expect(arrangement(page(window, { tabBar: { placement: "bottom", size: 0, restSize: BAR } }))).toBeNull();
    // Where the window is roomy at rest, the panes run down to where the bar was.
    const roomy = splitLayout(page({ width: 950, height: 560 }, { tabBar: { placement: "bottom", size: 0, restSize: BAR } }));
    expect(roomy.roomy).toBe("side");
    expect(roomy.primary.height).toBe(560);
  });

  test("the thresholds are in screen points", () => {
    expect(roomyArrangement({ left: 0, top: 0, width: 960, height: 640 }, 0.75)).toBe("side");
    expect(roomyArrangement({ left: 0, top: 0, width: 959, height: 640 }, 0.75)).toBeNull();
    expect(roomyArrangement({ left: 0, top: 0, width: 720, height: 460 }, 1)).toBe("side");
    expect(roomyArrangement({ left: 0, top: 0, width: 720, height: 459 }, 1)).toBeNull();
    expect(roomyArrangement({ left: 0, top: 0, width: 600, height: 720 }, 1)).toBe("stacked");
    expect(roomyArrangement({ left: 0, top: 0, width: 600, height: 719 }, 1)).toBeNull();
  });
});

describe("side by side", () => {
  test("the unfolded Duo in landscape: Chat to the centre line, Preview from there to the status column", () => {
    const layout = splitLayout(page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 } }));
    expect(layout).toMatchObject({ roomy: "side", on: true, arrangement: "side", single: null });
    expect(layout.primary).toEqual({ left: 0, top: 0, width: 475.5, height: 579 });
    expect(layout.preview).toEqual({ left: 475.5, top: 0, width: 391.5, height: 579 });
    expect(layout.divider).toEqual({ position: 475.5, min: 320, max: 547, centre: 475.5, held: false });
  });

  test("the measured Duo: the same halves in the pixels of a page resting at 0.75", () => {
    const layout = splitLayout(DUO.unfoldedLandscape);
    expect(layout.arrangement).toBe("side");
    expect(layout.primary.width).toBe(634);
    expect(layout.preview).toMatchObject({ left: 634, width: 522 });
  });

  test("tapping the Preview tab shows Preview alone, and the split stays on", () => {
    const layout = splitLayout({ ...DUO.unfoldedLandscape, activeTab: "preview" });
    expect(layout).toMatchObject({ roomy: "side", on: true, arrangement: "off", single: "preview-tab", preview: null });
    expect(layout.primary).toEqual(layout.usable);
  });

  test("Files and Terminal take the same pane as Chat", () => {
    const chat = splitLayout(DUO.unfoldedLandscape);
    expect(splitLayout({ ...DUO.unfoldedLandscape, activeTab: "files" })).toEqual(chat);
    expect(splitLayout({ ...DUO.unfoldedLandscape, activeTab: "terminal" })).toEqual(chat);
  });

  test("turned off, the active surface fills the usable area", () => {
    const layout = splitLayout({ ...DUO.unfoldedLandscape, choice: { side: false, stacked: false } });
    expect(layout).toMatchObject({ roomy: "side", on: false, arrangement: "off", single: null, preview: null, divider: null });
    expect(layout.primary).toMatchObject({ left: 0, width: 1156 });
  });

  test("a stored ratio moves the divider, down to 320 px a pane and no further", () => {
    const at = (side: number) => splitLayout(page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 }, ratios: { side, stacked: 0.5 } })).divider!.position;
    expect(at(0.4)).toBeCloseTo(380.4);
    expect(at(0.1)).toBe(320);
    expect(at(0.9)).toBe(547);
  });

  test("the keyboard shortens both panes to the visible height", () => {
    const layout = splitLayout(page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 }, keyboardTop: 389 }));
    expect(layout.arrangement).toBe("side");
    expect(layout.primary).toMatchObject({ top: 0, height: 389 });
    expect(layout.preview).toMatchObject({ top: 0, height: 389 });
  });
});

describe("stacked", () => {
  const portrait = (changes: Partial<SplitInput> = {}) => page({ width: 669, height: 951 }, { insets: { top: 73, right: 0, bottom: 34, left: 0 }, activeTab: "files", ...changes });

  test("portrait starts with one surface, and the control is not pressed", () => {
    expect(splitLayout(portrait())).toMatchObject({ roomy: "stacked", on: false, arrangement: "off", preview: null });
  });

  test("turned on: Preview above the centre line, the active surface below it, next to the tab bar", () => {
    const layout = splitLayout(portrait({ choice: { side: true, stacked: true } }));
    expect(layout.arrangement).toBe("stacked");
    expect(layout.preview).toEqual({ left: 0, top: 73, width: 669, height: 402.5 });
    expect(layout.primary).toEqual({ left: 0, top: 475.5, width: 669, height: 385.5 });
    expect(layout.divider).toMatchObject({ position: 475.5, centre: 475.5, min: 393, max: 541 });
  });

  test("a pane with a useful height of its own keeps it from the divider, as far as Preview keeps its 320 px", () => {
    const down = { choice: { side: true, stacked: true }, ratios: { ...SPLIT_DEFAULT_RATIOS, stacked: 0.95 } };
    const height = (viewport: { width: number; height: number }, primaryMinHeight?: number) =>
      splitLayout(page(viewport, { ...down, primaryMinHeight })).primary!.height;
    expect(height({ width: 820, height: 1180 })).toBe(320);
    expect(height({ width: 820, height: 1180 }, 420)).toBe(420);
    // No room for both: Preview's minimum decides.
    expect(height({ width: 820, height: 900 + BAR }, 700)).toBe(580);
  });

  test("each arrangement keeps its own choice and ratio across a rotation", () => {
    const stored = { choice: { side: true, stacked: false }, ratios: { side: 0.4, stacked: 0.6 } };
    expect(splitLayout(page({ width: 951, height: 669 }, stored))).toMatchObject({ arrangement: "side", divider: { position: 0.4 * 951 } });
    expect(splitLayout(portrait(stored)).arrangement).toBe("off");
    expect(splitLayout(portrait({ ...stored, choice: { side: false, stacked: true } })).divider!.position).toBeCloseTo(541);
    expect(splitLayout(page({ width: 951, height: 669 }, { ...stored, choice: { side: false, stacked: true } })).arrangement).toBe("off");
  });

  test("typing: with under 300 px a pane, Preview hides and the surface takes the visible area", () => {
    const layout = splitLayout(portrait({ activeTab: "chat", choice: { side: true, stacked: true }, keyboardTop: 560 }));
    expect(layout).toMatchObject({ roomy: "stacked", on: true, arrangement: "off", single: "keyboard", preview: null });
    expect(layout.primary).toEqual({ left: 0, top: 73, width: 669, height: 487 });
  });

  test("typing in Preview's own field with no room for two panes: Preview takes the visible area", () => {
    const layout = splitLayout(portrait({ activeTab: "chat", choice: { side: true, stacked: true }, keyboardTop: 560, typingIn: "preview" }));
    expect(layout).toMatchObject({ roomy: "stacked", on: true, arrangement: "stacked", single: null, primaryHidden: true });
    expect(layout.preview).toEqual({ left: 0, top: 73, width: 669, height: 487 });
    // The surface under it has no height, and the divider is not there to move.
    expect(layout.primary).toEqual({ left: 0, top: 560, width: 669, height: 0 });
    expect(layout.divider).toMatchObject({ position: 560, min: 560, max: 560, held: true });
    // With room for both, the field's pane changes nothing.
    const tall = page({ width: 834, height: 1194 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 }, choice: { side: true, stacked: true }, keyboardTop: 850 });
    expect(splitLayout({ ...tall, typingIn: "preview" })).toEqual(splitLayout({ ...tall, typingIn: "primary" }));
    expect(splitLayout(tall).primaryHidden).toBeUndefined();
  });

  test("typing with room to spare keeps both panes above the keyboard", () => {
    const tall = page({ width: 834, height: 1194 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 }, choice: { side: true, stacked: true }, keyboardTop: 850 });
    const layout = splitLayout(tall);
    expect(layout.arrangement).toBe("stacked");
    // The stored centre line (597) would leave Chat 253 px: the divider gives it 300.
    expect(layout.divider!.position).toBe(550);
    expect(layout.primary).toEqual({ left: 0, top: 550, width: 834, height: 300 });
  });
});

describe("a reported fold", () => {
  const landscape = (changes: Partial<SplitInput> = {}) => page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 }, ...changes });

  test("half-open like a book: each pane takes a segment, whatever ratio is stored", () => {
    const layout = splitLayout(landscape({ ratios: { side: 0.3, stacked: 0.5 }, segments: [{ left: 0, top: 0, width: 470, height: 669 }, { left: 481, top: 0, width: 470, height: 669 }] }));
    expect(layout.arrangement).toBe("side");
    expect(layout.primary).toMatchObject({ left: 0, width: 470 });
    expect(layout.preview).toMatchObject({ left: 481, width: 386 });
    expect(layout.divider).toMatchObject({ position: 470, held: true });
  });

  test("half-open like a laptop: Preview in the top segment, the surface in the bottom one", () => {
    // The device's own numbers: the page rests at 0.75, and the bar reserves 101.33 px.
    const laptop = (segments: SplitInput["segments"]) => splitLayout({ ...DUO.unfoldedLandscape, choice: { side: true, stacked: true }, segments });
    const layout = laptop([{ left: 0, top: 0, width: 1268, height: 440 }, { left: 0, top: 452, width: 1268, height: 440 }]);
    expect(layout.roomy).toBe("stacked");
    expect(layout.preview).toMatchObject({ top: 0, height: 440 });
    expect(layout.primary?.top).toBe(452);
    expect(layout.primary?.height).toBeCloseTo(892 - 452 - 101.33, 5);
    expect(layout.divider).toMatchObject({ position: 440, held: true });
  });

  test("a stacked hinge with less than a pane's minimum on one side leaves one surface", () => {
    const tall = (segments: SplitInput["segments"]) => splitLayout(page({ width: 850, height: 1200 }, { choice: { side: true, stacked: true }, segments }));
    // 214 px between the hinge and the bar: not a pane.
    const shortBelow = tall([{ left: 0, top: 0, width: 850, height: 890 }, { left: 0, top: 930, width: 850, height: 270 }]);
    expect(shortBelow).toMatchObject({ roomy: "stacked", on: true, arrangement: "off", single: "fold", preview: null, divider: null });
    expect(shortBelow.primary).toEqual({ left: 0, top: 0, width: 850, height: 1200 - BAR });
    // The same above it, where a top inset takes part of the first segment.
    const shortAbove = splitLayout(page({ width: 850, height: 1200 }, {
      insets: { top: 60, right: 0, bottom: 0, left: 0 }, choice: { side: true, stacked: true },
      segments: [{ left: 0, top: 0, width: 850, height: 370 }, { left: 0, top: 400, width: 850, height: 800 }],
    }));
    expect(shortAbove).toMatchObject({ arrangement: "off", single: "fold" });
    // Exactly the minimum on the short side is a pane.
    expect(tall([{ left: 0, top: 0, width: 850, height: 780 }, { left: 0, top: 824, width: 850, height: 376 }])).toMatchObject({ arrangement: "stacked", single: null, primary: { top: 824, height: 320 } });
    // The laptop posture on a display 669 px tall leaves 240 px under the hinge: one surface.
    expect(splitLayout(landscape({ choice: { side: true, stacked: true }, segments: [{ left: 0, top: 0, width: 951, height: 330 }, { left: 0, top: 339, width: 951, height: 330 }] }))).toMatchObject({ roomy: "stacked", arrangement: "off", single: "fold" });
  });

  test("typing keeps the divider on the hinge while each pane has 300 px on its own side", () => {
    // Two screens one above the other with a 50 px hinge, and the keyboard on the lower one.
    const segments = [{ left: 0, top: 0, width: 834, height: 575 }, { left: 0, top: 625, width: 834, height: 569 }];
    const hinged = (keyboardTop: number, typingIn?: "primary" | "preview") =>
      splitLayout(page({ width: 834, height: 1194 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 }, choice: { side: true, stacked: true }, segments, keyboardTop, typingIn }));
    const roomy = hinged(990);
    expect(roomy.arrangement).toBe("stacked");
    expect(roomy.preview).toMatchObject({ top: 24, height: 551 });
    expect(roomy.primary).toMatchObject({ top: 625, height: 365 });
    expect(roomy.divider).toMatchObject({ position: 575, held: true });
    // 250 px left under the hinge: the surface takes the visible area, and no pane is drawn across the hinge.
    expect(hinged(875)).toMatchObject({ arrangement: "off", single: "keyboard", preview: null });
    expect(hinged(875, "preview")).toMatchObject({ arrangement: "stacked", primaryHidden: true });
  });

  test("the hinge stays where it is on the page when the keyboard moves the visible area down it", () => {
    // The same two screens, reported in the page's coordinates. The keyboard
    // leaves 950 px visible, starting 100 px down the page.
    const reported = [{ left: 0, top: 0, width: 834, height: 575 }, { left: 0, top: 625, width: 834, height: 569 }];
    const visualTop = 100;
    const layout = splitLayout(page({ width: 834, height: 1194 }, {
      insets: { top: 24, right: 0, bottom: 20, left: 0 }, choice: { side: true, stacked: true },
      segments: segmentsFromVisibleTop(reported, visualTop), keyboardTop: 950,
    }));
    expect(layout.arrangement).toBe("stacked");
    // Measured from the visible area's top, as every pane is with a keyboard up: back on the page, 575 and 625.
    expect(layout.divider!.position + visualTop).toBe(575);
    expect(layout.primary.top + visualTop).toBe(625);
    expect(layout.primary.top + layout.primary.height).toBe(950);
    expect(segmentsFromVisibleTop(undefined, visualTop)).toBeUndefined();
  });

  test("opened flat again, the stored ratio applies", () => {
    expect(splitLayout(landscape({ ratios: { side: 0.4, stacked: 0.5 } })).divider).toMatchObject({ position: 0.4 * 951, held: false });
    expect(splitLayout(landscape({ ratios: { side: 0.4, stacked: 0.5 }, segments: [{ left: 0, top: 0, width: 951, height: 669 }] })).divider).toMatchObject({ position: 0.4 * 951, held: false });
  });

  test("a single surface still fills the usable area across a fold", () => {
    const layout = splitLayout(landscape({ choice: { side: false, stacked: false }, segments: [{ left: 0, top: 0, width: 470, height: 669 }, { left: 481, top: 0, width: 470, height: 669 }] }));
    expect(layout.arrangement).toBe("off");
    expect(layout.primary).toEqual({ left: 0, top: 0, width: 867, height: 579 });
  });

  test("a side hinge with less than a pane's minimum on one side leaves one surface", () => {
    const wide = (segments: SplitInput["segments"]) => splitLayout(page({ width: 1000, height: 650 }, { segments }));
    // 240 px left of the hinge: not a pane, and the divider never leaves the hinge.
    const narrowLeft = wide([{ left: 0, top: 0, width: 240, height: 650 }, { left: 280, top: 0, width: 720, height: 650 }]);
    expect(narrowLeft).toMatchObject({ roomy: "side", on: true, arrangement: "off", single: "fold", preview: null, divider: null });
    expect(narrowLeft.primary).toEqual({ left: 0, top: 0, width: 1000, height: 650 - BAR });
    // The same on the other side, where an inset takes part of the far segment.
    const narrowRight = splitLayout(page({ width: 1000, height: 650 }, {
      insets: { top: 0, right: 84, bottom: 0, left: 0 },
      segments: [{ left: 0, top: 0, width: 580, height: 650 }, { left: 620, top: 0, width: 380, height: 650 }],
    }));
    expect(narrowRight).toMatchObject({ arrangement: "off", single: "fold" });
    // Exactly the minimum on the short side is a pane.
    expect(wide([{ left: 0, top: 0, width: 320, height: 650 }, { left: 360, top: 0, width: 640, height: 650 }])).toMatchObject({ arrangement: "side", single: null, primary: { width: 320 }, preview: { left: 360, width: 640 } });
  });

  test("a held divider's range is the one place it can be", () => {
    const side = splitLayout(landscape({ segments: [{ left: 0, top: 0, width: 470, height: 669 }, { left: 481, top: 0, width: 470, height: 669 }] }));
    expect(side.divider).toMatchObject({ position: 470, min: 470, max: 470, held: true });
    // A hinge off the middle of a stack: the range follows it.
    const stacked = splitLayout(page({ width: 850, height: 1200 }, { choice: { side: true, stacked: true }, segments: [{ left: 0, top: 0, width: 850, height: 400 }, { left: 0, top: 440, width: 850, height: 760 }] }));
    expect(stacked.divider).toMatchObject({ position: 400, min: 400, max: 400, held: true });
  });

  test("a keyboard that leaves exactly two typing panes holds the divider where it is", () => {
    // 600 px above the keyboard and 300 for each pane: one place, and nothing to drag it to.
    const layout = splitLayout(page({ width: 800, height: 1000 }, { choice: { side: true, stacked: true }, keyboardTop: 600 }));
    expect(layout.arrangement).toBe("stacked");
    expect(layout.divider).toMatchObject({ position: 300, min: 300, max: 300, held: true });
    // One pixel more is a range, and the divider moves in it.
    expect(splitLayout(page({ width: 800, height: 1000 }, { choice: { side: true, stacked: true }, keyboardTop: 601 })).divider).toMatchObject({ min: 300, max: 301, held: false });
  });

  test("segments do not make a phone-sized viewport split", () => {
    expect(splitLayout(page({ width: 466, height: 678 }, { segments: [{ left: 0, top: 0, width: 466, height: 339 }, { left: 0, top: 339, width: 466, height: 339 }] })).roomy).toBeNull();
  });
});

describe("a docked media player", () => {
  const portrait = (changes: Partial<SplitInput> = {}) =>
    page({ width: 669, height: 951 }, { insets: { top: 73, right: 0, bottom: 34, left: 0 }, activeTab: "files", choice: { side: true, stacked: true }, ...changes });

  test("stacked: the panes end at the dock's top, and the lower one keeps its 320 px", () => {
    // The bar reserves 90 px and the dock sits on it: 100 px tall, its top at 761.
    const layout = splitLayout(portrait({ dock: 100 }));
    expect(layout.arrangement).toBe("stacked");
    // The centre line (475.5) would leave Files 285.5 px above the dock.
    expect(layout.divider).toMatchObject({ position: 441, min: 393, max: 441, held: false });
    expect(layout.preview).toEqual({ left: 0, top: 73, width: 669, height: 368 });
    expect(layout.primary).toEqual({ left: 0, top: 441, width: 669, height: 320 });
    expect(layout.usable).toMatchObject({ top: 73, height: 688 });
  });

  test("stacked: an expanded dock that leaves under two panes splits what is left, the divider between them", () => {
    const layout = splitLayout(portrait({ dock: 400 }));
    // 388 px from the status band to the dock.
    expect(layout).toMatchObject({ roomy: "stacked", on: true, arrangement: "stacked", single: null });
    expect(layout.preview).toEqual({ left: 0, top: 73, width: 669, height: 194 });
    expect(layout.primary).toEqual({ left: 0, top: 267, width: 669, height: 194 });
    // Nowhere to move it to: it is held there, as a fold holds one.
    expect(layout.divider).toMatchObject({ position: 267, min: 267, max: 267, held: true });
    // No stored ratio moves it out of that.
    expect(splitLayout(portrait({ dock: 400, ratios: { side: 0.5, stacked: 0.9 } })).divider!.position).toBe(267);
    // With room for both floors it moves again.
    expect(splitLayout(portrait({ dock: 100 })).divider!.held).toBe(false);
  });

  test("the dock does not change what the viewport has room for", () => {
    expect(splitLayout(portrait({ dock: 700 }))).toMatchObject({ roomy: "stacked", on: true });
    expect(splitLayout(portrait({ dock: 0 }))).toEqual(splitLayout(portrait()));
  });

  test("typing: the dock sits on the keyboard, and what is left above it decides whether Preview stays", () => {
    // 700 px visible and a 100 px dock: 527 px for the panes, under two of 300.
    const cramped = splitLayout(portrait({ activeTab: "chat", keyboardTop: 700, dock: 100 }));
    expect(cramped).toMatchObject({ arrangement: "off", single: "keyboard", preview: null });
    expect(cramped.primary).toEqual({ left: 0, top: 73, width: 669, height: 527 });
    expect(splitLayout(portrait({ activeTab: "chat", keyboardTop: 700 })).arrangement).toBe("stacked");
  });

  test("side by side: both panes end at the dock, above a bottom bar and beside a rail", () => {
    const landscape = (changes: Partial<SplitInput> = {}) => page({ width: 951, height: 669 }, { insets: { top: 0, right: 84, bottom: 34, left: 0 }, dock: 100, ...changes });
    const bar = splitLayout(landscape());
    expect(bar.primary).toMatchObject({ top: 0, height: 479 });
    expect(bar.preview).toMatchObject({ top: 0, height: 479 });
    // A rail takes no height. The dock sits on the bottom inset, which the rail pads by.
    const rail = splitLayout(landscape({ tabBar: { placement: "rail-right", size: 34 } }));
    expect(rail.primary).toMatchObject({ top: 0, height: 535 });
    expect(rail.preview).toMatchObject({ top: 0, height: 535 });
  });

  test("a fold holds the divider under a dock that leaves the lower pane 320 px, and a taller one leaves the active surface alone", () => {
    const segments = [{ left: 0, top: 0, width: 834, height: 575 }, { left: 0, top: 625, width: 834, height: 569 }];
    const hinged = (dock: number) =>
      splitLayout(page({ width: 834, height: 1194 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 }, choice: { side: true, stacked: true }, segments, dock }));
    // The bar reserves 76 px: a 100 px dock starts at 1018, 393 px under the hinge.
    const compact = hinged(100);
    expect(compact.divider).toMatchObject({ position: 575, held: true });
    expect(compact.primary).toMatchObject({ top: 625, height: 393 });
    // A 250 px dock starts at 868 and leaves 243 px under the hinge. No pane
    // crosses a hinge, so there is one surface, from 24 to the dock.
    const expanded = hinged(250);
    expect(expanded).toMatchObject({ roomy: "stacked", on: true, arrangement: "off", single: "fold", preview: null, divider: null });
    expect(expanded.primary).toEqual({ left: 0, top: 24, width: 834, height: 844 });
    // A dock taller than the lower screen: the same, in what is left above it.
    expect(hinged(500)).toMatchObject({ arrangement: "off", single: "fold", primary: { top: 24, height: 594 } });
    // Typing is the keyboard's rule, dock or no dock.
    const typing = splitLayout(page({ width: 834, height: 1194 }, { insets: { top: 24, right: 0, bottom: 20, left: 0 }, choice: { side: true, stacked: true }, segments, dock: 100, keyboardTop: 990 }));
    expect(typing).toMatchObject({ arrangement: "off", single: "keyboard" });
  });
});

describe("the divider's stored ratio", () => {
  const divider = { min: 320, max: 547, centre: 475.5 };

  test("a release near the centre line snaps to it", () => {
    expect(ratioForDivider(470, divider, 951)).toBe(0.5);
    expect(ratioForDivider(491, divider, 951)).toBe(0.5);
    expect(ratioForDivider(440, divider, 951)).toBeCloseTo(440 / 951);
  });

  test("a release past a minimum pane is held at it", () => {
    expect(ratioForDivider(100, divider, 951)).toBeCloseTo(320 / 951);
    expect(ratioForDivider(900, divider, 951)).toBeCloseTo(547 / 951);
  });
});

describe("stored choices and ratios", () => {
  test("defaults: on side by side, off stacked, the divider on the centre line", () => {
    expect(readSplitChoice(null)).toEqual({ side: true, stacked: false });
    expect(readSplitRatios(null)).toEqual({ side: 0.5, stacked: 0.5 });
  });

  test("a round trip", () => {
    expect(readSplitChoice(JSON.stringify({ side: false, stacked: true }))).toEqual({ side: false, stacked: true });
    expect(readSplitRatios(JSON.stringify({ side: 0.4, stacked: 0.62 }))).toEqual({ side: 0.4, stacked: 0.62 });
  });

  test("anything unusable falls back to the default, field by field", () => {
    expect(readSplitChoice("not json")).toEqual({ side: true, stacked: false });
    expect(readSplitChoice(JSON.stringify({ side: "yes", stacked: true }))).toEqual({ side: true, stacked: true });
    expect(readSplitChoice("null")).toEqual({ side: true, stacked: false });
    expect(readSplitRatios(JSON.stringify({ side: 4, stacked: "0.3" }))).toEqual({ side: 0.5, stacked: 0.5 });
    expect(readSplitRatios(JSON.stringify({ side: 0, stacked: 0.7 }))).toEqual({ side: 0.5, stacked: 0.7 });
  });
});
