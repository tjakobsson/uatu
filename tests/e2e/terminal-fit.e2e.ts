import { expect, test } from "./fixtures";
import { openTerminal, typeInTerminal, waitForShell } from "./terminal-helpers";

// Coverage for fix-pane-fit-padding-clip: the rendered character grid
// (`.xterm-screen`) must fit entirely inside its pane host's clip box at any
// panel size. Regression: padding on `.terminal-pane-host` inflated
// FitAddon's measurement (computed height includes padding under border-box)
// so the grid gained one extra row that `overflow: hidden` cut in half at
// the pane edge.
//
// The panel's size is driven by the `--terminal-panel-height` /
// `--terminal-panel-width` custom properties on <html> — the same mechanism
// the drag resizer uses — so the sweep sets those directly with awkward odd
// pixel values and lets the ResizeObserver → fit() pipeline react.

async function bootWithTerminalCookie(
  page: import("@playwright/test").Page,
  request: import("@playwright/test").APIRequestContext,
): Promise<void> {
  await request.post("/__e2e/reset");
  const tokenResp = await request.get("/__e2e/terminal-token");
  const tokenBody = await tokenResp.json();
  if (!tokenBody.enabled) {
    test.skip(true, "terminal backend unavailable on this platform");
  }
  await page.goto(`/?t=${encodeURIComponent(tokenBody.token)}`);
  await page.evaluate(() => {
    try {
      window.sessionStorage.removeItem("uatu:terminal-visible");
      window.localStorage.clear();
    } catch {
      // best-effort
    }
  });
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

type FitReport = {
  pane: number;
  hostTop: number;
  hostBottom: number;
  hostLeft: number;
  hostRight: number;
  screenTop: number;
  screenBottom: number;
  screenLeft: number;
  screenRight: number;
  screenHeight: number;
};

function measureFits(page: import("@playwright/test").Page): Promise<FitReport[]> {
  return page.evaluate(() => {
    const hosts = Array.from(document.querySelectorAll(".terminal-pane-host"));
    return hosts.map((host, index) => {
      const screen = host.querySelector(".xterm-screen");
      const h = host.getBoundingClientRect();
      const s = screen ? screen.getBoundingClientRect() : new DOMRect(0, 0, 0, 0);
      return {
        pane: index,
        hostTop: h.top,
        hostBottom: h.bottom,
        hostLeft: h.left,
        hostRight: h.right,
        screenTop: s.top,
        screenBottom: s.bottom,
        screenLeft: s.left,
        screenRight: s.right,
        screenHeight: s.height,
      };
    });
  });
}

// The host's border box IS the clip box (`overflow: hidden`, no padding or
// border on the host). 1px epsilon absorbs subpixel rounding; the bug this
// guards against overflowed by a large fraction of a cell (~10-17px).
const EPSILON = 1;

async function expectGridFitsHosts(page: import("@playwright/test").Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const reports = await measureFits(page);
        if (reports.length === 0) return "no panes";
        for (const r of reports) {
          // Degenerate grid = vacuous pass; require a real grid first.
          if (r.screenHeight < 50) return `pane ${r.pane}: grid not rendered yet`;
          if (r.screenBottom > r.hostBottom + EPSILON) {
            return `pane ${r.pane}: screen bottom ${r.screenBottom} overflows host bottom ${r.hostBottom}`;
          }
          if (r.screenRight > r.hostRight + EPSILON) {
            return `pane ${r.pane}: screen right ${r.screenRight} overflows host right ${r.hostRight}`;
          }
          if (r.screenTop < r.hostTop - EPSILON) {
            return `pane ${r.pane}: screen top ${r.screenTop} above host top ${r.hostTop}`;
          }
          if (r.screenLeft < r.hostLeft - EPSILON) {
            return `pane ${r.pane}: screen left ${r.screenLeft} left of host left ${r.hostLeft}`;
          }
        }
        return "fits";
      },
      { message: "xterm screen must fit inside its pane host clip box" },
    )
    .toBe("fits");
}

