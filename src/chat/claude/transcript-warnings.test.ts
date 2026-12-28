import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import {
  transcriptErrorReason,
  warnUnreadTranscript,
} from "./transcript-warnings";

let warn: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(() => { warn = spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

test("the reason is the error's code, else its name, never its message", () => {
  expect(transcriptErrorReason(Object.assign(new Error("private text"), { code: "EIO" }))).toBe("EIO");
  expect(transcriptErrorReason(new RangeError("private text"))).toBe("RangeError");
  expect(transcriptErrorReason("private text")).toBe("unknown");
});

test("an unreadable transcript is reported without its message; a missing one is not reported", () => {
  warnUnreadTranscript("testing", Object.assign(new Error("private text"), { code: "ENOENT" }));
  expect(warn).not.toHaveBeenCalled();
  warnUnreadTranscript("testing", new Error("private text"));
  expect(warn.mock.calls).toEqual([["uatu: could not read a Claude transcript while testing (Error); continuing as if it were empty"]]);
});
