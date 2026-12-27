# Desktop viewport on tablets

`shell/desktop-viewport.ts` owns the desktop work area's visible rectangle and
safe-area overlap. It measures at boot and on mode changes, then coalesces
visual-viewport resize/scroll and window resize events into animation frames.
The scalar viewport observer is shared with the touch terminal through
`shared/visual-viewport.ts`.

Wide desktop browser layouts fit one fixed shell to that rectangle. Sidebar,
preview, chat, and docked/fullscreen terminal therefore share the available
height, including small hardware-keyboard accessory bars. Safe-area padding
lives on that outer shell, so the desktop composer does not reserve the bottom
inset again. A bottom-docked terminal is temporarily capped while the viewport
is occluded, without changing its persisted size. Xterm refits through its
existing host ResizeObserver.

The narrow desktop layout remains a scrolling stack with a safe-area-aware
sticky preview header. A desktop-layout window resized to phone width while a preview
is open keeps the preview's top in view and offers touch layout with one small,
non-blocking bar (`src/shell/narrow-layout-offer.ts`); a stored desktop choice
suppresses it. Taking the offer switches to touch for the page without storing a
choice (`setUiMode(mode, { persist: false })`), so widening the window, or a
reload, returns to desktop. Native macOS hosting retains its existing titlebar and
frost stacking contract. During pinch zoom, the desktop controller retains the
last normal-scale layout and lets the browser pan it. Switching to touch clears
the desktop measurements and hands sizing back to the touch chat/terminal
controllers; Chat clears its own obsolete overrides immediately on mode change.

Browser regressions inject safe areas and visual-viewport changes and assert
header/composer bounds in Chromium and WebKit. They do not reproduce iPadOS's
native glass or Magic Keyboard accessory UI. Those platform behaviors require
physical-device acceptance in addition to the browser checks.
