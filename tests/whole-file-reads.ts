import { promises as fsPromises } from "node:fs";

/**
 * Runs `run` while recording every whole-file `readFile` of a `.jsonl`
 * transcript, so a test can assert the code under test streamed instead.
 */
export async function withoutWholeFileReads<T>(run: () => Promise<T>): Promise<{ result: T; wholeReads: string[] }> {
  const readFile = fsPromises.readFile;
  const wholeReads: string[] = [];
  fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
    if (String(args[0]).endsWith(".jsonl")) wholeReads.push(String(args[0]));
    return readFile(...args);
  }) as typeof readFile;
  try {
    return { result: await run(), wholeReads };
  } finally {
    fsPromises.readFile = readFile;
  }
}