async function setPanelSize(
  page: import("@playwright/test").Page,
  axis: "height" | "width",
  px: number,
): Promise<void> {
  await page.evaluate(
    ({ axis, px }) => {
      document.documentElement.style.setProperty(`--terminal-panel-${axis}`, `${px}px`);
    },
    { axis, px },
  );
}

// Awkward odd sizes on purpose: the regression fired whenever
// (height mod cellHeight) landed in the wrong window, ~75% of arbitrary
// positions at the default font.
const HEIGHT_SWEEP = [223, 241, 263, 287, 311];
const WIDTH_SWEEP = [317, 353, 389];

test.describe("terminal fit: grid never clips at pane edges", () => {
  test("bottom dock, single pane: grid fits across a height sweep", async ({
    page,
    request,
  }) => {
    await bootWithTerminalCookie(page, request);
    await openTerminal(page, { shell: false });
    for (const px of HEIGHT_SWEEP) {
      await setPanelSize(page, "height", px);
      await expectGridFitsHosts(page);
    }
  });

  test("bottom dock, split panes: both grids fit across a height sweep", async ({
    page,
    request,
  }) => {
    await bootWithTerminalCookie(page, request);
    await openTerminal(page, { shell: false });
    await page.locator("#terminal-split").click();
    await expect(page.locator(".terminal-pane-host")).toHaveCount(2);
    for (const px of HEIGHT_SWEEP) {
      await setPanelSize(page, "height", px);
      await expectGridFitsHosts(page);
    }
  });

  test("right dock, split panes: both grids fit across a width sweep", async ({
    page,
    request,
  }) => {
    await bootWithTerminalCookie(page, request);
    await openTerminal(page, { shell: false });
    await page.locator("#terminal-dock-toggle").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");
    await page.locator("#terminal-split").click();
    await expect(page.locator(".terminal-pane-host")).toHaveCount(2);
    for (const px of WIDTH_SWEEP) {
      await setPanelSize(page, "width", px);
      await expectGridFitsHosts(page);
    }
  });
});

// A pane names its grid in attach-ready, and the child sizes the PTY to it.
// A resize after that frame and before the reconstruction arrives is
// published once the pane is attached. It used to be recorded as sent while
// no socket could carry it, so the shell kept the attach-ready grid.
test("a panel resized while its attach is on the way gives the shell the new grid", async ({ page, request }) => {
  await bootWithTerminalCookie(page, request);
  let markAttachReady!: () => void;
  const attachReadySent = new Promise<void>(resolve => (markAttachReady = resolve));
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  // The child's frames wait until the panel has been resized, so the resize
  // lands between attach-ready and the reconstruction.
  await page.routeWebSocket(/\/api\/terminal\?/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (typeof message === "string" && message.includes('"attach-ready"')) markAttachReady();
      server.send(message);
    });
    server.onMessage(message => void released.then(() => ws.send(message)));
  });
  const rows = page.locator(".terminal-pane-host .xterm-rows > div");
  await page.locator("#terminal-toggle").click();
  await attachReadySent;
  const attachedRows = await rows.count();
  expect(attachedRows).toBeGreaterThan(0);
  await setPanelSize(page, "height", attachedRows > 14 ? 223 : 431);
  await expect.poll(() => rows.count()).not.toBe(attachedRows);
  const fittedRows = await rows.count();
  release();
  const host = await waitForShell(page);
  // printf builds the marker, so the echoed command line cannot match it.
  await typeInTerminal(page, "printf 'pty-%s-rows\\n' \"$(stty size | cut -d' ' -f1)\"");
  await expect(host).toContainText(`pty-${fittedRows}-rows`);
});

