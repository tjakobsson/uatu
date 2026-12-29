import type { APIRequestContext, Locator, Page, Route } from "@playwright/test";

import { chooseChatModel, openChatPanel, openChatPending } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import {
  backdropPoint,
  centreOf,
  checkerboardPng,
  expectShortViewerInvariants,
  SHORT_VIEWS,
  expectViewerChromeReachable,
  expectViewerClosed,
  expectViewerOpen,
  expectPanKeepsStripShown,
  pinViewerChrome,
  pinch,
  recordWheels,
  viewerDialog,
  viewerMediaPoint,
} from "./media-viewer-helpers";
import { afterAnimationFrames } from "./sync-helpers";
import { DOUBLE_TAP_MAX_GAP_MS, DOUBLE_TAP_SLOP } from "../../src/zoom/gestures";
import { readStageScale } from "./transform-helpers";

// 1x1 red PNG — small enough to inline, real enough to sniff.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let token = "";

async function bootChat(page: Page, request: APIRequestContext): Promise<void> {
  await request.post("/__e2e/reset");
  const response = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
  token = response.token;
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") {
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
  } else await openChatPanel(page);
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
}

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<unknown> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

type HeldRoute = {
  /** Resolves once `count` requests are waiting at (or have passed) the route. */
  held(count?: number): Promise<void>;
  /** Lets every held request, and every later one, through. */
  release(): void;
};

// Holds matching requests at the route until the test releases them, so a
// request is provably in flight across the steps that must interleave with
// it — a timer in the handler only makes that likely.
async function holdRoute(
  page: Page,
  url: string,
  respond: (route: Route) => Promise<void> = route => route.continue(),
): Promise<HeldRoute> {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let arrived = 0;
  await page.route(url, async route => {
    arrived += 1;
    await gate;
    await respond(route);
  });
  return {
    held: async (count = 1) => { await expect.poll(() => arrived).toBeGreaterThanOrEqual(count); },
    release,
  };
}

const refuseUpload = (route: Route) => route.fulfill({
  status: 415,
  contentType: "application/json",
  body: JSON.stringify({ error: "attachments must be PNG, JPEG, GIF, or WebP images" }),
});

async function newConversation(page: Page): Promise<string> {
  const select = page.locator("#chat-conversation-select");
  // Waits for the value to CHANGE, not merely be non-empty: a second call
  // would otherwise read the previous conversation's id before the newly
  // created one lands in the select.
  const before = await select.inputValue().catch(() => "");
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(select).not.toHaveValue(before);
  return select.inputValue();
}

async function attachViaPicker(page: Page, name = "shot.png", buffer = PNG): Promise<void> {
  const uploaded = page.waitForResponse(response => response.url().includes("/attachments") && response.request().method() === "POST");
  await page.locator("#chat-attach-input").setInputFiles({ name, mimeType: "image/png", buffer });
  expect((await uploaded).status()).toBe(201);
}

async function send(page: Page, text: string): Promise<void> {
  const input = page.locator("#chat-input");
  await input.fill(text);
  const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
  await input.press("Enter");
  await accepted;
}

// Dispatches a synthetic paste carrying an image file (and optionally text)
// onto the composer input — the clipboard itself is not scriptable headlessly.
async function pasteImage(page: Page, options: { text?: string; type?: string; name?: string } = {}): Promise<void> {
  await page.evaluate(async ({ bytes, text, type, name }) => {
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], name, { type }));
    if (text) transfer.setData("text/plain", text);
    input.focus();
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, { bytes: Array.from(PNG), text: options.text ?? "", type: options.type ?? "image/png", name: options.name ?? "pasted.png" });
}

