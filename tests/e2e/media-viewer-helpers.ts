// Driving media zoom from any surface (the preview's media, chat's visuals
// and attachments): the shared fullscreen viewer (src/zoom/viewer.ts), and
// the pointer, touch and wheel input both it and inline zoom take.

import { crc32, deflateSync } from "node:zlib";
import { expect, type CDPSession, type Locator, type Page } from "@playwright/test";

import { PAN_KEEP_VISIBLE } from "../../src/zoom/transform";
import { afterAnimationFrames } from "./sync-helpers";
import { readStageTransform, type StageTransform } from "./transform-helpers";

export const viewerDialog = (page: Page) => page.locator("dialog.media-viewer");

// Open, with the media in and fitted; returns the fitted transform.
export async function expectViewerOpen(page: Page): Promise<StageTransform> {
  await expect(viewerDialog(page)).toHaveAttribute("open", "");
  // An image is fitted only once it has loaded; until then the stage has no state.
  await expect(page.locator(".media-viewer-stage")).toHaveAttribute("data-zoom-state", /./);
  const fitted = await readStageTransform(page);
  expect(fitted).not.toBeNull();
  return fitted!;
}

// Tap the Preview's rendered diagram, shown, to open it in the viewer.
export async function tapDiagramOpen(page: Page): Promise<void> {
  const trigger = page.locator("#preview .mermaid-trigger");
  await expect(trigger).toBeVisible();
  await trigger.tap();
  await expectViewerOpen(page);
}

// Closed, or never opened (the dialog is created on first open).
export async function expectViewerClosed(page: Page): Promise<void> {
  await expect(page.locator("dialog.media-viewer[open]")).toHaveCount(0);
}

// A point on the empty backdrop: the middle of the widest gap left, right or
// above the media (below it is the toolbar).
export async function backdropPoint(page: Page): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(() => {
    const viewport = document.querySelector(".media-viewer-viewport")!.getBoundingClientRect();
    const stage = document.querySelector(".media-viewer-stage")!.getBoundingClientRect();
    // The chrome is not backdrop: the gap above the media starts below the
    // caption, the one below it ends above the toolbar, and every candidate
    // point must lie in the viewport and off the caption and the toolbar.
    const chrome = Array.from(document.querySelectorAll<HTMLElement>(".media-viewer-caption, .media-viewer-toolbar"))
      .filter(element => !element.hidden)
      .map(element => element.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0);
    const caption = document.querySelector<HTMLElement>(".media-viewer-caption")!;
    const above = caption.hidden ? viewport.top : Math.max(viewport.top, caption.getBoundingClientRect().bottom);
    const below = Math.min(viewport.bottom, document.querySelector(".media-viewer-toolbar")!.getBoundingClientRect().top);
    const gaps = [
      { size: stage.left - viewport.left, x: (viewport.left + stage.left) / 2, y: stage.top + stage.height / 2 },
      { size: viewport.right - stage.right, x: (stage.right + viewport.right) / 2, y: stage.top + stage.height / 2 },
      { size: stage.top - above, x: stage.left + stage.width / 2, y: (above + stage.top) / 2 },
      { size: below - stage.bottom, x: stage.left + stage.width / 2, y: (stage.bottom + below) / 2 },
    ];
    const clear = ({ x, y }: { x: number; y: number }) =>
      x > viewport.left && x < viewport.right && y > viewport.top && y < viewport.bottom &&
      chrome.every(rect => x < rect.left || x > rect.right || y < rect.top || y > rect.bottom);
    return gaps.filter(clear).sort((a, b) => b.size - a.size)[0] ?? { size: 0, x: 0, y: 0 };
  });
  expect(point.size).toBeGreaterThan(12);
  return { x: point.x, y: point.y };
}

// The short views every viewer surface holds its chrome's invariants across
// (expectShortViewerInvariants): each root font size, safe-area inset and
// view height, the media viewer's tests and chat's alike.
export const SHORT_VIEWS: { rootFont: number; inset: number; height: number }[] = [16, 16.25, 20, 24].flatMap(rootFont =>
  [0, 14].flatMap(inset => [60, 100].map(height => ({ rootFont, inset, height }))));

