// media/preview.ts must not import shell/follow. preview/mount imports this
// module, and shell/follow reaches back to mount through sidebar/shell →
// sidebar/change-overview → shell/events. Bun's dev module loader hands a
// module still being evaluated to its cyclic importers as `null`, so that
// loop crashed the dev page at events.ts's top-level `learnEmbeddedImages`
// read. The Play button's Follow-off step is injected instead (app.ts wires
// it through `onPreviewAudition`); media-playback.e2e.ts covers the behavior.

import { expect, test } from "bun:test";

test("media/preview.ts does not import shell/follow", async () => {
  const source = await Bun.file(`${import.meta.dir}/preview.ts`).text();
  expect(source).not.toMatch(/from\s+["']\.\.\/shell\/follow["']/);
});
