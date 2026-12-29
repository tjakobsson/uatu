import fs from "node:fs";
import path from "node:path";
import type { TranscriptScanner } from "./transcript-scan";

/** The debug metrics gauge a debug session sets once its boot check settles:
 * 1 when a real scan of a small transcript ran in the worker and returned the
 * expected rows, 0 when it did not (scans then run on the main thread, or
 * the worker cannot read or return them). A boot result, not a count of scans. */
export const TRANSCRIPT_SCAN_WORKER_CHECK_GAUGE = "claude.transcript_scan_worker_check";

/** Whether a scan runs in the worker: writes a few transcript lines to a
 * file in a fresh directory below `dir`, scans it, and answers true only
 * when the worker answered, returned every line's row with the expected end
 * offset, and did not stop and leave the scan to the main thread. The
 * directory is removed afterwards. */
export async function scanRunsInWorker(scanner: TranscriptScanner, dir: string): Promise<boolean> {
  if (await scanner.mode() !== "worker") return false;
  const uuids = ["check-1", "check-2", "check-3"];
  const text = uuids.map(uuid => JSON.stringify({ type: "user", uuid, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: uuid } }) + "\n").join("");
  const size = Buffer.byteLength(text);
  let root: string | undefined;
  try {
    root = await fs.promises.mkdtemp(path.join(dir, "transcript-scan-check-"));
    const file = path.join(root, "check.jsonl");
    await fs.promises.writeFile(file, text);
    const handle = await fs.promises.open(file, "r");
    try {
      const seen: string[] = [];
      let offset = -1;
      const reading = await scanner.open({ sidechains: false });
      const end = await reading.scan(handle.fd, { position: 0, size, carry: new Uint8Array(0) }, batch => {
        for (const record of batch.records) if (record.kind === "row" && record.id) seen.push(record.id);
        offset = batch.offset;
      });
      reading.release();
      return seen.join() === uuids.map(uuid => `message:${uuid}`).join() && offset === size && end.bytesRead === size && end.pending.length === 0
        && await scanner.mode() === "worker";
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  } finally {
    if (root) await fs.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}