// A very short view's layout, as the spec promises it, for a viewer shown
// in a view `height` CSS px tall above a bottom safe-area inset `inset` px
// tall (the helper sets both, and the root font size `rootFont`), on a
// `pointer` of either kind:
// - every control is whole, at least its floor square (44px on a coarse
//   pointer, else 2rem but never above 44px, a fractional floor included),
//   inside the view and
//   above the inset when scrolled into the toolbar's view;
// - the toolbar lies inside the view and above the inset;
// - a caption shows at least one whole line, inside the view;
// - and where the height above the inset has room for the caption's band
//   and a row of controls at their floor, the caption and the toolbar do not
//   overlap (with less, the toolbar comes first and may sit over it).
export async function expectShortViewerInvariants(
  page: Page,
  { rootFont, inset, height, pointer = "coarse" }: { rootFont: number; inset: number; height: number; pointer?: "coarse" | "fine" },
): Promise<void> {
  // One style element, replaced on each call, so a page can check several views in turn.
  await page.evaluate(() => document.querySelectorAll("style[data-short-view]").forEach(style => style.remove()));
  await page.addStyleTag({
    content: `html { font-size: ${rootFont}px !important; } .media-viewer-toolbar, .media-viewer-caption { --media-viewer-safe-bottom: ${inset}px !important; }`,
  });
  await page.evaluate(() => document.head.lastElementChild?.setAttribute("data-short-view", ""));
  await page.setViewportSize({ width: 320, height });
  await afterAnimationFrames(page);
  const { problems: report, floor } = await page.evaluate(({ inset, height, pointer }) => {
    const problems: string[] = [];
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    // A control's floor: 44px on a coarse pointer, else 2rem, never above
    // 44px; a row of whole-pixel controls at least that needs it rounded up.
    const floor = pointer === "coarse" ? 44 : Math.min(2 * rem, 44);
    const row = Math.ceil(floor - 1e-6);
    const toolbar = document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
    const caption = document.querySelector<HTMLElement>(".media-viewer-caption")!;
    const bar = toolbar.getBoundingClientRect();
    if (bar.top < -0.5 || bar.bottom > height - inset + 0.5) problems.push(`toolbar ${bar.top}–${bar.bottom} outside 0–${height - inset}`);
    if (!caption.hidden) {
      const style = getComputedStyle(caption);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const edges = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"] as const;
      const line = lineHeight + edges.reduce((sum, edge) => sum + Number.parseFloat(style[edge]), 0);
      const box = caption.getBoundingClientRect();
      const shown = caption.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
      if (shown < lineHeight - 0.5) problems.push(`caption shows ${shown}px, under one ${lineHeight}px line`);
      if (box.top < -0.5 || box.bottom > height + 0.5) problems.push(`caption ${box.top}–${box.bottom} outside the view`);
      // The caption's band: its top margin, one line, and the gap below it.
      const band = 0.75 * rem + line + 0.25 * rem;
      if (height - inset - band >= row && box.bottom > bar.top + 0.5) problems.push(`caption ${box.top}–${box.bottom} overlaps the toolbar from ${bar.top}`);
    }
    return { problems, floor };
  }, { inset, height, pointer });
  const above = { left: -Infinity, top: 0, right: Infinity, bottom: height - inset };
  for (const { name, box, scrollport } of await controlsScrolledIntoView(page)) {
    if (box.width < floor - 0.01 || box.height < floor - 0.01) report.push(`${name} ${box.width}×${box.height}, under ${floor}`);
    if (!within(box, above)) report.push(`${name} ${box.top}–${box.bottom} outside 0–${height - inset}`);
    if (!within(box, scrollport)) report.push(`${name} not whole in the toolbar`);
  }
  expect(report).toEqual([]);
}

// Pin the viewer's chrome to known boxes, so a test knows the stretch of
// the view it leaves clear: the caption across the top `caption` px tall
// (omitted: as it is), the toolbar across the bottom `toolbar` px tall.
export async function pinViewerChrome(page: Page, { caption, toolbar }: { caption?: number; toolbar: number }): Promise<void> {
  const pin = (selector: string, edge: "top" | "bottom", height: number) =>
    `${selector} { ${edge}: 0 !important; height: ${height}px !important; max-height: ${height}px !important; min-height: ${height}px !important; box-sizing: border-box !important; }`;
  await page.addStyleTag({ content: [pin(".media-viewer-toolbar", "bottom", toolbar), caption === undefined ? "" : pin(".media-viewer-caption", "top", caption)].join("\n") });
}

