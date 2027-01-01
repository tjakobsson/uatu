import {
  expect,
  test,
} from "bun:test";
import { ThreadPages } from "./thread-page";

test("small pages touch only requested message bodies after the prefix fold", async () => {
  const pages = new ThreadPages();
  let reads = 0;
  const messages = Array.from({ length: 10_000 }, (_, i) => ({
    id: `u${i}`, type: "user", time: { created: i },
    get text() { reads++; return `body ${i}`; },
  }));
  const read = (cursor?: string) => pages.read("s", messages, undefined, { cursor, limit: 3 }, async () => new Set());
  const latest = await read();
  expect(reads).toBeGreaterThanOrEqual(messages.length);
  reads = 0;
  let cursor = latest.nextCursor;
  for (let i = 0; i < 10; i++) cursor = (await read(cursor)).nextCursor;
  expect(reads).toBe(30);
  expect((await read()).firstPrompt?.text).toBe("body 0");
  expect(reads).toBe(34);
});
