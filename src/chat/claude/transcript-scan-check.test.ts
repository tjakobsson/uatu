import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TranscriptScanner } from "./transcript-scan";
import { scanRunsInWorker } from "./transcript-scan-check";

const worker = new TranscriptScanner();
const main = new TranscriptScanner(null);
const roots: string[] = [];
afterAll(() => { worker.terminate(); for (const root of roots) rmSync(root, { recursive: true, force: true }); });

test("the boot check answers whether a scan ran in the worker, and leaves nothing behind", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "uatu-transcript-scan-check-"));
  roots.push(dir);
  expect(await scanRunsInWorker(worker, dir)).toBe(true);
  expect(await scanRunsInWorker(main, dir)).toBe(false);
  expect(await scanRunsInWorker(new TranscriptScanner(new URL("./no-such-worker.ts", import.meta.url)), dir)).toBe(false);
  // A worker that stops during the check leaves the scan to the main thread.
  const stopping = new TranscriptScanner();
  expect(await stopping.mode()).toBe("worker");
  const checked = scanRunsInWorker(stopping, dir);
  stopping.terminate();
  expect(await checked).toBe(false);
  expect(await fs.readdir(dir)).toEqual([]);
});
