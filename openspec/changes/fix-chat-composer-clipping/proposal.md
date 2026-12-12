## Why

On an iPhone the touch-mode Chat composer wastes space and hides text (#661). Five symptoms appear: empty space below the controls and usage indicator; long drafts clipped to a single line while the keyboard is open; staged images shown above the input in some states and below the controls in others; a tall composer even with the keyboard closed; and a layout that shifts with keyboard state, draft length and attachments. The same faults exist in stable v0.8.0.

The causes are in the touch composer rules. Compact and short states force the textarea to one 44px line with `!important`. Script and CSS each hold their own height cap (192px in script, 8rem in CSS). In the grid states the attachment strip has no grid placement. Usage chips always wrap onto a separate full-width row. Two duplicated override blocks set conflicting geometry for the same states.

## What Changes

- The touch composer input grows from a two-line minimum to about 40% of the visible Chat height, then scrolls internally. One cap governs the script autosize and the CSS limit. The forced one-line rules in the compact, short and short-landscape states are removed.
- Staged attachments always sit directly above the input. In the compact state (software keyboard open and visible band at most 450px) they collapse to a count chip such as "2 images". Tapping the chip dismisses the keyboard, and the full strip returns.
- The compact trigger is unchanged. An iPad with the keyboard open keeps the full layout.
- In touch mode, plan usage becomes a one-line indicator at the right end of the Chat header's workspace line ("Week 77%"), freeing the composer action row; where a short band hides that line it sits on the action row. It is hidden with the keyboard open unless a rate-limit standing exists. It was chosen after real-iPhone reviews. In the compact state the notices band shows only errors and action feedback. Desktop keeps its chips.
- The composer leaves no empty space below its last row. The cause of #554 is diagnosed with a failing test before it is fixed.
- The duplicated touch-composer override blocks merge into one owner block. Nothing outside the composer changes.
- The layout is the same for every agent integration. Only the presence of the attach control differs.
- Also fixes a pre-existing race found during verification: a status check that live events overtook reported "Status check unavailable"; it now reads again (automatic-background outcomes requirement).
- Also fixes a dev-only cache bug found during the real-device check: source runs served Bun's dev-mode `/_bun/` assets as `immutable` although their names follow the file path, not its content, so an iPhone kept a stylesheet from before the pill. Those assets are now `no-cache` and revalidate with a 304; compiled `/chunk-<hash>` assets stay immutable (`src/server/navigation.ts`).

Closes #661. Closes #554 only if its empty space reproduces under the e2e harness and this change fixes it. Related: #354, #410.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `opencode-chat`: adds the touch composer's input sizing, attachment placement, usage indicator and notice placement, empty-space and cross-agent consistency requirements. It modifies the compact touch composition requirement, whose short-landscape scenario assumed a one-line composer.

## Impact

- `src/styles.css`: the touch composer rules (about lines 8775, 10801, 10831–10917 and 11085–11122) are merged and rewritten.
- `src/chat/viewport.ts` publishes the input cap. `src/chat/ui.ts` autosize reads it and renders the compact attachment count.
- `tests/e2e/chat-mobile-layout.e2e.ts`, `tests/e2e/chat-touch.e2e.ts` and `tests/e2e/chat-attachments.e2e.ts` gain coverage. The 230px landscape budget assertion (timeline exactly 68px) is updated for the two-line minimum.
- No wire, API, persisted-state, dependency or desktop-mode changes. Tablet desktop mode (touch-navigation spec) is unaffected.
- Release note: a visible `fix(chat): …` entry with no Release Please override, because the bug is in v0.8.0.