// Panned by keys as far as it goes up, then down, the viewer's media keeps
// exactly the kept margin in the clear stretch `top`–`bottom` (client px)
// the chrome leaves: PAN_KEEP_VISIBLE, or all of the media, or all of the
// stretch, whichever is least.
export async function expectPanKeepsStripShown(page: Page, top: number, bottom: number): Promise<void> {
  for (const key of ["Shift+ArrowUp", "Shift+ArrowDown"]) {
    for (let step = 0; step < 12; step += 1) await page.keyboard.press(key);
    await expect(page.locator(".media-viewer-stage")).not.toHaveAttribute("data-zoom-pending");
    const { shown, mediaHeight } = await mediaShownBetween(page, top, bottom);
    expect(Math.abs(shown - Math.min(PAN_KEEP_VISIBLE, mediaHeight, bottom - top)), `${key}: ${shown}px shown`).toBeLessThanOrEqual(1);
  }
}

// How much of the viewer's media shows between `top` and `bottom` (client
// px), and how tall the media is.
async function mediaShownBetween(page: Page, top: number, bottom: number): Promise<{ shown: number; mediaHeight: number }> {
  const media = (await page.locator(".media-viewer-stage").boundingBox())!;
  return { shown: Math.max(0, Math.min(media.y + media.height, bottom) - Math.max(media.y, top)), mediaHeight: media.height };
}

// Touch pointer events as the viewer's viewport receives them, the whole
// sequence in ONE page evaluation: a double-tap is classified from
// `event.timeStamp` against a 300ms window, so separate round-trips would
// measure the harness's latency, not the viewer, and stop pairing on a
// loaded runner. `isPrimary` matters: the second finger is not primary.
export type TouchStep = ["pointerdown" | "pointermove" | "pointerup", number, number, number];

