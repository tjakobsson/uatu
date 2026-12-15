import { describe, expect, test } from "bun:test";

import { BRIDGE_CHANNEL } from "../preview/frame-bridge/protocol";
import { FRAME_BRIDGE_SCRIPT, frameBridgeTag, transformHtmlViewPage } from "./html-view-bridge";

const context = { nonce: "abc_-123", mode: "wn" as const, tokenPath: "/s/test/html-view/TOKEN/wn/" };

describe("html view page transform", () => {
  test("the bridge tag carries the nonce and a URL inside the token path", () => {
    expect(frameBridgeTag(context)).toBe('<script nonce="abc_-123" src="/s/test/html-view/TOKEN/wn/__uatu/bridge.js"></script>');
  });

  test("inserts the bridge first in <head> and annotates source lines", () => {
    const page = "<!doctype html>\n<html>\n<head><title>T</title></head>\n<body><p>Hi</p></body>\n</html>\n";
    expect(transformHtmlViewPage(page, context)).toBe(
      "<!doctype html>\n<html data-uatu-lines=\"2-5\">\n<head data-uatu-lines=\"3-3\">" + frameBridgeTag(context)
        + "<title data-uatu-lines=\"3-3\">T</title></head>\n<body data-uatu-lines=\"4-4\"><p data-uatu-lines=\"4-4\">Hi</p></body>\n</html>\n",
    );
  });

  test("the bundled bridge is one self-contained browser script", () => {
    expect(FRAME_BRIDGE_SCRIPT.length).toBeGreaterThan(500);
    expect(FRAME_BRIDGE_SCRIPT).toContain(BRIDGE_CHANNEL);
    expect(FRAME_BRIDGE_SCRIPT).not.toMatch(/(?<!@)\bimport\s*[{(*"']|\bexport\s|\brequire\(/);
  });
});