test.describe("chat image attachments", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("picker attaches, sends with the message, renders in the timeline, and survives reload", async ({ page }) => {
    await newConversation(page);

    await attachViaPicker(page);
    const pending = page.locator("#chat-attachments .chat-attachment");
    await expect(pending).toHaveCount(1);
    await expect(pending.first()).toContainText("shot.png");

    await send(page, "look at this screenshot");
    // The strip clears optimistically and the message renders its thumbnail
    // from the workspace's serve route, not from local state.
    await expect(page.locator("#chat-attachments")).toBeHidden();
    const thumb = page.locator("#chat-items .chat-user-message .chat-message-attachment-thumb");
    await expect(thumb).toHaveCount(1);
    await expect(thumb).toHaveAttribute("src", /\/api\/chat\/attachments\//);
    // The bytes actually serve: a broken image would have naturalWidth 0.
    await expect.poll(() => thumb.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);

    // Replay: a reload rebuilds the same presentation from stored history.
    await page.reload();
    await openChatPanel(page);
    const replayed = page.locator("#chat-items .chat-user-message .chat-message-attachment-thumb");
    await expect(replayed).toHaveCount(1);
    await expect.poll(() => replayed.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  });

  test("paste stages images and keeps pasted text; unsupported and excess intakes are refused", async ({ page }) => {
    await newConversation(page);

    await pasteImage(page, { text: "words that must survive" });
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await expect(page.locator("#chat-input")).toHaveValue("words that must survive");

    // An unsupported type is refused with a visible reason; the draft and the
    // staged attachment are untouched.
    await pasteImage(page, { type: "image/tiff", name: "scan.tiff" });
    await expect(page.locator("#chat-composer-error")).toContainText("not a supported image");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await expect(page.locator("#chat-input")).toHaveValue("words that must survive");

    // A mixed paste stages the image and refuses the rest out loud.
    await page.evaluate(async ({ bytes }) => {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], "mixed-paste.png", { type: "image/png" }));
      transfer.items.add(new File(["words"], "clipboard.txt", { type: "text/plain" }));
      input.focus();
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, { bytes: Array.from(PNG) });
    await expect(page.locator("#chat-composer-error")).toContainText("clipboard.txt is not a supported image");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(2);
    await expect(page.locator("#chat-input")).toHaveValue("words that must survive");

    // A paste with nothing attachable in it is refused out loud rather than
    // passing silently; it stages nothing and leaves the draft alone.
    await page.evaluate(() => {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File(["%PDF-1.4"], "spec.pdf", { type: "application/pdf" }));
      input.focus();
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#chat-composer-error")).toContainText("Only PNG, JPEG, GIF, or WebP");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(2);
    await expect(page.locator("#chat-input")).toHaveValue("words that must survive");

    // The per-message bound refuses the ninth image and keeps the eight.
    for (let index = 0; index < 6; index += 1) await attachViaPicker(page, `extra-${index}.png`);
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(8);
    await pasteImage(page, { name: "ninth.png" });
    await expect(page.locator("#chat-composer-error")).toContainText("at most 8 images");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(8);

    // Removal drops exactly the removed attachment.
    await page.locator("#chat-attachments .chat-attachment", { hasText: "pasted.png" }).locator(".chat-attachment-remove").click();
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(7);
    await expect(page.locator("#chat-input")).toHaveValue("words that must survive");
  });

  test("drop stages images, non-image drops are refused, and the highlight resets", async ({ page }) => {
    await newConversation(page);

    await page.evaluate(async ({ bytes }) => {
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], "dropped.png", { type: "image/png" }));
      form.dispatchEvent(new DragEvent("dragover", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      form.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, { bytes: Array.from(PNG) });
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await expect(page.locator("#chat-composer")).not.toHaveClass(/is-drop-target/);

    await page.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File(["not an image"], "notes.txt", { type: "text/plain" }));
      form.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#chat-composer-error")).toContainText("Only PNG, JPEG, GIF, or WebP");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);

    // A mixed drop stages the image and refuses the rest out loud — a file
    // that vanished silently would read as attached.
    await page.evaluate(async ({ bytes }) => {
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], "mixed.png", { type: "image/png" }));
      transfer.items.add(new File(["words"], "notes.txt", { type: "text/plain" }));
      form.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, { bytes: Array.from(PNG) });
    await expect(page.locator("#chat-composer-error")).toContainText("notes.txt is not a supported image");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(2);
  });

  test("attach affordances are absent without the capability and inactive for a blind model", async ({ page, request }) => {
    // Without the attachments capability the control is removed, not disabled.
    await control(request, { action: "declareOnly", capabilities: ["models"] });
    await page.reload();
    await openChatPanel(page);
    await newConversation(page);
    await expect(page.locator("#chat-attach")).toHaveCount(0);
    // Paste falls through to default behavior: nothing stages, no error.
    await pasteImage(page);
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(0);

    // With the capability but a model that cannot see images, the control is
    // visible but inactive and names the model; paste is refused the same way.
    // A reset rotates the workspace credential, so the page re-boots fully.
    await bootChat(page, request);
    await control(request, {
      action: "models",
      models: [{ selection: { providerId: "openai", modelId: "gpt-5" }, provider: "OpenAI", name: "GPT-5", contextLimit: 100000 }],
    });
    await control(request, { action: "nextConversationConfiguration", configuration: { model: { providerId: "openai", modelId: "gpt-5" } } });
    await newConversation(page);
    const attach = page.locator("#chat-attach");
    await expect(attach).toBeVisible();
    await expect(attach).toBeDisabled();
    await expect(attach).toHaveAttribute("aria-label", "GPT-5 cannot see images");
    await pasteImage(page);
    await expect(page.locator("#chat-composer-error")).toContainText("GPT-5 cannot see images");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(0);
  });

  test("held messages keep their thumbnails and deliver with them when the turn ends", async ({ page, request }) => {
    const conversationId = await newConversation(page);

    await send(page, "Start the work");
    await expect(page.locator("#chat-stop")).toBeEnabled();

    await attachViaPicker(page, "follow-up.png");
    await send(page, "and look at this");
    const held = page.locator("#chat-queue .is-held");
    await expect(held).toHaveCount(1);
    await expect(held.locator(".chat-message-attachment-thumb")).toHaveCount(1);

    await control(request, { action: "status", conversationId, status: "completed" });
    await expect(page.locator("#chat-queue .is-held")).toHaveCount(0);
    const delivered = page.locator("#chat-items [data-chat-item-id]").last();
    await expect(delivered).toContainText("and look at this");
    await expect(delivered.locator(".chat-message-attachment-thumb")).toHaveCount(1);
  });

  for (const outcome of ["applied before 502", "applied after 502", "refused", "refused with identical content", "unanswered after takeover"] as const) {
    test(`queued image Save: ${outcome} keeps only unsaved work`, async ({ page, browser, baseURL }) => {
      const applied = outcome.startsWith("applied"), identical = outcome === "refused with identical content";
      const id = await newConversation(page);
      await send(page, "Start the work");
      if (identical) await attachViaPicker(page, "edit.png");
      await send(page, "Pending");
      await openChatPending(page);
      const held = page.locator("#chat-queue .is-held").first(), input = page.locator("#chat-input");
      await held.locator("[data-queue-edit]").click();
      await expect(input).toHaveValue("Pending");
      if (!identical) await attachViaPicker(page, "edit.png");
      const other = await browser.newPage({ baseURL });
      try {
        await other.goto(`/?t=${encodeURIComponent(token)}`);
        await openChatPanel(other);
        await other.locator("#chat-conversation-select").selectOption(id);
        await openChatPending(other);
        const elsewhere = other.locator("#chat-queue .is-held").first();
        await expect(elsewhere).toContainText("On another screen");
        const save = await holdRoute(page, "**/queue/*/edit", async route => {
          if (outcome.startsWith("refused")) return route.continue();
          if (outcome === "applied before 502") {
            expect((await route.fetch()).ok()).toBe(true);
            await expect(held).toContainText("edit.png");
          }
          await route.fulfill({ status: 502, json: { error: "Response lost" } });
        });
        await page.locator("#chat-send").click();
        await save.held();
        const error = page.locator("#chat-composer-error"), images = page.locator("#chat-attachments .chat-attachment");
        if (applied) {
          await input.fill("Newer draft");
          await attachViaPicker(page, "newer.png");
          const response = page.waitForResponse("**/queue/*/edit");
          save.release();
          const failed = await response;
          expect(failed.status()).toBe(502);
          if (outcome === "applied after 502") {
            await expect(error).toContainText("not saved yet");
            // Only now let the intercepted request reach the server.
            expect((await page.request.fetch(failed.request())).ok()).toBe(true);
          }
          await expect(elsewhere).toContainText("edit.png");
          await expect(page.locator("#chat-send")).not.toHaveText("Save");
          await expect(input).toHaveValue("Newer draft");
          await expect(images).toHaveCount(1);
          await expect(images).toContainText("newer.png");
          await expect(error).toBeHidden();
        } else {
          await elsewhere.locator("[data-queue-edit]").click();
          await other.getByRole("button", { name: "Cancel edit" }).click();
          await expect(held).not.toContainText("Being edited");
          const response = page.waitForResponse("**/queue/*/edit");
          save.release();
          if (outcome === "unanswered after takeover") {
            expect((await response).status()).toBe(502);
            await expect(error).toContainText("not saved yet");
            await send(other, "Another message");
          } else expect((await response).status()).toBe(409);
          await expect(page.locator("#chat-send")).not.toHaveText("Save");
          await expect(input).toHaveValue("Pending");
          await expect(images).toContainText("edit.png");
          await expect(error).toContainText(outcome.startsWith("refused") ? "not saved" : "ended somewhere else");
          if (!identical) await expect(held).not.toContainText("edit.png");
        }
      } finally { await other.close(); }
    });
  }

  test("typing a third draft while Edit starts leaves the message and its image queued", async ({ page }) => {
    const id = await newConversation(page);
    await send(page, "Start the work");
    await attachViaPicker(page, "queued.png");
    await send(page, "Queued text");
    const held = page.locator("#chat-queue .is-held");
    await expect(held).toHaveCount(1);
    await page.addInitScript(id => {
      const key = Object.keys(localStorage).find(key => key.endsWith(":uatu:chat-presentation"))!;
      const state = JSON.parse(localStorage.getItem(key)!);
      state.keptDrafts[id] = "Kept text";
      localStorage.setItem(key, JSON.stringify(state));
    }, id);
    await page.reload();
    await openChatPanel(page);
    const swap = page.locator("#chat-kept-draft-swap"), input = page.locator("#chat-input");
    await expect(swap).toBeVisible();
    await expect(input).toHaveValue("");
    const begin = await holdRoute(page, "**/queue/*/edit");
    await openChatPending(page);
    await held.locator("[data-queue-edit]").click();
    await begin.held();
    await input.fill("New text");
    await attachViaPicker(page, "new.png");
    const images = page.locator("#chat-attachments .chat-attachment");
    await expect(images).toHaveCount(1);
    begin.release();
    await expect(page.locator("#chat-composer-error")).toContainText("Send or clear");
    await expect(held).toContainText("Queued text");
    await expect(held).not.toContainText("Being edited");
    await expect(input).toHaveValue("New text");
    await expect(images).toHaveCount(1);
    await expect(images).toContainText(["new.png"]);
    await swap.click();
    await expect(input).toHaveValue("Kept text");
    await expect(images).toHaveCount(0);
    await swap.click();
    await expect(input).toHaveValue("New text");
    await images.locator(".chat-attachment-remove").click();
    await input.clear();
    await openChatPending(page);
    await held.locator("[data-queue-edit]").click();
    await expect(input).toHaveValue("Queued text");
    await expect(images).toHaveCount(1);
    await expect(images).toContainText(["queued.png"]);
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await expect(input).toHaveValue("Kept text");
    await expect(images).toHaveCount(0);
  });

  test("a queued message under edit takes images by the model it was sent with, also after a reload", async ({ page, request }) => {
    await control(request, { action: "models", models: [
      { selection: { providerId: "openai", modelId: "seeing" }, provider: "OpenAI", name: "Seeing", contextLimit: 100000, imageInput: true },
      { selection: { providerId: "openai", modelId: "blind" }, provider: "OpenAI", name: "Blind", contextLimit: 100000 },
    ] });
    await control(request, { action: "nextConversationConfiguration", configuration: { model: { providerId: "openai", modelId: "seeing" } } });
    await newConversation(page);
    await send(page, "Start the work");
    await attachViaPicker(page, "follow-up.png");
    await send(page, "and look at this");
    const held = page.locator("#chat-queue .is-held"), attach = page.locator("#chat-attach");
    await expect(held).toHaveCount(1);
    await chooseChatModel(page, "Blind");
    await page.locator("#chat-configuration-done").click();
    await expect(attach).toHaveAttribute("aria-label", "Blind cannot see images");

    await openChatPending(page);
    await held.locator("[data-queue-edit]").click();
    await expect(attach).toHaveAttribute("aria-label", "Attach images");
    await page.reload();
    await openChatPanel(page);
    await expect(page.locator("#chat-send")).toHaveText("Save");
    await expect(attach).toHaveAttribute("aria-label", "Attach images");
    await page.locator("#chat-input").fill("and look at this again");
    await page.locator("#chat-send").click();
    await expect(held).toContainText("and look at this again");
    await expect(held).not.toContainText("Being edited");
    await expect(attach).toHaveAttribute("aria-label", "Blind cannot see images");
  });

  test("stored attachments require the workspace credential to serve", async ({ page, request }) => {
    await newConversation(page);
    await attachViaPicker(page);
    await send(page, "guarded image");
    const src = await page.locator("#chat-items .chat-message-attachment-thumb").first().getAttribute("src");
    expect(src).toBeTruthy();

    const authorized = await request.get(`${src}?t=${encodeURIComponent(token)}`);
    expect(authorized.status()).toBe(200);
    expect((await authorized.body()).byteLength).toBe(PNG.byteLength);
    const anonymous = await request.get(src!);
    expect(anonymous.status()).toBe(401);
  });
});

