// The transcript scan worker: holds the readings TranscriptScanner opened,
// scans ranges into them and posts each batch back, keeping at most
// SCAN_WINDOW of a scan's batches unacknowledged, and stops a scan its caller
// cancels. See transcript-scan.ts.
import { TranscriptReader } from "./transcript-reader";
import { readDescriptor, SCAN_COLLECT_BYTES, SCAN_WINDOW, scanInto, type ScanReply, type ScanRequest } from "./transcript-scan";

declare const self: Worker;

const post = (reply: ScanReply, transfer: ArrayBuffer[] = []): void => self.postMessage(reply, transfer);

/** A running scan: batches posted and not yet acknowledged, the wait for the
 * next acknowledgement, and its cancellation. */
type WorkerScan = { outstanding: number; wake?: () => void; cancel: AbortController };

const readings = new Map<number, TranscriptReader>();
const scans = new Map<number, WorkerScan>();
/** Transcript bytes read since the last full collection. */
let uncollected = 0;

self.addEventListener("message", (event: MessageEvent<ScanRequest>) => {
  const request = event.data;
  if ("open" in request) {
    readings.set(request.open, new TranscriptReader(request.source));
    return;
  }
  if ("release" in request) {
    readings.delete(request.release);
    return;
  }
  if ("ack" in request || "cancel" in request) {
    const scan = scans.get(request.id);
    if (!scan) return;
    if ("cancel" in request) scan.cancel.abort();
    else scan.outstanding--;
    scan.wake?.();
    return;
  }
  const { id, reading, fd, range } = request;
  const scan: WorkerScan = { outstanding: 0, cancel: new AbortController() };
  const { signal } = scan.cancel;
  scans.set(id, scan);
  let bytesRead = 0;
  const reader = readings.get(reading)!;
  scanInto(reader, readDescriptor(fd), range, async batch => {
    uncollected += batch.bytesRead - bytesRead;
    bytesRead = batch.bytesRead;
    // Transferred: the main thread keeps these bytes, and never copies them.
    post({ id, batch }, [batch.encoded.buffer]);
    scan.outstanding++;
    if (uncollected >= SCAN_COLLECT_BYTES) {
      uncollected = 0;
      reader.renewMemory();
      Bun.gc(true);
    }
    while (scan.outstanding >= SCAN_WINDOW && !signal.aborted) await new Promise<void>(resolve => { scan.wake = resolve; });
    scan.wake = undefined;
  }, signal).then(
    end => post({ id, end }),
    (error: unknown) => {
      const failure: Error = error instanceof Error ? error : new Error(String(error));
      const code = (failure as { code?: unknown }).code;
      post({ id, error: { message: failure.message, name: failure.name, ...(typeof code === "string" ? { code } : {}) } });
    },
  ).finally(() => scans.delete(id));
});

post({ ready: true });
