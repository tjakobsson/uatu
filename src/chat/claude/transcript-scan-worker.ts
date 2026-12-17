// The transcript scan worker: runs scanRange for TranscriptScanner and posts
// each batch back. See transcript-scan.ts.
import { readDescriptor, scanRange, type ScanReply, type ScanRequest } from "./transcript-scan";

declare const self: Worker;

const post = (reply: ScanReply): void => self.postMessage(reply);

self.addEventListener("message", (event: MessageEvent<ScanRequest>) => {
  const { id, fd, range } = event.data;
  scanRange(readDescriptor(fd), range, batch => post({ id, batch })).then(
    end => post({ id, end }),
    (error: unknown) => {
      const failure: Error = error instanceof Error ? error : new Error(String(error));
      const code = (failure as { code?: unknown }).code;
      post({ id, error: { message: failure.message, name: failure.name, ...(typeof code === "string" ? { code } : {}) } });
    },
  );
});

post({ ready: true });