test.describe("chat image attachments — review regressions", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a submit racing an in-flight upload waits and sends the image with that message", async ({ page }) => {
    await newConversation(page);
    // Hold the upload until Enter has landed while it is in flight.
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "racing.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    await page.locator("#chat-input").fill("message with a racing image");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").press("Enter");
    // The submit took the text and is waiting on the upload.
    await expect(page.locator("#chat-input")).toHaveValue("");
    upload.release();
    const promptBody = (await accepted).request().postDataJSON() as { attachments?: unknown[] };
    // The prompt carried the attachment despite Enter beating the upload.
    expect(promptBody.attachments).toHaveLength(1);
    await expect(page.locator("#chat-items .chat-user-message .chat-message-attachment-thumb")).toHaveCount(1);
    // Nothing leaked into pending for a next message.
    await expect(page.locator("#chat-attachments")).toBeHidden();
    await page.unroute("**/attachments");
  });

  test("a retry with a changed attachment set mints a fresh request id", async ({ page, request }) => {
    await newConversation(page);
    await attachViaPicker(page);
    await control(request, { action: "failPrompt" });
    const failed = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").fill("same words twice");
    await page.locator("#chat-input").press("Enter");
    await failed;
    await expect(page.locator("#chat-composer-error")).toContainText("Draft restored");
    // The refused message's attachment came back to pending; remove it, so
    // the resubmission has the same text but a different attachment set.
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await page.locator("#chat-attachments .chat-attachment-remove").click();
    const resubmitted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").press("Enter");
    await resubmitted;
    const stats = await control(request, { action: "stats" }) as { promptAttempts: string[] };
    // Two attempts, two distinct request ids: the changed set is a different
    // message, never a replay of the failed one's receipt.
    expect(stats.promptAttempts).toHaveLength(2);
    expect(new Set(stats.promptAttempts).size).toBe(2);
  });
});

