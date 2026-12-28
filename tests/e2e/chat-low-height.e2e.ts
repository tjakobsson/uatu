// Chat on a low screen (a folded iPhone Duo and a phone on their sides): the
// composer and the header give their rows to the transcript, and a request
// keeps its answer row in view. Text sizes on the Duo's glass with it.

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPending } from "./chat-helpers";
import { emulateDuoDevice } from "./duo-device";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO } from "./foldable-helpers";

const prompt = { id: "message:u", type: "user_message", createdAt: 1, text: "Plan the release" };
const reply = { id: "part:a", type: "assistant_message", createdAt: 2, completedAt: 2, markdown: "I will read the notes first." };
const permission = { id: "permission:p", type: "permission", requestId: "p", createdAt: 3, status: "pending", action: "bash", resources: ["ls"] };
const question = { id: "question:q", type: "question", requestId: "q", createdAt: 3, status: "pending", questions: [
  { header: "Cadence", prompt: "How often should the release train leave?", multiple: false, allowFreeForm: true, options: ["Weekly", "Every two weeks", "Monthly", "Quarterly", "On demand"].map(label => ({ label, description: `Leave ${label.toLowerCase()}, from the main line` })) },
] };

async function boot(page: Page, request: APIRequestContext, items: unknown[]): Promise<void> {
  await request.post("/__e2e/reset");
  expect((await request.post("/__e2e/chat", { data: { action: "seed", title: "Low", items } })).ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await page.locator("#touch-tab-chat").tap();
  await expect(page.locator("#chat-items .chat-item").first()).toBeVisible();
}

/** An agent at work that can queue, run workers and answer aside, with a side answer waiting to be read. */
async function bootWithSideAnswers(page: Page, request: APIRequestContext): Promise<string> {
  await request.post("/__e2e/reset");
  expect((await request.post("/__e2e/chat", { data: { action: "agents", stack: "opencode-v2", backgroundPreview: true } })).ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.route("**/aside", route => route.fulfill({ json: { text: "An answer beside the reply." } }));
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await page.locator("#touch-tab-chat").tap();
  await page.getByRole("button", { name: "New conversation", exact: true }).tap();
  await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
  await page.locator("#chat-input").fill("Start work");
  await page.locator("#chat-send").tap();
  await expect(page.locator("#chat-stop")).toBeEnabled();
  await page.locator("#chat-input").fill("/btw A side question");
  await page.locator("#chat-send").tap();
  await expect(page.locator("#chat-aside-ready")).toBeVisible();
  return page.locator("#chat-conversation-select").inputValue();
}

const box = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;

test.use({ hasTouch: true, isMobile: true });

test("what waits goes to the workspace line, and on a phone turned on its side back to its place beside the chooser", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(page, request, [prompt, reply]);
  const inside = (selector: string) => page.locator(selector).evaluate(element => [...element.querySelectorAll("button, select")].map(control => control.id).filter(id => id.startsWith("chat-conversation-")));
  const line = ".chat-header .chat-identity", controls = ".chat-conversation-controls";
  const badges = ["chat-conversation-unseen-count", "chat-conversation-waiting"];
  await expect.poll(() => inside(line)).toEqual(badges);
  const rest = await inside(controls);
  for (let turn = 0; turn < 2; turn += 1) {
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(() => inside(controls)).toEqual([rest[0], ...badges, ...rest.slice(1)]);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => inside(line)).toEqual(badges);
  }
});

