import type { APIRequestContext, Locator, Page, TestInfo } from "@playwright/test";
import { test as baseTest, expect } from "./fixtures";
import { openChatPanel, openChatWorkers } from "./chat-helpers";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { bootShell, control, log, settleScroll, shell } from "./chat-shell-helpers";
import { saveEvidence } from "./evidence";
import { LIVE_ENVELOPE_EVENT, type LiveEnvelope } from "../../src/shared/live-protocol";

const test = withEngineBrowsers(baseTest);
attachPageDiagnosticsOnFailure(test);

async function frames(page: Page, count = 3) {
  await page.evaluate(count => new Promise<void>(resolve => {
    const next = () => { if (--count <= 0) resolve(); else requestAnimationFrame(next); };
    requestAnimationFrame(next);
  }), count);
}

type FollowSample = { time: number; top: number; extent: number; height: number };

const evidenceName = (engine: "chromium" | "webkit", touch: boolean, child: boolean, scenario: string) =>
  `${engine}-${touch ? "touch" : "desktop"}-${child ? "child" : "parent"}-${scenario}.json`;

// coordinated-scroll.test.ts enforces the 300ms contract on a controlled
// frame clock. Live rAF samples include renderer scheduling jitter.
const liveCatchUpGuardMs = 1000;

