## Context

Findings came from three independent evaluators using a sandboxed test Hub, and each was reproduced before being fixed.

## Decisions

- **Improve within the existing design.** Layout, features, shortcuts and visual identity stay. Specified behaviour changes only where a finding requires it, and the affected requirement is amended in this change.
- **Explicit actions always have a visible result.** When space is short, opening a panel makes room or overlays another panel; it never leaves the control without effect.
- **One implementation per pattern.** Separators, filterable lists, dialogs, focus indicators and hit areas each share one rule or helper.
- **Deterministic checks.** Contrast, target size, reachability and focus are held by tests that measure the rendered result.
- **Touch controls follow the layout or the pointer.** The terminal's keybar, its A-/A+ and Preview's `Aa` show in touch mode with any pointer and on coarse-pointer devices in either mode; only desktop mode with a fine pointer leaves them out. They used to follow the pointer alone, so touch mode chosen with a mouse, as in a narrow window or on a hybrid laptop, lacked controls that its layout is built around. This amends `embedded-terminal`, `preview-action-bar` and `touch-navigation`. Gestures still follow the pointer, because they need a finger.
- **Bottom sheets stand on the edge unless the glass cuts them.** On a folded iPhone Duo held upright they are flush, as on other phones. In landscape its rounded corners would cut them, so there they float.

## Risks

Shared CSS affects many surfaces. The existing end-to-end suite and measured checks at desktop, narrow, tablet and phone sizes guard against regressions.
