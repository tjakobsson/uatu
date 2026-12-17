// The transcript scan worker: runs scanRange for TranscriptScanner and posts
// each batch back, keeping at most SCAN_WINDOW of a scan's batches
// unacknowledged. See transcript-scan.ts.
import { readDescriptor, SCAN_WINDOW, scanRange, type ScanReply, type ScanRequest } from "./transcript-scan";

declare const self: Worker;

const post = (reply: ScanReply): void => self.postMessage(reply);

/** Per running scan: batches posted and not yet acknowledged, and the wait
 * for the next acknowledgement. */
const scans = new Map<number, { outstanding: number; wake?: () => void }>();

self.addEventListener("message", (event: MessageEvent<ScanRequest>) => {
  const request = event.data;
  if ("ack" in request) {
    const scan = scans.get(request.id);
    if (!scan) return;
    scan.outstanding--;
    scan.wake?.();
    return;
  }
  const { id, fd, range } = request;
  const scan: { outstanding: number; wake?: () => void } = { outstanding: 0 };
  scans.set(id, scan);
  scanRange(readDescriptor(fd), range, async batch => {
    post({ id, batch });
    scan.outstanding++;
    while (scan.outstanding >= SCAN_WINDOW) await new Promise<void>(resolve => { scan.wake = resolve; });
    scan.wake = undefined;
  }).then(
    end => post({ id, end }),
    (error: unknown) => {
      const failure: Error = error instanceof Error ? error : new Error(String(error));
      const code = (failure as { code?: unknown }).code;
      post({ id, error: { message: failure.message, name: failure.name, ...(typeof code === "string" ? { code } : {}) } });
    },
  ).finally(() => scans.delete(id));
});

post({ ready: true });