test("folded Duo, landscape: a waiting request opens at its title, and gives its choices the room", async ({ page, request }, testInfo) => {
  await page.setViewportSize(DUO.foldedLandscape.viewport);
  await emulateDuoDevice(page);
  const permission = { id: "permission:p", type: "permission", requestId: "p", createdAt: 3, action: "bash", resources: ["git push origin docs"], status: "pending" };
  // A dated conversation, so the pinned day is in the way.
  await boot(page, request, [{ ...prompt, createdAt: Date.now() - 2 }, { ...reply, createdAt: Date.now(), completedAt: Date.now(), markdown: `${reply.markdown}\n\n`.repeat(12) }, permission, question].map((item, index) => ({ ...item, createdAt: Date.UTC(2026, 8, 20, 10, index) })));
  const active = page.locator('.chat-request[data-request-state="needs-answer"]'), latest = page.locator("#chat-latest"), timeline = page.locator("#chat-timeline");
  const titled = async () => {
    const title = (await active.locator("summary").boundingBox())!, day = (await page.locator(".chat-day-separator").last().boundingBox())!;
    return title.y >= day.y + day.height - 1 && title.y - day.y - day.height < 40;
  };
  await expect(active).toContainText("Permission");
  await expect.poll(titled).toBe(true);
  await expect(latest).toBeHidden();
  await captureScreenshot(page, testInfo, "chat-low-request-opens");

  // The answer brings the next request up in the same way.
  await active.getByRole("button", { name: "Allow once" }).tap();
  await expect(active).toContainText("Cadence");
  await expect.poll(titled).toBe(true);
  await expect(latest).toBeHidden();

  // Reading on within the card is the reader's: nothing pulls it back.
  await timeline.evaluate(element => { element.scrollTop += 60; });
  await page.waitForTimeout(400);
  const reading = await timeline.evaluate(element => element.scrollTop);
  await page.waitForTimeout(300);
  expect(await timeline.evaluate(element => element.scrollTop)).toBe(reading);
  expect(await titled()).toBe(false);
  await expect(latest).toBeHidden();

  // Away from the request there is a way back to it, and to the end.
  await timeline.evaluate(element => { element.scrollTop = 0; });
  await expect(page.locator("#chat-requests-jump")).toBeVisible();
  await expect(latest).toBeVisible();
});

test("a Duo folded into landscape shows the one-row composer at once, also with focus on a composer control", async ({ page, request }) => {
  await page.setViewportSize(DUO.unfoldedPortrait.viewport);
  await emulateDuoDevice(page);
  await boot(page, request, [prompt, reply]);
  await page.locator("#chat-configuration-trigger").tap();
  await page.locator("#chat-configuration-done").tap();
  await expect(page.locator("#chat-configuration-trigger")).toBeFocused();
  expect((await box(page, "#chat-composer")).height).toBeGreaterThan(100);
  await page.setViewportSize(DUO.foldedLandscape.viewport);
  await expect.poll(async () => (await box(page, "#chat-composer")).height).toBeLessThanOrEqual(72);
});

