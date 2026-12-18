import { scanTranscript, type TranscriptEntry, type TranscriptReadResult } from "../src/chat/claude/transcript";

/**
 * Reads a whole transcript into memory. For tests and fixtures only: it holds
 * every entry at once, which a transcript of gigabytes cannot afford. Product
 * reads go through the transcript index.
 */
export async function readSessionTranscript(file: string): Promise<TranscriptReadResult> {
  const entries: TranscriptEntry[] = [];
  const skipped: Record<string, number> = {};
  await scanTranscript(file, line => {
    if ("entry" in line) entries.push(line.entry);
    else skipped[line.skipped] = (skipped[line.skipped] ?? 0) + 1;
  });
  return { entries, skipped };
}