test.describe("image-only messages", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("an attachment makes an empty draft sendable; removing it disables send again", async ({ page }) => {
    await newConversation(page);
    const send = page.locator("#chat-send");
    await expect(send).toBeDisabled();

    await attachViaPicker(page);
    await expect(send).toBeEnabled();

    // Removing the only attachment with no text returns to unsendable.
    await page.locator("#chat-attachments .chat-attachment-remove").click();
    await expect(send).toBeDisabled();

    await attachViaPicker(page, "solo.png");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await send.click();
    const body = (await accepted).request().postDataJSON() as { text: string; attachments?: unknown[] };
    expect(body.text).toBe("");
    expect(body.attachments).toHaveLength(1);
    const message = page.locator("#chat-items .chat-user-message").last();
    await expect(message.locator(".chat-message-attachment-thumb")).toHaveCount(1);
    // No empty text block renders under the thumbnail.
    await expect(message.locator("div")).toHaveCount(1);
  });
});

test.describe("staging chain regressions", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("an upload started while submission drains still joins the message", async ({ page }) => {
    await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    // First upload in flight; Enter lands during it; a second attach starts
    // while submission is draining the chain. Both must ride this message.
    await page.locator("#chat-attach-input").setInputFiles({ name: "first.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    await page.locator("#chat-input").fill("both images please");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-input")).toHaveValue("");
    // Staging is serialized: this intake joins the chain behind the held
    // upload the moment its change event fires.
    await page.locator("#chat-attach-input").setInputFiles({ name: "second.png", mimeType: "image/png", buffer: PNG });
    upload.release();
    const body = (await accepted).request().postDataJSON() as { attachments?: Array<{ name: string }> };
    expect(body.attachments?.map(entry => entry.name).sort()).toEqual(["first.png", "second.png"]);
    await expect(page.locator("#chat-attachments")).toBeHidden();
    await page.unroute("**/attachments");
  });

  test("overlapping intakes near the bound keep eight and refuse the excess", async ({ page }) => {
    await newConversation(page);
    for (let index = 0; index < 7; index += 1) await attachViaPicker(page, `base-${index}.png`);
    // Two back-to-back pastes race for the last slot: staging is serialized,
    // so exactly one lands and the other is refused — never nine pending.
    await pasteImage(page, { name: "eighth.png" });
    await pasteImage(page, { name: "ninth.png" });
    await expect(page.locator("#chat-composer-error")).toContainText("at most 8 images");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(8);
  });
});

test.describe("image-only staging wait", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("an image-only submit during its own upload waits and sends", async ({ page }) => {
    await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "only.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    // Send lights up on the in-flight staging, before the chip lands.
    await expect(page.locator("#chat-send")).toBeEnabled();
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(0);
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-send").click();
    upload.release();
    const body = (await accepted).request().postDataJSON() as { text: string; attachments?: unknown[] };
    expect(body.text).toBe("");
    expect(body.attachments).toHaveLength(1);
    await page.unroute("**/attachments");
  });
});

test.describe("restore stays within the cap", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("intake during a failing submit cannot overfill the restored draft", async ({ page, request }) => {
    await newConversation(page);
    for (let index = 0; index < 8; index += 1) await attachViaPicker(page, `full-${index}.png`);
    await control(request, { action: "failPrompt" });
    const prompt = await holdRoute(page, "**/prompts");
    const failed = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").fill("send all eight");
    await page.locator("#chat-input").press("Enter");
    // The submitted batch is in flight (held until released); a ninth
    // intake now must be refused against the reserved eight, so the failure
    // restore lands at exactly eight sendable references.
    await prompt.held();
    await pasteImage(page, { name: "ninth-during-flight.png" });
    await expect(page.locator("#chat-composer-error")).toContainText("at most 8 images");
    prompt.release();
    await failed;
    await expect(page.locator("#chat-composer-error")).toContainText("Draft restored");
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(8);
  });
});

