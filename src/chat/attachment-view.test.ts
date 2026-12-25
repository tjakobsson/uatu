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

  test("a name with a carriage return, alone or before a line feed, reads back exactly from markup", () => {
    // A browser's HTML parser turns CR and CRLF in an attribute into LF
    // unless they are written as character references (linkedom's does not,
    // so the markup itself is checked too).
    for (const name of ["two\r\nlines.png", "old\rmac.png", "plain\nfeed.png"]) {
      const markup = attachmentViewAttributes({ ...view, name });
      expect(markup).not.toContain("\r");
      const { document } = parseHTML(`<button ${markup}></button>`);
      expect(readAttachmentView(document.querySelector("button")!)!.name).toBe(name);
    }
  });

  test("a control whose bytes are gone opens nothing", () => {
    const { document } = parseHTML(`<button ${attachmentViewAttributes(view)}></button>`);
    const control = document.querySelector("button")!;
    clearAttachmentView(control);
    expect(readAttachmentView(control)).toBeNull();
    expect(control.matches(ATTACHMENT_VIEW_SELECTOR)).toBe(false);
  });
});