for (const [name, viewport] of Object.entries({ "folded Duo, landscape": DUO.foldedLandscape.viewport, "phone, landscape": { width: 844, height: 390 } })) {
  test(`${name}: the composer keeps one row until its field has focus, and the header has one row`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(viewport);
    if (viewport === DUO.foldedLandscape.viewport) await emulateDuoDevice(page);
    await boot(page, request, [prompt, reply]);
    const middle = ({ y, height }: { y: number; height: number }) => y + height / 2;
    const send = await box(page, "#chat-send");
    expect(Math.abs(middle(await box(page, "#chat-input")) - middle(send))).toBeLessThan(6);
    expect(Math.abs(middle(await box(page, "#chat-context")) - middle(await box(page, "#chat-conversation-select")))).toBeLessThan(6);
    // One row of finger-sized controls: 44 points, which the Duo draws 59 px high.
    const oneRow = viewport === DUO.foldedLandscape.viewport ? 72 : 64;
    expect((await box(page, "#chat-composer")).height).toBeLessThanOrEqual(oneRow);
    await captureScreenshot(page, testInfo, `chat-low-${viewport.width}`);

    // Send is pressed where it is: the row holds from press to release, so
    // the message goes out with one tap.
    await page.locator("#chat-input").tap();
    await page.keyboard.type("Then the changelog");
    await page.locator("#chat-send").tap();
    await expect(page.locator("#chat-items")).toContainText("Then the changelog");
    await page.locator("#chat-timeline").tap({ position: { x: 10, y: 10 } });
    await expect.poll(async () => (await box(page, "#chat-composer")).height).toBeLessThanOrEqual(oneRow);

    // The configuration is one tap away from the resting row.
    await page.locator("#chat-configuration-trigger").tap();
    await expect(page.locator("#chat-configuration-dialog")).toBeVisible();
  });

  test(`${name}: a request's answer row is in view, also after choosing an option`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(viewport);
    if (viewport === DUO.foldedLandscape.viewport) await emulateDuoDevice(page);
    await boot(page, request, [prompt, reply, question]);
    const actions = page.locator(".chat-request-actions"), card = page.locator(".chat-request");
    const inView = async () => {
      const row = (await actions.boundingBox())!, timeline = await box(page, "#chat-timeline"), composer = await box(page, "#chat-composer");
      return row.y >= timeline.y && row.y + row.height <= composer.y + 1;
    };
    await expect.poll(inView).toBe(true);
    // Read from the card's start: the row stands on the lower edge.
    await card.evaluate(element => element.scrollIntoView({ block: "start" }));
    await expect.poll(inView).toBe(true);
    // The choices that the row covers are announced, and the cue goes with them.
    await expect(actions).toHaveAttribute("data-more-below", "");
    await captureScreenshot(page, testInfo, `chat-low-question-more-${viewport.width}`);
    // Nothing of the card shows below its answer row, beside "Latest".
    expect(await page.evaluate(() => {
      const row = document.querySelector(".chat-request-actions")!.getBoundingClientRect(), timeline = document.querySelector("#chat-timeline")!.getBoundingClientRect();
      return document.elementFromPoint(row.left + 20, (row.bottom + timeline.bottom) / 2)?.closest(".chat-request") ?? null;
    })).toBeNull();
    await card.evaluate(element => element.scrollIntoView({ block: "end" }));
    await expect(actions).not.toHaveAttribute("data-more-below", "");
    await card.evaluate(element => element.scrollIntoView({ block: "start" }));
    const option = card.locator(".chat-question-option").nth(1);
    await option.tap();
    await expect(option.locator("input")).toBeChecked();
    await captureScreenshot(page, testInfo, `chat-low-question-${viewport.width}`);
    await expect.poll(inView).toBe(true);
    // The chosen option is not behind the row.
    const chosen = (await option.boundingBox())!;
    expect(chosen.y + chosen.height).toBeLessThanOrEqual((await actions.boundingBox())!.y + 1);
    await card.getByRole("button", { name: "Answer" }).tap();
    await expect(card).not.toHaveAttribute("data-request-state", "needs-answer");
  });
}

