import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import {
  announceConversationInventory,
  conversationMark,
  markedTitle,
  renderConversationInventoryAwareness,
  renderSelectedConversationDeleted,
  renderWaitingElsewhere,
  waitingConversationToOpen,
} from "./inventory-presentation";
import type { ConversationSummary } from "./types";

const html = await Bun.file(`${import.meta.dir}/../index.html`).text();

function shell(): Document {
  return parseHTML(html).document;
}

describe("conversation inventory presentation", () => {
  test("renders a numeric acknowledgement button with singular and plural labels", () => {
    const document = shell();
    const indicator = document.querySelector<HTMLElement>("#chat-conversation-unseen-count")!;
    const tab = document.querySelector<HTMLElement>("#touch-tab-chat")!;
    const strip = document.querySelector<HTMLElement>("#chat-expand")!;

    renderConversationInventoryAwareness(document, 1);
    expect(indicator.hidden).toBe(false);
    expect(indicator.getAttribute("aria-label")).toBe("Acknowledge 1 new conversation");
    expect(indicator.getAttribute("title")).toBe("Acknowledge 1 new conversation");
    expect(indicator.querySelector(".chat-conversation-unseen-number")?.textContent).toBe("1");
    expect(tab.getAttribute("aria-label")).toBe("Chat, 1 new conversation");
    expect(strip.getAttribute("aria-label")).toBe("Open chat panel, 1 new conversation");

    renderConversationInventoryAwareness(document, 3);
    expect(indicator.getAttribute("aria-label")).toBe("Acknowledge 3 new conversations");
    expect(indicator.querySelector(".chat-conversation-unseen-number")?.textContent).toBe("3");
    // News takes the closed ring, not the colour of something that waits.
    expect(tab.getAttribute("data-chat-mark")).toBe("finished");
    expect(strip.getAttribute("data-chat-mark")).toBe("finished");

    renderConversationInventoryAwareness(document, 0);
    expect(indicator.hidden).toBe(true);
    expect(indicator.hasAttribute("aria-label")).toBe(false);
    expect(indicator.querySelector(".chat-conversation-unseen-number")?.textContent).toBe("0");
    expect(tab.getAttribute("aria-label")).toBe("Chat");
    expect(strip.getAttribute("aria-label")).toBe("Open chat panel");
  });

  const conversation = (id: string, status: ConversationSummary["status"] = "idle"): ConversationSummary => ({ id, title: `Title ${id}`, createdAt: 1, updatedAt: 1, status });

  test("a waiting conversation outranks the count on every way into Chat", () => {
    const document = shell();
    const strip = document.querySelector<HTMLElement>("#chat-expand")!;
    renderConversationInventoryAwareness(document, 0, true);
    expect(strip.getAttribute("aria-label")).toBe("Open chat panel, a conversation needs your answer");
    expect(strip.getAttribute("data-chat-mark")).toBe("waiting");
    renderConversationInventoryAwareness(document, 2, true);
    expect(document.querySelector("#touch-tab-chat")!.getAttribute("aria-label")).toBe("Chat, a conversation needs your answer, 2 new conversations");
    expect(strip.querySelector(".chat-expand-state")!.textContent).toBe("Needs your answer");
    // One is that state too, whether or not the list has loaded.
    renderConversationInventoryAwareness(document, 0, 1);
    expect(strip.querySelector(".chat-expand-state")!.textContent).toBe("Needs your answer");
    renderConversationInventoryAwareness(document, 0, 2);
    expect(strip.querySelector(".chat-expand-state")!.textContent).toBe("2 waiting");
    renderConversationInventoryAwareness(document, 0);
    expect(strip.hasAttribute("data-chat-mark")).toBe(false);
    expect(strip.querySelector(".chat-expand-state")!.textContent).toBe("");
  });

  test("a closed Chat's reply shows alike on every way into it, after what waits", () => {
    const document = shell();
    const strip = document.querySelector<HTMLElement>("#chat-expand")!;
    const entries = [strip, document.querySelector<HTMLElement>("#touch-tab-chat")!, ...document.querySelectorAll<HTMLElement>(".chat-panel-toggle")];
    for (const [awaiting, reply, mark, word, name] of [
      [false, "working", "working", "Working", ", working"],
      [false, "finished", "finished", "New reply", ", new reply"],
      [true, "working", "waiting", "Needs your answer", ", a conversation needs your answer"],
      [false, null, null, "", ""],
    ] as const) {
      renderConversationInventoryAwareness(document, 0, awaiting, reply);
      expect(entries.map(entry => entry.getAttribute("data-chat-mark"))).toEqual(entries.map(() => mark));
      expect(strip.querySelector(".chat-expand-state")!.textContent).toBe(word);
      expect(entries.map(entry => entry.getAttribute("aria-label"))).toEqual(entries.map(entry => `${entry === strip ? "Open chat panel" : "Chat"}${name}`));
    }
  });

  test("marks say what a conversation is doing, waiting first", () => {
    expect(conversationMark(conversation("a", "running"), true)).toBe(" · Needs your answer");
    expect(conversationMark(conversation("a", "running"), false)).toBe(" · Working");
    expect(conversationMark(conversation("a", "background"), false)).toBe(" · Working");
    expect(conversationMark(conversation("a", "interrupted"), false)).toBe("");
  });

  test("a mark follows a title shortened enough to keep it in view", () => {
    expect(markedTitle("Audit", " · Working")).toBe("Audit · Working");
    expect(markedTitle("a".repeat(80), "")).toBe("a".repeat(80));
    expect(markedTitle("a".repeat(80), " · Working")).toBe(`${"a".repeat(59)}… · Working`);
  });

  test("a fresh opening leads to the most recent waiting conversation unless the remembered one waits", () => {
    const list = [conversation("new"), conversation("wait-1"), conversation("wait-2")];
    expect(waitingConversationToOpen(list, new Set(["wait-2", "wait-1"]), "new")).toBe("wait-1");
    expect(waitingConversationToOpen(list, new Set(["wait-2", "wait-1"]), "wait-2")).toBeNull();
    expect(waitingConversationToOpen(list, new Set(), "new")).toBeNull();
    expect(waitingConversationToOpen(list, new Set(["gone"]), null)).toBeNull();
  });

  test("the shortcut names the conversation it opens", () => {
    const document = shell();
    const button = document.querySelector<HTMLElement>("#chat-conversation-waiting")!;
    renderWaitingElsewhere(document, [conversation("a"), conversation("b")]);
    expect(button.hidden).toBe(false);
    expect(button.dataset.conversation).toBe("a");
    expect(button.getAttribute("aria-label")).toBe("2 conversations need your answer. Open Title a");
    renderWaitingElsewhere(document, []);
    expect(button.hidden).toBe(true);
  });

  test("announces count changes in the dedicated polite region", () => {
    const document = shell();
    const live = document.querySelector<HTMLElement>("#chat-conversation-inventory-live")!;

    announceConversationInventory(document, 1);
    expect(live.textContent).toBe("1 new conversation available.");
    announceConversationInventory(document, 4);
    expect(live.textContent).toBe("4 new conversations available.");
    announceConversationInventory(document, 0);
    expect(live.textContent).toBe("");
  });

  test("presents selected deletion without discarding the draft or disabling escape paths", () => {
    const document = shell();
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const newButton = document.querySelector<HTMLButtonElement>("#chat-new-conversation")!;
    const renameButton = document.querySelector<HTMLButtonElement>("#chat-rename-conversation")!;
    const composer = document.querySelector<HTMLFormElement>("#chat-composer")!;
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const state = document.querySelector<HTMLElement>("#chat-state")!;
    for (const [label, value] of [["First", "first"], ["Second", "second"]]) {
      const option = document.createElement("option");
      option.textContent = label;
      option.value = value;
      select.append(option);
    }
    let selectedValue = "second";
    Object.defineProperty(select, "value", {
      configurable: true,
      get: () => selectedValue,
      set: value => { selectedValue = String(value); },
    });
    composer.hidden = false;
    input.value = "Retained draft";

    renderSelectedConversationDeleted(document, true);
    expect(document.querySelector<HTMLElement>("#chat-conversation-unavailable")!.hidden).toBe(false);
    expect(state.hidden).toBe(true);
    expect(select.value).toBe("");
    expect(select.disabled).toBe(false);
    expect(newButton.disabled).toBe(false);
    expect(renameButton.disabled).toBe(true);
    expect(composer.hasAttribute("inert")).toBe(true);
    expect(input.value).toBe("Retained draft");
    expect(select.querySelector("option[data-chat-deleted-conversation]")?.textContent).toBe("Conversation deleted elsewhere");

    renderSelectedConversationDeleted(document, false);
    expect(document.querySelector<HTMLElement>("#chat-conversation-unavailable")!.hidden).toBe(true);
    expect(state.hidden).toBe(false);
    expect(select.value).toBe("second");
    expect(renameButton.disabled).toBe(false);
    expect(composer.hasAttribute("inert")).toBe(false);
    expect(input.value).toBe("Retained draft");
  });
});