test.describe("attachment viewer", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("thumbnails open the shared viewer in place and dismiss only on Escape, close or the empty backdrop", async ({ page }, testInfo) => {
    await newConversation(page);
    await attachViaPicker(page);
    // Pending-strip thumbnail opens the local preview, with no inline zoom:
    // a thumbnail is small media.
    const pending = page.locator("#chat-attachments .chat-attachment-view");
    await expect(page.locator("#chat-attachments .media-zoom-frame")).toHaveCount(0);
    await pending.click();
    const viewer = viewerDialog(page);
    await expectViewerOpen(page);
    const image = page.locator(".media-viewer-stage img");
    await expect(image).toHaveAttribute("alt", "shot.png");
    await expect(image).toHaveAttribute("src", /^blob:/);
    // The attachment's name is shown as its caption, as text.
    await expect(page.locator(".media-viewer-caption")).toBeVisible();
    await expect(page.locator(".media-viewer-caption")).toHaveText("shot.png");
    await captureScreenshot(page, testInfo, "chat-attachment-viewer-caption");
    await page.keyboard.press("Escape");
    await expectViewerClosed(page);
    await expect(pending).toBeFocused();

    await send(page, "see attached");
    // Timeline thumbnail opens the served image; a click on the image keeps
    // the viewer open, the close control and the empty backdrop dismiss it.
    const sent = page.locator("#chat-items .chat-attachment-view").first();
    await sent.click();
    await expectViewerOpen(page);
    await expect(image).toHaveAttribute("src", /\/api\/chat\/attachments\//);
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
    const media = await viewerMediaPoint(page);
    await page.mouse.click(media.x, media.y);
    await afterAnimationFrames(page);
    await expect(viewer).toHaveAttribute("open", "");
    await page.locator(".media-viewer-close").click();
    await expectViewerClosed(page);
    await sent.click();
    await expectViewerOpen(page);
    const backdrop = await backdropPoint(page);
    await page.mouse.click(backdrop.x, backdrop.y);
    await expectViewerClosed(page);
    // Still in the conversation — no navigation happened.
    await expect(page.locator("#chat-items")).toContainText("see attached");
  });

  test("a click on the caption, alone or before a click on the image, neither closes the viewer nor fits it", async ({ page }) => {
    await newConversation(page);
    await attachViaPicker(page, "shot.png", checkerboardPng(400, 300));
    await page.locator("#chat-attachments .chat-attachment-view").click();
    await expectViewerOpen(page);
    const image = page.locator(".media-viewer-stage img");
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
    // Zoomed until the image runs under the caption.
    for (let step = 0; step < 3; step += 1) await page.keyboard.press("+");
    const stage = page.locator(".media-viewer-stage");
    await expect.poll(() => readStageScale(page)).toBeGreaterThan(2);
    const zoomed = await stage.getAttribute("data-zoom-state");
    const captionBox = (await page.locator(".media-viewer-caption").boundingBox())!;
    const caption = { x: captionBox.x + captionBox.width / 2, y: captionBox.y + captionBox.height / 2 };
    // A point on the zoomed image just past the caption: close enough to the
    // caption click to pair with it, were a caption click pairable.
    const media = { x: caption.x, y: captionBox.y + captionBox.height + 12 };
    const shown = (await image.boundingBox())!;
    expect(media.y - caption.y).toBeLessThanOrEqual(DOUBLE_TAP_SLOP);
    expect(media.x > shown.x && media.x < shown.x + shown.width && media.y > shown.y && media.y < shown.y + shown.height).toBe(true);
    // Time is the test's: a close left pending would run past the window.
    await page.clock.install();
    await page.mouse.click(caption.x, caption.y);
    await page.clock.runFor(DOUBLE_TAP_MAX_GAP_MS * 2);
    await expect(viewerDialog(page)).toHaveAttribute("open", "");
    // A click on the caption and one on the image just after are no double-click.
    await page.mouse.click(caption.x, caption.y);
    await page.mouse.click(media.x, media.y);
    await page.clock.runFor(DOUBLE_TAP_MAX_GAP_MS * 2);
    await expect(viewerDialog(page)).toHaveAttribute("open", "");
    await expect(page.locator(".media-viewer-stage")).toHaveAttribute("data-zoom-state", zoomed!);
  });

  test("the caption shows a long name with its spaces in full, wrapped, and the media fits below it", async ({ page }) => {
    const name = `screenshot  of the  ${"very ".repeat(30)}long  dialog.png`;
    await newConversation(page);
    await attachViaPicker(page, name, checkerboardPng(400, 300));
    await page.locator("#chat-attachments .chat-attachment-view").click();
    await expectViewerOpen(page);
    const caption = page.locator(".media-viewer-caption");
    await expect(caption).toHaveText(name, { useInnerText: false });
    const layout = await caption.evaluate(element => {
      const box = element.getBoundingClientRect();
      return {
        whiteSpace: getComputedStyle(element).whiteSpace,
        cut: element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1,
        inside: box.left >= 0 && box.right <= window.innerWidth,
        bottom: box.bottom,
      };
    });
    expect(layout.whiteSpace).toBe("pre-wrap");
    expect(layout.cut).toBe(false);
    expect(layout.inside).toBe(true);
    // The media fits below the caption, however many lines it takes.
    const image = (await page.locator(".media-viewer-stage img").boundingBox())!;
    expect(image.y).toBeGreaterThanOrEqual(layout.bottom - 1);
  });

  test("at 320×100, a long caption and every control stay reachable", async ({ page }) => {
    const name = `screenshot  of the  ${"very ".repeat(30)}long  dialog.png`;
    await newConversation(page);
    await attachViaPicker(page, name, checkerboardPng(400, 300));
    await page.locator("#chat-attachments .chat-attachment-view").click();
    await expectViewerOpen(page);
    await page.setViewportSize({ width: 320, height: 100 });
    await afterAnimationFrames(page);
    await expectViewerChromeReachable(page);
    // With the caption pinned to the top 30px and the toolbar to the bottom
    // 40px, 30–60 is the one stretch they leave clear. Panned as far as it
    // goes either way, exactly the kept margin shows there: 96px, or all of
    // the image, or all 30px, whichever is least.
    await pinViewerChrome(page, { caption: 30, toolbar: 40 });
    await expectPanKeepsStripShown(page, 30, 60);
  });

  for (const { rootFont, inset, height } of SHORT_VIEWS) {
    test(`with a caption on a fine pointer, 320×${height}, ${inset}px inset, ${rootFont}px root font: the chrome holds the short-view invariants`, async ({ page }) => {
      await newConversation(page);
      await attachViaPicker(page, "a long screenshot name.png", checkerboardPng(400, 300));
      await page.locator("#chat-attachments .chat-attachment-view").click();
      await expectViewerOpen(page);
      await expectShortViewerInvariants(page, { rootFont, inset, height, pointer: "fine" });
    });
  }

  // Overflow is read as scrollHeight past clientHeight, with no tolerance:
  // a caption and a toolbar that fit, whatever fractional sizes the root
  // font gives them, are never taken for overflowing (no needless tab stop).
  test("a caption and a toolbar that fit are not overflowing, at whole and fractional root fonts", async ({ page }) => {
    await newConversation(page);
    await attachViaPicker(page, "shot.png", checkerboardPng(400, 300));
    await page.locator("#chat-attachments .chat-attachment-view").click();
    await expectViewerOpen(page);
    for (const rootFont of [16, 16.25, 17.3, 20, 22.7]) {
      await page.addStyleTag({ content: `html { font-size: ${rootFont}px !important; }` });
      for (const height of [400, 643, 900]) {
        await page.setViewportSize({ width: 1280, height });
        await afterAnimationFrames(page);
        for (const part of [".media-viewer-caption", ".media-viewer-toolbar"]) {
          await expect(page.locator(part), `${part} at ${rootFont}px, ${height}px tall`).not.toHaveClass(/is-overflowing/);
        }
        await expect(page.locator(".media-viewer-caption")).not.toHaveAttribute("tabindex");
      }
    }
  });

  test("a cross-origin thumbnail source never opens the viewer", async ({ page }) => {
    await newConversation(page);
    await attachViaPicker(page);
    await send(page, "origin check");
    // Rewritten and clicked in one task, so no re-render of the row can
    // restore the real source in between.
    await page.locator("#chat-items .chat-attachment-view").first().evaluate((element: HTMLElement) => {
      element.setAttribute("data-attachment-view", "https://elsewhere.invalid/shot.png");
      element.click();
    });
    await afterAnimationFrames(page);
    await expectViewerClosed(page);
  });

  test("closing the viewer never leaves the log holding a focus ring", async ({ page }) => {
    await newConversation(page);
    await attachViaPicker(page);
    await send(page, "ring check");
    // The accepted draft is re-rendered as the history item; let that land, so
    // the thumbnail that opens the viewer is the one still there at close.
    await expect(page.locator("#chat-items .chat-user-message:not(.is-pending) .chat-attachment-view")).toHaveCount(1);
    // Safari focuses the tapped tabindex="0" log, not the thumbnail button,
    // so the dialog's focus restoration returns to the container and paints
    // a ring around the whole conversation. Emulate that flow: the log holds
    // focus and the opening click is synthetic, moving none.
    await page.evaluate(() => {
      document.getElementById("chat-timeline")!.focus();
      document.querySelector<HTMLButtonElement>("#chat-items .chat-attachment-view")!.click();
    });
    await expectViewerOpen(page);
    await page.keyboard.press("Escape");
    await expectViewerClosed(page);
    // Focus returns to the thumbnail that opened the viewer.
    await expect(page.locator("#chat-items .chat-attachment-view").first()).toBeFocused();

    // With the opener gone, the dialog's own restoration lands on the log,
    // and chat's close hook blurs it.
    await page.evaluate(() => {
      document.getElementById("chat-timeline")!.focus();
      document.querySelector<HTMLButtonElement>("#chat-items .chat-attachment-view")!.click();
    });
    await expectViewerOpen(page);
    await page.evaluate(() => document.querySelector("#chat-items .chat-attachment-view")!.remove());
    await page.keyboard.press("Escape");
    await expectViewerClosed(page);
    await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? "")).not.toBe("chat-timeline");
  });
});