export async function touchSequence(page: Page, steps: TouchStep[]): Promise<void> {
  await page.evaluate(sequence => {
    const viewport = document.querySelector<HTMLElement>(".media-viewer-viewport");
    if (!viewport) throw new Error("no viewer viewport");
    for (const [type, pointerId, x, y] of sequence) {
      viewport.dispatchEvent(
        new PointerEvent(type, {
          pointerId,
          pointerType: "touch",
          isPrimary: pointerId === 1,
          clientX: x,
          clientY: y,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  }, steps);
}

// One touch pointer event (see touchSequence).
export function touchPointer(page: Page, ...step: TouchStep): Promise<void> {
  return touchSequence(page, [step]);
}

// The centre of the media in the viewer.
export async function viewerMediaPoint(page: Page): Promise<Point> {
  return centreOf(page.locator(".media-viewer-stage"));
}

// A client-space box, and the tolerance every containment check here allows
// for sub-pixel layout.
type Box = { left: number; top: number; right: number; bottom: number };
const EDGE_TOLERANCE = 0.5;

function within(inner: Box, outer: Box): boolean {
  return inner.left >= outer.left - EDGE_TOLERANCE && inner.top >= outer.top - EDGE_TOLERANCE &&
    inner.right <= outer.right + EDGE_TOLERANCE && inner.bottom <= outer.bottom + EDGE_TOLERANCE;
}

// The visible viewport: the area a reader pinch-zoomed into, or the whole
// window.
function visibleViewport(page: Page): Promise<Box> {
  return page.evaluate(() => {
    const vv = window.visualViewport;
    return vv
      ? { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
      : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  });
}

// Each viewer control as it shows once scrolled into the toolbar's view: its
// box, and the toolbar's scrollport (its box inside the border) then. The
// toolbar is scrolled back to its top afterwards.
async function controlsScrolledIntoView(page: Page): Promise<{ name: string | null; box: Box & { width: number; height: number }; scrollport: Box }[]> {
  return page.evaluate(() => {
    const toolbar = document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
    const controls = Array.from(toolbar.querySelectorAll<HTMLElement>("button")).map(button => {
      toolbar.scrollTop = button.offsetTop;
      const rect = button.getBoundingClientRect();
      const bar = toolbar.getBoundingClientRect();
      const top = bar.top + toolbar.clientTop;
      const left = bar.left + toolbar.clientLeft;
      return {
        name: button.getAttribute("aria-label"),
        box: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
        scrollport: { left, top, right: left + toolbar.clientWidth, bottom: top + toolbar.clientHeight },
      };
    });
    toolbar.scrollTop = 0;
    return controls;
  });
}

// The viewer's controls as laid out now: the toolbar's box, each control's
// box with its name and whether it is the close control, the dialog's
// height and the visible viewport's size; null while no viewer is open.
// The one reader for every suite that checks where the controls lie.
export type ViewerControlsGeometry = {
  toolbar: Box;
  controls: (Box & { name: string | null; close: boolean; width: number; height: number })[];
  dialogHeight: number;
  visualWidth: number;
  visualHeight: number;
};
export async function viewerControlsGeometry(page: Page): Promise<ViewerControlsGeometry | null> {
  return page.evaluate(() => {
    const toolbar = document.querySelector<HTMLElement>(".media-viewer-toolbar");
    const dialog = document.querySelector<HTMLElement>("dialog.media-viewer");
    if (!toolbar || !dialog) return null;
    const box = (rect: DOMRect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    return {
      toolbar: box(toolbar.getBoundingClientRect()),
      controls: Array.from(toolbar.querySelectorAll<HTMLElement>("button")).map(button => {
        const rect = button.getBoundingClientRect();
        return { name: button.getAttribute("aria-label"), close: button.classList.contains("media-viewer-close"), width: rect.width, height: rect.height, ...box(rect) };
      }),
      dialogHeight: dialog.getBoundingClientRect().height,
      visualWidth: window.visualViewport?.width ?? window.innerWidth,
      visualHeight: window.visualViewport?.height ?? window.innerHeight,
    };
  });
}

// Every viewer control lies inside the visible viewport and inside the
// toolbar, whose box is what keeps the controls clear of the device's safe
// areas.
export async function expectViewerControlsVisible(page: Page): Promise<void> {
  const visible = await visibleViewport(page);
  const layout = (await viewerControlsGeometry(page))!;
  expect(layout.controls.length).toBeGreaterThan(0);
  for (const control of layout.controls) {
    expect(within(control, visible), `${control.name} ${JSON.stringify(control)} in ${JSON.stringify(visible)}`).toBe(true);
    expect(within(control, layout.toolbar), `${control.name} ${JSON.stringify(control)} in toolbar ${JSON.stringify(layout.toolbar)}`).toBe(true);
  }
}

// In a viewer too short for its chrome, every control and the whole caption
// stay reachable: the toolbar and the caption lie inside the visible viewport
// without overlapping, each control can be scrolled into the toolbar's view,
// and a caption longer than its share scrolls to its last line.
export async function expectViewerChromeReachable(page: Page): Promise<void> {
  const visible = await visibleViewport(page);
  const { problems, toolbar, caption } = await page.evaluate(visible => {
    const box = (rect: DOMRect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, height: rect.height });
    const toolbar = document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
    const caption = document.querySelector<HTMLElement>(".media-viewer-caption")!;
    const toolbarBox = toolbar.getBoundingClientRect();
    const problems: string[] = [];
    // The shares (styles.css): of the room between the two margins (1.75rem
    // here, with no safe areas or page zoom), the toolbar takes at most three
    // fifths, never less than one row; the caption at most a third, never
    // more than the toolbar leaves.
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const room = visible.bottom - visible.top - 1.75 * rem;
    const toolbarStyle = getComputedStyle(toolbar);
    const edges = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"] as const;
    const row = Math.max(...Array.from(toolbar.querySelectorAll<HTMLElement>("button")).map(button => button.offsetHeight)) +
      edges.reduce((sum, edge) => sum + Number.parseFloat(toolbarStyle[edge]), 0);
    if (toolbarBox.height > Math.max(row, room * 0.6) + 1) problems.push(`toolbar ${toolbarBox.height}px over its share of ${room}px`);
    if (toolbarBox.height < Math.min(row, toolbar.scrollHeight) - 1) problems.push(`toolbar ${toolbarBox.height}px under one row (${row}px)`);
    if (!caption.hidden) {
      // Never less than one full line, whatever the share.
      const captionStyle = getComputedStyle(caption);
      const lineHeight = Number.parseFloat(captionStyle.lineHeight);
      const line = lineHeight + edges.reduce((sum, edge) => sum + Number.parseFloat(captionStyle[edge]), 0);
      const share = Math.max(line, Math.min(room / 3, room - row - 0.25 * rem));
      const height = caption.getBoundingClientRect().height;
      if (height > share + 1) problems.push(`caption ${height}px over its share (${share}px of ${room}px)`);
      const shown = caption.clientHeight - Number.parseFloat(captionStyle.paddingTop) - Number.parseFloat(captionStyle.paddingBottom);
      if (shown < lineHeight - 0.5) problems.push(`caption shows ${shown}px, under one ${lineHeight}px line`);
    }
    if (!caption.hidden && caption.scrollHeight > caption.clientHeight) {
      const style = getComputedStyle(caption);
      if (style.overflowY !== "auto" || style.pointerEvents === "none") problems.push(`a caption longer than its box cannot scroll (${style.overflowY}, ${style.pointerEvents})`);
      caption.scrollTop = caption.scrollHeight;
      if (Math.abs(caption.scrollTop + caption.clientHeight - caption.scrollHeight) > 1) problems.push("the caption's last line is out of reach");
      caption.scrollTop = 0;
    }
    return { problems, toolbar: box(toolbarBox), caption: caption.hidden ? null : box(caption.getBoundingClientRect()) };
  }, visible);
  if (!within(toolbar, visible)) problems.push(`toolbar ${JSON.stringify(toolbar)} outside ${JSON.stringify(visible)}`);
  for (const control of await controlsScrolledIntoView(page)) {
    if (!within(control.box, control.scrollport) || !within(control.box, visible)) problems.push(`${control.name} unreachable at ${JSON.stringify(control.box)}`);
  }
  if (caption) {
    if (!within(caption, visible)) problems.push(`caption ${JSON.stringify(caption)} outside ${JSON.stringify(visible)}`);
    if (caption.bottom > toolbar.top + EDGE_TOLERANCE) problems.push("caption runs under the toolbar");
  }
  expect(problems).toEqual([]);
}

// --- Fixtures -------------------------------------------------------------------

// A width × height checkerboard PNG, for raster media of a known size.
export function checkerboardPng(width: number, height: number, cell = 40): Buffer {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dark = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0;
      raw.fill(dark ? 0x34 : 0xdc, y * row + 1 + x * 3, y * row + 4 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- Input ---------------------------------------------------------------------

export type Point = { x: number; y: number };

export async function centreOf(locator: Locator): Promise<Point> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export async function mouseDrag(page: Page, from: Point, dx: number, dy: number): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 3 });
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 3 });
  await page.mouse.up();
}

// One finger dragged by (dx, dy), through CDP: Playwright's touchscreen only taps.
export async function touchDrag(cdp: CDPSession, from: Point, dx: number, dy: number, steps = 8): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...from, id: 1 }] });
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: from.x + (dx * step) / steps, y: from.y + (dy * step) / steps, id: 1 }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

// Two fingers on either side of `centre`, `from` px apart, spreading to `to`.
export async function pinch(cdp: CDPSession, centre: Point, from: number, to: number, steps = 6): Promise<void> {
  const points = (gap: number) => [
    { x: centre.x - gap / 2, y: centre.y, id: 1 },
    { x: centre.x + gap / 2, y: centre.y, id: 2 },
  ];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(from) });
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(from + ((to - from) * step) / steps) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

// Record, from now on, whether each wheel event reaching the window had its
// default prevented. Returns a reader of the record so far.
export async function recordWheels(page: Page): Promise<() => Promise<boolean[]>> {
  await page.evaluate(() => {
    const scope = window as unknown as { __wheels: boolean[] };
    scope.__wheels = [];
    // Bubble phase on window: sees whether anything nearer prevented it.
    window.addEventListener("wheel", event => scope.__wheels.push(event.defaultPrevented), { passive: true });
  });
  return () => page.evaluate(() => (window as unknown as { __wheels: boolean[] }).__wheels);
}
