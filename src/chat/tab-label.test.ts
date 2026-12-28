import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { setChatTabLabelPart } from "./tab-label";

test("each owner sets its own part of the Chat tab's name without erasing the other's", () => {
  const { document } = parseHTML(`<button id="touch-tab-chat">Chat</button>`);
  const tab = document.querySelector("#touch-tab-chat")!;

  setChatTabLabelPart(tab, "viewing", "agent is viewing a page");
  expect(tab.getAttribute("aria-label")).toBe("Chat, agent is viewing a page");
  setChatTabLabelPart(tab, "inventory", "2 new conversations");
  expect(tab.getAttribute("aria-label")).toBe("Chat, 2 new conversations, agent is viewing a page");
  setChatTabLabelPart(tab, "viewing", null);
  expect(tab.getAttribute("aria-label")).toBe("Chat, 2 new conversations");
  setChatTabLabelPart(tab, "inventory", null);
  expect(tab.getAttribute("aria-label")).toBe("Chat");
});
