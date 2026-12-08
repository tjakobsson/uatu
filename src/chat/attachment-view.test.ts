import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { ATTACHMENT_VIEW_SELECTOR, attachmentViewAttributes, clearAttachmentView, readAttachmentView, setAttachmentView } from "./attachment-view";

describe("the attachment view contract", () => {
  const view = { source: "/api/chat/attachments/a?x=1&y=2", name: 'a "quoted" <name>.png', type: "image/png" };

  test("markup and an element written the two ways read back the same", () => {
    const { document } = parseHTML(`<div><button ${attachmentViewAttributes(view)}></button><button id="set"></button></div>`);
    setAttachmentView(document.getElementById("set")!, view);
    const controls = Array.from(document.querySelectorAll(ATTACHMENT_VIEW_SELECTOR));
    expect(controls).toHaveLength(2);
    for (const control of controls) expect(readAttachmentView(control)).toEqual(view);
  });

  test("a control whose bytes are gone opens nothing", () => {
    const { document } = parseHTML(`<button ${attachmentViewAttributes(view)}></button>`);
    const control = document.querySelector("button")!;
    clearAttachmentView(control);
    expect(readAttachmentView(control)).toBeNull();
    expect(control.matches(ATTACHMENT_VIEW_SELECTOR)).toBe(false);
  });
});