// Thumbnails are previews of a larger image, so even one rendered at 96 CSS
// px or more a side (the small-media floor) gets no inline zoom: activating it
// opens the viewer on the full image.
async function sendLargeThumbnail(page: Page) {
  await newConversation(page);
  await attachViaPicker(page, "large.png", checkerboardPng(400, 300));
  // The Send control, not Enter: on touch Enter adds a line.
  await page.locator("#chat-input").fill("large attachment");
  const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
  await page.getByRole("button", { name: "Send message" }).click();
  await accepted;
  const thumbnail = page.locator("#chat-items .chat-user-message:not(.is-pending) .chat-attachment-view").first();
  const image = thumbnail.locator("img");
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(400);
  const box = (await image.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(96);
  expect(box.height).toBeGreaterThanOrEqual(96);
  await expect(page.locator("#chat-items .media-zoom-frame, #chat-items .media-zoom-toolbar")).toHaveCount(0);
  return { thumbnail, image, box };
}

async function expectNotZoomedInline(page: Page, image: Locator, box: { width: number; height: number }): Promise<void> {
  await expect(page.locator("#chat-items .media-zoom-frame")).toHaveCount(0);
  expect(await image.evaluate(element => getComputedStyle(element).transform)).toBe("none");
  const after = (await image.boundingBox())!;
  expect(Math.abs(after.width - box.width)).toBeLessThan(0.5);
  expect(Math.abs(after.height - box.height)).toBeLessThan(0.5);
}

test.describe("attachment thumbnails stay viewer-only", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a thumbnail of at least 96px a side has no inline zoom; the wheel leaves it, and click and Enter open the viewer", async ({ page }) => {
    const { thumbnail, image, box } = await sendLargeThumbnail(page);
    await thumbnail.hover();
    await expect(page.locator("#chat-items .media-zoom-toolbar")).toHaveCount(0);
    const wheels = await recordWheels(page);
    await page.mouse.wheel(0, 120);
    // Ctrl+wheel is what a trackpad pinch produces.
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -120);
    await page.keyboard.up("Control");
    await expect.poll(wheels).toEqual([false, false]);
    await expectViewerClosed(page);
    await expectNotZoomedInline(page, image, box);

    await thumbnail.click();
    await expectViewerOpen(page);
    await expect(page.locator(".media-viewer-stage img")).toHaveAttribute("src", /\/api\/chat\/attachments\//);
    await page.keyboard.press("Escape");
    await expectViewerClosed(page);
    await thumbnail.focus();
    await page.keyboard.press("Enter");
    await expectViewerOpen(page);
    await page.keyboard.press("Escape");
    await expectViewerClosed(page);
    await expect(thumbnail).toBeFocused();
  });
});

test.describe("attachment thumbnails stay viewer-only on touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a pinch on a thumbnail of at least 96px a side never zooms it inline, and a tap opens the viewer", async ({ page }) => {
    const { thumbnail, image, box } = await sendLargeThumbnail(page);
    const cdp = await page.context().newCDPSession(page);
    await pinch(cdp, await centreOf(image), 30, 90);
    await afterAnimationFrames(page);
    await expectViewerClosed(page);
    await expectNotZoomedInline(page, image, box);

    await thumbnail.tap();
    await expectViewerOpen(page);
    await expect(page.locator(".media-viewer-stage img")).toHaveAttribute("src", /\/api\/chat\/attachments\//);
  });
});

test.describe("composer edits during the upload drain", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("typing while submission waits becomes the next draft, not part of the sent message", async ({ page }) => {
    await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "slow.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    await page.locator("#chat-input").fill("the message that sends");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").press("Enter");
    // The submit is draining the upload; the composer is already empty and
    // editable — this text belongs to the NEXT message.
    await expect(page.locator("#chat-input")).toHaveValue("");
    await page.locator("#chat-input").pressSequentially("draft for later");
    upload.release();
    const body = (await accepted).request().postDataJSON() as { text: string };
    expect(body.text).toBe("the message that sends");
    await expect(page.locator("#chat-input")).toHaveValue("draft for later");
    await page.unroute("**/attachments");
  });
});

