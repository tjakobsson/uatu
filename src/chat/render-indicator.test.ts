import { afterAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

const { document } = parseHTML("<html><body></body></html>");
const saved = { document: globalThis.document, fetch: globalThis.fetch };
Object.assign(globalThis, { document });
afterAll(() => { Object.assign(globalThis, saved); });

const { connectRenderWatch, renderPageView, seedRenderPage } = await import("./render-indicator");

test("a seeded read that answers after a newer one cannot restore the page the newer one cleared", async () => {
  const replies: Array<(pages: Array<{ conversationId: string; path: string }>) => void> = [];
  globalThis.fetch = (() => new Promise<Response>(resolve => {
    replies.push(pages => resolve(new Response(JSON.stringify({ pages }), { headers: { "content-type": "application/json" } })));
  })) as unknown as typeof fetch;
  let pagesChanged = () => {};
  seedRenderPage("opencode:a");
  connectRenderWatch({
    holds: () => false, watch: () => {}, onChange: () => () => {}, onRequest: () => () => {},
    onPagesChange: listener => { pagesChanged = listener; return () => {}; },
  });
  pagesChanged();
  expect(replies).toHaveLength(2);
  // The newer read says the page ended; the older one, still naming it, answers last.
  replies[1]!([]);
  await new Promise(resolve => setTimeout(resolve, 0));
  replies[0]!([{ conversationId: "opencode:a", path: "site/index.html" }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(renderPageView()).toBeNull();
});
