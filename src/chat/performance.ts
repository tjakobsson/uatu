// Opt-in benchmark counters. Labels are fixed; payloads and identifiers never
// enter the measurements. Normal sessions allocate no measurement records.
export type ChatPerformanceLabel = "transcript-render" | "work-geometry" | "rail-geometry" | "markdown" | "item-geometry" | "claude-read" | "claude-normalize" | "opencode-read"
  // Amounts, not calls: transcript bytes a Claude transcript index read, and
  // transcript entries it normalized (see countChatWork).
  | "claude-transcript-bytes" | "claude-transcript-entries"
  // Transcript bytes the session-summary and title scans read, and the
  // transcript files they opened.
  | "claude-scan-bytes" | "claude-scan-opens"
  // Transcript bytes a one-pass scan (scanTranscript) read.
  | "claude-one-pass-bytes";
export type ChatPerformanceData = { counts: Partial<Record<ChatPerformanceLabel, number>>; durations: Partial<Record<ChatPerformanceLabel, number>> };
declare global { var __uatuChatPerformance: ChatPerformanceData | undefined; }

export function measureChatWork(label: ChatPerformanceLabel): () => void {
  const data = globalThis.__uatuChatPerformance;
  if (!data) return noop;
  data.counts[label] = (data.counts[label] ?? 0) + 1;
  const start = performance.now();
  return () => { data.durations[label] = (data.durations[label] ?? 0) + performance.now() - start; };
}

/** Adds an amount of work (bytes, entries) to a counter, with no duration. */
export function countChatWork(label: ChatPerformanceLabel, amount: number): void {
  const data = globalThis.__uatuChatPerformance;
  if (data && amount) data.counts[label] = (data.counts[label] ?? 0) + amount;
}
function noop(): void {}
