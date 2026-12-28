import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { recordWholeFileReads } from "../../../tests/whole-file-reads";
import {
  parseTranscriptLine,
  type TranscriptEntry,
} from "./transcript";
import { scanTranscript } from "./transcript-one-pass";

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function userLine(uuid: string, text: string, timestamp: string, extra: Record<string, unknown> = {}): string {
  return line({ type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, message: { role: "user", content: text }, ...extra });
}

function assistantLine(uuid: string, text: string, timestamp: string, extra: Record<string, unknown> = {}): string {
  return line({ type: "assistant", uuid, parentUuid: null, isSidechain: false, timestamp, message: { role: "assistant", content: [{ type: "text", text }] }, ...extra });
}

function fixture(): string {
  return mkdtempSync(path.join(tmpdir(), "uatu-claude-one-pass-"));
}

describe("streaming one transcript", () => {
  // Lines that straddle every chunk boundary: multibyte text, a skipped
  // record, a sidechain, CRLF, and a last line without its newline.
  function mixedTranscript(file: string): void {
    writeFileSync(file, [
      userLine("u1", "héllo wörld — ✓ 日本語", "2026-08-22T15:54:00.000Z"),
      line({ type: "queue-operation", operation: "enqueue", timestamp: "2026-08-22T15:53:56.063Z" }),
      "not json {{{\n",
      assistantLine("a1", "🙂".repeat(40), "2026-08-22T15:54:02.000Z"),
      userLine("side", "child", "2026-08-22T15:54:03.000Z", { isSidechain: true }).replace(/\n$/, "\r\n"),
      "\n",
      userLine("u2", "last", "2026-08-22T15:54:04.000Z").trimEnd(),
    ].join(""));
  }

  test("yields exactly what the whole-file read yields, at any chunk size, without reading the file whole", async () => {
    const projectDir = fixture();
    const file = path.join(projectDir, "mixed.jsonl");
    mixedTranscript(file);
    // An independent split, not the scanner's own output.
    const expected: { entries: TranscriptEntry[]; skipped: Record<string, number> } = { entries: [], skipped: {} };
    for (const text of readFileSync(file, "utf8").split("\n")) {
      const parsed = parseTranscriptLine(text);
      if (!parsed) continue;
      if ("entry" in parsed) expected.entries.push(parsed.entry);
      else expected.skipped[parsed.skipped] = (expected.skipped[parsed.skipped] ?? 0) + 1;
    }
    expect(expected.entries.length).toBeGreaterThan(2);
    const { wholeReads } = await recordWholeFileReads(async () => {
      for (const chunkBytes of [1, 3, 7, 64, 1 << 20]) {
        const entries: TranscriptEntry[] = [];
        const skipped: Record<string, number> = {};
        const result = await scanTranscript(file, line => {
          if ("entry" in line) entries.push(line.entry);
          else skipped[line.skipped] = (skipped[line.skipped] ?? 0) + 1;
        }, chunkBytes);
        expect({ entries, skipped }).toEqual(expected);
        expect(result).toEqual({ bytesRead: statSync(file).size });
      }
    });
    expect(wholeReads).toEqual([]);
  });

  test("a line spanning many chunks parses whole, followed by the next line", async () => {
    const projectDir = fixture();
    const file = path.join(projectDir, "wide.jsonl");
    const wide = "日本語🙂".repeat(20_000);
    writeFileSync(file, userLine("wide", wide, "2026-08-22T15:54:00.000Z") + userLine("after", "next", "2026-08-22T15:54:01.000Z"));
    const seen: Array<{ uuid: string; text: string }> = [];
    await scanTranscript(file, line => {
      if ("entry" in line) seen.push({ uuid: line.entry.uuid, text: String(line.entry.message.content) });
    }, 61);
    expect(seen).toEqual([{ uuid: "wide", text: wide }, { uuid: "after", text: "next" }]);
  });

  test("stops reading when the visitor has its answer", async () => {
    const projectDir = fixture();
    const file = path.join(projectDir, "long.jsonl");
    writeFileSync(file, Array.from({ length: 200 }, (_, index) => userLine(`u${index}`, `turn ${index}`, "2026-08-22T15:54:00.000Z")).join(""));
    const seen: string[] = [];
    const result = await scanTranscript(file, line => {
      if ("entry" in line) seen.push(line.entry.uuid);
      return seen.length < 2;
    }, 256);
    expect(seen).toEqual(["u0", "u1"]);
    expect(result.bytesRead).toBeLessThan(statSync(file).size / 10);
  });

  test("reads to the size the file had when the scan began", async () => {
    const projectDir = fixture();
    const file = path.join(projectDir, "growing.jsonl");
    writeFileSync(file, userLine("u1", "first", "2026-08-22T15:54:00.000Z"));
    const size = statSync(file).size;
    const seen: string[] = [];
    let appended = false;
    const result = await scanTranscript(file, line => {
      if ("entry" in line) seen.push(line.entry.uuid);
      if (!appended) {
        appended = true;
        writeFileSync(file, userLine("u2", "second", "2026-08-22T15:54:01.000Z"), { flag: "a" });
      }
    }, 8);
    expect(seen).toEqual(["u1"]);
    expect(result.bytesRead).toBe(size);
  });

  test("a missing file fails with ENOENT", async () => {
    const projectDir = fixture();
    await expect(scanTranscript(path.join(projectDir, "missing.jsonl"), () => {})).rejects.toMatchObject({ code: "ENOENT" });
  });
});
