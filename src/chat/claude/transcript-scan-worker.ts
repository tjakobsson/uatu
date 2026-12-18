// The transcript scan worker: runs scanRange for TranscriptScanner and posts
// each batch back, keeping at most SCAN_WINDOW of a scan's batches
// unacknowledged, and stops a scan its caller cancels. See transcript-scan.ts.
import { readDescriptor, SCAN_WINDOW, scanRange, type ScanReply, type ScanRequest } from "./transcript-scan";

declare const self: Worker;

const post = (reply: ScanReply): void => self.postMessage(reply);

/** A running scan: batches posted and not yet acknowledged, the wait for the
 * next acknowledgement, and its cancellation. */
type WorkerScan = { outstanding: number; wake?: () => void; cancel: AbortController };

const scans = new Map<number, WorkerScan>();

self.addEventListener("message", (event: MessageEvent<ScanRequest>) => {
  const request = event.data;
  if ("ack" in request || "cancel" in request) {
    const scan = scans.get(request.id);
    if (!scan) return;
    if ("cancel" in request) scan.cancel.abort();
    else scan.outstanding--;
    scan.wake?.();
    return;
  }
  const { id, fd, range } = request;
  const scan: WorkerScan = { outstanding: 0, cancel: new AbortController() };
  const { signal } = scan.cancel;
  scans.set(id, scan);
  scanRange(readDescriptor(fd), range, async batch => {
    post({ id, batch });
    scan.outstanding++;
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
