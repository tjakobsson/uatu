import {
  type TranscriptCron,
  TranscriptCronFold,
  transcriptCronsAt,
  type TranscriptEntry,
} from "../src/chat/claude/transcript";
import { scanTranscript } from "../src/chat/claude/transcript-one-pass";

export type TranscriptReadResult = {
  entries: TranscriptEntry[];
  // Lines that carried nothing for the timeline, counted by their declared
  // type ("" for unparseable JSON). Honest bookkeeping, never payloads.
  skipped: Record<string, number>;
};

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

/** The crons (`TranscriptCronFold`) of a transcript held whole. */
export function transcriptCrons(entries: readonly TranscriptEntry[], now: number): { alive: TranscriptCron[]; created: Set<string> } {
  const fold = new TranscriptCronFold();
  for (const entry of entries) fold.add(entry);
  return transcriptCronsAt(fold.facts, now);
}