const recordFollowing = (viewport: Locator) => viewport.evaluateHandle(el => {
  const state = { active: true, samples: [] as FollowSample[] };
  const sample = (time: number) => {
    state.samples.push({ time, top: el.scrollTop, extent: el.scrollHeight, height: el.clientHeight });
    if (state.active) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  return state;
});

function catchUpMs(samples: FollowSample[]): number | null {
  const lastChange = samples.reduce((index, sample, i) => i > 0 && sample.extent !== samples[i - 1]!.extent ? i : index, -1);
  if (lastChange < 0) return null;
  const settled = samples.slice(lastChange).find(sample => sample.extent - sample.height - sample.top <= 2);
  return settled ? settled.time - samples[lastChange]!.time : null;
}

// Run all cleanup steps, but let the test failure (or first cleanup error) win.
async function cleanup(failed: boolean, ...actions: (() => Promise<unknown>)[]) {
  const errors: unknown[] = [];
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (!failed && errors.length) throw errors[0];
}

async function finishFollowingTrace(trace: Awaited<ReturnType<typeof recordFollowing>>, testInfo: TestInfo,
  engine: "chromium" | "webkit", touch: boolean, child: boolean, scenario: string, failed: boolean) {
  await cleanup(failed, async () => {
    const samples = await trace.evaluate(state => { state.active = false; return state.samples; });
    await saveEvidence(testInfo, evidenceName(engine, touch, child, scenario), JSON.stringify({ engine, touch, child, catchUpMs: catchUpMs(samples), samples }));
  }, () => trace.dispose());
}

async function observeCatchUp(page: Page, trace: Awaited<ReturnType<typeof recordFollowing>>) {
  await frames(page, 24);
  await expect.poll(() => trace.evaluate(state => {
    const sample = state.samples.at(-1);
    return sample ? sample.extent - sample.height - sample.top : Infinity;
  }), { timeout: liveCatchUpGuardMs, message: "sampled geometry must return to latest" }).toBeLessThanOrEqual(2);
}

function expectSmoothFollowing(samples: FollowSample[], surface: string) {
  const growth = samples.findIndex((sample, i) => i > 0 && sample.extent > samples[i - 1]!.extent + 2);
  expect(growth, `${surface} fixture must produce actual growth`).toBeGreaterThan(0);
  const moving = samples.slice(growth).filter((sample, i) => sample.top > samples[growth + i - 1]!.top + 0.5);
  expect(moving.length, `${surface} following must progress across frames, not teleport`).toBeGreaterThanOrEqual(3);
  expect(moving.some(sample => sample.extent - sample.height - sample.top > 2),
    `${surface} movement must include intermediate reading positions`).toBe(true);
  const backwards = samples.slice(growth).filter((sample, i) => {
    const prior = samples[growth + i - 1]!;
    return sample.extent >= prior.extent && sample.height === prior.height && sample.top < prior.top - 1;
  });
  expect(backwards, `passive append-only ${surface} following must never bounce upward`).toEqual([]);
  const elapsed = catchUpMs(samples);
  expect(elapsed, `${surface} following must reach latest after output settles`).not.toBeNull();
  expect(elapsed!, `${surface} live catch-up after the final layout update`).toBeLessThanOrEqual(liveCatchUpGuardMs);
}

/** Arm in the page before triggering motion; send input as soon as it is live,
 * without waiting for an API acknowledgement or a retried text assertion. */
async function inputDuringMotion(timeline: Locator, from: number, message: string,
  trigger: () => Promise<unknown>, input: () => Promise<void>) {
  const observer = await timeline.evaluateHandle((el, from) => {
    const state = { active: true, result: Promise.resolve(false) };
    state.result = new Promise<boolean>(resolve => {
      let remaining = 60;
      const sample = () => {
        if (!state.active) resolve(false);
        else if (el.scrollTop > from + 1 && el.scrollHeight - el.clientHeight - el.scrollTop > 2) resolve(true);
        else if (--remaining === 0) resolve(false);
        else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    return state;
  }, from);
  let failed = true;
  try {
    await Promise.all([
      observer.evaluate(state => state.result).then(async intermediate => {
        expect(intermediate, message).toBe(true);
        await input();
      }),
      trigger(),
    ]);
    failed = false;
  } finally {
    await cleanup(failed, () => observer.evaluate(state => { state.active = false; }), () => observer.dispose());
  }
}

async function seed(request: APIRequestContext, title = "Scroll contract", child = false) {
  const snapshot = await control(request, { action: "seed", title, child, items: Array.from({ length: 40 }, (_, i) => ({
    id: `contract:${title}:${i}`, type: "assistant_message", createdAt: i + 1,
    markdown: `Message ${i}\n\n${"Stable transcript context. ".repeat(20)}`,
  })) }) as { conversation: { id: string } };
  if (child) await control(request, { action: "seed", items: [{ id: "contract:child", type: "tool", createdAt: 1,
    name: "task", status: "completed", input: JSON.stringify({ description: "Scroll contract child", subagent_type: "explore", prompt: "inspect" }),
    childConversationId: snapshot.conversation.id }] });
  return snapshot;
}

async function open(page: Page, request: APIRequestContext, engine: "chromium" | "webkit", touch: boolean, child: boolean, scenario: string) {
  // Opt-in because even passive geometry sampling adds work to a perf fixture.
  // Record no transcript text, item identifiers, URLs, or token-bearing data.
  const diagnostics = process.env.UATU_E2E_SCROLL_OPEN_DIAGNOSTICS === "1";
  const diagnosticKey = "__e2eScrollOpenDiagnostics";
  if (diagnostics) await page.addInitScript(key => {
    const state = { active: true, counts: {} as Record<string, number>, samples: [] as Array<{
      time: number; event: string; top: number; extent: number; height: number; items: number; focusTag: string | null;
    }> };
    Reflect.set(window, key, state);
    const started = performance.now();
    const previous = new Map<string, string>();
    const record = (event: string) => {
      if (!state.active) return;
      for (const id of ["chat-timeline", "chat-drilldown-timeline"]) {
        const el = document.getElementById(id);
        if (!el || !el.clientHeight) continue;
        const geometry = { top: el.scrollTop, extent: el.scrollHeight, height: el.clientHeight,
          items: el.querySelectorAll("[data-chat-item-id]").length, focusTag: document.activeElement?.tagName ?? null };
        const signature = JSON.stringify(geometry);
        if ((event !== "frame" || signature !== previous.get(id)) && state.samples.length < 160) {
          state.samples.push({ time: performance.now() - started, event: `${id}:${event}`, ...geometry });
        }
        previous.set(id, signature);
      }
    };
    for (const name of ["scroll", "wheel", "touchstart", "touchmove", "keydown", "focusin"]) {
      document.addEventListener(name, () => {
        if (!state.active) return;
        state.counts[name] = (state.counts[name] ?? 0) + 1;
        record(name);
      }, { capture: true, passive: true });
    }
    const sample = () => {
      if (!state.active) return;
      record("frame");
      if (performance.now() - started < 15_000) requestAnimationFrame(sample);
      else state.active = false;
    };
    requestAnimationFrame(sample);
  }, diagnosticKey);
  let failed = true;
  try {
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    if (touch) await page.locator("#touch-tab-chat").click();
    else await openChatPanel(page);
    if (child) {
      await openChatWorkers(page);
      await page.locator(".chat-worker-inspect").filter({ has: page.locator(".chat-worker-name", { hasText: /^Scroll contract child$/ }) }).click();
    }
    const timeline = page.locator(child ? "#chat-drilldown-timeline" : "#chat-timeline");
    await expect(timeline).toContainText("Message 39");
    await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
    failed = false;
    return timeline;
  } finally {
    if (diagnostics) {
      try {
        const evidence = await page.evaluate(key => {
          const state = Reflect.get(window, key) as { active: boolean; counts: Record<string, number>; samples: unknown[] } | undefined;
          if (!state) return null;
          state.active = false;
          Reflect.deleteProperty(window, key);
          return { counts: state.counts, samples: state.samples };
        }, diagnosticKey);
        if (failed) await saveEvidence(test.info(), evidenceName(engine, touch, child, `${scenario}-initial-scroll-chronology`), JSON.stringify(evidence));
      } catch {
        // A closed/crashed page or failed attachment must not replace the
        // original navigation/assertion error with an optional diagnostic error.
      }
    }
  }
}

async function pause(page: Page, timeline: Locator, touch: boolean) {
  if (touch) {
    // Cross-engine touch default scrolling is delivered explicitly, as in
    // chat-follow-stability; native wheel scrolling is used on desktop.
    await timeline.evaluate(el => {
      for (const [name, y] of [["touchstart", 100], ["touchmove", 600]] as const) {
        const event = new Event(name, { bubbles: true });
        Object.defineProperty(event, "touches", { value: [{ identifier: 1, clientY: y }] });
        el.dispatchEvent(event);
      }
      el.scrollTop -= 500;
      el.dispatchEvent(new Event("touchend", { bubbles: true }));
    });
  } else {
    await timeline.hover();
    await page.mouse.wheel(0, -500);
  }
  await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(300);
  await settleScroll(timeline);
}

for (const engine of ["chromium", "webkit"] as const) {
  test(`${engine} keeps the native activity summary in place over a queued passive correction`, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    const scenario = "native-summary-over-passive";
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request);
      const append = (item: object) => control(request, { action: "item", conversationId: conversation.id, item });
      await append({ id: "contract:before-summary", type: "assistant_message", createdAt: 89, markdown: "Content immediately before activity." });
      for (let i = 0; i < 3; i++) await append({ id: `contract:summary-tool:${i}`, type: "tool", createdAt: 90 + i,
        name: "read", status: "completed", input: JSON.stringify({ filePath: `context-${i}.ts` }), output: "Completed activity." });
      await append({ id: "contract:after-summary", type: "assistant_message", createdAt: 100,
        markdown: Array.from({ length: 50 }, (_, i) => `Trailing context ${i}.`).join("\n\n") });
      const timeline = await open(page, request, engine, false, false, scenario);
      const group = timeline.locator('details[data-chat-item-id="group:contract:summary-tool:0"]');
      const summary = group.locator(":scope > summary");
      await expect(timeline).toContainText("Trailing context 49.");
      await expect(group).not.toHaveAttribute("open");
      await pause(page, timeline, false);
      await summary.evaluate(node => {
        const scroller = node.closest<HTMLElement>(".chat-timeline")!;
        scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 345;
        (node as HTMLElement).focus({ preventScroll: true });
      });
      await frames(page, 6);
      await expect(summary).toBeFocused();

      for (const opening of [true, false]) {
        const activation = await summary.evaluateHandle((node, opening) => {
          const details = node.parentElement as HTMLDetailsElement;
          const viewport = node.closest<HTMLElement>(".chat-timeline")!;
          const above = viewport.querySelector<HTMLElement>('[data-chat-item-id="contract:before-summary"]')!;
          const earlier = viewport.querySelector('[data-chat-item-id="contract:Scroll contract:39"] p:last-child')!;
          const sample = () => {
            const bounds = viewport.getBoundingClientRect();
            const rect = node.getBoundingClientRect();
            return { offset: rect.top - bounds.top, bottom: rect.bottom - bounds.top, height: viewport.clientHeight,
              top: viewport.scrollTop, remaining: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
              earlierBottom: earlier.getBoundingClientRect().bottom - bounds.top, aboveTop: above.getBoundingClientRect().top - bounds.top,
              open: details.open, groupHeight: details.getBoundingClientRect().height };
          };
          const state = { before: null as ReturnType<typeof sample> | null, shifted: null as ReturnType<typeof sample> | null,
            trusted: false, detail: -1, sample };
          const listeners = new AbortController();
          let activationEvent: MouseEvent | undefined;
          document.addEventListener("click", event => {
            if (event.target !== node) return;
            activationEvent = event;
            state.before = sample();
            // This public event captures and queues a passive correction before
            // the timeline handles this very same native activation.
            document.dispatchEvent(new Event("uatu:before-surface-change"));
          }, { capture: true, signal: listeners.signal });
          document.addEventListener("click", event => {
            if (event !== activationEvent) return;
            listeners.abort();
            state.trusted = event.isTrusted;
            state.detail = event.detail;
            // Reflow a real row between the passive reading line and the
            // selected summary, after the timeline's click handler but before
            // the browser toggles <details>. No scroll writes during activation.
            above.style.paddingBottom = opening ? "120px" : "";
            state.shifted = sample();
          }, { signal: listeners.signal });
          return state;
        }, opening);
        try {
          await page.keyboard.press("Enter");
          await frames(page, 6);
          const { before, shifted, settled, trusted, detail } = await activation.evaluate(state =>
            ({ before: state.before, shifted: state.shifted, settled: state.sample(), trusted: state.trusted, detail: state.detail }));
          await saveEvidence(testInfo, evidenceName(engine, false, false, `${scenario}-${opening ? "open" : "close"}`),
            JSON.stringify({ before, shifted, settled, trusted, detail }));
          expect({ trusted, detail }, "Enter must deliver a trusted keyboard activation click").toEqual({ trusted: true, detail: 0 });
          if (!before || !shifted) throw new Error("Missing geometry from the activation click");
          expect(before.open, "summary activation must begin before native toggle").toBe(!opening);
          expect(shifted.open, "preceding layout must change before native toggle").toBe(!opening);
          expect(settled.open, "native activation must actually toggle the disclosure").toBe(opening);
          expect((settled.groupHeight - before.groupHeight) * (opening ? 1 : -1)).toBeGreaterThan(20);
          expect(before.earlierBottom, "reading text before the changed row must intersect the viewport").toBeGreaterThan(0);
          expect(before.aboveTop).toBeGreaterThan(before.earlierBottom);
          expect(before.offset).toBeGreaterThan(before.aboveTop);
          expect(before.bottom).toBeLessThan(before.height);
          expect(shifted.earlierBottom, "the same layout change must leave the earlier reading text in place").toBe(before.earlierBottom);
          const displacement = shifted.offset - before.offset;
          expect(displacement * (opening ? 1 : -1), "the preceding layout change must displace the summary").toBeGreaterThan(100);
          expect(Math.min(before.top, before.remaining, settled.top, settled.remaining), "there must be room to compensate without clamping")
            .toBeGreaterThan(Math.abs(displacement));
          expect(Math.abs(settled.offset - before.offset), "the chosen summary must retain its viewport-relative offset").toBeLessThanOrEqual(2);
        } finally {
          await activation.dispose();
        }
      }
    } finally {
      await browser.close();
    }
  });
}

type StreamActivationProbe = {
  key: string;
  itemId: string;
  delta: string;
  pending?: () => void;
};

for (const engine of ["chromium", "webkit"] as const) for (const child of [false, true]) {
  test(`${engine} ${child ? "child" : "parent"} keeps the native activity summary in place over queued transcript growth`, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    const scenario = "native-summary-over-stream";
    const itemId = "contract:stream-before-summary";
    const marker = "Growth from the live transcript.";
    const delta = Array.from({ length: 8 }, () => `\n\n${marker}`).join("");
    try {
      await page.addInitScript(eventName => {
        const add = EventSource.prototype.addEventListener;
        EventSource.prototype.addEventListener = function (this: EventSource, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
          if (type !== eventName || typeof listener !== "function") return add.call(this, type, listener, options);
          return add.call(this, type, function (this: EventSource, event: Event) {
            const probe = Reflect.get(window, "__e2eStreamActivation") as StreamActivationProbe | undefined;
            if (probe && !probe.pending) {
              const envelope = JSON.parse((event as MessageEvent).data) as LiveEnvelope;
              const data = envelope.event.kind === "data" ? envelope.event.data as { type: string; itemId?: string; delta?: string } : undefined;
              if (envelope.topic === "conversation" && envelope.key === probe.key && data?.type === "item.text_delta"
                && data.itemId === probe.itemId && data.delta === probe.delta) {
                // Rendezvous at the browser boundary: deliver this real SSE
                // envelope in the trusted click's capture phase. Leave all
                // application scheduling, rendering and scroll writes in place.
                probe.pending = () => listener.call(this, event);
                return;
              }
            }
            listener.call(this, event);
          }, options);
        } as typeof EventSource.prototype.addEventListener;
      }, LIVE_ENVELOPE_EVENT);
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request, "Scroll contract", child);
      const append = (item: object) => control(request, { action: "item", conversationId: conversation.id, item });
      await append({ id: itemId, type: "assistant_message", createdAt: 89, markdown: "Content immediately before activity." });
      for (let i = 0; i < 3; i++) await append({ id: `contract:stream-tool:${i}`, type: "tool", createdAt: 90 + i,
        name: "read", status: "completed", input: JSON.stringify({ filePath: `context-${i}.ts` }), output: "Completed activity." });
      await append({ id: "contract:stream-tail", type: "assistant_message", createdAt: 100,
        markdown: Array.from({ length: 50 }, (_, i) => `Trailing context ${i}.`).join("\n\n") });
      const timeline = await open(page, request, engine, false, child, scenario);
      await expect(timeline).toContainText("Trailing context 49.");
      const group = timeline.locator('details[data-chat-item-id="group:contract:stream-tool:0"]');
      const summary = group.locator(":scope > summary");
      await expect(group).not.toHaveAttribute("open");
      await pause(page, timeline, false);
      await summary.evaluate(node => {
        const scroller = node.closest<HTMLElement>(".chat-timeline")!;
        scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 345;
        (node as HTMLElement).focus({ preventScroll: true });
      });
      await frames(page, 6);
      await expect(summary).toBeFocused();

      const activation = await summary.evaluateHandle((node, { key, itemId, delta, marker }) => {
        const viewport = node.closest<HTMLElement>(".chat-timeline")!;
        const groupId = node.parentElement!.dataset.chatItemId!;
        const growthRow = () => viewport.querySelector(`[data-chat-item-id="${itemId}"]`)!;
        const isPainted = () => growthRow()?.textContent?.includes(marker) ?? false;
        const sample = () => {
          const details = viewport.querySelector<HTMLDetailsElement>(`[data-chat-item-id="${groupId}"]`)!;
          const above = growthRow();
          const earlier = viewport.querySelector('[data-chat-item-id="contract:Scroll contract:39"] p:last-child')!;
          const bounds = viewport.getBoundingClientRect();
          const rect = details.querySelector(":scope > summary")!.getBoundingClientRect();
          return { offset: rect.top - bounds.top, bottom: rect.bottom - bounds.top, height: viewport.clientHeight,
            top: viewport.scrollTop, remaining: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
            earlierBottom: earlier.getBoundingClientRect().bottom - bounds.top, aboveTop: above.getBoundingClientRect().top - bounds.top,
            aboveHeight: above.getBoundingClientRect().height, groupHeight: details.getBoundingClientRect().height,
            open: details.open, painted: isPainted() };
        };
        const probe: StreamActivationProbe = { key, itemId, delta };
        Reflect.set(window, "__e2eStreamActivation", probe);
        const state = { probe, sample, keyTrusted: false, click: null as { trusted: boolean; detail: number } | null,
          before: null as ReturnType<typeof sample> | null, queued: null as ReturnType<typeof sample> | null,
          firstPaint: null as ReturnType<typeof sample> | null };
        document.addEventListener("keydown", event => {
          if (event.target === node && event.key === "Enter") state.keyTrusted = event.isTrusted;
        }, { capture: true });
        const observer = new MutationObserver(() => {
          if (!isPainted()) return;
          state.firstPaint = sample();
          observer.disconnect();
        });
        observer.observe(viewport, { childList: true, subtree: true, characterData: true });
        document.addEventListener("click", event => {
          if (event.target !== node || !event.isTrusted || event.detail !== 0) return;
          state.click = { trusted: event.isTrusted, detail: event.detail };
          state.before = sample();
          probe.pending?.();
          state.queued = sample();
        }, { capture: true });
        return state;
      }, { key: conversation.id, itemId, delta, marker });
      try {
        await control(request, { action: "delta", conversationId: conversation.id, itemId, delta });
        await expect.poll(() => activation.evaluate(state => !!state.probe.pending), {
          message: "the matching SSE envelope must arrive before pressing Enter",
        }).toBe(true);
        await page.keyboard.press("Enter");
        await expect(timeline.locator(`[data-chat-item-id="${itemId}"]`)).toContainText(marker);
        await frames(page, 6);
        const evidence = await activation.evaluate(state =>
          ({ before: state.before, queued: state.queued, firstPaint: state.firstPaint, settled: state.sample(),
            keyTrusted: state.keyTrusted, click: state.click }));
        await saveEvidence(testInfo, evidenceName(engine, false, child, scenario), JSON.stringify(evidence));
        const { before, queued, firstPaint, settled, keyTrusted, click } = evidence;
        expect(keyTrusted, "the summary must receive trusted Enter").toBe(true);
        expect(click, "Enter must deliver a trusted keyboard activation click").toEqual({ trusted: true, detail: 0 });
        if (!before || !queued || !firstPaint) throw new Error("Missing geometry from activation, queued delivery, or transcript paint");
        expect(queued, "SSE delivery must queue growth without changing layout during the click").toEqual(before);
        expect(queued).toMatchObject({ open: false, painted: false });
        expect(firstPaint, "the real transcript growth must paint after the native disclosure opens").toMatchObject({ open: true, painted: true });
        expect(settled).toMatchObject({ open: true, painted: true });
        expect(before.earlierBottom, "reading text before the changed row must intersect the viewport").toBeGreaterThan(0);
        expect(before.aboveTop).toBeGreaterThan(before.earlierBottom);
        expect(before.offset).toBeGreaterThan(before.aboveTop);
        expect(before.bottom).toBeLessThan(before.height);
        const growth = firstPaint.aboveHeight - before.aboveHeight;
        expect(growth, "the row above the summary must grow from rendered delta text").toBeGreaterThan(100);
        expect(settled.groupHeight - before.groupHeight, "the disclosure must expand").toBeGreaterThan(20);
        expect(Math.min(before.top, before.remaining, settled.top, settled.remaining), "there must be room to compensate without clamping").toBeGreaterThan(growth);
        expect(Math.abs(firstPaint.offset - before.offset), "the chosen summary must stay in place at the first rendered growth").toBeLessThanOrEqual(2);
        expect(Math.abs(settled.offset - before.offset), "the chosen summary must retain its viewport-relative offset").toBeLessThanOrEqual(2);
      } finally {
        await activation.dispose();
      }
    } finally {
      await browser.close();
    }
  });
}