// Between a lost connection and the next attempt no socket is open, and a
// fit there is the grid the pane has. A pane remounted collapsed (a page
// suspend while minimized) names that grid in attach-ready. It used to keep
// the closed attempt's grid, so the PTY got a size the user had left.
test("a panel resized between attempts attaches the remounted pane at the new grid", async ({ page, request }) => {
  await bootWithTerminalCookie(page, request);
  const attachReadyRows: number[] = [];
  let pageSide: import("@playwright/test").WebSocketRoute | null = null;
  let connections = 0;
  await page.routeWebSocket(/\/api\/terminal\?/, ws => {
    pageSide = ws;
    // The recovery's direct attempt sends attach-ready and is refused, so
    // the pane goes on to read the inventory with no attempt open.
    const refuse = ++connections === 2;
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (typeof message === "string" && message.includes('"attach-ready"')) {
        attachReadyRows.push((JSON.parse(message) as { rows: number }).rows);
        if (refuse) {
          void ws.close({ code: 4000, reason: "refused" });
          return;
        }
      }
      server.send(message);
    });
  });
  const rows = page.locator(".terminal-pane-host .xterm-rows > div");
  await page.locator("#terminal-toggle").click();
  await waitForShell(page);
  const attachedRows = await rows.count();

  // Hold the recovery's inventory read, so the pane stays between attempts.
  const heldRead = async () => (await (await request.get("/__e2e/terminal-sessions-delay")).json()).pending as boolean;
  await request.post("/__e2e/terminal-sessions-delay", { data: {} });
  await pageSide!.close({ code: 4000, reason: "transport lost" });
  await expect.poll(() => connections).toBe(2);
  await expect.poll(heldRead, { message: "the recovery's inventory read must be the held one" }).toBe(true);

  await setPanelSize(page, "height", attachedRows > 14 ? 223 : 431);
  await expect.poll(() => rows.count()).not.toBe(attachedRows);
  const fittedRows = await rows.count();

  await page.locator("#terminal-minimize").click();
  await expect(page.locator("#terminal-panes")).toBeHidden();
  const before = attachReadyRows.length;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(page.locator(".terminal-pane[data-state=\"suspended\"]")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(page.locator(".terminal-pane[data-state=\"ready\"]")).toHaveCount(1);
  await request.post("/__e2e/terminal-sessions-delay", { data: { release: true } });
  expect(attachReadyRows.length).toBeGreaterThan(before);
  expect(attachReadyRows.at(-1)).toBe(fittedRows);
});

// A fit between attach-ready and the reconstruction is the grid the pane has,
// even though the PTY keeps attach-ready's grid until the ready path. A pane
// suspended in that window and remounted collapsed names the measured grid,
// not the one the abandoned attempt sent.
test("a panel resized while its attach awaits reconstruction remounts at the new grid", async ({ page, request }) => {
  await bootWithTerminalCookie(page, request);
  const attachReadyRows: number[] = [];
  let connections = 0;
  await page.routeWebSocket(/\/api\/terminal\?/, ws => {
    // The first attempt's reconstruction never reaches the page.
    const hold = ++connections === 1;
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (typeof message === "string" && message.includes('"attach-ready"')) {
        attachReadyRows.push((JSON.parse(message) as { rows: number }).rows);
      }
      server.send(message);
    });
    server.onMessage(message => {
      if (!hold) ws.send(message);
    });
  });
  const rows = page.locator(".terminal-pane-host .xterm-rows > div");
  await page.locator("#terminal-toggle").click();
  await expect.poll(() => attachReadyRows.length).toBe(1);
  const attachedRows = await rows.count();
  expect(attachedRows).toBeGreaterThan(0);

  await setPanelSize(page, "height", attachedRows > 14 ? 223 : 431);
  await expect.poll(() => rows.count()).not.toBe(attachedRows);
  const fittedRows = await rows.count();

  await page.locator("#terminal-minimize").click();
  await expect(page.locator("#terminal-panes")).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(page.locator(".terminal-pane[data-state=\"suspended\"]")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(page.locator(".terminal-pane[data-state=\"ready\"]")).toHaveCount(1);
  expect(attachReadyRows.length).toBe(2);
  expect(attachReadyRows.at(-1)).toBe(fittedRows);
});

test("opening the terminal via the sidebar control focuses the shell", async ({ page, request }) => {
  await bootWithTerminalCookie(page, request);
  await openTerminal(page, { shell: false });

  // Focus must land in xterm's hidden input textarea — the element that
  // receives keystrokes — without any further click. The focus request is
  // deferred client-side until xterm opens, so poll briefly rather than
  // asserting a single frame.
  await expect
    .poll(async () =>
      page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false),
    )
    .toBe(true);
});