test.describe("conversation switch during the upload drain", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("the submitted text survives a switch, ahead of edits typed meanwhile", async ({ page }) => {
    const first = await newConversation(page);
    const second = await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "slow.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    await page.locator("#chat-input").fill("the submitted text");
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-input")).toHaveValue("");
    await page.locator("#chat-input").pressSequentially("newer edits");
    // Switch away before the drain completes: the switch stores the newer
    // edits as the conversation's draft, and the drained submission must
    // merge its never-sent text ahead of them rather than yielding to the
    // occupied slot.
    await page.locator("#chat-conversation-select").selectOption(first);
    upload.release();
    await expect.poll(() => page.evaluate(() =>
      Object.keys(localStorage).some(key => key.includes("chat-presentation")
        && (localStorage.getItem(key) ?? "").includes("the submitted text\\nnewer edits")),
    )).toBe(true);
    await page.locator("#chat-conversation-select").selectOption(second);
    await expect(page.locator("#chat-input")).toHaveValue("the submitted text\nnewer edits");
    await page.unroute("**/attachments");
  });
});

test.describe("upload refusal during the drain", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a text draft does not send when its in-flight upload is refused", async ({ page }) => {
    await newConversation(page);
    // The upload outlives Enter, then fails: the submit drained a chain
    // that lost a piece of this very message, so nothing may send.
    const upload = await holdRoute(page, "**/attachments", refuseUpload);
    await page.locator("#chat-attach-input").setInputFiles({ name: "doomed.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    let prompted = false;
    page.on("request", request => { if (request.url().endsWith("/prompts")) prompted = true; });
    await page.locator("#chat-input").fill("words that need their image");
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-input")).toHaveValue("");
    upload.release();
    await expect(page.locator("#chat-composer-error")).toContainText("Could not attach");
    // The send stopped: the draft is intact and no prompt left the client.
    await expect(page.locator("#chat-input")).toHaveValue("words that need their image");
    await expect(page.locator("#chat-items .chat-user-message")).toHaveCount(0);
    expect(prompted).toBe(false);
    await page.unroute("**/attachments");
  });

  test("a mixed intake during the drain blocks the send like any refusal", async ({ page }) => {
    await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "first.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    let prompted = false;
    page.on("request", request => { if (request.url().endsWith("/prompts")) prompted = true; });
    await page.locator("#chat-input").fill("needs every file");
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-input")).toHaveValue("");
    // A mixed drop while the submit drains: the image joins this message,
    // the text file is refused — a piece of the message went missing, so
    // nothing may send.
    await page.evaluate(async ({ bytes }) => {
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], "second.png", { type: "image/png" }));
      transfer.items.add(new File(["words"], "notes.txt", { type: "text/plain" }));
      form.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, { bytes: Array.from(PNG) });
    await expect(page.locator("#chat-composer-error")).toContainText("notes.txt is not a supported image");
    upload.release();
    // Both staged images survive as pending, the draft is intact, no prompt.
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(2);
    await expect(page.locator("#chat-input")).toHaveValue("needs every file");
    expect(prompted).toBe(false);
    await page.unroute("**/attachments");
  });

  test("an all-unsupported drop during the drain blocks the send too", async ({ page }) => {
    await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "first.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    let prompted = false;
    page.on("request", request => { if (request.url().endsWith("/prompts")) prompted = true; });
    await page.locator("#chat-input").fill("meant to carry the notes");
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-input")).toHaveValue("");
    // Nothing in this drop could stage, but it was meant for the message
    // being drained — the refusal must stop the send all the same.
    await page.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File(["not an image"], "notes.txt", { type: "text/plain" }));
      form.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#chat-composer-error")).toContainText("Only PNG, JPEG, GIF, or WebP");
    upload.release();
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await expect(page.locator("#chat-input")).toHaveValue("meant to carry the notes");
    expect(prompted).toBe(false);
    await page.unroute("**/attachments");
  });

  test("an all-unsupported paste during the drain blocks the send too", async ({ page }) => {
    await newConversation(page);
    const upload = await holdRoute(page, "**/attachments");
    await page.locator("#chat-attach-input").setInputFiles({ name: "first.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    let prompted = false;
    page.on("request", request => { if (request.url().endsWith("/prompts")) prompted = true; });
    await page.locator("#chat-input").fill("meant to carry the spec");
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-input")).toHaveValue("");
    // A paste is no different from a drop here: the file was meant for the
    // message being drained, so its refusal must stop the send.
    await page.evaluate(() => {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File(["%PDF-1.4"], "spec.pdf", { type: "application/pdf" }));
      input.focus();
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#chat-composer-error")).toContainText("Only PNG, JPEG, GIF, or WebP");
    upload.release();
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await expect(page.locator("#chat-input")).toHaveValue("meant to carry the spec");
    expect(prompted).toBe(false);
    await page.unroute("**/attachments");
  });
});

test.describe("draft restoration with mid-flight edits", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a failing submission restores its text ahead of edits typed meanwhile", async ({ page, request }) => {
    await newConversation(page);
    await control(request, { action: "failPrompt" });
    const prompt = await holdRoute(page, "**/prompts");
    const failed = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").fill("the failed message");
    await page.locator("#chat-input").press("Enter");
    await prompt.held();
    await expect(page.locator("#chat-input")).toHaveValue("");
    // Typed while the refusal is in flight — the next draft, until the
    // failure makes the sent text a draft again too. Both survive.
    await page.locator("#chat-input").pressSequentially("meanwhile edits");
    prompt.release();
    await failed;
    await expect(page.locator("#chat-composer-error")).toContainText("Draft restored");
    await expect(page.locator("#chat-input")).toHaveValue("the failed message\nmeanwhile edits");
  });
});

test.describe("typeless intake defers to the byte sniff", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a file with no MIME claim stages, and the stored type is the sniffed one", async ({ page }) => {
    await newConversation(page);
    // Browsers derive File.type from the filename; a local file with an
    // unknown extension claims nothing. The bytes are a real PNG, so the
    // upload route's sniff accepts it where a claim check would refuse.
    await pasteImage(page, { type: "", name: "untyped" });
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").fill("sniffed, not claimed");
    await page.locator("#chat-input").press("Enter");
    const body = (await accepted).request().postDataJSON() as { attachments?: Array<{ mimeType: string }> };
    expect(body.attachments?.[0]?.mimeType).toBe("image/png");
  });
});