for (const engine of ["chromium", "webkit"] as const) for (const touch of [false, true]) {
  for (const child of [false, true]) {
  test(`${engine} ${touch ? "touch" : "desktop"} ${child ? "child" : "parent"} preserves visible text when its own message grows above it`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request, "Scroll contract", child);
      const timeline = await open(page, request, engine, touch, child, "interior-reading-anchor");
      const markdown = Array.from({ length: 35 }, (_, i) => `Interior paragraph ${i}. ${"Reading context. ".repeat(12)}`).join("\n\n");
      const update = (markdown: string) => control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:interior", type: "assistant_message", createdAt: 100, markdown } });
      await update(markdown);
      await expect(timeline).toContainText("Interior paragraph 34.");
      await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await pause(page, timeline, touch);
      const paragraph = timeline.locator('[data-chat-item-id="contract:interior"] p').filter({ hasText: /^Interior paragraph 12\./ });
      await paragraph.evaluate(node => {
        const scroller = node.closest<HTMLElement>(".chat-timeline")!;
        scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 40;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await frames(page);
      const offset = () => paragraph.evaluate(node => node.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top);
      const initial = await offset();
      await update(`${"Earlier text grows within the same message. ".repeat(120)}\n\n${markdown}`);
      await expect(timeline).toContainText("Earlier text grows within the same message.");
      await frames(page, 24);
      const final = await offset();
      await saveEvidence(testInfo, evidenceName(engine, touch, child, "interior-reading-anchor"), JSON.stringify({ initial, final, drift: final - initial }));
      expect(Math.abs(final - initial), "anchoring the message box alone must not let visible text jump").toBeLessThanOrEqual(2);
    } finally {
      await browser.close();
    }
  });

  test(`${engine} ${touch ? "touch" : "desktop"} ${child ? "child" : "parent"} streams smoothly to latest and yields to upward input`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    let failed = true;
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request, "Scroll contract", child);
      const timeline = await open(page, request, engine, touch, child, "smooth-stream");
      await control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:stream", type: "assistant_message", createdAt: 100, markdown: "Streaming reply" } });
      await expect(timeline).toContainText("Streaming reply");
      await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await frames(page);
      const trace = await recordFollowing(timeline);
      let traceBodyFailed = true;
      try {
        await frames(page);
        if (!touch) await timeline.hover();
        const beforeStream = await timeline.evaluate(el => el.scrollTop);
        await inputDuringMotion(timeline, beforeStream, "Streaming never exposed an intermediate position",
          () => control(request, { action: "delta", conversationId: conversation.id, itemId: "contract:stream",
            delta: Array.from({ length: 18 }, (_, i) => `\n\nStreamed paragraph ${i}: ${"New output. ".repeat(8)}`).join("") }),
          async () => {
            if (touch) await timeline.evaluate(el => {
              for (const [name, y] of [["touchstart", 104], ["touchmove", 100]] as const) {
                const event = new Event(name, { bubbles: true });
                Object.defineProperty(event, "touches", { value: [{ identifier: 1, clientY: y }] });
                el.dispatchEvent(event);
              }
              el.scrollTop += 4;
              el.dispatchEvent(new Event("touchend", { bubbles: true }));
            });
            else await page.mouse.wheel(0, 4);
          });
        await expect(timeline).toContainText("Streamed paragraph 17");
        await observeCatchUp(page, trace);
        const samples = await trace.evaluate(state => { state.active = false; return state.samples; });
        expectSmoothFollowing(samples, "timeline");

        await pause(page, timeline, touch);
        await control(request, { action: "delta", conversationId: conversation.id, itemId: "contract:stream", delta: "\n\nUnseen while paused." });
        await expect(timeline).toContainText("Unseen while paused.");
        const latest = page.locator(child ? "#chat-drilldown-latest" : "#chat-latest");
        await expect(latest).toBeVisible();
        if (!touch) await timeline.hover();
        const readingTop = await timeline.evaluate(el => el.scrollTop);
        // Keep the mouse over the timeline for native wheel interruption. The
        // button's action is exercised without moving the pointer away from it.
        await inputDuringMotion(timeline, readingTop, "Latest never exposed an interruptible intermediate position",
          () => latest.evaluate(button => (button as HTMLButtonElement).click()),
          async () => {
            if (touch) await timeline.evaluate(el => {
              for (const [name, y] of [["touchstart", 100], ["touchmove", 104]] as const) {
                const event = new Event(name, { bubbles: true });
                Object.defineProperty(event, "touches", { value: [{ identifier: 1, clientY: y }] });
                el.dispatchEvent(event);
              }
              el.scrollTop -= 4;
              el.dispatchEvent(new Event("touchend", { bubbles: true }));
            });
            else await page.mouse.wheel(0, -4);
          });
        await frames(page, 4);
        const interrupted = await timeline.evaluate(el => el.scrollTop);
        await control(request, { action: "delta", conversationId: conversation.id, itemId: "contract:stream", delta: "\n\nIncoming after interrupted latest." });
        await expect(timeline).toContainText("Incoming after interrupted latest.");
        await frames(page, 24);
        expect(Math.abs(await timeline.evaluate(el => el.scrollTop) - interrupted), "new output must not restart interrupted animation").toBeLessThanOrEqual(2);
        await expect(latest).toBeVisible();
        traceBodyFailed = false;
      } finally {
        await finishFollowingTrace(trace, testInfo, engine, touch, child, "smooth-stream-frames", traceBodyFailed);
      }
      failed = false;
    } finally {
      await cleanup(failed, () => browser.close());
    }
  });

  test(`${engine} ${touch ? "touch" : "desktop"} ${child ? "child" : "parent"} shell output follows smoothly without moving its outer timeline`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    let failed = true;
    try {
      const shape = child ? "bash" : "command";
      const fixture = await bootShell(page, request, { child, touch, shape, output: log(100),
        extra: Array.from({ length: 20 }, (_, i) => ({ id: `shell-context:${i}`, type: "assistant_message" as const,
          createdAt: i + 2, markdown: `History ${i}\n\n${"Earlier conversation. ".repeat(20)}` })) });
      const viewport = fixture.viewport;
      await expect.poll(() => viewport.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await expect.poll(() => fixture.timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      // Pause the outer owner independently while keeping its shell in view.
      // A pinned outer timeline may legitimately move when its own extent
      // changes, so independence must be checked against a paused reader.
      await fixture.timeline.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -4 }));
        el.scrollTop -= 4;
      });
      await frames(page);
      const outerTop = await fixture.timeline.evaluate(el => el.scrollTop);
      const trace = await recordFollowing(viewport);
      let traceBodyFailed = true;
      try {
        await frames(page);
        await fixture.update(shell(shape, log(140)));
        await expect(viewport.locator(".chat-shell-lines > span")).toHaveCount(140);
        await observeCatchUp(page, trace);
        const samples = await trace.evaluate(state => { state.active = false; return state.samples; });
        expectSmoothFollowing(samples, "shell");
        expect(Math.abs(await fixture.timeline.evaluate(el => el.scrollTop) - outerTop), "inner output growth must not move the outer reading position").toBeLessThanOrEqual(2);
        traceBodyFailed = false;
      } finally {
        await finishFollowingTrace(trace, testInfo, engine, touch, child, "smooth-shell-frames", traceBodyFailed);
      }
      failed = false;
    } finally {
      await cleanup(failed, () => browser.close());
    }
  });
  }

  for (const format of ["quote", "list", "tight-list"] as const) test(`${engine} ${touch ? "touch" : "desktop"} preserves unchanged nested ${format} text when earlier content grows`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request);
      const timeline = await open(page, request, engine, touch, false, `nested-${format}-reading-anchor`);
      const paragraphs = Array.from({ length: 35 }, (_, i) => `Nested paragraph ${i}. ${"Reading context. ".repeat(format === "tight-list" && i === 12 ? 120 : 12)}`);
      const wrap = (paragraphs: string[]) => format === "quote"
        ? paragraphs.map(text => `> ${text}`).join("\n>\n")
        : paragraphs.map(text => `- ${text}${format === "tight-list" && text.startsWith("Nested paragraph 12.")
          ? `\n  - ${paragraphs[0]!.startsWith("Earlier nested") ? "Updated" : "Original"} nested child below the reading region.` : ""}`).join("\n");
      const update = (paragraphs: string[]) => control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:nested", type: "assistant_message", createdAt: 100, markdown: wrap(paragraphs) } });
      await update(paragraphs);
      await expect(timeline).toContainText("Nested paragraph 34.");
      await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await pause(page, timeline, touch);
      const reading = timeline.locator(`[data-chat-item-id="contract:nested"] ${format === "quote" ? "blockquote p" : "li"}`)
        .filter({ hasText: /^Nested paragraph 12\./ });
      await reading.evaluate((node, offset) => {
        const scroller = node.closest<HTMLElement>(".chat-timeline")!;
        scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
        scroller.dispatchEvent(new Event("scroll"));
      }, format === "tight-list" ? -200 : 40);
      await frames(page);
      const offset = () => reading.evaluate(node => node.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top);
      const initial = await offset();
      await update(["Earlier nested text grows. ".repeat(120), ...paragraphs]);
      await expect(timeline).toContainText("Earlier nested text grows.");
      await frames(page, 24);
      const final = await offset();
      await saveEvidence(testInfo, evidenceName(engine, touch, false, `nested-${format}-reading-anchor`), JSON.stringify({ format, initial, final, drift: final - initial }));
      expect(Math.abs(final - initial), "a container fingerprint must not invalidate unchanged nested reading text").toBeLessThanOrEqual(2);
    } finally {
      await browser.close();
    }
  });

  test(`${engine} ${touch ? "touch" : "desktop"} preserves reading text after a collapsed activity group on resize`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request);
      const timeline = await open(page, request, engine, touch, false, "collapsed-group-reading-anchor");
      for (let i = 0; i < 3; i++) await control(request, { action: "item", conversationId: conversation.id,
        item: { id: `contract:closed-tool:${i}`, type: "tool", createdAt: 90 + i, name: "read", status: "completed",
          input: JSON.stringify({ filePath: `context-${i}.ts` }), output: "Completed synthetic activity." } });
      const markdown = "This unchanged reading paragraph follows completed activity. " + "A careful reader keeps their place while the conversation pane changes width. ".repeat(3);
      await control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:closed-reading", type: "assistant_message", createdAt: 100, markdown } });
      await control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:closed-tail", type: "assistant_message", createdAt: 101,
          markdown: Array.from({ length: 50 }, (_, i) => `Trailing context ${i}. ${"Plenty of remaining scroll room. ".repeat(10)}`).join("\n\n") } });
      const paragraph = timeline.locator('[data-chat-item-id="contract:closed-reading"] p');
      await expect(paragraph).toHaveText(markdown);
      const group = timeline.locator('[data-chat-item-id="group:contract:closed-tool:0"]');
      await expect(group).not.toHaveAttribute("open");
      await expect(group.locator(".chat-group-items [data-chat-item-id]")).toHaveCount(3);
      await pause(page, timeline, touch);
      // Moving through auto-skipped history realizes its intrinsic sizes.
      // Finish setup at the intended reading line before applying the tested
      // fresh input and resize, rather than mistaking realization for drift.
      await expect.poll(async () => {
        await paragraph.evaluate(node => {
          const scroller = node.closest<HTMLElement>(".chat-timeline")!;
          scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1500 }));
          scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 20;
          scroller.dispatchEvent(new Event("scroll"));
        });
        await frames(page, 6);
        return paragraph.evaluate(node => Math.abs(node.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top + 20));
      }).toBeLessThanOrEqual(1);
      if (touch) await timeline.evaluate(el => {
        for (const [name, y] of [["touchstart", 100], ["touchmove", 102]] as const) {
          const event = new Event(name, { bubbles: true });
          Object.defineProperty(event, "touches", { value: [{ identifier: 1, clientY: y }] });
          el.dispatchEvent(event);
        }
        el.scrollTop -= 2;
        el.dispatchEvent(new Event("touchend", { bubbles: true }));
      });
      else { await timeline.hover(); await page.mouse.wheel(0, -2); }
      await frames(page, 6);
      const reading = await paragraph.evaluate(node => {
        const scroller = node.closest<HTMLElement>(".chat-timeline")!;
        const rect = node.getBoundingClientRect(), bounds = scroller.getBoundingClientRect();
        // Observe a visible character independently of the controller's caret
        // hit test (WebKit touch can return an element at a line's left edge).
        const range = node.ownerDocument.createRange();
        let index = 0;
        for (; index < node.textContent!.length; index++) {
          range.setStart(node.firstChild!, index); range.setEnd(node.firstChild!, index + 1);
          const character = range.getBoundingClientRect();
          if (character.top >= bounds.top && character.bottom <= bounds.bottom) break;
        }
        if (index === node.textContent!.length) throw new Error(`Reading paragraph must be visible: ${rect.top - bounds.top}`);
        // The first hidden tool may end just above the viewport; a later
        // placeholder is the bogus first-visible row that steals the anchor.
        const hidden = Array.from(scroller.querySelectorAll<HTMLElement>(".chat-group-items [data-chat-item-id]"))
          .find(element => {
            const box = element.getBoundingClientRect();
            return box.height > 0 && box.bottom > bounds.top && box.top < bounds.bottom;
          });
        if (!hidden) throw new Error("A nonpresented tool placeholder must overlap the reading viewport");
        return { index, offset: range.getBoundingClientRect().top - bounds.top, width: rect.width,
          hidden: { top: hidden.getBoundingClientRect().top - bounds.top, height: hidden.getBoundingClientRect().height,
            visibility: hidden.checkVisibility?.({ contentVisibilityAuto: true, visibilityProperty: true }) },
          viewportHeight: scroller.clientHeight, remaining: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop };
      });
      expect(reading.remaining).toBeGreaterThan(2000);
      await page.setViewportSize(touch ? { width: 480, height: 844 } : { width: 1600, height: 900 });
      await frames(page, 24);
      const final = await paragraph.evaluate((node, index) => {
        const range = node.ownerDocument.createRange(); range.setStart(node.firstChild!, index); range.setEnd(node.firstChild!, index + 1);
        return { offset: range.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top,
          width: node.getBoundingClientRect().width };
      }, reading.index);
      await saveEvidence(testInfo, evidenceName(engine, touch, false, "collapsed-group-reading-anchor"), JSON.stringify({ reading, final, drift: final.offset - reading.offset }));
      expect(reading.hidden.height, "the closed group's descendant must expose a real placeholder box").toBeGreaterThan(0);
      expect(reading.hidden.top + reading.hidden.height, "the hidden placeholder must overlap the reading viewport").toBeGreaterThan(0);
      expect(reading.hidden.top).toBeLessThan(reading.viewportHeight);
      // WebKit may report true here despite the closed ancestor. Structural
      // presentation, not this optional browser API, is the portable contract.
      if (engine === "chromium" && reading.hidden.visibility !== undefined) expect(reading.hidden.visibility).toBe(false);
      expect(Math.abs(final.width - reading.width)).toBeGreaterThan(20);
      expect(Math.abs(final.offset - reading.offset), "hidden activity placeholders must not steal the visible text anchor").toBeLessThanOrEqual(2);
    } finally { await browser.close(); }
  });

  test(`${engine} ${touch ? "touch" : "desktop"} preserves the first visible text line when a paragraph rewraps`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request);
      const timeline = await open(page, request, engine, touch, false, "rewrapped-text-anchor");
      await control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:rewrap", type: "assistant_message", createdAt: 100,
          markdown: Array.from({ length: 1600 }, (_, i) => `word${String(i).padStart(4, "0")}`).join(" ") } });
      const paragraph = timeline.locator('[data-chat-item-id="contract:rewrap"] p');
      await expect(paragraph).toContainText("word1599");
      await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await pause(page, timeline, touch);
      await timeline.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1500 }));
        el.scrollTop -= 1500;
      });
      await frames(page);
      // This small genuine movement leaves the previous fine character in
      // view. It must choose the new reading line, unlike a correction echo.
      await timeline.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -20 }));
        el.scrollTop -= 20;
      });
      await frames(page);
      const reading = await paragraph.evaluate(node => {
        const scroller = node.closest<HTMLElement>(".chat-timeline")!;
        const x = node.getBoundingClientRect().left + 5;
        const y = scroller.getBoundingClientRect().top + 8;
        const doc = node.ownerDocument as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
        const caret = doc.caretPositionFromPoint?.(x, y);
        const fallback = caret ? null : doc.caretRangeFromPoint?.(x, y);
        const text = caret?.offsetNode ?? fallback?.startContainer;
        const offset = caret?.offset ?? fallback?.startOffset;
        if (text !== node.firstChild || offset === undefined) throw new Error("Fixture must expose plain text at the reading point");
        const index = Math.min(offset, node.textContent!.length - 1);
        const range = doc.createRange();
        range.setStart(text!, index); range.setEnd(text!, index + 1);
        return { index, offset: range.getBoundingClientRect().top - scroller.getBoundingClientRect().top, width: node.getBoundingClientRect().width };
      });
      if (touch) await page.setViewportSize({ width: 480, height: 844 });
      else {
        const divider = page.locator("#chat-resizer");
        await divider.focus();
        for (let i = 0; i < 3; i++) await divider.press("ArrowLeft");
      }
      await frames(page, 24);
      const final = await paragraph.evaluate((node, index) => {
        const range = node.ownerDocument.createRange();
        range.setStart(node.firstChild!, index); range.setEnd(node.firstChild!, index + 1);
        return { offset: range.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top, width: node.getBoundingClientRect().width };
      }, reading.index);
      await saveEvidence(testInfo, evidenceName(engine, touch, false, "rewrapped-text-anchor"), JSON.stringify({ reading, final, drift: final.offset - reading.offset }));
      expect(Math.abs(final.width - reading.width), "fixture must actually change the paragraph width").toBeGreaterThan(20);
      expect(Math.abs(final.offset - reading.offset), "the same visible text line must survive rewrapping").toBeLessThanOrEqual(2);

      // A late intrinsic image size change inside this same paragraph must
      // reach the real ResizeObserver path, without a synthetic scroll event.
      await paragraph.evaluate(node => {
        const image = node.ownerDocument.createElement("img");
        image.dataset.scrollContractImage = "";
        image.alt = "Delayed intrinsic image";
        image.style.cssText = "display:block;width:10px;height:1px";
        node.prepend(image);
      });
      await frames(page, 4);
      await paragraph.locator("img[data-scroll-contract-image]").evaluate(image => { (image as HTMLElement).style.height = "400px"; });
      await frames(page, 24);
      const afterImage = await paragraph.evaluate((node, index) => {
        const text = [...node.childNodes].find(child => child.nodeType === Node.TEXT_NODE)!;
        const range = node.ownerDocument.createRange();
        range.setStart(text, index); range.setEnd(text, index + 1);
        return range.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top;
      }, reading.index);
      await saveEvidence(testInfo, evidenceName(engine, touch, false, "intrinsic-image-text-anchor"), JSON.stringify({ initial: reading.offset, afterImage, drift: afterImage - reading.offset }));
      expect(Math.abs(afterImage - reading.offset), "intrinsic growth above the text inside one paragraph must not move the reading line").toBeLessThanOrEqual(2);
    } finally {
      await browser.close();
    }
  });

  for (const child of [false, true]) test(`${engine} ${touch ? "touch" : "desktop"} ${child ? "child" : "parent"} preserves a paused word during paragraph append and rewrap`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request, "Scroll contract", child);
      const timeline = await open(page, request, engine, touch, child, "append-rewrap-word");
      const markdown = Array.from({ length: 1600 }, (_, i) => `word${String(i).padStart(4, "0")}`).join(" ");
      const update = (markdown: string) => control(request, { action: "item", conversationId: conversation.id,
        item: { id: "contract:append-rewrap", type: "assistant_message", createdAt: 100, markdown } });
      await update(markdown);
      const paragraph = timeline.locator('[data-chat-item-id="contract:append-rewrap"] p');
      await expect(paragraph).toContainText("word1599");
      await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await pause(page, timeline, touch);
      await timeline.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1500 }));
        el.scrollTop -= 1500;
      });
      await frames(page);
      const reading = await paragraph.evaluate(node => {
        const viewport = node.closest<HTMLElement>(".chat-timeline")!;
        const doc = node.ownerDocument as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
        const x = node.getBoundingClientRect().left + 5, y = viewport.getBoundingClientRect().top + 8;
        const caret = doc.caretPositionFromPoint?.(x, y);
        const fallback = caret ? null : doc.caretRangeFromPoint?.(x, y);
        const text = caret?.offsetNode ?? fallback?.startContainer;
        const index = caret?.offset ?? fallback?.startOffset;
        if (text !== node.firstChild || index === undefined) throw new Error("Fixture must expose a visible plain-text word");
        let start = Math.min(index, node.textContent!.length - 1), end = start;
        while (start > 0 && /\S/.test(node.textContent![start - 1]!)) start--;
        while (end < node.textContent!.length && /\S/.test(node.textContent![end]!)) end++;
        if (end === start) throw new Error("Fixture reading point must hit a word, not whitespace");
        const range = doc.createRange(); range.setStart(text!, start); range.setEnd(text!, end);
        return { start, end, word: node.textContent!.slice(start, end),
          offset: range.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
          bottom: range.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top, height: viewport.clientHeight,
          width: node.getBoundingClientRect().width };
      });
      const previousNode = await paragraph.elementHandle();
      // Rewrap in the same DOM-update turn as the append, before the ensuing
      // ResizeObserver correction. No fake geometry or synthetic resize event.
      const resize = await timeline.evaluateHandle(el => {
        const state = { changed: false, disconnect: () => observer.disconnect() };
        const observer = new MutationObserver(() => {
          if (!el.querySelector('[data-chat-item-id="contract:append-rewrap"] p')?.textContent?.endsWith(" appended-tail")) return;
          observer.disconnect();
          el.style.width = `${el.clientWidth - 64}px`;
          state.changed = true;
        });
        observer.observe(el, { childList: true, subtree: true, characterData: true });
        return state;
      });
      try {
        await update(`${markdown} appended-tail`);
        await expect(paragraph).toContainText("appended-tail");
        await expect.poll(() => resize.evaluate(state => state.changed)).toBe(true);
        await frames(page, 24);
        const final = await paragraph.evaluate((node, reading) => {
          const range = node.ownerDocument.createRange();
          range.setStart(node.firstChild!, reading.start); range.setEnd(node.firstChild!, reading.end);
          return { word: node.textContent!.slice(reading.start, reading.end),
            offset: range.getBoundingClientRect().top - node.closest(".chat-timeline")!.getBoundingClientRect().top,
            width: node.getBoundingClientRect().width };
        }, reading);
        await saveEvidence(testInfo, evidenceName(engine, touch, child, "append-rewrap-word"), JSON.stringify({ reading, final, drift: final.offset - reading.offset }));
        expect(await previousNode!.evaluate(node => node.isConnected), "the append must exercise replacement DOM").toBe(false);
        expect(reading.bottom, "the captured word must intersect the viewport").toBeGreaterThan(0);
        expect(reading.offset, "the captured word must intersect the viewport").toBeLessThan(reading.height);
        expect(Math.abs(final.width - reading.width), "the paragraph must really rewrap").toBeGreaterThan(20);
        expect(final.word).toBe(reading.word);
        expect(Math.abs(final.offset - reading.offset), "the unchanged visible word must survive append and rewrap").toBeLessThanOrEqual(2);
        await expect(page.locator(child ? "#chat-drilldown-latest" : "#chat-latest")).toBeVisible();
      } finally {
        await resize.evaluate(state => state.disconnect());
        await resize.dispose();
        await previousNode?.dispose();
      }
    } finally {
      await browser.close();
    }
  });

  test(`${engine} ${touch ? "touch" : "desktop"} reduced motion follows directly without intermediate positions`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request);
      const timeline = await open(page, request, engine, touch, false, "reduced-motion");
      const trace = await timeline.evaluateHandle(el => {
        const state = { active: true, samples: [] as Array<{ top: number; extent: number; height: number }>,
          writes: [] as Array<{ top: number; extent: number; height: number }> };
        const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
        Object.defineProperty(el, "scrollTop", { configurable: true,
          get() { return descriptor.get!.call(this); },
          set(top: number) {
            descriptor.set!.call(this, top);
            state.writes.push({ top: descriptor.get!.call(this), extent: el.scrollHeight, height: el.clientHeight });
          },
        });
        const sample = () => {
          state.samples.push({ top: el.scrollTop, extent: el.scrollHeight, height: el.clientHeight });
          if (state.active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        return state;
      });
      try {
        await frames(page);
        await control(request, { action: "item", conversationId: conversation.id,
          item: { id: "contract:reduced", type: "assistant_message", createdAt: 100,
            markdown: Array.from({ length: 12 }, (_, i) => `Reduced motion paragraph ${i}. ${"Output. ".repeat(12)}`).join("\n\n") } });
        await expect(timeline).toContainText("Reduced motion paragraph 11.");
        await frames(page, 12);
        const { samples, writes } = await trace.evaluate(state => { state.active = false; return { samples: state.samples, writes: state.writes }; });
        await saveEvidence(testInfo, evidenceName(engine, touch, false, "reduced-motion-frames"), JSON.stringify({ samples, writes }));
        expect(samples.at(-1)!.extent - samples.at(-1)!.height - samples.at(-1)!.top).toBeLessThanOrEqual(2);
        expect(writes.length).toBeGreaterThan(0);
        expect(writes.filter(write => Math.abs(write.extent - write.height - write.top) > 2),
          "each reduced-motion correction must directly reach its current bottom").toEqual([]);
        // Markdown may produce more than one layout. A sample taken after a
        // new layout but before its correction is not an animation frame.
        expect(samples.filter((sample, i) => i > 0 && sample.extent === samples[i - 1]!.extent
          && sample.height === samples[i - 1]!.height && sample.top > samples[i - 1]!.top + 0.5
          && sample.extent - sample.height - sample.top > 2),
          "reduced motion must not expose animated intermediate positions").toEqual([]);
      } finally {
        await trace.evaluate(state => { state.active = false; });
        await timeline.evaluate(el => { Reflect.deleteProperty(el, "scrollTop"); });
        await trace.dispose();
      }
    } finally {
      await browser.close();
    }
  });

  if (!touch) for (const child of [false, true]) test(`${engine} desktop ${child ? "child" : "parent"} diagonal shell input retains horizontal progress during following`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    try {
      const shape = child ? "bash" : "command";
      const fixture = await bootShell(page, request, { child, shape, output: log(100, true),
        extra: Array.from({ length: 20 }, (_, i) => ({ id: `shell-context:${i}`, type: "assistant_message" as const,
          createdAt: i + 2, markdown: `History ${i}\n\n${"Earlier conversation. ".repeat(20)}` })) });
      const { viewport, timeline } = fixture;
      // Hover may navigate to the scrollport. Establish reader baselines afterward.
      await viewport.hover();
      await expect.poll(() => viewport.evaluate(el => el.scrollWidth - el.clientWidth)).toBeGreaterThan(180);
      await expect.poll(() => viewport.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await timeline.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -4 }));
        el.scrollTop -= 4;
      });
      await frames(page);
      const viewportElement = await viewport.elementHandle();
      const horizontal = await page.evaluateHandle(el => {
        const outer = el.closest<HTMLElement>(".chat-timeline")!;
        const rowId = el.closest<HTMLElement>("[data-chat-item-id]")!.dataset.chatItemId!;
        const offset = () => {
          const row = outer.querySelector<HTMLElement>(`[data-chat-item-id="${CSS.escape(rowId)}"]`);
          return row ? row.getBoundingClientRect().top - outer.getBoundingClientRect().top : Number.NaN;
        };
        const state = { active: true, calibrating: true,
          initialLeft: el.scrollLeft, outerTop: outer.scrollTop, outerOffset: offset(), appendStart: -1,
          inputs: [] as Array<{ trusted: boolean; x: number; y: number; beforeLeft: number; maxLeft: number; connected: boolean; cancelled?: boolean }>,
          scrolls: [] as Array<{ trusted: boolean; left: number; top: number; time: number }>,
          writes: [] as Array<{ beforeLeft: number; left: number; top: number; time: number; calibration: boolean }>,
          verticalWrites: [] as Array<{ beforeTop: number; top: number; time: number }>,
          samples: [] as Array<{ left: number; outerTop: number; outerOffset: number }>,
          markAppend() { this.appendStart = this.samples.length; },
          stop() {
            this.active = false; el.removeEventListener("wheel", input, true); el.removeEventListener("scroll", scroll, true);
            Reflect.deleteProperty(el, "scrollLeft"); Reflect.deleteProperty(el, "scrollTop");
          },
          snapshot() { return { initialLeft: this.initialLeft, outerTop: this.outerTop, outerOffset: this.outerOffset,
            appendStart: this.appendStart,
            inputs: this.inputs, scrolls: this.scrolls, writes: this.writes, verticalWrites: this.verticalWrites, samples: this.samples }; } };
        const input = (event: WheelEvent) => {
          const observation = { trusted: event.isTrusted, x: event.deltaX, y: event.deltaY, beforeLeft: el.scrollLeft,
            maxLeft: el.scrollWidth - el.clientWidth, connected: el.isConnected, cancelled: false };
          state.inputs.push(observation);
          queueMicrotask(() => { observation.cancelled = event.defaultPrevented; });
        };
        const scroll = (event: Event) => state.scrolls.push({ trusted: event.isTrusted,
          left: el.scrollLeft, top: el.scrollTop, time: performance.now() });
        const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollLeft")!;
        Object.defineProperty(el, "scrollLeft", { configurable: true,
          get() { return descriptor.get!.call(this); },
          set(left: number) {
            state.writes.push({ beforeLeft: descriptor.get!.call(this), left, top: el.scrollTop, time: performance.now(), calibration: state.calibrating });
            descriptor.set!.call(this, left);
          } });
        const topDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
        Object.defineProperty(el, "scrollTop", { configurable: true,
          get() { return topDescriptor.get!.call(this); },
          set(top: number) {
            state.verticalWrites.push({ beforeTop: topDescriptor.get!.call(this), top, time: performance.now() });
            topDescriptor.set!.call(this, top);
          } });
        el.addEventListener("wheel", input, { capture: true, passive: true });
        el.addEventListener("scroll", scroll, { capture: true, passive: true });
        const sample = () => {
          if (!state.active) return;
          state.samples.push({ left: el.scrollLeft, outerTop: outer.scrollTop, outerOffset: offset() });
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        return state;
      }, viewportElement!);
      const vertical = await recordFollowing(viewport);
      try {
        // Verify the observer sees the application's main-world property writes.
        // A same-value calibration delegates to the native setter without input.
        await page.evaluate(el => { el.scrollLeft = el.scrollLeft; }, viewportElement!);
        expect(await horizontal.evaluate(state => state.writes.some(write => write.calibration && write.beforeLeft === write.left)),
          "horizontal-write observation must be calibrated in the application world").toBe(true);
        await horizontal.evaluate(state => { state.calibrating = false; });
        await frames(page);
        const from = await viewport.evaluate(el => el.scrollTop);
        await inputDuringMotion(viewport, from, "Shell never exposed in-flight following",
          () => fixture.update(shell(shape, log(140, true))), () => page.mouse.wheel(60, 60));
        await expect(viewport.locator(".chat-shell-lines > span")).toHaveCount(140);
        await frames(page, 24);
        const retained = await viewport.evaluate(el => el.scrollLeft);
        await horizontal.evaluate(state => state.markAppend());
        await fixture.update(shell(shape, log(160, true)));
        await expect(viewport.locator(".chat-shell-lines > span")).toHaveCount(160);
        await frames(page, 24);
        const observed = await horizontal.evaluate(state => state.snapshot());
        const samples = await vertical.evaluate(state => { state.active = false; return state.samples; });
        expect(observed.inputs.some(event => event.trusted && event.x > 0 && event.y > 0), "native diagonal wheel must reach the shell").toBe(true);
        expect(observed.inputs.every(event => event.connected && event.maxLeft > 180 && !event.cancelled), "native input needs an attached, overflowing, uncancelled shell").toBe(true);
        expect(retained - observed.initialLeft, "horizontal reader progress must survive the next correction").toBeGreaterThan(2);
        const firstProgress = observed.samples.findIndex(sample => sample.left > observed.initialLeft + 2);
        expect(firstProgress, "observe actual horizontal movement, not only requested input").toBeGreaterThanOrEqual(0);
        const progress = observed.samples.slice(firstProgress);
        expect(progress.slice(1).filter((sample, i) => sample.left < progress[i]!.left - 2), "following must not snap horizontal progress backward").toEqual([]);
        const afterAppend = observed.samples.slice(observed.appendStart);
        expect(afterAppend.length).toBeGreaterThan(0);
        expect(Math.max(...afterAppend.map(sample => Math.abs(sample.left - retained))), "later output must retain the chosen column").toBeLessThanOrEqual(2);
        expect(Math.abs(await viewport.evaluate(el => el.scrollLeft) - retained)).toBeLessThanOrEqual(2);
        expect(Math.max(...observed.samples.map(sample => Math.abs(sample.outerTop - observed.outerTop))), "inner input must not move outer scrollTop").toBeLessThanOrEqual(2);
        expect(observed.samples.every(sample => Number.isFinite(sample.outerOffset)), "the outer reading row must survive every sampled frame").toBe(true);
        expect(Math.max(...observed.samples.map(sample => Math.abs(sample.outerOffset - observed.outerOffset))), "inner input must not move the outer reading anchor").toBeLessThanOrEqual(2);
        expectSmoothFollowing(samples, "diagonal shell");
      } finally {
        try {
          const horizontalEvidence = await horizontal.evaluate(state => { state.stop(); return state.snapshot(); });
          const verticalEvidence = await vertical.evaluate(state => { state.active = false; return state.samples; });
          await saveEvidence(testInfo, evidenceName(engine, touch, child, "diagonal-shell-frames"), JSON.stringify({ horizontal: horizontalEvidence, vertical: verticalEvidence }));
        } catch { /* evidence must not replace the original failure */ }
        await horizontal.dispose(); await vertical.dispose(); await viewportElement?.dispose();
      }
    } finally {
      await browser.close();
    }
  });

  test(`${engine} ${touch ? "touch" : "desktop"} sending shows the message, and a reader who scrolls back up keeps their anchor through the streamed reply`, { tag: "@perf" }, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
    try {
      await request.post("/__e2e/reset");
      const { conversation } = await seed(request);
      const timeline = await open(page, request, engine, touch, false, "paused-send-anchor");
      await pause(page, timeline, touch);
      const input = page.locator("#chat-input");
      await input.fill("Show me what I sent");
      if (touch) await page.locator("#chat-send").tap();
      else await input.press("Enter");
      await expect(page.locator("#chat-items").getByText("Show me what I sent")).toBeInViewport();
      await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2);
      await expect(page.locator("#chat-latest")).toBeHidden();
      await frames(page, 24);
      await pause(page, timeline, touch);
      const anchor = await timeline.evaluate(el => {
        const top = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll<HTMLElement>("[data-chat-item-id]")]
          .find(row => row.getBoundingClientRect().top >= top)!;
        return { id: row.dataset.chatItemId!, offset: row.getBoundingClientRect().top - top };
      });
      const trace = await timeline.evaluateHandle((el, id) => {
        const state = { active: true, offsets: [] as Array<number | null> };
        const sample = () => {
          const row = el.querySelector<HTMLElement>(`[data-chat-item-id="${CSS.escape(id)}"]`);
          state.offsets.push(row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null);
          if (state.active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        return state;
      }, anchor.id);
      try {
        await frames(page);
        const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
        let sent: { id: string; createdAt: number } | undefined;
        await expect.poll(async () => {
          const response = await request.get(`/api/chat/conversations/${encodeURIComponent(conversation.id)}?t=${encodeURIComponent(token)}`);
          expect(response.ok()).toBe(true);
          const snapshot = await response.json();
          sent = snapshot.items.find((item: { type: string; text?: string }) =>
            item.type === "user_message" && item.text === "Show me what I sent");
          return !!sent;
        }).toBe(true);
        const replyId = "contract:paused-send-reply";
        await control(request, { action: "item", conversationId: conversation.id,
          item: { id: replyId, type: "assistant_message", createdAt: sent!.createdAt + 1,
            markdown: "Reply after the submitted message." } });
        await expect(timeline).toContainText("Reply after the submitted message.");
        const latest = page.locator("#chat-latest");
        for (let chunk = 0; chunk < 2; chunk++) {
          await control(request, { action: "delta", conversationId: conversation.id, itemId: replyId,
            delta: `\n\nReply chunk ${chunk}. ${"Subsequent assistant output. ".repeat(40)}` });
          await expect(timeline).toContainText(`Reply chunk ${chunk}.`);
          await frames(page, 24);
          await expect(latest).toBeVisible();
        }
        const rows = await timeline.locator("[data-chat-item-id]").evaluateAll(nodes =>
          nodes.map(node => (node as HTMLElement).dataset.chatItemId));
        const sentIndex = rows.indexOf(sent!.id);
        expect(sentIndex, "fixture must contain the accepted submitted message").toBeGreaterThanOrEqual(0);
        expect(rows.indexOf(replyId), "the streamed reply must follow the submitted message").toBeGreaterThan(sentIndex);
        const offsets = await trace.evaluate(state => { state.active = false; return state.offsets; });
        await saveEvidence(testInfo, evidenceName(engine, touch, false, "paused-send-anchor"), JSON.stringify({ anchor, offsets }));
        expect(offsets.length).toBeGreaterThan(0);
        expect(offsets, "the reading anchor must survive reply rendering").not.toContain(null);
        const drift = Math.max(...offsets.map(offset => Math.abs(offset! - anchor.offset)));
        expect(drift, "a streamed reply must not pull a paused reader to latest, even transiently").toBeLessThanOrEqual(2);
        expect(await timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(2);
        await expect(latest).toBeVisible();
      } finally {
        await trace.evaluate(state => { state.active = false; });
        await trace.dispose();
      }
    } finally {
      await browser.close();
    }
  });
}