/** Chat's texts under 11 points on a glass where the page rests at `rest`. */
const tooSmall = (page: Page, rest: number) => page.evaluate(rest => {
  const found = new Set<string>();
  const texts = document.createTreeWalker(document.querySelector("#chat-surface")!, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const parent = node.parentElement!;
    if (!node.textContent!.trim() || parent.closest(".sr-only, option") || !parent.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    const size = parseFloat(getComputedStyle(parent).fontSize) * rest;
    if (size < 10.95) found.add(`${parent.id || parent.className || parent.tagName}: ${size.toFixed(1)}`);
  }
  return [...found];
}, rest);

for (const name of Object.keys(DUO) as (keyof typeof DUO)[]) {
  test(`iPhone Duo, ${name}: work cards and a side answer are at least 11 points on the glass`, async ({ page, request }) => {
    await page.setViewportSize(DUO[name].viewport);
    await emulateDuoDevice(page);
    const conversationId = await bootWithSideAnswers(page, request);
    for (const background of [false, true]) {
      expect((await request.post("/__e2e/chat", { data: { action: "opencode", op: "launchWorker", conversationId, background } })).ok()).toBe(true);
    }
    await page.locator("#chat-input").fill("Then the changelog");
    await page.locator("#chat-input").press("Alt+Enter");
    await openChatPending(page);
    await expect(page.locator(".chat-queued-message")).toBeVisible();
    const workers = page.locator("#chat-compact-workers");
    if (await workers.getAttribute("open") === null) await workers.locator(":scope > summary").tap();
    await expect(workers.locator("[data-worker-id]")).toHaveCount(2);
    expect(await tooSmall(page, DUO[name].rest)).toEqual([]);
  });

  test(`iPhone Duo, ${name}: Chat's text is at least 11 points on the glass`, async ({ page, request }) => {
    await page.setViewportSize(DUO[name].viewport);
    await emulateDuoDevice(page);
    await boot(page, request, [prompt, { id: "tool:t", type: "tool", name: "bash", status: "completed", createdAt: 2, input: JSON.stringify({ command: "bun test" }), output: "ok" }, { id: "tool:u", type: "tool", name: "bash", status: "completed", createdAt: 2, input: JSON.stringify({ command: "bun run build" }), output: "ok" }, reply, question]);
    expect(await tooSmall(page, DUO[name].rest)).toEqual([]);
  });

  test(`iPhone Duo, ${name}: Chat's controls are a finger's size on the glass`, async ({ page, request }) => {
    await page.setViewportSize(DUO[name].viewport);
    await emulateDuoDevice(page);
    await boot(page, request, [prompt, { id: "tool:t", type: "tool", name: "bash", status: "completed", createdAt: 2, input: JSON.stringify({ command: "bun test" }), output: "ok" }, { ...reply, markdown: "The notes are in [README](README.md)." }, question]);
    const least = (selector: string) => page.locator(selector).evaluateAll((elements, rest) => {
      const boxes = elements.map(element => element.getBoundingClientRect()).filter(box => box.width > 0);
      // None on screen is no size at all, not a large one.
      return boxes.length ? Math.min(...boxes.map(box => Math.min(box.width, box.height) * rest)) : 0;
    }, DUO[name].rest);
    for (const selector of ["#chat-conversation-select", "#chat-rename-conversation", "#chat-new-conversation", "#chat-attach", "#chat-configuration-trigger", "#chat-send", ".chat-request-actions button"]) {
      expect(await least(selector), selector).toBeGreaterThanOrEqual(43.5);
    }
    expect(await least(".chat-activity > summary")).toBeGreaterThanOrEqual(35.9);
    expect(await least(".chat-assistant-message a[data-file-ref]")).toBeGreaterThanOrEqual(27.9);
    // The header and the composer hold them side by side.
    expect(await page.locator("#chat-composer, .chat-header").evaluateAll(elements => elements.map(element => element.scrollWidth - element.clientWidth))).toEqual([0, 0]);
    await page.locator("#chat-configuration-trigger").tap();
    for (const selector of ["#chat-configuration-done", "#chat-configuration-search", ".chat-configuration-model", ".chat-configuration-footer select"]) {
      expect(await least(selector), selector).toBeGreaterThanOrEqual(35.9);
    }
  });
}

test("folded Duo, landscape: the count of waiting conversations is a pill, inside a finger's target", async ({ page, request }) => {
  await page.setViewportSize(DUO.foldedLandscape.viewport);
  await emulateDuoDevice(page);
  await boot(page, request, [prompt, reply]);
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Waits", items: [prompt, permission] } });
  expect(seeded.ok()).toBe(true);
  const pill = page.locator("#chat-conversation-waiting");
  await expect(pill).toBeVisible();
  const { target, drawn } = await pill.evaluate(element => ({ target: element.getBoundingClientRect().height, drawn: parseFloat(getComputedStyle(element, "::before").height) }));
  expect(target * DUO.foldedLandscape.rest).toBeGreaterThanOrEqual(35.9);
  expect(drawn).toBeLessThan(target * 0.7);
});

// The corner radii in points, as duo-device.ts cuts them.
for (const [name, display, points] of [["foldedLandscape", DUO.foldedLandscape, 59], ["unfoldedLandscape", DUO.unfoldedLandscape, 55]] as const) {
  test(`iPhone Duo, ${name}: the message box and the header clear the glass's curve`, async ({ page, request }) => {
    await page.setViewportSize(display.viewport);
    await emulateDuoDevice(page);
    await boot(page, request, [prompt, reply]);
    const clearance = await page.evaluate(({ width, height, radius }) => {
      const outside = (x: number, y: number) => {
        const cy = y < height / 2 ? radius : height - radius, inCorner = x < radius && (y < radius || y > height - radius);
        return inCorner ? radius - Math.hypot(radius - x, y - cy) : Math.min(x, y, height - y, width - x);
      };
      const field = document.querySelector("#chat-composer")!.getBoundingClientRect();
      const agent = document.querySelector("#chat-context")!.getBoundingClientRect();
      return [outside(field.left, field.bottom), outside(agent.left, agent.top)];
    }, { ...display.viewport, radius: points / display.rest });
    for (const distance of clearance) expect(distance).toBeGreaterThanOrEqual(5);
  });
}

// Between whole device pixels the browser may leave a line between the header
// and the pinned day where scrolled text shows. It depends on the offset, so
// this holds the cover to its place rather than hunting for the pixel.
test("the day's pinned row is joined to the header by an opaque line", async ({ page, request }) => {
  await page.setViewportSize(DUO.unfoldedLandscape.viewport);
  await emulateDuoDevice(page);
  await boot(page, request, [{ ...prompt, createdAt: Date.now() - 2 }, { ...reply, createdAt: Date.now(), completedAt: Date.now(), markdown: "A paragraph.\n\n".repeat(60) }]);
  await expect(page.locator(".chat-day-separator")).toBeVisible();
  const cover = await page.locator(".chat-transcript-area").evaluate(area => {
    const style = getComputedStyle(area, "::before"), top = area.getBoundingClientRect().top + parseFloat(style.top);
    const day = area.querySelector(".chat-day-separator")!.getBoundingClientRect(), header = document.querySelector(".chat-header")!.getBoundingClientRect();
    return { overHeader: top < header.bottom, overDay: top + parseFloat(style.height) > day.top + 1, above: Number(style.zIndex) >= 1, painted: style.backgroundImage.includes("gradient") };
  });
  expect(cover).toEqual({ overHeader: true, overDay: true, above: true, painted: true });
});

test("a step's line has the size of the line of steps beside it", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(page, request, [prompt, { id: "tool:t", type: "tool", name: "bash", status: "completed", createdAt: 2, input: JSON.stringify({ command: "bun test" }), output: "ok" }, reply]);
  await expect(page.locator(".chat-activity > summary").first()).toHaveCSS("font-size", "13px");
});

test("beside a side answer nothing of a request shows below its answer row", async ({ page, request }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await boot(page, request, [prompt, reply, question]);
  // The scripted agent that asks answers nothing aside: the button alone, as it stands.
  await page.locator("#chat-aside-ready").evaluate((button: HTMLElement) => { button.hidden = false; });
  const card = page.locator(".chat-request");
  await card.evaluate(element => element.scrollIntoView({ block: "start" }));
  await expect(card.locator(".chat-request-actions")).toHaveAttribute("data-more-below", "");
  const below = () => page.evaluate(() => {
    const row = document.querySelector(".chat-request-actions")!.getBoundingClientRect(), timeline = document.querySelector("#chat-timeline")!.getBoundingClientRect();
    return Math.round(timeline.bottom - row.bottom);
  });
  await expect.poll(below).toBeGreaterThanOrEqual(-1);
  expect(await below()).toBeLessThanOrEqual(1);
  await expect(page.locator("#chat-aside-ready")).toBeVisible();
});
