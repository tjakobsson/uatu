import { promises as fs } from "node:fs";
import { countChatWork } from "../performance";
import {
  parseTranscriptLine,
  type TranscriptLine,
} from "./transcript";
import {
  NEWLINE,
  SCAN_CHUNK_BYTES,
} from "./transcript-scan";

/**
 * One pass over a transcript file in bounded chunks, handing each non-blank
 * line to `visit` in order; `visit` returns false to stop early. It reads up
 * to the size the file had when the scan began and never holds the file as
 * one string, so a transcript beyond a JavaScript string's limit still
 * scans. A last line without its newline is visited, as a whole-file split
 * would. For a one-off question about a file the transcript index does not
 * hold; the index is the reader for a conversation's own transcript.
 * Resolves with the bytes read.
 */
export async function scanTranscript(
  file: string,
  visit: (line: TranscriptLine) => boolean | void,
  chunkBytes = SCAN_CHUNK_BYTES,
): Promise<{ bytesRead: number }> {
  // Not the index's chunk loop (`scanRange`): this one visits an unterminated last line and stops early, while the index's carries that line over and tracks offsets; only the chunk size is shared.
  const handle = await fs.open(file, "r");
  let bytesRead = 0;
  try {
    const size = (await handle.stat()).size;
    // The unfinished line as the parts of it seen so far: joined once, when
    // its newline arrives, so a very long line is copied once, not per chunk.
    let parts: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(chunkBytes, size)));
    while (bytesRead < size) {
      const { bytesRead: read } = await handle.read(chunk, 0, Math.min(chunk.length, size - bytesRead), bytesRead);
      if (read === 0) break;
      bytesRead += read;
      const fresh = chunk.subarray(0, read);
      let start = 0;
      for (let newline = fresh.indexOf(NEWLINE); newline >= 0; newline = fresh.indexOf(NEWLINE, start)) {
        const text = parts.length
          ? Buffer.concat([...parts, fresh.subarray(start, newline)]).toString("utf8")
          : fresh.toString("utf8", start, newline);
        parts = [];
        start = newline + 1;
        const line = parseTranscriptLine(text);
        if (line && visit(line) === false) return { bytesRead };
      }
      // Copied: the chunk buffer is reused by the next read.
      if (start < fresh.length) parts.push(Buffer.from(fresh.subarray(start)));
    }
    const last = parts.length ? parseTranscriptLine(Buffer.concat(parts).toString("utf8")) : null;
    if (last) visit(last);
    return { bytesRead };
  } finally {
    countChatWork("claude-one-pass-bytes", bytesRead);
    await handle.close().catch(() => undefined);
  }
}