test.describe("upload refusals stay with their conversation", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a refusal landing after a switch waits for its own conversation", async ({ page }) => {
    const first = await newConversation(page);
    const second = await newConversation(page);
    const upload = await holdRoute(page, "**/attachments", refuseUpload);
    await page.locator("#chat-attach-input").setInputFiles({ name: "doomed.png", mimeType: "image/png", buffer: PNG });
    await upload.held();
    // Switch away before the refusal lands: it must not flash here...
    await page.locator("#chat-conversation-select").selectOption(first);
    await expect(page.locator("#chat-conversation-select")).toHaveValue(first);
    const refused = page.waitForResponse(response => response.url().includes("/attachments"));
    upload.release();
    await refused;
    await expect(page.locator("#chat-composer-error")).toBeHidden();
    // ...and the reason is waiting where the upload belonged.
    await page.locator("#chat-conversation-select").selectOption(second);
    await expect(page.locator("#chat-composer-error")).toContainText("Could not attach");
    await page.locator("#chat-conversation-select").selectOption(first);
    await expect(page.locator("#chat-composer-error")).toBeHidden();
    await page.unroute("**/attachments");
  });

  test("a prompt failure landing after a switch keeps its reason with its conversation", async ({ page, request }) => {
    const first = await newConversation(page);
    const second = await newConversation(page);
    await control(request, { action: "failPrompt" });
    const prompt = await holdRoute(page, "**/prompts");
    const failed = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").fill("doomed message");
    await page.locator("#chat-input").press("Enter");
    await prompt.held();
    // Switch away while the refusal is in flight: it must not flash here.
    await page.locator("#chat-conversation-select").selectOption(first);
    await expect(page.locator("#chat-conversation-select")).toHaveValue(first);
    prompt.release();
    await failed;
    // Same rule as the chat.e2e sibling: the handler's status note is the
    // proof the rejection actually ran before the error's absence means
    // anything.
    await expect(page.locator("#chat-composer-status-live")).toHaveText("Message not accepted; draft restored");
    await expect(page.locator("#chat-composer-error")).toBeHidden();
    // The failed conversation holds both the restored draft and the reason.
    await page.locator("#chat-conversation-select").selectOption(second);
    await expect(page.locator("#chat-composer-error")).toContainText("Draft restored");
    await expect(page.locator("#chat-input")).toHaveValue("doomed message");
  });
});

test.describe("attachment name fallback", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a whitespace-only filename falls back and the reference stays sendable", async ({ page }) => {
    await newConversation(page);
    // Legal on Unix, and constructible from the clipboard: a name the
    // prompt route would refuse as blank must never stage verbatim.
    await pasteImage(page, { name: " " });
    const chip = page.locator("#chat-attachments .chat-attachment");
    await expect(chip).toHaveCount(1);
    await expect(chip.first()).toContainText("image");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").fill("named by fallback");
    await page.locator("#chat-input").press("Enter");
    const body = (await accepted).request().postDataJSON() as { attachments?: Array<{ name: string }> };
    expect(body.attachments?.[0]?.name).toBe("image");
  });
});

test.describe("model switch after staging", () => {
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a blind model chosen after staging blocks the send and names the model", async ({ page }) => {
    await newConversation(page);
    await chooseChatModel(page, "Claude Sonnet");
    await page.locator("#chat-configuration-done").click();
    await attachViaPicker(page);
    await chooseChatModel(page, "GPT-5");
    await page.locator("#chat-configuration-done").click();
    const attach = page.locator("#chat-attach");
    await expect(attach).toBeDisabled();
    // A press says why, for a finger that has no tooltip; a model that sees images takes it back.
    await attach.click({ force: true });
    const reason = page.locator("#chat-composer-error");
    await expect(reason).toHaveText("GPT-5 cannot see images. Choose another model to attach one.");
    await expect(reason).toHaveClass(/is-notice/);
    await chooseChatModel(page, "Claude Sonnet");
    await page.locator("#chat-configuration-done").click();
    await expect(reason).toBeHidden();
    await expect(attach).toBeEnabled();
    await chooseChatModel(page, "GPT-5");
    await page.locator("#chat-configuration-done").click();
    await page.locator("#chat-input").fill("send with a blind model");
    await page.locator("#chat-input").press("Enter");
    await expect(page.locator("#chat-composer-error")).toContainText("GPT-5 cannot see images");
    // Nothing left the composer: the image stays staged, the text stays put.
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(1);
    await expect(page.locator("#chat-input")).toHaveValue("send with a blind model");
    // Back on a capable model the very same draft sends, image included.
    await chooseChatModel(page, "Claude Sonnet");
    await page.locator("#chat-configuration-done").click();
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-input").press("Enter");
    const body = (await accepted).request().postDataJSON() as { attachments?: unknown[] };
    expect(body.attachments).toHaveLength(1);
  });
});

test.describe("attachment viewer on touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test.beforeEach(async ({ page, request }) => bootChat(page, request));

  test("a tapped thumbnail opens the shared viewer, a tap on the image keeps it, and a backdrop tap closes it", async ({ page }) => {
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await newConversation(page);
    await attachViaPicker(page);
    // Touch Enter is a newline; the send control sends.
    await page.locator("#chat-input").fill("touch view");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-send").tap();
    await accepted;
    const thumbnail = page.locator("#chat-items .chat-user-message:not(.is-pending) .chat-attachment-view");
    await expect(thumbnail).toHaveCount(1);
    await expect(page.locator("#chat-items .media-zoom-frame")).toHaveCount(0);

    await thumbnail.tap();
    await expectViewerOpen(page);
    await expect(page.locator(".media-viewer-stage img")).toHaveAttribute("src", /\/api\/chat\/attachments\//);
    const media = await viewerMediaPoint(page);
    await page.touchscreen.tap(media.x, media.y);
    await afterAnimationFrames(page);
    await expect(viewerDialog(page)).toHaveAttribute("open", "");
    const backdrop = await backdropPoint(page);
    await page.touchscreen.tap(backdrop.x, backdrop.y);
    await expectViewerClosed(page);
    await expect(page.locator("#chat-items")).toContainText("touch view");
  });
});

test.describe("touch composer rail with attachments", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the attach control and a readable model name share the touch rail", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const token = await request.get("/__e2e/terminal-token").then(r => r.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token.token)}`);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
    await page.getByRole("button", { name: "New conversation" }).click();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
    await expect(page.locator("#chat-attach")).toBeVisible();
    // The regression squeezed the configuration trigger into a 2.25rem
    // column; a readable trigger occupies the rail's flexible track.
    const width = await page.locator("#chat-configuration-trigger").evaluate(element => element.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(120);
    // No horizontal overflow: send stays inside the viewport.
    const send = await page.locator("#chat-send").evaluate(element => element.getBoundingClientRect().right);
    expect(send).toBeLessThanOrEqual(390);
  });
});
