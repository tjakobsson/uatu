// Server-rendered HTML for the hub: login, dashboard, and the
// stopped/unknown-session pages. Deliberately framework-free, but NOT a
// separate theme: these pages speak uatu's design system — the SPA's
// `light-dark()` token palette under `color-scheme: light dark`, the same
// sans body with monospace reserved for paths, the inline brand logo with
// its dark-scheme retint and blinking eye, pane-style section headers, and
// the indicator-dot idiom for running state.

import logoAssetPath from "../assets/uatu-logo.svg" with { type: "file" };

import { escapeHtml } from "../shared/html";
import { hidesBelow } from "../shared/overflow-cue";
import { cornerTopAllowance, keepClearOfCorners } from "../shared/corner-allowance";
import { keepTextControlsZoomFree } from "../shared/zoom-free-text";
import { BUILD } from "../shared/version";
import { createHubReturnRules, writeWhileShown } from "../shared/hub-return";
import { AWAITING_CHAT_SEARCH, WORKING_CHAT_SEARCH } from "../shared/app-url";
import { sessionBasePath } from "../session-contract/paths";
import { PWA_ICON_VERSION } from "../pwa/icons";
import { worktreeDialogScript } from "../shell/worktree-dialog";
import { isVisibleFolderName } from "./folder-manager";
import { createDashboardGroups, dashboardGroupsStyle } from "./dashboard-groups";
import { createHubReturnBarRules, HUB_STATE_EVENT, hubReturnBar, hubReturnKey, hubReturnStyle, hubUserScope, mountHubReturn, recordStoppedHubReturn } from "./hub-return";
import { agentAccountsPaneStyle, createAgentAccountsPane } from "./agent-accounts-pane";
import { createPersonalChatPreferencesPane } from "./personal-chat-preferences-pane";
import { LOCAL_CREDENTIAL_ASSIGNMENT_WARNING, SCP_REMOTE_PATTERN } from "./credential-presentation";

// Inline the brand SVG (the file ships a fixed navy fill; the dark-scheme
// retint below only reaches presentation attributes when the markup is
// inline, exactly like the SPA's index.html). Read through the embedded
// asset path — the `type: "file"` import is the one mechanism that works
// identically from source and inside the compiled binary.
const logoSvgSource = await Bun.file(logoAssetPath).text();
const svgStart = logoSvgSource.indexOf("<svg");
if (svgStart < 0) {
  throw new Error("uatu-logo.svg: no <svg> root found — bundled asset is corrupt");
}
const BRAND_LOGO_SVG = logoSvgSource
  .slice(svgStart)
  .replace("<svg ", '<svg class="brand-logo" aria-hidden="true" focusable="false" ');

// Tokens and chrome copied from src/styles.css — the same names, the same
// light-dark() values — so the hub renders as a uatu surface on both
// schemes. Keep in sync with the SPA when the palette evolves.
const SHARED_STYLE = `
  :root {
    color-scheme: light dark;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: light-dark(#ffffff, #0d1117);
    color: light-dark(#24292f, #e6edf3);
    --border-soft: light-dark(#e6eaef, #21262d);
    --border-medium: light-dark(#d0d7de, #30363d);
    --text-subtle: light-dark(#57606a, #8b949e);
    --placeholder-text: var(--text-subtle);
    --text-strong: light-dark(#1f2328, #e6edf3);
    --accent: light-dark(#0969da, #4493f8);
    --accent-soft: light-dark(#ddf4ff, #121d2f);
    /* Filled buttons carry white text, so the fill is darker than --accent in
       dark mode to stay at 4.5:1. */
    --accent-fill: light-dark(#0969da, #1f6feb);
    --surface: light-dark(#ffffff, #0d1117);
    --surface-raised: light-dark(#ffffff, #161b22);
    --surface-subtle: light-dark(#f6f8fa, #161b22);
    --surface-muted: light-dark(#f3f5f7, #161b22);
    /* A switch that is off, as in src/styles.css. */
    --control-edge: light-dark(#818b98, #6e7681);
    --success: light-dark(#2da44e, #3fb950);
    /* Matches src/styles.css: the worktree confirmation is rendered by the
       same inlined module on both surfaces, so both define its tint. */
    --success-soft: light-dark(#dafbe1, #12261e);
    --success-strong: light-dark(#1a7f37, #3fb950);
    --danger: light-dark(#cf222e, #f85149);
    /* The confirmed destructive button, as .modal-button-danger there. */
    --danger-fill: light-dark(#d1242f, #da3633);
    --danger-fill-hover: light-dark(#b91c25, #b62324);
    /* Keyboard focus, everywhere: see the :focus-visible rule below. */
    --focus-ring: 2px solid var(--accent);
    /* The one look of a dialog, in both stylesheets (src/styles.css has the
       same values; shared/dialog-tokens.test.ts holds them equal). */
    --dialog-width: 28rem;
    --dialog-padding: 1.25rem;
    --dialog-radius: 0.5rem;
    --dialog-title-size: 1rem;
    --dialog-text-size: 0.88rem;
    --dialog-button-height: 2.25rem;
    --dialog-backdrop: light-dark(rgba(15, 23, 42, 0.45), rgba(0, 0, 0, 0.6));
    --dialog-shadow: 0 20px 40px -10px rgba(15, 23, 42, 0.35);
    --attention: light-dark(#bf8700, #d29922);
    --attention-text: light-dark(#7d4e00, #d29922);
    --pane-header-bg: light-dark(#fbfcfd, #161b22);
    --mono-font-family: "Hack Nerd Font Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @font-face {
    font-family: "Hack Nerd Font Mono";
    src: local("Hack Nerd Font Mono"), url("/hub-assets/mono.woff2") format("woff2");
    font-display: swap;
  }
  * { box-sizing: border-box; }
  /* These pages are laid out in rem, so where a page rests below scale 1 one
     rule brings all of their text, room and controls back to size. The
     worktree dialog, which on a workspace page does that for itself, is told
     that rem has grown already. */
  :root { font-size: calc(100% / var(--rest-scale, 1)); --rem-scale: 1; }
  /* Controls speak in the interface's face, and focus is drawn one way: both
     rules are the workspace page's (styles.css). A control whose surroundings
     clip an outside ring sets only outline-offset: -2px. */
  :where(button, input, select, textarea) { font-family: inherit; }
  :focus-visible { outline: var(--focus-ring); outline-offset: 2px; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  /* An installed app covers the whole screen (the status bar style in the
     head), so the page pads by the device's insets itself. They arrive in
     screen points and are divided by the resting scale the head script
     measures, as in the workspace page's styles.css. The strip keeps text
     from scrolling through the status area. --corner-top is what a rounded
     corner of the screen with no inset adds at the top; the head script
     sets it (shared/corner-allowance.ts). */
  :root {
    --device-safe-top: calc(env(safe-area-inset-top, 0px) / var(--rest-scale, 1));
    --device-safe-right: calc(env(safe-area-inset-right, 0px) / var(--rest-scale, 1));
    --device-safe-bottom: calc(env(safe-area-inset-bottom, 0px) / var(--rest-scale, 1));
    --device-safe-left: calc(env(safe-area-inset-left, 0px) / var(--rest-scale, 1));
    /* A finger's target and the smallest label, in points on the glass. A page
       that rests below scale 1 (an iPhone Duo rests at 0.75) draws a CSS px
       smaller, so both grow by the same share. At scale 1: 44px and 11px. */
    --touch-target: calc(44px / var(--rest-scale, 1));
    --touch-label: calc(11px / var(--rest-scale, 1));
    --usable-top: max(var(--device-safe-top), var(--corner-top, 0px));
    /* The other three, under the names the workspace page's stylesheet gives
       them: the worktree dialog reads them on both. */
    --usable-right: var(--device-safe-right);
    --usable-bottom: var(--device-safe-bottom);
    --usable-left: var(--device-safe-left);
  }
  body {
    margin: 0; font-size: 0.875rem; line-height: 1.5; min-height: 100vh;
    padding: var(--usable-top) var(--device-safe-right) var(--device-safe-bottom) var(--device-safe-left);
  }
  body::before {
    content: ""; position: fixed; z-index: 6; top: 0; left: 0; right: 0;
    height: var(--usable-top); background: light-dark(#ffffff, #0d1117);
  }
  /* The same at the bottom: the home indicator lies over the page's own
     colour, never over a control that scrolls past it. */
  body::after {
    content: ""; position: fixed; z-index: 6; bottom: 0; left: 0; right: 0;
    height: var(--usable-bottom); background: light-dark(#ffffff, #0d1117);
  }
  :root { scroll-padding-bottom: calc(var(--usable-bottom) + 0.5rem); }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }

  /* UatuCode Desktop serves these pages in a full-height WebView under a
     transparent titlebar/tab bar and announces the covered height as
     --titlebar-inset on <html>; pad below it so nothing renders under the
     native chrome. Plain browsers see the 0px default. */
  main { --page-width: 42.5rem; position: relative; max-width: var(--page-width); margin: 0 auto; padding: calc(1.25rem + var(--titlebar-inset, 0px)) 1.25rem 4rem; }
  /* Rows of names, states, paths and actions use a desktop's width; the other
     pages are forms, and keep a readable line. */
  main:has(> [data-hub-page="dashboard"]) { --page-width: 65rem; }
  .hub-nav { container-type: inline-size; display: flex; flex-wrap: wrap; align-items: center; justify-content: center; row-gap: 0.35rem; margin: 0 0 1.25rem; }
  .hub-nav > * + * { margin-left: 0.35rem; }
  .hub-nav a { padding: 0.3rem 0.65rem; border-radius: 0.375rem; color: var(--text-subtle); font-size: 0.78rem; font-weight: 600; }
  .hub-nav a:hover { background: var(--surface-muted); color: var(--text-strong); text-decoration: none; }
  .hub-nav a[aria-current="page"] { background: var(--accent-soft); color: var(--accent); }
  /* Notification enrollment mounts another action at runtime. Wrap rather
     than widening the page (and shifting fixed dialogs off phone screens). */
  @container (max-width: 35rem) { #stopped-start { flex: 1 0 100%; } }
  /* It ends the session, so a rule keeps it apart from the pages. */
  .hub-nav > .sign-out { position: relative; margin: 0 0 0 1.5rem; }
  .sign-out::before { content: ""; position: absolute; left: -0.75rem; top: calc(50% - 0.6rem); height: 1.2rem; border-left: 1px solid var(--border-medium); }
  .sign-out button {
    background: transparent;
    border-color: transparent;
    color: var(--text-subtle);
    font-weight: 500;
  }
  /* A phone, or a Duo's cover: all four on one line, as long as they fit. */
  @container (max-width: 32rem) {
    .hub-nav a, .hub-nav button { padding-inline: 0.28rem; }
    .hub-nav > * + * { margin-left: 0; }
    .hub-nav > .sign-out { margin-left: 0.6rem; }
    .sign-out::before { left: -0.3rem; }
  }
  .sign-out button:hover { color: var(--text-strong); background: var(--surface-muted); }

  /* Brand header — the watcher, centered, wordmark beneath. */
  .hub-header { display: flex; align-items: center; justify-content: center; gap: 0.6rem; margin: 0 0 0.75rem; }
  /* A short window, as a folded Duo's on its side: brand and navigation share
     one line where they fit, and the build is named at the page's end. */
  @media (max-height: 40rem) {
    main { padding-top: calc(0.75rem + var(--titlebar-inset, 0px)); }
    .hub-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0.35rem 0.75rem; margin-bottom: 0.75rem; }
    .hub-top > * { margin: 0; }
    .hub-top .hub-header { gap: 0.4rem; }
    .hub-top .brand-logo { width: 1.5rem; height: 1.5rem; }
    .hub-top .brand-wordmark { font-size: 0.95rem; }
    .hub-top .hub-nav { container-type: normal; }
    .hub-top .hub-nav :is(a, button) { padding-inline: 0.3rem; }
    .hub-top .hub-nav > a + a { margin-left: 0; }
    .hub-top .hub-nav > .sign-out { margin-left: 0.7rem; }
    .hub-top .sign-out::before { left: -0.35rem; }
    [data-hub-page] { display: flex; flex-direction: column; }
    .hub-version { order: 1; margin: 0; }
  }
  .hub-header + .pane { margin-top: 1.25rem; }
  .brand-logo { display: block; width: 2.5rem; height: 2.5rem; flex-shrink: 0; }
  .brand-logo path[fill="#0a1c38"] { fill: light-dark(#0a1c38, #dbe4f0); }
  .brand-logo #eye {
    transform-box: view-box;
    transform-origin: 404px 415px;
    animation: blink 10s infinite;
    animation-play-state: paused;
  }
  .hub-header:hover .brand-logo #eye { animation-play-state: running; }
  @keyframes blink {
    0%, 96%, 100% { transform: scaleY(1); }
    97%, 98%      { transform: scaleY(0.06); }
    99%           { transform: scaleY(1); }
  }
  @media (prefers-reduced-motion: reduce) { .brand-logo #eye { animation: none; } }
  .brand-wordmark { margin: 0; font-size: 1.15rem; font-weight: 700; letter-spacing: -0.01em; color: var(--text-strong); }

  /* Panes — mirrors .sidebar-pane/.pane-header. */
  .pane {
    border: 1px solid var(--border-soft);
    border-radius: 0.5rem;
    background: var(--surface);
    overflow: hidden;
    margin-bottom: 1.25rem;
    /* What is in it lays out by its own width, not the screen's: an iPhone
       Duo's cover counts 621px and has a phone's room. */
    container-type: inline-size;
  }
  .pane-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.5rem 1rem;
    border-bottom: 1px solid var(--border-soft);
    background: var(--pane-header-bg);
  }
  .pane-header h2 {
    margin: 0;
    color: var(--text-strong);
    font-size: 0.78rem;
    font-weight: 700;
    line-height: 1.2;
  }
  .pane-meta {
    color: var(--text-subtle);
    font-size: 0.72rem;
    font-family: var(--mono-font-family);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Rows inside a pane. */
  .row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.6rem 1rem;
    border-bottom: 1px solid var(--border-soft);
  }
  .row:last-child { border-bottom: 0; }
  .row:hover { background: var(--surface-subtle); }
  .row.is-new { background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent); }
  .row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.1rem; }
  .row-title { display: flex; align-items: center; gap: 0.5rem; min-width: 0; }
  .row-title a, .row-title strong {
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--text-strong);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row-title a { display: inline-block; min-width: 1.5rem; min-height: 1.5rem; line-height: 1.5rem; }
  .row-title a:hover { color: var(--accent); text-decoration: none; }
  .row-path { display: flex; color: var(--text-subtle); font-size: 0.72rem; font-family: var(--mono-font-family); }
  .row-path > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-path-parents { flex: 0 1 auto; }
  .row-path-name { flex: 0 0 auto; max-width: 100%; }
  .row-detail { color: var(--text-subtle); font-size: 0.72rem; }
  .row-detail a { display: inline-block; min-height: 1.5rem; line-height: 1.5rem; font-weight: 600; white-space: nowrap; }
  .row-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.4rem; }
  #devices .row-title { flex-wrap: wrap; row-gap: 0; }
  #devices .row-title strong { white-space: normal; }
  .row[data-workspace] .row-title a, .row[data-workspace] .row-title strong { white-space: normal; overflow-wrap: anywhere; overflow: visible; }
  /* A checkout's row leads with its name, state and Open on one line, in that
     order for the eye and for Tab; where and with what it runs is below. The
     actions drop under a name too long to share the line, and that name leaves
     room for the dot, a hair more than it takes so rounding cannot wrap it. */
  .workspace-row { flex-wrap: wrap; justify-content: flex-end; row-gap: 0.1rem; }
  .workspace-row > .row-title { flex: 1 1 auto; max-width: calc(100% - 1.31rem); }
  .workspace-row > .row-main { flex: 1 0 100%; padding-left: 1.3rem; }
  .row-place { display: flex; flex-wrap: wrap; align-items: center; column-gap: 0.5rem; row-gap: 0.1rem; min-width: 0; }
  .row-place > .row-path { flex: 1 1 9rem; min-width: 0; }
  @media (max-width: 600px) { .workspace-row { column-gap: 0.5rem; } .workspace-row > .row-title { max-width: calc(100% - 1.06rem); } .workspace-row > .row-main { padding-left: 1.05rem; } }
  .row-state { flex-shrink: 0; font-size: 0.72rem; font-weight: 600; }
  a.row-state { display: inline-flex; align-items: center; min-height: 1.5rem; }
  a.row-state:hover { text-decoration: none; }
  a.row-state:hover .chip { background: var(--surface-muted); text-decoration: underline; }

  /* Indicator dot — mirrors .indicator-dot/.connection-state. */
  .indicator-dot {
    display: inline-block;
    width: 0.55rem;
    height: 0.55rem;
    border-radius: 999px;
    background: light-dark(#afb8c1, #6e7681);
    flex-shrink: 0;
  }
  .indicator-dot.is-live {
    background: var(--success);
    animation: uatu-pulse 1.8s ease-in-out infinite;
  }
  @keyframes uatu-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50%      { opacity: 0.45; transform: scale(1.25); }
  }
  /* Its agent is working: the switcher's spinner in place of the dot. */
  .indicator-dot.is-live.is-working {
    width: 0.6875rem; height: 0.6875rem; margin-inline: calc((0.55rem - 0.6875rem) / 2);
    background: transparent; border: 2px solid color-mix(in srgb, var(--accent) 30%, transparent); border-top-color: var(--accent);
    animation: uatu-spin 0.9s linear infinite;
  }
  @media (prefers-reduced-motion: reduce) { .indicator-dot.is-live, .indicator-dot.is-live.is-working { animation: none; } }

  /* Chips for git status. */
  .chip {
    flex-shrink: 0;
    font-size: 0.6875rem;
    font-weight: 600;
    padding: 0.05rem 0.45rem;
    border-radius: 999px;
    border: 1px solid var(--border-medium);
    color: var(--text-subtle);
  }
  .chip.is-warn, .chip.is-attention { border-color: var(--attention); color: var(--attention-text); }
  .chip.is-working { border-color: var(--accent); color: var(--accent); }

  /* Buttons — quiet by default, like the SPA's chrome. */
  button, a.button {
    font: inherit;
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-strong);
    background: var(--surface);
    border: 1px solid var(--border-medium);
    border-radius: 0.375rem;
    padding: 0.3rem 0.75rem;
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  a.button { display: inline-flex; align-items: center; }
  button:hover, a.button:hover { background: var(--surface-muted); text-decoration: none; }
  button:disabled { opacity: 0.5; cursor: default; }
  button:disabled:hover { background: var(--surface); filter: none; }
  button.primary { background: var(--accent-fill); border-color: var(--accent-fill); color: #ffffff; }
  button.primary:hover { filter: brightness(0.94); background: var(--accent-fill); }
  /* Secondary actions that must not compete with the row's primary one. */
  button.add-worktree { display: inline-flex; align-items: center; gap: 0.3rem; }
  button.quiet { border-color: transparent; background: transparent; color: var(--text-subtle); }
  button.quiet:hover { color: var(--text-strong); background: var(--surface-muted); }
  button.danger { color: var(--danger); }
  button.danger:hover { border-color: var(--danger); background: var(--surface-muted); }

  input[type="text"], input[type="password"], textarea, select {
    font: inherit;
    font-size: 0.85rem;
    /* A value, or an example standing in for one, is not a heading: the
       label's weight stays on the label. */
    font-weight: 400;
    color: var(--text-strong);
    background: var(--surface);
    border: 1px solid var(--border-medium);
    border-radius: 0.375rem;
    padding: 0.35rem 0.6rem;
    width: 100%;
  }
  /* No text control zooms the page: iOS zooms on focus for text under 16px
     and never zooms back. On a device with a touch screen a field no rule
     names gets 16px, and the fields above keep the larger of 16px and their
     own size. Where the page rests below scale 1 the line is higher, and
     --zoom-free-text carries it (shared/zoom-free-text.ts, run from the
     head). The session page's rule is the same (styles.css);
     tests/e2e/text-control-zoom-hub.e2e.ts walks these pages. */
  @media (any-pointer: coarse) {
    :where(input:not([type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="button"], [type="submit"], [type="reset"], [type="color"], [type="image"], [type="hidden"]), textarea, select, [contenteditable]:not([contenteditable="false"])) { font-size: var(--zoom-free-text, 16px); }
    input[type="text"], input[type="password"], textarea, select { font-size: max(var(--zoom-free-text, 16px), 0.85rem); }
  }
  input[aria-invalid="true"] { border-color: var(--danger); }
  ::placeholder { color: var(--placeholder-text); opacity: 1; font-style: italic; }
  input[type="checkbox"], input[type="radio"] { width: 1rem; height: 1rem; margin: 0; flex-shrink: 0; }
  input[type="file"] { min-height: 1.75rem; font-weight: 400; }
  textarea { min-height: 6rem; resize: vertical; font-family: var(--mono-font-family); }
  select { width: 100%; }
  /* A button beside a field is as tall as the field. */
  input[type="text"], input[type="password"], select, :where(.folder-create-form, .clone-response) button { min-height: 2.125rem; }
  summary { min-height: 1.5rem; }
  /* The link after it wraps onto its own line here. */
  @container (max-width: 35rem) { .detail-separator { display: none; } }
  summary:focus-visible { outline-offset: -2px; }
  /* A finger's targets, and room between an action and its opposite. */
  @media (any-pointer: coarse), (max-width: 600px) {
    :root {
      --dialog-button-height: var(--touch-target);
    }
    button, a.button { min-height: var(--touch-target); padding-inline: 0.9rem; }
    .row-title a, .row-detail a { min-width: var(--touch-target); min-height: var(--touch-target); line-height: var(--touch-target); }
    a.row-state { min-height: var(--touch-target); }
    .hub-nav a { display: inline-flex; align-items: center; min-height: var(--touch-target); }
    .row-actions { gap: 0.75rem; }
    input[type="file"] { min-height: var(--touch-target); padding-block: 0.6rem; box-sizing: border-box; }
    summary { min-height: var(--touch-target); }
    input[type="text"], input[type="password"], select { min-height: var(--touch-target); }
    summary, .credential-create > summary, .credential-card > summary, .workspace-credential-section > summary, details.dialog-options > summary { padding-block: 0.8rem; }
    .advisory summary { padding-block: 0; }
  }

  .form-row { display: flex; gap: 0.5rem; padding: 0.6rem 1rem; }
  .form-stack { display: grid; gap: 0.55rem; padding: 0.75rem 1rem; }
  .form-stack label, .field-label { color: var(--text-subtle); font-size: 0.72rem; font-weight: 600; }
  .form-stack label > input, .form-stack label > textarea, .form-stack label > select { display: block; margin-top: 0.2rem; }
  .form-stack .choice-row input { margin-top: 0; }
  .choice-row { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; }
  .choice-row label, label.choice-row { display: inline-flex; gap: 0.5rem; align-items: center; min-height: 2.25rem; color: var(--text-strong); cursor: pointer; }
  @media (any-pointer: coarse), (max-width: 600px) { .choice-row label, label.choice-row { min-height: var(--touch-target); } }
  #personal-chat-preferences-form { gap: 0.4rem; }
  #personal-chat-preferences-form p { margin: 0; }
  #personal-chat-preferences-form .personal-chat-switch { display: flex; gap: 0.65rem; align-items: center; min-height: var(--touch-target); color: var(--text-strong); font-size: 0.85rem; cursor: pointer; }
  #personal-chat-preferences-form .personal-chat-switch input { appearance: none; -webkit-appearance: none; flex: 0 0 var(--touch-target); width: var(--touch-target); height: var(--touch-target); min-height: var(--touch-target); margin: 0; padding: 0; border: 0; border-radius: 0; background: transparent; position: relative; cursor: pointer; }
  .personal-chat-switch input::before { content: ""; position: absolute; inset: 0.625rem 0; border-radius: 999px; background: var(--control-edge); }
  .personal-chat-switch input::after { content: ""; position: absolute; width: 1.125rem; height: 1.125rem; top: 50%; left: 0.1875rem; translate: 0 -50%; border-radius: 50%; background: #ffffff; }
  .personal-chat-switch input:checked::before { background: var(--accent); }
  .personal-chat-switch input:checked::after { left: calc(100% - 1.3125rem); }
  .personal-chat-switch input:disabled { opacity: 0.5; cursor: default; }
  /* The confirmation sits beside the switch, so it moves nothing. */
  .personal-chat-row { margin-block: -0.4rem -0.2rem; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; column-gap: 0.75rem; }
  .personal-chat-details > summary { cursor: pointer; color: var(--text-subtle); font-size: 0.72rem; font-weight: 600; }
  .credential-create { border-top: 1px solid var(--border-soft); }
  .credential-create summary { cursor: pointer; padding: 0.6rem 1rem; font-size: 0.78rem; font-weight: 600; }
  .credential-card { border-bottom: 1px solid var(--border-soft); }
  .credential-card:last-child { border-bottom: 0; }
  /* Its own marker: beside the browser's, a line of known width ends short of
     the card's edge or wraps. */
  .credential-card > summary { cursor: pointer; list-style: none; position: relative; padding: 0.75rem 1rem 0.75rem 1.9rem; }
  .credential-card > summary::-webkit-details-marker { display: none; }
  .credential-card > summary::before { content: ""; position: absolute; left: 1rem; top: 1.15rem; border-block: 0.27rem solid transparent; border-left: 0.45rem solid currentColor; }
  .credential-card[open] > summary::before { rotate: 90deg; }
  .credential-head { display: flex; gap: 0.5rem; align-items: center; }
  .credential-head strong { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .credential-state { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.35rem; }
  .credential-body { padding: 0 1rem 0.85rem; }
  .credential-section { border-top: 1px solid var(--border-soft); padding-top: 0.65rem; margin-top: 0.65rem; }
  .credential-section h3 { margin: 0 0 0.45rem; color: var(--text-strong); font-size: 0.76rem; }
  .credential-summary { margin: 0.25rem 0 0; color: var(--text-subtle); font-size: 0.72rem; overflow-wrap: anywhere; }
  .readiness { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-top: 0.5rem; }
  .chip.is-ready { border-color: var(--success); color: var(--success-strong); }
  .credential-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; margin-top: 0.65rem; }
  .credential-actions .credential-unlock { flex: 1 0 100%; margin-top: 0.15rem; }
  .inline-form { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.55rem; align-items: end; }
  .inline-form label { flex: 1 1 9rem; color: var(--text-subtle); font-size: 0.72rem; font-weight: 600; }
  .inline-form input, .inline-form select { display: block; margin-top: 0.2rem; }
  .inline-form input:not([type="file"]), .inline-form select, .inline-form > button { box-sizing: border-box; height: 2.15rem; }
  .assignment-row { display: flex; align-items: center; gap: 0.75rem; padding: 0.45rem 0; border-bottom: 1px solid var(--border-soft); }
  .assignment-row:last-of-type { border-bottom: 0; }
  .assignment-row .row-main { flex: 1; }
  .assignment-add { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: end; padding: 0; margin-top: 0.75rem; }
  .assignment-add h4 { grid-column: 1 / -1; margin: 0; font-size: 0.72rem; color: var(--text-subtle); }
  .assignment-add .assignment-help { grid-column: 1 / -1; margin: 0; color: var(--text-subtle); font-size: 0.7rem; }
  .assignment-add > button { justify-self: start; }
  .workspace-credential-section { padding: 0 1rem 0.75rem; border-top: 1px solid var(--border-soft); background: var(--surface-subtle); }
  .workspace-credential-section:not([open]) { padding-bottom: 0; }
  .workspace-credential-section > summary { cursor: pointer; margin-inline: -1rem; padding: 0.75rem 1rem; color: var(--text-strong); font-size: 0.78rem; font-weight: 700; }
  .workspace-credential-section > .credential-summary { margin-left: 1.1rem; }
  .workspace-assignment-list { margin-top: 0.6rem; border: 1px solid var(--border-soft); border-radius: 0.375rem; background: var(--surface); }
  .workspace-assignment-list .assignment-row { padding: 0.55rem 0.65rem; }
  .assignment-pills { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-top: 0.2rem; }
  .assignment-pill { display: inline-flex; align-items: center; gap: 0.25rem; padding: 0.1rem 0.4rem; border: 1px solid var(--border-medium); border-radius: 999px; color: var(--text-subtle); font-size: 0.6875rem; }
  .assignment-pill button { border: 0; min-width: 1.5rem; min-height: 1.5rem; padding: 0; color: var(--danger); background: transparent; line-height: 1; }
  /* Two columns, the workspace across both: names fit without being cut. */
  .workspace-assignment-form { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .workspace-assignment-form > label:first-of-type { grid-column: 1 / -1; }
  .workspace-assignment-form input:disabled { color: var(--text-subtle); background: var(--surface-muted); }
  /* A modal dialog opens over the page, in the top layer, where the body's
     padding does not reach: its own box is the usable area, and the browser
     centres it there. */
  .credential-dialog { overflow-wrap: anywhere; inset: var(--usable-top) var(--usable-right) var(--usable-bottom) var(--usable-left); width: min(var(--dialog-width), calc(100vw - var(--usable-left) - var(--usable-right) - 2rem)); max-height: calc(100dvh - var(--usable-top) - var(--usable-bottom) - 2rem); overflow: auto; padding: 0; color: var(--text-strong); background: var(--surface-raised); border: 1px solid var(--border-medium); border-radius: var(--dialog-radius); box-shadow: var(--dialog-shadow); }
  .credential-dialog::backdrop, dialog[data-worktree-dialog]::backdrop { background: var(--dialog-backdrop); }
  .credential-dialog h2 { margin: 0; font-size: var(--dialog-title-size); font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
  .credential-dialog .form-stack { padding: var(--dialog-padding); gap: 0.75rem; }
  /* Cancel first, the action last, at the right. */
  .dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.5rem; }
  /* They stay in view under a dialog taller than the screen. */
  .credential-dialog .dialog-actions { position: sticky; bottom: 0; margin: 0 calc(-1 * var(--dialog-padding)) calc(-1 * var(--dialog-padding)); padding: 0.5rem var(--dialog-padding) var(--dialog-padding); background: var(--surface-raised); }
  .dialog-actions button { min-height: var(--dialog-button-height); max-width: 100%; font-size: 0.85rem; white-space: normal; }
  /* Three on a phone keep to one line. */
  @media (max-width: 430px) { .dialog-actions:has(> :nth-child(3)) { gap: 0.4rem; } .dialog-actions:has(> :nth-child(3)) button { padding-inline: 0.4rem; font-size: 0.8rem; } }
  /* The longest three labels keep to one line in a wide fallback face too. */
  @media (max-width: 430px) { #create-workspace-dialog .dialog-actions button { padding-inline: 0.3rem; font-size: 0.75rem; } }
  .hub-confirm p { margin: 0; overflow-wrap: anywhere; color: var(--text-subtle); font-size: var(--dialog-text-size); }
  .hub-confirm button.danger { background: var(--danger-fill); border-color: var(--danger-fill); color: #ffffff; }
  .hub-confirm button.danger:hover { background: var(--danger-fill-hover); }
  .advisory { display: flex; align-items: flex-start; gap: 0.75rem; margin: 0; padding: 0.75rem 1rem; border-bottom: 1px solid var(--border-soft); background: light-dark(#fff8c5, #2d2405); color: var(--text-strong); font-size: 0.76rem; }
  .advisory:not(:has([open])) { align-items: center; }
  .advisory > span, .advisory details { flex: 1; min-width: 0; }
  /* Details alone says that it opens: no triangle for the same disclosure. */
  .advisory summary { cursor: pointer; list-style: none; color: var(--text-subtle); }
  .advisory summary::-webkit-details-marker { display: none; }
  .advisory-more { color: var(--accent); text-decoration: underline; }
  .add-intro { margin: 0 0 1.25rem; color: var(--text-subtle); font-size: 0.8rem; }
  .add-section > .row-detail { margin: 0; padding: 0.75rem 1rem 0; overflow-wrap: anywhere; }
  .browse-target { font-family: var(--mono-font-family); color: var(--text-strong); overflow-wrap: anywhere; }
  .form-stack .advisory { border: 1px solid var(--border-soft); border-radius: 0.375rem; padding: 0.6rem 0.75rem; }
  /* The whole row goes up, not only its words. */
  .parent-row { gap: 0.5rem; color: var(--text-strong); font-size: 0.85rem; font-weight: 600; min-height: var(--touch-target); }
  .parent-row:hover { text-decoration: none; }
  .parent-row:focus-visible { outline-offset: -2px; }
  .advisory button { background: transparent; }
  .paste-option { border-top: 1px solid var(--border-soft); padding-top: 0.45rem; }
  .paste-option summary { cursor: pointer; padding-block: 0.25rem; color: var(--text-subtle); font-size: 0.72rem; font-weight: 600; }
  .paste-option textarea { margin-top: 0.35rem; }
  .secret-paste-heading { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
  textarea.secret-paste-masked { -webkit-text-security: disc; }
  .restart-required { color: var(--attention-text); font-weight: 600; }
  .tool-row { align-items: flex-start; }
  .tool-controls { flex: 1; min-width: 0; }
  .tool-controls .inline-form { margin-top: 0.35rem; }
  .tool-results { margin-top: 0.3rem; color: var(--text-subtle); font-size: 0.7rem; }
  .copy-status { color: var(--success-strong); font-size: 0.72rem; align-self: center; }
  .clone-panel { border-top: 1px solid var(--border-soft); background: var(--surface-subtle); }
  .clone-status { display: flex; align-items: center; gap: 0.5rem; padding: 0.6rem 1rem 0; }
  .clone-status strong { font-size: 0.78rem; color: var(--text-strong); }
  .clone-status span:last-child { color: var(--text-subtle); font-size: 0.78rem; }
  .clone-panel:has(> #clone-response-help[hidden]) { display: flow-root; }
  .clone-panel[hidden] { display: none; }
  .clone-panel:focus-visible { outline-offset: -2px; }
  .clone-panel.is-failed .clone-status span:last-child { color: var(--danger); font-weight: 600; }
  .clone-panel.is-failed .indicator-dot { background: var(--danger); }
  .clone-output {
    margin: 0.6rem 1rem;
    padding: 0.65rem;
    min-height: 5rem;
    max-height: 12rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    border: 1px solid var(--border-medium);
    border-radius: 0.375rem;
    color: var(--text-strong);
    background: var(--surface);
    font: 0.72rem/1.45 var(--mono-font-family);
  }
  .clone-response { padding-top: 0; align-items: end; }
  .clone-response label { flex: 1; min-width: 0; color: var(--text-subtle); font-size: 0.72rem; font-weight: 600; }
  .clone-response input { display: block; margin-top: 0.2rem; }
  /* One column for what a folder offers, one for More. */
  .folder-browser .row-actions > :first-child { min-width: 8.5rem; }
  /* Beside the name while that fits whole, under it otherwise. */
  .folder-browser .row { flex-wrap: wrap; row-gap: 0; }
  .folder-browser .row-main { flex: 1 1 auto; max-width: 100%; }
  .folder-browser .row-actions { margin-left: auto; gap: 0.5rem; }
  /* A long list scrolls in its own box, so what follows it stays near. */
  .folder-list { max-height: min(20rem, 50dvh); overflow-y: auto; --list-fade: min(3rem, 30%); scroll-padding-bottom: var(--list-fade); }
  /* The list goes on: its last lines fade (shared/overflow-cue.ts). */
  .folder-list[data-overflow-below] { mask-image: linear-gradient(to bottom, #000 calc(100% - var(--list-fade)), transparent); }
  /* A folder's name leads into it; the shown folder's own name does not. */
  .row-title a.folder-link { display: inline-flex; align-items: center; gap: 0.4rem; }
  .folder-link > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .folder-link:is(:hover, :focus-visible) > span { text-decoration: underline; }
  .folder-link > svg { flex: none; width: 1rem; height: 1rem; color: var(--accent); }
  .folder-create-form { flex-wrap: wrap; align-items: flex-end; }
  .folder-create-form label { flex: 1 1 var(--field-basis, 12rem); min-width: 0; color: var(--text-subtle); font-size: 0.72rem; font-weight: 600; }
  .folder-create-form input { display: block; margin-top: 0.2rem; }
  /* Right under its field: below the row they share, or, where a form is too
     narrow for that row, between the field and its buttons. */
  .folder-create-form .local-error { order: var(--error-order, 1); flex: 1 0 100%; margin: 0; }
  .folder-create-form .row-detail { order: 1; }
  .clone-lead { display: flex; gap: 0.5rem; }
  .clone-lead { --field-basis: 20rem; }
  @container (max-width: 22.5rem) { #browse-form { --field-basis: 100%; --error-order: 0; } }
  @container (max-width: 27.5rem) { .clone-lead { --field-basis: 100%; --error-order: 0; } }
  @container (max-width: 30rem) { #new-folder-form { --field-basis: 100%; --error-order: 0; } }
  @media (any-pointer: coarse), (max-width: 600px) { @container (max-width: 36rem) { #new-folder-form { --field-basis: 100%; --error-order: 0; } } }
  .clone-lead > button { min-width: 5rem; }
  #clone-options > .form-stack { padding: 0.55rem 0 0; }
  #clone-options-hint:not(:empty)::before { content: "· "; }
  #clone-options-hint { margin-left: 0.35rem; font-weight: 400; }
  .dialog-options > summary { cursor: pointer; padding-block: 0.25rem; color: var(--text-strong); font-size: 0.78rem; font-weight: 600; }
  .dialog-options > label { display: block; margin-top: 0.55rem; }
  @container (max-width: 30rem) {
    .form-row { flex-wrap: wrap; }
    .form-row input { flex-basis: 100%; }
    .clone-response label { flex-basis: 100%; }
    .clone-response button { flex: 1; }
    .credential-head { align-items: flex-start; flex-wrap: wrap; }
    .credential-head strong { flex-basis: calc(100% - 1.5rem); }
    .credential-actions button { flex: 1 1 auto; }
    .inline-form > button { flex: 1 1 auto; }
    .assignment-add { grid-template-columns: 1fr; }
    .workspace-assignment-form { grid-template-columns: 1fr; }
    .assignment-add > button { width: 100%; }
    .folder-create-form button { flex: 1 1 auto; }
  }
  .empty { margin: 0; padding: 0.9rem 1rem; color: var(--text-subtle); font-size: 0.8rem; }
  .error-text { color: var(--danger); font-size: 0.8rem; margin: 0.75rem 0; }
  .local-error { color: var(--danger); font-size: 0.76rem; margin: 0.35rem 0 0; }
  .hub-version:empty { display: none; }
  .hub-version {
    margin: -0.75rem 0 1rem;
    text-align: center;
    color: var(--text-subtle);
    font-size: 0.72rem;
    font-family: var(--mono-font-family);
  }

  /* Full-page indicator for the started-but-still-loading gap: shown the
     moment the dashboard navigates into a session, replaced by the session
     page itself. Without it, a restored button reads as "nothing
     happened" while the SPA is still booting. */
  .nav-overlay {
    position: fixed;
    inset: 0;
    z-index: 10;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    background: color-mix(in srgb, var(--surface) 94%, transparent);
    backdrop-filter: blur(3px);
  }
  .nav-overlay-spinner {
    width: 28px;
    height: 28px;
    border-radius: 999px;
    border: 3px solid var(--border-medium);
    border-top-color: var(--accent);
    animation: uatu-spin 0.8s linear infinite;
  }
  @keyframes uatu-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .nav-overlay-spinner { animation-duration: 2.4s; } }
  .nav-overlay-label { font-size: 0.85rem; color: var(--text-subtle); }
  [hidden] { display: none !important; }
${hubReturnStyle}
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="uatu-hub" content="true" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
<meta name="theme-color" content="#0d1117" media="(prefers-color-scheme: dark)" />
<meta name="mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<link rel="manifest" href="/manifest.webmanifest" />
<link rel="icon" type="image/png" sizes="192x192" href="/hub-assets/icon-192.png?v=${PWA_ICON_VERSION}" />
<link rel="apple-touch-icon" sizes="192x192" href="/hub-assets/icon-192.png?v=${PWA_ICON_VERSION}" />
<title>${escapeHtml(title)}</title>
<style>${SHARED_STYLE}</style>
<script data-zoom-free-text>(${keepTextControlsZoomFree.toString()})(document, window);</script>
<script data-corner-allowance>(${keepClearOfCorners.toString()})(document, window, ${cornerTopAllowance.toString()});</script>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}

function brandHeader(): string {
  return `<header class="hub-header">
  ${BRAND_LOGO_SVG}
  <h1 class="brand-wordmark">UatuCode Hub</h1>
</header>`;
}

// A folder, and the way into it: around a listed folder's name.
const FOLDER_LINK_ICONS = ["M1.75 12.75v-9.5h4.5l1.5 2h6.5v7.5z", "m6 4 4 4-4 4"]
  .map(path => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${path}" /></svg>`).join("");

type AuthenticatedPage = "dashboard" | "clone" | "settings";

// Notification enrollment (the Notifications button and its dialog) lives on
// Settings only. Every Hub page keeps an existing enrollment's push worker
// registered, without prompting.
function notificationsScript(current: AuthenticatedPage): string {
  const options = `{ apiUrl: "/api/hub/notifications", stateUrl: "/api/hub/state", workerUrl: "/push-worker.js", hosts: "#notifications-host" }`;
  const call = current === "settings" ? "mountNotifications" : "reconcileNotifications";
  return `<script type="module">
import { ${call} } from "/hub-assets/notifications.js";
${call}(${options});
</script>`;
}

// With the signed-in user known, the chrome carries the pinned Back control to
// the workspace location this user last had open on this device (hub-return.ts).
function authenticatedChrome(current: AuthenticatedPage, user?: string): string {
  const link = (pageName: AuthenticatedPage, href: string, label: string) =>
    `<a href="${href}"${current === pageName ? ' aria-current="page"' : ""}>${label}</a>`;
  return `${user === undefined ? "" : hubReturnBar}<div class="hub-top">${brandHeader()}
<nav class="hub-nav" aria-label="Hub">
  ${link("dashboard", "/", "Dashboard")}
  ${link("clone", "/clone", "Add workspace")}
  ${link("settings", "/settings", "Settings")}
  <form class="sign-out" method="post" action="/logout"><button type="submit">Sign out</button></form>
</nav></div>${notificationsScript(current)}${user === undefined ? "" : `
<script type="module">(${mountHubReturn.toString()})(document, window, ${JSON.stringify(hubReturnKey(user))}, ${JSON.stringify(HUB_STATE_EVENT)}, (${createHubReturnBarRules.toString()})(${sessionBasePath.toString()}));</script>`}`;
}

/** Shared server-rendered Hub shell; callers supply trusted presentation markup. */
export function hubPresentationPage(title: string, body: string, current: AuthenticatedPage = "dashboard"): string {
  return page(title, authenticatedChrome(current) + body);
}

export function loginPage(options: { error?: string; next?: string; name?: string } = {}): string {
  const error = options.error ? `<p id="login-error" class="error-text" role="alert">${escapeHtml(options.error)}</p>` : "";
  // A refused attempt keeps the typed user name (whether or not such a user
  // exists) and puts the caret in the password field, described by the error.
  const name = options.name ? ` value="${escapeHtml(options.name)}"` : "";
  const nameFocus = options.name ? "" : " autofocus";
  const passwordState = `${options.name ? " autofocus" : ""}${options.error ? ' aria-describedby="login-error"' : ""}`;
  // Return-to target carried from the gate's redirect; server-validated
  // (safeReturnPath) before rendering AND again on submit, escaped here.
  const next = options.next ? `<input type="hidden" name="next" value="${escapeHtml(options.next)}" />` : "";
  // The action carries the target as well as the hidden field, because the
  // POST branches that answer BEFORE the body is read — a cross-origin
  // rejection, a rate limit — can only see the URL. Without this, a failure
  // there re-renders a form that has forgotten where the user was going, and
  // the rate-limit branch is exactly the repeated-wrong-password case.
  const action = options.next ? `/login?next=${encodeURIComponent(options.next)}` : "/login";
  return page(
    "UatuCode Hub — Sign in",
    `${brandHeader()}
<section class="pane" style="max-width: 380px; margin-left: auto; margin-right: auto;">
  <div class="pane-header"><h2>Sign in</h2></div>
  <form method="post" action="${escapeHtml(action)}" style="padding: 1rem; display: flex; flex-direction: column; gap: 0.75rem;">
    ${error}${next}
    <label style="display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.78rem; font-weight: 600; color: var(--text-strong);">
      User name
      <input type="text" name="name" autocomplete="username"${name}${nameFocus} />
    </label>
    <label style="display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.78rem; font-weight: 600; color: var(--text-strong);">
      Password
      <input type="password" name="password" autocomplete="current-password"${passwordState} />
    </label>
    <div><button type="submit" class="primary">Sign in</button></div>
  </form>
</section>`,
  );
}

// Authenticated pages render their live data from the Hub APIs so session,
// credential, device, and folder state stays current without a reload.
function authenticatedPage(pageName: AuthenticatedPage, authenticatedUser: string): string {
  const sharedUidWarning = escapeHtml(LOCAL_CREDENTIAL_ASSIGNMENT_WARNING);
  const sharedUidDismissalKey = JSON.stringify(`uatu.hub.notice.shared-uid-v1:${hubUserScope(authenticatedUser)}`);
  const sharedUidAdvisory = `<div class="advisory" data-shared-uid-warning hidden><details><summary>Workspaces are not isolated from each other: any of them can use credentials assigned to another. <span class="advisory-more">Details</span></summary><p data-shared-uid-details>${sharedUidWarning}</p></details><button type="button" data-dismiss-shared-uid>Dismiss</button></div>`;
  const addFolder = `<p class="add-intro">Open a folder that is already on this machine, create a new one, or clone a repository. A new workspace can open at once or stay stopped until you start it.</p>
<section class="pane add-section" aria-labelledby="open-folder-title">
  <div class="pane-header"><h2 id="open-folder-title">Open an existing folder</h2></div>
  <form id="browse-form" class="form-row folder-create-form">
    <label>Folder path<input id="browse-path" type="text" placeholder="e.g. /srv/projects" autocomplete="off" autocapitalize="none" spellcheck="false" /></label>
    <p id="browser-error" class="local-error" role="alert" hidden></p>
    <button type="submit">Go to folder</button>
    <p id="defaults-fallback-notice" class="local-error" role="alert" hidden></p>
    <p id="browser-status" class="row-detail" hidden style="flex: 1 0 100%; margin: 0;"></p>
  </form>
  <div id="browser" class="folder-browser"><p class="empty">Loading…</p></div>
</section>
<section class="pane add-section" aria-labelledby="create-title">
  <div class="pane-header"><h2 id="create-title">Create a workspace</h2></div>
  <p class="row-detail">In <span class="browse-target" data-browse-target>the folder shown above</span> · <a href="#browse-path" data-change-folder>Change folder</a><br />Makes a new folder, runs git init in it and adds it to the Hub as a workspace. “Create folder only” just makes the folder.</p>
  <form id="new-folder-form" class="form-row folder-create-form">
    <label>New folder name<input id="new-folder-name" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" /></label>
    <p id="new-folder-error" class="local-error" role="alert" hidden></p>
    <button type="submit" id="create-workspace-open" class="primary">Create workspace</button>
    <button type="button" id="create-folder">Create folder only</button>
    <p id="new-folder-status" class="row-detail" role="status" style="flex: 1 0 100%; margin: 0;"></p>
  </form>
</section>
<section class="pane add-section" aria-labelledby="clone-title">
  <div class="pane-header"><h2 id="clone-title">Clone a repository</h2></div>
  <form class="form-stack" id="clone-form">
    <div class="folder-create-form clone-lead">
      <label>Git URL<input type="text" id="clone-url" placeholder="e.g. https://github.com/owner/repository.git" autocomplete="off" autocapitalize="none" spellcheck="false" /></label>
      <p class="local-error" id="clone-form-error" role="alert" hidden></p>
      <button type="submit" class="primary">Clone</button>
    </div>
    <p class="row-detail" style="margin: 0; overflow-wrap: anywhere;">Into <span class="browse-target" data-browse-target>the folder shown above</span> · <a href="#browse-path" data-change-folder>Change folder</a></p>
    <label class="choice-row"><input type="checkbox" id="clone-start-after" /> Start after clone</label>
    <details class="dialog-options" id="clone-options">
    <summary>More options<span id="clone-options-hint" class="row-detail"></span></summary>
    <div class="form-stack">
    <label>Folder name (optional, defaults from the URL)<input type="text" id="clone-folder-name" /></label>
    <label>Workspace name (optional, defaults from the folder)<input type="text" id="clone-display-name" maxlength="64" /></label>
    ${sharedUidAdvisory}
    <p id="clone-no-credentials" class="row-detail" style="margin: 0;" hidden>No credentials are stored on this Hub. If the repository needs a login, Git asks for it here. <a href="/settings#credentials-pane">Store credentials</a></p>
    <label>Clone credential
      <select id="clone-credential" aria-describedby="clone-credential-help"><option value="">None (ask me if needed)</option></select>
    </label>
    <p id="clone-credential-help" class="row-detail" style="margin: 0;">Used only for this clone. Only credentials compatible with the URL are shown; interactive responses are used once and are not saved.</p>
    <label>Workspace authentication
      <select id="clone-retained-auth" aria-describedby="clone-retained-auth-help"><option value="">None</option></select>
    </label>
    <p id="clone-retained-auth-help" class="row-detail" style="margin: 0;">Kept as the workspace's authentication default after registration. The clone credential is never retained on its own — only a credential chosen here persists.</p>
    <label>Commit signing
      <select id="clone-signing"><option value="">None</option></select>
    </label>
    <div id="clone-unlock" class="inline-form" hidden>
      <label>Unlock passphrase<input id="clone-unlock-passphrase" type="password" autocomplete="off" /></label>
      <span class="row-detail">Unlock the selected Hub credential before Git starts.</span>
    </div>
    </div>
    </details>
  </form>
  <div id="clone-panel" class="clone-panel" role="group" aria-label="Clone" tabindex="-1" hidden>
    <div class="clone-status">
      <span id="clone-indicator" class="indicator-dot is-live"></span>
      <strong>Clone</strong>
      <span id="clone-phase" role="status">Starting…</span>
    </div>
    <pre id="clone-output" class="clone-output" aria-live="polite" aria-label="Clone progress"></pre>
    <form id="clone-response-form" class="form-row clone-response">
      <label><span id="clone-response-label">Terminal response</span>
        <input id="clone-response" type="password" autocomplete="off" aria-describedby="clone-response-help" />
      </label>
      <button type="submit">Send</button>
      <button id="clone-cancel" type="button" class="danger">Cancel</button>
    </form>
    <p id="clone-response-help" class="empty" style="padding-top: 0;">Available for any Git or SSH prompt. Responses are not shown in this log.</p>
    <p class="local-error" id="clone-action-error" role="alert" hidden></p>
  </div>
</section>
  <dialog id="rename-folder-dialog" class="credential-dialog" aria-labelledby="rename-folder-title">
    <form id="rename-folder-form" class="form-stack">
      <h2 id="rename-folder-title">Rename folder</h2>
      <label>Folder name<input id="rename-folder-name" type="text" required /></label>
      <p id="rename-folder-error" class="local-error" role="alert" hidden></p>
      <div class="dialog-actions">
        <button id="rename-folder-cancel" type="button">Cancel</button>
        <button id="rename-folder-submit" class="primary" type="submit">Rename folder</button>
      </div>
    </form>
  </dialog>
  <dialog id="add-workspace-dialog" class="credential-dialog" aria-labelledby="add-workspace-title">
    <form id="add-workspace-form" class="form-stack">
      <h2 id="add-workspace-title">Add workspace</h2>
      <p id="add-workspace-path" class="row-detail" style="margin: 0; word-break: break-all;"></p>
      <label>Workspace name<input id="add-workspace-name" type="text" maxlength="64" required /></label>
      <details class="dialog-options">
        <summary>Credentials (optional)</summary>
        <label>Authentication
          <select id="add-workspace-auth"><option value="">None</option></select>
        </label>
        <label id="add-workspace-host-label">Authentication host<input id="add-workspace-host" type="text" placeholder="e.g. github.com" /></label>
        <label>Commit signing
          <select id="add-workspace-signing"><option value="">None</option></select>
        </label>
      </details>
      <p class="row-detail" style="margin: 0;"><span id="add-workspace-git" hidden>This folder is not a Git repository, which a workspace needs. Adding it runs git init in it, once you have agreed. </span>“Add stopped” adds the workspace without starting it.</p>
      <p id="add-workspace-error" class="local-error" role="alert" hidden></p>
      <div class="dialog-actions">
        <button id="add-workspace-cancel" type="button">Cancel</button>
        <button id="add-workspace-only" type="button">Add stopped</button>
        <button id="add-workspace-submit" class="primary" type="submit">Add and open</button>
      </div>
    </form>
  </dialog>
  <dialog id="create-workspace-dialog" class="credential-dialog" aria-labelledby="create-workspace-title">
    <form id="create-workspace-form" class="form-stack">
      <h2 id="create-workspace-title">Create workspace</h2>
      <p id="create-workspace-parent" class="row-detail" style="margin: 0; word-break: break-all;"></p>
      <label id="create-workspace-folder-label">Folder name<input id="create-workspace-folder" type="text" /></label>
      <p id="create-workspace-error" class="local-error" role="alert" hidden></p>
      <details class="dialog-options">
        <summary>Workspace name<span data-names-credentials> and credentials</span> (optional)</summary>
        <label>Workspace name<input id="create-workspace-name" type="text" maxlength="64" /></label>
        <p id="create-workspace-name-error" class="local-error" role="alert" hidden></p>
        <label>Authentication
          <select id="create-workspace-auth"><option value="">None</option></select>
        </label>
        <label id="create-workspace-host-label">Authentication host<input id="create-workspace-host" type="text" placeholder="e.g. github.com" /></label>
        <label>Commit signing
          <select id="create-workspace-signing"><option value="">None</option></select>
        </label>
      </details>
      <p class="row-detail" style="margin: 0;">Creates the folder and runs git init. “Create stopped” adds the workspace without starting it.</p>
      <div class="dialog-actions">
        <button id="create-workspace-cancel" type="button">Cancel</button>
        <button id="create-workspace-only" type="button">Create stopped</button>
        <button id="create-workspace-submit" class="primary" type="submit">Create and open</button>
      </div>
    </form>
  </dialog>
`;
  const credentials = `<section class="pane" id="credentials-pane">
  <div class="pane-header"><h2>Credentials</h2><span id="credentials-meta" class="pane-meta">Loading…</span></div>
  ${sharedUidAdvisory}
  <div id="credentials"><p class="empty">Loading…</p></div>
  <details class="workspace-credential-section" id="workspace-assignments" hidden>
    <summary>Workspace assignments</summary>
    <p class="credential-summary">Assign authentication and signing credentials together.</p>
    <div id="workspace-credential-assignments"><p class="empty">Loading…</p></div>
  </details>
  <details class="credential-create">
    <summary>Generate SSH key</summary>
    <form id="ssh-generate-form" class="form-stack">
      <label>Name<input name="name" type="text" required /></label>
      <div class="choice-row field-label">Purpose
        <label><input name="capabilities" type="checkbox" value="ssh-authentication" checked /> Authentication</label>
        <label><input name="capabilities" type="checkbox" value="ssh-signing" /> Commit signing</label>
      </div>
      <label>Passphrase (required)<input name="passphrase" type="password" autocomplete="new-password" required /></label>
      <p class="local-error" data-form-error role="alert" hidden></p>
      <div><button class="primary" type="submit">Generate SSH key</button></div>
    </form>
  </details>
  <details class="credential-create">
    <summary>Import SSH private key</summary>
    <form id="ssh-import-form" class="form-stack">
      <label>Name<input name="name" type="text" required /></label>
      <div class="choice-row field-label">Purpose
        <label><input name="capabilities" type="checkbox" value="ssh-authentication" checked /> Authentication</label>
        <label><input name="capabilities" type="checkbox" value="ssh-signing" /> Commit signing</label>
      </div>
      <label>Private key file<input name="privateKeyFile" type="file" /></label>
      <details class="paste-option">
        <summary>Paste a private key instead</summary>
        <div><span class="secret-paste-heading"><label for="ssh-private-key">SSH private key</label> <button type="button" data-reveal-secret="ssh-private-key" aria-controls="ssh-private-key" aria-pressed="false">Reveal</button></span><textarea id="ssh-private-key" class="secret-paste-masked" name="privateKey" autocomplete="off"></textarea></div>
      </details>
      <label>Existing passphrase, if any<input name="passphrase" type="password" autocomplete="off" /></label>
      <p class="empty" style="padding-top: 0;">The key keeps its current passphrase. Keys without one stay available without unlocking.</p>
      <p class="local-error" data-form-error role="alert" hidden></p>
      <div><button class="primary" type="submit">Import SSH key</button></div>
    </form>
  </details>
  <details class="credential-create">
    <summary>Generate OpenPGP key</summary>
    <form id="openpgp-generate-form" class="form-stack">
      <label>Name<input name="name" type="text" required /></label>
      <label>User ID<input name="userId" type="text" placeholder="e.g. Ada Lovelace &lt;ada@example.com&gt;" required /></label>
      <label>Passphrase (required)<input name="passphrase" type="password" autocomplete="new-password" required /></label>
      <p class="local-error" data-form-error role="alert" hidden></p>
      <div><button class="primary" type="submit">Generate OpenPGP key</button></div>
    </form>
  </details>
  <details class="credential-create">
    <summary>Import OpenPGP private key</summary>
    <form id="openpgp-import-form" class="form-stack">
      <label>Name<input name="name" type="text" required /></label>
      <div><span class="secret-paste-heading"><label for="openpgp-private-key">OpenPGP private key</label> <button type="button" data-reveal-secret="openpgp-private-key" aria-controls="openpgp-private-key" aria-pressed="false">Reveal</button></span><textarea id="openpgp-private-key" class="secret-paste-masked" name="privateKey" autocomplete="off" required></textarea></div>
      <p class="local-error" data-form-error role="alert" hidden></p>
      <div><button class="primary" type="submit">Import OpenPGP key</button></div>
    </form>
  </details>
  <details class="credential-create">
    <summary>Add HTTPS or provider token</summary>
    <form id="token-form" class="form-stack">
      <label>Name<input name="name" type="text" required /></label>
      <label>Provider host<input name="host" type="text" placeholder="e.g. github.com" required /></label>
      <label>Username (optional)<input name="username" type="text" /></label>
      <label>Token<input name="token" type="password" autocomplete="off" required /></label>
      <div class="choice-row field-label">Purpose
        <label><input name="capabilities" type="checkbox" value="https-git" checked /> HTTPS Git</label>
        <label><input name="capabilities" type="checkbox" value="github-cli" /> GitHub CLI</label>
        <label><input name="capabilities" type="checkbox" value="gitlab-cli" /> GitLab CLI</label>
      </div>
      <p class="local-error" data-form-error role="alert" hidden></p>
      <div><button class="primary" type="submit">Save token</button></div>
    </form>
  </details>
  <details class="credential-create" id="tools-details">
    <summary>Credential tools</summary>
    <div id="credential-tools"><p class="empty">Loading…</p></div>
  </details>
</section>
`;
  const dashboard = `<section class="pane">
  <div class="pane-header"><h2>Running workspaces</h2></div>
  <div id="sessions"><p class="empty">Loading…</p></div>
</section>
<section class="pane">
  <div class="pane-header"><h2>Stopped workspaces</h2></div>
  <div id="workspaces"><p class="empty">Loading…</p></div>
</section>`;
  const agentAccounts = `<section class="pane" id="agent-accounts-pane">
  <div class="pane-header"><h2>Agent accounts</h2><span id="agent-accounts-meta" class="pane-meta">Checking…</span></div>
  <p class="agent-accounts-scope">Logins here belong to this machine. They apply to every workspace and every user of this Hub, and to OpenCode and Claude Code when run on this machine.</p>
  <p id="agent-accounts-error" class="error-text agent-accounts-load-error" role="alert" hidden></p>
  <div id="agent-accounts"><p class="empty">Checking agent logins…</p></div>
</section>
`;
  const personalChat = `<section class="pane" id="personal-chat-preferences-pane">
  <div class="pane-header"><h2>Personal chat preferences</h2></div>
  <form id="personal-chat-preferences-form" class="form-stack">
    <div class="personal-chat-row"><label class="personal-chat-switch"><input id="personal-chat-auto-background" type="checkbox" role="switch" disabled aria-describedby="personal-chat-preferences-help" /><span>Keep workers running when I steer</span></label>
    <p id="personal-chat-preferences-status" class="row-detail" role="status">Loading…</p></div>
    <p id="personal-chat-preferences-help" class="row-detail">When you steer OpenCode 2, the subagents and shell commands it has running carry on in the background instead of being stopped.</p>
    <details class="personal-chat-details"><summary>What steering is, and which agents have it</summary>
    <p class="row-detail">Steer is available while OpenCode 2 or Antigravity is replying, and sends your message into that reply. Claude Code and OpenCode 1 offer Queue, which holds it until the reply ends. The switch changes only OpenCode 2, and applies to your account on this Hub.</p></details>
    <p id="personal-chat-preferences-error" class="local-error" role="alert" hidden></p>
  </form>
</section>`;
  const notifications = `<section class="pane">
  <div class="pane-header"><h2>Notifications</h2></div>
  <div class="form-row" style="align-items: center; flex-wrap: wrap;"><span class="row-detail" style="flex: 1 1 14rem;">Get notified on this device when an agent needs an answer or finishes.</span><span id="notifications-host"></span></div>
</section>`;
  const settings = `${notifications}${personalChat}${agentAccounts}${credentials}<section class="pane">
  <div class="pane-header"><h2>Workspace defaults</h2></div>
  <form id="workspace-defaults-form" class="form-stack">
    <p id="workspace-defaults-status" class="row-detail" role="status" style="margin: 0;">Loading…</p>
    <div id="workspace-defaults-retry-row" hidden><button type="button" id="workspace-defaults-retry">Retry</button></div>
    <label>Default workspace parent
      <input id="workspace-defaults-parent" type="text" placeholder="e.g. /srv/workspaces" aria-describedby="workspace-defaults-help" />
    </label>
    <p id="workspace-defaults-help" class="row-detail" style="margin: 0;">The initial location for Create workspace, Clone, and folder browsing. Workspaces can still be added from anywhere.</p>
    <p id="workspace-defaults-error" class="local-error" role="alert" hidden></p>
    <div class="form-row" style="padding: 0;">
      <button type="submit" class="primary">Save default parent</button>
      <button type="button" id="workspace-defaults-clear" disabled>Clear</button>
    </div>
  </form>
</section>
<section class="pane">
  <div class="pane-header"><h2>Devices</h2></div>
  <div id="devices"><p class="empty">Loading…</p></div>
</section>`;
  const content = pageName === "dashboard" ? dashboard : pageName === "clone" ? addFolder : settings;
  return page(
    pageName === "dashboard" ? "UatuCode Hub" : `UatuCode Hub — ${pageName === "clone" ? "Add workspace" : "Settings"}`,
    `${authenticatedChrome(pageName, authenticatedUser)}
<div data-hub-page="${pageName}">
<p id="hub-version" class="hub-version" data-built="${escapeHtml(BUILD.buildTime ?? "")}"></p>
<p id="action-error" class="error-text" hidden></p>
<p id="hub-announcement" class="visually-hidden" role="status"></p>
${content}
</div>
<script>
${worktreeDialogScript}
const renderDashboardGroups = (${createDashboardGroups.toString()})(openWorktreeMenu);
const dashboardGroupsStyle = document.createElement("style");
dashboardGroupsStyle.textContent = ${JSON.stringify(dashboardGroupsStyle)};
document.head.append(dashboardGroupsStyle);
const hidesBelow = ${hidesBelow.toString()};
const isVisibleFolderName = ${isVisibleFolderName.toString()};
const createAgentAccountsPane = ${createAgentAccountsPane.toString()};
const createPersonalChatPreferencesPane = ${createPersonalChatPreferencesPane.toString()};
const agentAccountsStyle = document.createElement("style");
agentAccountsStyle.textContent = ${JSON.stringify(agentAccountsPaneStyle)};
document.head.append(agentAccountsStyle);
const pageMode = document.querySelector("[data-hub-page]").dataset.hubPage;
const errorEl = document.getElementById("action-error");
const sharedUidDismissalKey = ${sharedUidDismissalKey};
let sharedUidDismissed = false;
// The warning is about stored credentials, so it waits until there is one.
function showSharedUidAdvisory() {
  for (const advisory of document.querySelectorAll("[data-shared-uid-warning]")) advisory.hidden = sharedUidDismissed || !credentialCatalog.length;
}
function initSharedUidAdvisory() {
  try {
    sharedUidDismissed = localStorage.getItem(sharedUidDismissalKey) === "dismissed";
  } catch {}
  for (const dismiss of document.querySelectorAll("[data-dismiss-shared-uid]")) dismiss.onclick = () => {
    sharedUidDismissed = true;
    showSharedUidAdvisory();
    try { localStorage.setItem(sharedUidDismissalKey, "dismissed"); } catch {}
  };
}
function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}
async function api(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || ("request failed: " + response.status));
    error.payload = payload;
    throw error;
  }
  return payload;
}
// The Hub's own confirmation and text dialogs, in place of the browser's
// confirm and prompt boxes. Resolves null when cancelled (Cancel or Escape),
// else true, or the typed text when an input was asked for. A dangerous
// action starts with Cancel focused.
let hubDialogCount = 0;
function hubDialog(options) {
  return new Promise(resolve => {
    const dialog = el("dialog", "credential-dialog hub-confirm");
    const form = el("form", "form-stack");
    const id = "hub-dialog-" + (++hubDialogCount);
    const title = el("h2", null, options.title);
    title.id = id + "-title";
    dialog.setAttribute("aria-labelledby", title.id);
    form.appendChild(title);
    const body = el("div", "form-stack-body");
    body.id = id + "-body";
    for (const text of options.body || []) body.appendChild(el("p", null, text));
    if (body.childElementCount) { form.appendChild(body); dialog.setAttribute("aria-describedby", body.id); }
    let input = null;
    if (options.input) {
      const label = el("label", null, options.input.label);
      input = document.createElement("input");
      input.type = "text";
      input.value = options.input.value;
      if (options.input.maxLength) input.maxLength = options.input.maxLength;
      label.appendChild(input);
      form.appendChild(label);
    }
    const actions = el("div", "dialog-actions");
    const cancel = el("button", null, "Cancel");
    cancel.type = "button";
    const confirm = el("button", options.danger ? "danger" : "primary", options.confirm);
    confirm.type = "submit";
    actions.append(cancel, confirm);
    form.appendChild(actions);
    let result = null;
    cancel.onclick = () => dialog.close();
    form.onsubmit = event => {
      event.preventDefault();
      result = input ? input.value : true;
      dialog.close();
    };
    dialog.addEventListener("close", () => { dialog.remove(); resolve(result); });
    dialog.appendChild(form);
    document.body.appendChild(dialog);
    dialog.showModal();
    (input || (options.danger ? cancel : confirm)).focus();
    if (input) input.select();
  });
}
async function askConfirm(options) { return (await hubDialog(options)) === true; }
// What stopping a workspace ends and keeps, in one line. The agent at work
// and the terminals are named when there are any; shells are omitted by the
// Hub when it could not count them, which is not the same as none.
function stopConsequences(w) {
  const now = [
    w.awaiting ? "the agent waiting for your answer" : w.working ? "the agent at work" : "",
    w.shells?.length ? (w.shells.length === 1 ? "1 terminal" : w.shells.length + " terminals") + " and what runs there" : "",
  ].filter(Boolean).join(" and ");
  return ["Its agents and terminals will stop" + (now ? ", including " + now : "") + ". Your files stay as they are."];
}
// A workspace's terminals in words, naming what runs in each; nothing when it
// has none, or when the Hub could not count them.
function shellSummary(shells) {
  const count = (list, state) => list.length
    ? list.length + (list.length === 1 ? " terminal " : " terminals ") + state + " (" + list.map(shell => shell.label).join(", ") + ")"
    : "";
  const all = shells || [];
  return [count(all.filter(shell => shell.attached), "open"), count(all.filter(shell => !shell.attached), "running in the background")].filter(Boolean).join(" · ");
}
function credentialAssignmentSummary(assignments) {
  const authentication = assignments?.authentication || [];
  const signing = assignments?.signing || [];
  const parts = [];
  if (authentication.length) parts.push("🔑 Auth: " + authentication.join(", "));
  if (signing.length) parts.push("✎ Signing: " + signing.join(", "));
  return parts.join(" · ") || "⊘ No credentials assigned";
}
function hasCredentialAssignments(assignments) {
  return (assignments?.authentication?.length || 0) + (assignments?.signing?.length || 0) > 0;
}
// Where a workspace gets credentials: the assignment form in Settings, open
// and on that workspace.
function assignCredentialsUrl(workspace) { return "/settings?assign=" + encodeURIComponent(workspace.id) + "#workspace-assignments"; }
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
// What a workspace's agents are doing, as the switcher says it. A waiting
// answer comes first. The words lead to what they say: the workspace opens on
// the conversation that waits, or on the one that runs.
function agentState(w) {
  if (!w.awaiting && !w.working) return null;
  const [words, search, which, tone] = w.awaiting
    ? ["Needs your answer", ${JSON.stringify(AWAITING_CHAT_SEARCH)}, "waiting", "is-attention"]
    : ["Working", ${JSON.stringify(WORKING_CHAT_SEARCH)}, "running", "is-working"];
  const link = el("a", "row-state");
  link.href = sessionUrl(w.id) + search;
  link.setAttribute("aria-label", words + ": open the " + which + " conversation in " + workspaceLabel(w));
  link.appendChild(el("span", "chip " + tone, words));
  return link;
}
// A folder's path on one line. What does not fit is cut from its parents, so
// the folder's own name, which tells similar paths apart, stays in view; the
// text and the tooltip hold it all.
function pathLine(path) {
  const cut = path.lastIndexOf("/");
  const line = el("div", "row-path");
  line.title = path;
  if (cut > 0) line.appendChild(el("span", "row-path-parents", path.slice(0, cut)));
  line.appendChild(el("span", "row-path-name", cut > 0 ? path.slice(cut) : path));
  return line;
}
// A checkout's row (workspace set) puts its actions right after its name and
// state, before the rest: see .workspace-row.
function row({ title, href, titleClick, path, detail, detailLink, activity, owner, live, chip, chipWarn, button, buttons, workspace }) {
  const div = el("div", "row" + (workspace ? " workspace-row" : ""));
  // Who the row is about: what a repaint finds the same row by.
  if (owner) div.setAttribute(owner[0], owner[1]);
  if (live !== undefined) {
    const dot = el("span", "indicator-dot" + (live ? " is-live" : "") + (workspace?.working && !workspace.awaiting ? " is-working" : ""));
    div.appendChild(dot);
  }
  const main = el("div", "row-main");
  const titleRow = el("div", "row-title");
  if (href || titleClick) {
    const link = document.createElement("a");
    link.href = href || "#";
    link.textContent = title;
    if (titleClick) {
      link.onclick = event => { event.preventDefault(); titleClick(); };
    }
    titleRow.appendChild(link);
  } else {
    titleRow.appendChild(el("strong", null, title));
  }
  if (chip) titleRow.appendChild(el("span", "chip" + (chipWarn ? " is-warn" : ""), chip));
  (workspace ? div : main).appendChild(titleRow);
  const state = workspace && agentState(workspace);
  if (state) div.appendChild(state);
  if (path) {
    const place = workspace ? main.appendChild(el("div", "row-place")) : main;
    place.appendChild(pathLine(path));
  }
  if (activity) main.appendChild(el("div", "row-detail", activity));
  if (detail) {
    const line = el("div", "row-detail", detail);
    if (detailLink) {
      const link = el("a", null, detailLink.text);
      link.href = detailLink.href;
      link.setAttribute("aria-label", detailLink.label);
      line.append(" ", el("span", "detail-separator", "· "), link);
    }
    main.appendChild(line);
  }
  if (!workspace) div.appendChild(main);
  const specs = buttons ?? (button ? [button] : []);
  const actions = el("div", "row-actions");
  for (const spec of specs) {
    const action = el("button", spec.className || null, spec.label);
    if (spec.icon === "fork") action.innerHTML = worktreeForkIcon;
    if (spec.ariaLabel) action.setAttribute("aria-label", spec.ariaLabel);
    action.onclick = () => spec.onClick(action);
    actions.appendChild(action);
  }
  if (specs.length || workspace) div.appendChild(actions);
  if (workspace) div.appendChild(main);
  return div;
}
// Session starts (a real server spawn) take seconds; a silent button reads
// as dead. Disable and relabel the control until the action settles.
//
// uiBusy pauses the interval-driven refresh while any action is in flight:
// refresh() rebuilds the rows wholesale, which would replace an in-flight
// "Starting…" button with a freshly rendered idle one mid-action.
let uiBusy = 0;
async function withBusy(button, busyLabel, action) {
  uiBusy += 1;
  const original = button.textContent;
  // Disabling a control drops its focus; it gets it back, or the control
  // that took its place does.
  const anchor = document.activeElement === button ? focusAnchor(button) : null;
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    await action();
  } finally {
    uiBusy -= 1;
    button.disabled = false;
    button.textContent = original;
    restoreFocus(anchor);
  }
}
function renderInto(container, rows, emptyText) {
  container.replaceChildren();
  if (rows.length === 0) {
    container.appendChild(el("p", "empty", emptyText));
    return;
  }
  for (const r of rows) container.appendChild(r);
}
let credentialCatalog = [];
let dashboardWorkspaces = [];
let credentialsLoaded = false;
// The workspace the assignment form is on: the one a link here named, then
// the one last picked. The form is rebuilt after every change.
let assignTarget = null;
const openCredentialIds = new Set();
const credentialPath = "/api/hub/credentials";
const toolPath = "/api/hub/credential-tools";
const capabilityLabels = {
  "ssh-authentication": "SSH authentication",
  "ssh-signing": "SSH signing",
  "openpgp-signing": "OpenPGP signing",
  "https-git": "HTTPS Git",
  "github-cli": "GitHub CLI",
  "gitlab-cli": "GitLab CLI",
};
function readinessSummary(results) {
  return (results || []).map(result => result.layer + ": " + result.message).join(" · ");
}
function isCredentialLocked(credential) {
  return credential.type !== "token" && (credential.readiness || []).some(result =>
    result.status === "unavailable" && /unlock|locked/i.test(result.message));
}
function assignedCredentials(workspaceId) {
  return credentialCatalog.filter(credential => (credential.assignments || []).some(assignment => assignment.workspaceId === workspaceId));
}
function lockedWorkspaceCredentials(workspaceId) {
  return assignedCredentials(workspaceId).filter(isCredentialLocked);
}
function aggregateReadiness(credential) {
  return (credential.readiness || []).some(result => result.status === "unavailable") ? "Unavailable" : "Ready";
}
function credentialLockState(credential) {
  if (credential.type === "token") return "Not applicable";
  if (isCredentialLocked(credential)) return "Locked";
  return aggregateReadiness(credential) === "Unavailable" ? "Unavailable" : "Unlocked";
}
function workspaceName(workspaceId) {
  const workspace = dashboardWorkspaces.find(item => item.id === workspaceId);
  return workspace ? (workspace.displayName || workspace.id) : workspaceId;
}
function assignmentSummary(assignments) {
  const names = [...new Set(assignments.map(item => workspaceName(item.workspaceId)))];
  if (!names.length) return "No assigned workspaces";
  return names.join(", ") + " · " + names.length + (names.length === 1 ? " workspace" : " workspaces");
}
function setLocalError(target, message) {
  target.textContent = message || "";
  target.hidden = !message;
  if (message || !target.id) return;
  for (const field of document.querySelectorAll('[aria-invalid="true"][aria-describedby~="' + target.id + '"]')) {
    field.removeAttribute("aria-invalid");
    const rest = field.getAttribute("aria-describedby").split(" ").filter(id => id !== target.id).join(" ");
    if (rest) field.setAttribute("aria-describedby", rest); else field.removeAttribute("aria-describedby");
  }
}
// A field whose value was refused: the reason beside it, and the focus in it.
// Typing takes the message away.
function refuseField(field, target, message, takeFocus = true) {
  setLocalError(target, "");
  setLocalError(target, message);
  field.setAttribute("aria-invalid", "true");
  field.setAttribute("aria-describedby", [target.id, field.getAttribute("aria-describedby")].filter(Boolean).join(" "));
  if (takeFocus) {
    field.focus();
    // Focus shows the field; the reason under it may still be out of sight.
    bringIntoView(target);
  }
  field.addEventListener("input", () => setLocalError(target, ""), { once: true });
}
// What an action opened or changed, when it may lie outside the window.
function bringIntoView(node) {
  node.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}
function actionErrorFor(control) {
  const rowMain = control.closest(".row")?.querySelector(".row-main");
  const scope = rowMain || control.closest("form") || control.parentElement;
  let target = scope.querySelector("[data-action-error]");
  if (!target) {
    target = el("p", "local-error");
    target.dataset.actionError = "";
    target.setAttribute("role", "alert");
    target.hidden = true;
    scope.appendChild(target);
  }
  return target;
}
function credentialHost(credential) {
  return credential.type === "token" ? credential.metadata.host : "github.com";
}
function credentialSupportsRole(credential, role) {
  return role === "signing"
    ? credential.capabilities.some(value => value === "ssh-signing" || value === "openpgp-signing")
    : credential.capabilities.some(value =>
      value === "ssh-authentication" || value === "https-git" || value === "github-cli" || value === "gitlab-cli");
}
function providerCliCredential(credential) {
  return credential.type === "token" && credential.capabilities.some(value => value === "github-cli" || value === "gitlab-cli");
}
function makeReadiness(results) {
  const container = el("div", "readiness");
  for (const result of results || []) {
    const chip = el("span", "chip" + (result.status === "ready" ? " is-ready" : result.status === "unavailable" ? " is-warn" : ""), result.layer + ": " + result.status);
    chip.title = result.message;
    container.appendChild(chip);
  }
  return container;
}
async function copyPublicKey(credential, status) {
  const response = await fetch(credentialPath + "/" + encodeURIComponent(credential.id) + "/public-key");
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "public key could not be loaded");
  if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("Clipboard access is unavailable; use a browser that permits clipboard writes.");
  await navigator.clipboard.writeText(payload.publicKey);
  status.textContent = "Copied";
  setTimeout(() => { status.textContent = ""; }, 2000);
}
function credentialCard(credential) {
  const card = el("details", "credential-card");
  card.dataset.credentialId = credential.id;
  card.open = openCredentialIds.has(credential.id);
  card.addEventListener("toggle", () => {
    if (card.open) openCredentialIds.add(credential.id);
    else openCredentialIds.delete(credential.id);
  });
  const summary = document.createElement("summary");
  const head = el("div", "credential-head");
  head.appendChild(el("span", "indicator-dot" + (credential.enabled ? " is-live" : "")));
  head.appendChild(el("strong", null, credential.name));
  const state = el("span", "credential-state");
  state.appendChild(el("span", "chip", credential.type));
  state.appendChild(el("span", "chip" + (credential.enabled ? "" : " is-warn"), credential.enabled ? "Enabled" : "Disabled"));
  const lockState = credentialLockState(credential);
  state.appendChild(el("span", "chip" + (lockState === "Locked" || lockState === "Unavailable" ? " is-warn" : ""), lockState));
  const readiness = aggregateReadiness(credential);
  state.appendChild(el("span", "chip" + (readiness === "Ready" ? " is-ready" : " is-warn"), readiness));
  head.appendChild(state);
  summary.appendChild(head);
  summary.appendChild(el("p", "credential-summary", assignmentSummary(credential.assignments || [])));
  const restartNotice = credentialRestartNotice((credential.assignments || []).map(item => item.workspaceId));
  if (restartNotice) summary.appendChild(restartNotice);
  card.appendChild(summary);
  const body = el("div", "credential-body");
  const identifier = credential.type === "token" ? credential.metadata.host : credential.metadata.fingerprint;
  const overview = el("section", "credential-section");
  overview.appendChild(el("h3", null, "Credential details"));
  overview.appendChild(el("p", "credential-summary", credential.capabilities.map(value => capabilityLabels[value] || value).join(" · ") + " · " + identifier));
  overview.appendChild(makeReadiness(credential.readiness));
  const readinessText = el("p", "credential-summary", readinessSummary(credential.readiness));
  readinessText.setAttribute("aria-live", "polite");
  overview.appendChild(readinessText);
  body.appendChild(overview);
  const actionSection = el("section", "credential-section");
  actionSection.appendChild(el("h3", null, "Actions"));
  const actions = el("div", "credential-actions");
  const actionError = el("p", "local-error");
  actionError.setAttribute("role", "alert");
  actionError.hidden = true;
  if (credential.type !== "token") {
    const copyStatus = el("span", "copy-status");
    const copyButton = el("button", null, "Copy public key");
    copyButton.onclick = async () => {
      setLocalError(actionError, "");
      try { await copyPublicKey(credential, copyStatus); } catch (error) { setLocalError(actionError, error.message); }
    };
    actions.append(copyButton, copyStatus);
    if (isCredentialLocked(credential)) {
      const unlock = el("form", "inline-form credential-unlock");
      const label = el("label", null, "Unlock passphrase");
      const passphrase = document.createElement("input");
      passphrase.type = "password";
      passphrase.autocomplete = "off";
      label.appendChild(passphrase);
      const button = el("button", null, "Unlock");
      unlock.append(label, button);
      unlock.onsubmit = async event => {
        event.preventDefault();
        const value = passphrase.value;
        passphrase.value = "";
        await credentialAction(credential.id, "unlock", { passphrase: value }, button, "Unlocking…", actionError);
      };
      actions.appendChild(unlock);
    } else if (credential.type === "ssh") {
      const lock = el("button", null, "Lock");
      lock.onclick = () => credentialAction(credential.id, "lock", {}, lock, "Locking…", actionError);
      actions.appendChild(lock);
    }
  }
  const testButton = el("button", null, "Test");
  testButton.onclick = async () => {
    setLocalError(actionError, "");
    await withBusy(testButton, "Testing…", async () => {
      try {
        const result = await api(credentialPath + "/" + encodeURIComponent(credential.id) + "/test");
        readinessText.textContent = readinessSummary(result.results);
        await loadCredentials();
      } catch (error) { setLocalError(actionError, error.message); }
    });
  };
  actions.appendChild(testButton);
  const enabledButton = el("button", null, credential.enabled ? "Disable" : "Enable");
  enabledButton.onclick = async () => {
    if (credential.enabled && providerCliCredential(credential)
      && !(await askConfirm({ title: "Disable this token?", body: ["Disabling this provider CLI token may stop running workspaces that still use it, with their agents and terminals."], confirm: "Disable", danger: true }))) return;
    return credentialAction(credential.id, credential.enabled ? "disable" : "enable", {}, enabledButton, credential.enabled ? "Disabling…" : "Enabling…", actionError);
  };
  actions.appendChild(enabledButton);
  const deleteButton = el("button", "danger", "Delete");
  deleteButton.onclick = async () => {
    const assigned = (credential.assignments || []).length > 0;
    const detail = assigned ? " This will also remove all workspace assignments." : "";
    const stopDetail = providerCliCredential(credential) ? " This may stop running workspaces that still use the token, with their agents and terminals." : "";
    if (!(await askConfirm({ title: 'Delete credential "' + credential.name + '"?', body: [(detail + stopDetail + " Existing external connections may remain authenticated until they end.").trim()], confirm: "Delete", danger: true }))) return;
    await credentialAction(credential.id, "delete", { confirm: true, unassign: assigned }, deleteButton, "Deleting…", actionError);
  };
  actions.appendChild(deleteButton);
  actionSection.append(actions, actionError);
  body.appendChild(actionSection);
  card.appendChild(body);
  return card;
}
function workspaceAssignmentEntries(workspaceId) {
  const entries = [];
  for (const credential of credentialCatalog) {
    for (const assignment of credential.assignments || []) {
      if (assignment.workspaceId === workspaceId) entries.push({ credential, assignment });
    }
  }
  return entries;
}
function workspaceAssignmentForm(actionError) {
  const form = el("form", "inline-form assignment-add workspace-assignment-form");
  form.appendChild(el("h4", null, "Assign workspace credentials"));
  const workspaceLabel = el("label", null, "Workspace");
  const workspace = document.createElement("select");
  // A linked worktree inherits its parent's credentials live and holds no
  // assignments of its own, so it is not offered here.
  for (const item of dashboardWorkspaces.filter(item => !item.parentId)) workspace.appendChild(new Option((item.displayName || item.id) + " · " + item.path, item.id));
  if (dashboardWorkspaces.some(item => item.id === assignTarget && !item.parentId)) workspace.value = assignTarget;
  workspace.onchange = () => { assignTarget = workspace.value; };
  workspaceLabel.appendChild(workspace);
  const authenticationLabel = el("label", null, "🔑 Authentication");
  const authentication = document.createElement("select");
  authentication.appendChild(new Option("Do not change", ""));
  for (const credential of credentialCatalog.filter(item => item.enabled && credentialSupportsRole(item, "authentication"))) {
    authentication.appendChild(new Option(credential.name, credential.id));
  }
  authenticationLabel.appendChild(authentication);
  const signingLabel = el("label", null, "✎ Signing");
  const signing = document.createElement("select");
  signing.appendChild(new Option("Do not change", ""));
  for (const credential of credentialCatalog.filter(item => item.enabled && credentialSupportsRole(item, "signing"))) {
    signing.appendChild(new Option(credential.name, credential.id));
  }
  signingLabel.appendChild(signing);
  const hostLabel = el("label", null, "Authentication host");
  const host = document.createElement("input");
  host.type = "text";
  host.value = "github.com";
  hostLabel.appendChild(host);
  const help = el("p", "assignment-help", credentialCatalog.length
    ? "Selected credentials replace the current defaults. The host scopes an authentication assignment; token credentials use their configured host."
    : "There are no credentials to assign yet. Generate or import one below first.");
  const button = el("button", null, "Assign selected");
  button.disabled = !credentialCatalog.length;
  form.append(workspaceLabel, authenticationLabel, hostLabel, signingLabel, help, button);
  const updateHost = () => {
    const selected = credentialCatalog.find(item => item.id === authentication.value);
    host.disabled = !selected;
    host.readOnly = selected?.type === "token";
    if (selected?.type === "token") host.value = selected.metadata.host;
    else if (selected && !host.value.trim()) host.value = "github.com";
  };
  authentication.onchange = updateHost;
  updateHost();
  form.onsubmit = async event => {
    event.preventDefault();
    setLocalError(actionError, "");
    if (!authentication.value && !signing.value) {
      setLocalError(actionError, "Choose an authentication credential, a signing credential, or both.");
      return;
    }
    if (authentication.value && !host.value.trim()) {
      setLocalError(actionError, "Enter a provider host for authentication.");
      return;
    }
    await withBusy(button, "Assigning…", async () => {
      try {
        await api("/api/hub/workspaces/" + encodeURIComponent(workspace.value) + "/credential-assignments", {
          ...(authentication.value ? { authentication: { credentialId: authentication.value, host: host.value.trim() } } : {}),
          ...(signing.value ? { signing: { credentialId: signing.value } } : {}),
        });
        await Promise.all([loadSettingsState(), loadCredentials()]);
      } catch (error) {
        try { await Promise.all([loadSettingsState(), loadCredentials()]); } catch {}
        setLocalError(actionError, error.message);
      }
    });
  };
  return form;
}
async function removeWorkspaceAssignment(entry, workspace, button, actionError) {
  if (!workspace.running) {
    await credentialAction(entry.credential.id, "unassign", {
      workspaceId: workspace.id, role: entry.assignment.role,
      ...(entry.assignment.role === "authentication" ? { host: entry.assignment.host } : {}),
    }, button, "…", actionError);
    return;
  }
  const role = entry.assignment.role === "authentication" ? "authentication" : "signing";
  if (!(await askConfirm({ title: 'Stop "' + (workspace.name || workspace.id) + '" and remove its ' + role + ' credential?', body: ["The workspace is running. Its agents and terminals will stop. Your files stay as they are."], confirm: "Stop and remove", danger: true }))) return;
  setLocalError(actionError, "");
  await withBusy(button, "…", async () => {
    try {
      await api(credentialPath + "/" + encodeURIComponent(entry.credential.id) + "/unassign", {
        workspaceId: workspace.id, role: entry.assignment.role, stop: true,
        ...(entry.assignment.role === "authentication" ? { host: entry.assignment.host } : {}),
      });
      await Promise.all([loadSettingsState(), loadCredentials()]);
    } catch (error) { setLocalError(actionError, error.message); }
  });
}
function renderWorkspaceAssignments() {
  const container = document.getElementById("workspace-credential-assignments");
  if (!container) return;
  container.replaceChildren();
  const actionError = el("p", "local-error");
  actionError.setAttribute("role", "alert");
  actionError.hidden = true;
  if (!dashboardWorkspaces.length) {
    container.appendChild(el("p", "empty", "No workspaces available."));
    return;
  }
  const assignedWorkspaces = dashboardWorkspaces.filter(workspace => workspaceAssignmentEntries(workspace.id).length > 0 || credentialRestartNotice([workspace.id]));
  let list;
  if (assignedWorkspaces.length) list = el("div", "workspace-assignment-list");
  else list = el("p", "empty", "No workspace credentials assigned.");
  for (const workspace of assignedWorkspaces) {
    const assignmentRow = el("div", "assignment-row");
    const assignmentMain = el("div", "row-main");
    assignmentMain.appendChild(el("strong", null, workspaceLabel(workspace)));
    assignmentMain.appendChild(el("span", "row-detail", workspace.path));
    const pills = el("div", "assignment-pills");
    for (const entry of workspaceAssignmentEntries(workspace.id)) {
      const authentication = entry.assignment.role === "authentication";
      const text = (authentication ? "🔑 Auth · " : "✎ Signing · ") + entry.credential.name + (entry.assignment.host ? " · " + entry.assignment.host : "");
      const pill = el("span", "assignment-pill", text);
      const remove = el("button", null, "×");
      remove.type = "button";
      remove.title = "Remove " + (authentication ? "authentication" : "signing") + " assignment";
      remove.setAttribute("aria-label", remove.title + " for " + workspaceLabel(workspace));
      remove.onclick = () => removeWorkspaceAssignment(entry, workspace, remove, actionError);
      pill.appendChild(remove);
      pills.appendChild(pill);
    }
    assignmentMain.appendChild(pills);
    const restartNotice = credentialRestartNotice([workspace.id]);
    if (restartNotice) assignmentMain.appendChild(restartNotice);
    assignmentRow.appendChild(assignmentMain);
    list.appendChild(assignmentRow);
  }
  container.append(list, workspaceAssignmentForm(actionError), actionError);
}
async function credentialAction(id, action, body, button, busyLabel, errorTarget) {
  setLocalError(errorTarget, "");
  await withBusy(button, busyLabel, async () => {
    try {
      await api(credentialPath + "/" + encodeURIComponent(id) + "/" + action, body);
      await Promise.all([loadSettingsState(), loadCredentials()]);
    } catch (error) { setLocalError(errorTarget, error.message); }
  });
}
// Every read of the Hub's state on these pages goes through here, so the
// pinned Back control (hub-return.ts) follows each one: a workspace stopped
// or removed by any of the page's actions updates it at once. Null when the
// Hub refused; a network failure rejects. \`requestedAt\` is taken just
// before the request: the control orders reads by it.
async function readHubState() {
  const requestedAt = performance.now();
  const response = await fetch("/api/hub/state");
  if (!response.ok) return null;
  const state = await response.json();
  window.dispatchEvent(new CustomEvent(${JSON.stringify(HUB_STATE_EVENT)}, { detail: { requestedAt, state } }));
  return state;
}
async function loadSettingsState() {
  try {
    const state = await readHubState();
    if (!state) throw new Error("Hub state could not be loaded.");
    dashboardWorkspaces = state.workspaces || [];
    if (credentialsLoaded) renderCredentialCatalog();
  } catch (error) { showError(error.message); }
}
async function loadCredentials() {
  try {
    const response = await fetch(credentialPath);
    if (!response.ok) throw new Error("Credentials could not be loaded.");
    const payload = await response.json();
    credentialCatalog = payload.credentials || [];
    credentialsLoaded = true;
    renderCredentialCatalog();
  } catch (error) { showError(error.message); }
}
async function loadDashboardCredentials() {
  const response = await fetch(credentialPath);
  if (!response.ok) throw new Error("Credentials could not be loaded.");
  const payload = await response.json();
  credentialCatalog = payload.credentials || [];
  credentialsLoaded = true;
}
function renderCredentialCatalog() {
    document.getElementById("credentials-meta").textContent = credentialCatalog.length + (credentialCatalog.length === 1 ? " credential" : " credentials");
    const container = document.getElementById("credentials");
    for (const card of container.querySelectorAll("details[data-credential-id]")) {
      if (card.open) openCredentialIds.add(card.dataset.credentialId);
      else openCredentialIds.delete(card.dataset.credentialId);
    }
    container.replaceChildren();
    if (!credentialCatalog.length) container.appendChild(el("p", "empty", "No credentials are stored. Generate or import one below; you can then assign it to workspaces."));
    else for (const credential of credentialCatalog) container.appendChild(credentialCard(credential));
    renderWorkspaceAssignments();
    // Nothing to assign or to share yet. A workspace still to be restarted
    // after its last credential went keeps its notice.
    document.getElementById("workspace-assignments").hidden = !credentialCatalog.length && !dashboardWorkspaces.some(workspace => credentialRestartNotice([workspace.id]));
    showSharedUidAdvisory();
}
async function loadTools() {
  try {
    const response = await fetch(toolPath);
    if (!response.ok) throw new Error("Credential tools could not be loaded.");
    const payload = await response.json();
    const container = document.getElementById("credential-tools");
    container.replaceChildren();
    for (const tool of payload.tools || []) {
      const item = el("div", "row tool-row");
      const controls = el("div", "tool-controls");
      controls.appendChild(el("strong", null, tool.tool));
      controls.appendChild(el("div", "tool-results", (tool.path || "Not found") + (tool.version ? " · " + tool.version : "") + " · " + readinessSummary(tool.results)));
      if (tool.guidance) controls.appendChild(el("div", "tool-results", tool.guidance));
      const form = el("form", "inline-form");
      const label = el("label", null, "Absolute path override");
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = "e.g. " + (tool.path || "/usr/bin/" + tool.tool);
      label.appendChild(input);
      const save = el("button", null, "Save override");
      const test = el("button", null, "Test");
      const clear = el("button", null, "Use detected path");
      const toolError = el("p", "local-error");
      toolError.id = "tool-error-" + tool.tool;
      toolError.setAttribute("role", "alert");
      toolError.hidden = true;
      form.append(label, save, clear, test);
      form.onsubmit = event => event.preventDefault();
      save.onclick = async () => {
        setLocalError(toolError, "");
        if (!input.value.trim()) { refuseField(input, toolError, "Enter an absolute executable path."); return; }
        await withBusy(save, "Saving…", async () => {
          try { await api(toolPath + "/" + encodeURIComponent(tool.tool), { path: input.value.trim() }); input.value = ""; await loadTools(); }
          catch (error) { setLocalError(toolError, error.message); }
        });
      };
      clear.onclick = async () => {
        setLocalError(toolError, "");
        await withBusy(clear, "Clearing…", async () => {
          try { await api(toolPath + "/" + encodeURIComponent(tool.tool), { path: null }); await loadTools(); }
          catch (error) { setLocalError(toolError, error.message); }
        });
      };
      test.onclick = async () => {
        setLocalError(toolError, "");
        await withBusy(test, "Testing…", async () => {
          try { await api(toolPath + "/" + encodeURIComponent(tool.tool) + "/test"); await loadTools(); }
          catch (error) { setLocalError(toolError, error.message); }
        });
      };
      controls.append(form, toolError);
      item.appendChild(controls);
      container.appendChild(item);
    }
  } catch (error) { showError(error.message); }
}
function sessionUrl(id) { return "/s/" + encodeURIComponent(id) + "/"; }
// Navigate into a session behind a full-page opening indicator — the SPA
// takes a moment to boot even after the start API has answered.
function openSession(id) {
  const overlay = el("div", "nav-overlay");
  overlay.appendChild(el("div", "nav-overlay-spinner"));
  overlay.appendChild(el("div", "nav-overlay-label", "Opening " + workspaceLabel(workspaceById(id)) + "…"));
  document.body.appendChild(overlay);
  location.href = sessionUrl(id);
}
function unlockCredentialsDialog(title, summary, confirmLabel, credentials, refresh) {
  return new Promise(resolve => {
    const dialog = el("dialog", "credential-dialog");
    const form = el("form", "form-stack");
    form.method = "dialog";
    const heading = el("h2", null, title);
    heading.id = "unlock-credentials-title";
    dialog.setAttribute("aria-labelledby", heading.id);
    form.appendChild(heading);
    form.appendChild(el("p", "credential-summary", summary));
    const fields = credentials.map(credential => {
      const label = el("label", null, credential.name + " passphrase");
      const input = document.createElement("input");
      input.type = "password";
      input.autocomplete = "off";
      input.required = credential.type !== "ssh";
      label.appendChild(input);
      form.appendChild(label);
      return { credential, input };
    });
    const errorTarget = el("p", "local-error");
    errorTarget.setAttribute("role", "alert");
    errorTarget.hidden = true;
    const actions = el("div", "dialog-actions");
    const cancel = el("button", null, "Cancel");
    cancel.type = "button";
    const unlock = el("button", "primary", confirmLabel);
    actions.append(cancel, unlock);
    form.append(errorTarget, actions);
    dialog.append(form);
    document.body.appendChild(dialog);
    const finish = value => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    cancel.onclick = () => finish(false);
    dialog.oncancel = event => { event.preventDefault(); finish(false); };
    form.onsubmit = async event => {
      event.preventDefault();
      setLocalError(errorTarget, "");
      await withBusy(unlock, "Unlocking…", async () => {
        try {
          for (const field of fields) {
            const passphrase = field.input.value;
            field.input.value = "";
            await api(credentialPath + "/" + encodeURIComponent(field.credential.id) + "/unlock", { passphrase });
          }
          await refresh();
          finish(true);
        } catch (error) { setLocalError(errorTarget, error.message); }
      });
    };
    dialog.showModal();
    fields[0].input.focus();
  });
}
function unlockForWorkspace(workspace, credentials) {
  return unlockCredentialsDialog(
    "Unlock credentials for " + (workspace.displayName || workspace.id),
    "Unlock the assigned credentials, then the workspace will start and open.",
    "Unlock and start",
    credentials,
    loadDashboardCredentials,
  );
}
async function prepareWorkspaceResume(workspace, errorTarget) {
  try {
    await loadDashboardCredentials();
  } catch (error) {
    setLocalError(errorTarget, error.message);
    return false;
  }
  const locked = lockedWorkspaceCredentials(workspacePolicyOwner(workspace).id);
  return !locked.length || await unlockForWorkspace(workspace, locked);
}
function workspaceLabel(w) { return (w.parentId && w.branch) || w.displayName || w.id; }
// The workspace whose credentialAssignments are a row's EFFECTIVE policy: a
// linked worktree's parent (the server resolves policy the same way), else
// the workspace itself. The server never lists a child without its parent; if
// the list is ever inconsistent the row falls back to itself rather than to a
// fabricated owner.
function workspacePolicyOwner(workspace) {
  return dashboardWorkspaces.find(entry => entry.id === (workspace.parentId || workspace.id)) || workspace;
}
// A running session keeps the credentials projected when it started; the
// server flags credentialRestartRequired on the RUNNING row once its policy
// owner's credential configuration changed. For a linked worktree that row is
// the child while the assignment names its parent. Null when nothing governed
// by these policy owners needs a restart.
function credentialRestartNotice(policyOwnerIds) {
  const sessions = dashboardWorkspaces.filter(entry => entry.credentialRestartRequired && policyOwnerIds.includes(workspacePolicyOwner(entry).id));
  if (!sessions.length) return null;
  return el("p", "credential-summary restart-required", "Restart required: restart " + sessions.map(workspaceLabel).join(", ") + " to apply the credential change.");
}
// Row summary of a workspace's effective credential policy. A linked
// worktree's own credentialAssignments field is empty by design (the state API
// never claims a child holds assignments), so its row summarises the parent's
// assignments and discloses the inheritance rather than reporting "no
// credentials" on a working checkout.
function workspaceCredentialSummary(w) {
  const owner = workspacePolicyOwner(w);
  const summary = credentialAssignmentSummary(owner.credentialAssignments)
    + (owner === w ? "" : " · inherited from " + workspaceLabel(owner));
  return w.credentialRestartRequired ? summary + " · Restart required" : summary;
}
// Which workspaces have no credentials is worth a line only on a Hub that
// assigns them: elsewhere it would say the same on every row.
function showsCredentials(w) {
  return Boolean(w.credentialRestartRequired) || dashboardWorkspaces.some(entry => hasCredentialAssignments(entry.credentialAssignments));
}
// Offered on a row that states it has none. A linked worktree has its
// parent's, which that row offers.
function assignCredentialsLink(w) {
  if (w.parentId || hasCredentialAssignments(w.credentialAssignments)) return undefined;
  return { text: "Assign credentials", label: "Assign credentials to " + workspaceLabel(w), href: assignCredentialsUrl(w) };
}
function workspaceById(id) {
  return dashboardWorkspaces.find(entry => entry.id === id)
    || { id, displayName: id, credentialAssignments: { authentication: [], signing: [] } };
}
// The same from More, whether or not the row has the line.
function assignCredentialsAction(w) {
  const link = w.availability ? undefined : assignCredentialsLink(w);
  return link ? [{ label: link.text, ariaLabel: link.label, onClick: () => { location.href = link.href; } }] : [];
}
// The whole path, where the row may show only its end. A page the browser does
// not give a clipboard (plain HTTP) has the tooltip alone.
function copyPathAction(w) {
  if (!w.path || !navigator.clipboard?.writeText) return [];
  return [{
    label: "Copy path",
    ariaLabel: "Copy path of " + workspaceLabel(w),
    onClick: async button => {
      const errorTarget = actionErrorFor(button.standIn || button);
      setLocalError(errorTarget, "");
      try { await navigator.clipboard.writeText(w.path); showWorktreeConfirmation("Copied " + w.path); }
      catch { setLocalError(errorTarget, "The path could not be copied: " + w.path); }
    },
  }];
}
// Starts a registered stopped workspace through the credential-aware flow:
// unlock locked ones through the masked dialog, start, and navigate. Missing
// assignments ask nothing here, in the switcher or on the stopped-workspace
// page: the row states them and links to where they are assigned. Shared by the dashboard's Start action and the
// directory browser's Start rows. On success the button STAYS busy — the
// overlay owns the screen until the session page replaces us.
async function startRegisteredWorkspace(w, button, errorTarget) {
  const target = errorTarget || actionErrorFor(button);
  setLocalError(target, "");
  if (!(await prepareWorkspaceResume(w, target))) return;
  uiBusy += 1;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Starting…";
  try {
    await api("/api/hub/sessions/" + encodeURIComponent(w.id) + "/start");
    // uiBusy stays held: the page is navigating away and any repaint now
    // would flash idle controls under the overlay.
    openSession(w.id);
  } catch (error) {
    setLocalError(target, error.message);
    uiBusy -= 1;
    button.disabled = false;
    button.textContent = original;
    if (document.activeElement === document.body) button.focus();
  }
}
// Rename workspace changes only the mutable display name — safe while the
// session is running or stopped; the id, URL, and folder are untouched.
async function renameWorkspace(w, button, refreshView) {
  const next = await hubDialog({
    title: 'Rename workspace "' + workspaceLabel(w) + '"',
    input: { label: "Workspace name", value: workspaceLabel(w), maxLength: 64 },
    confirm: "Rename",
  });
  if (next === null) return;
  const errorTarget = actionErrorFor(button);
  setLocalError(errorTarget, "");
  await withBusy(button, "Renaming…", async () => {
    try {
      await api("/api/hub/workspaces/" + encodeURIComponent(w.id) + "/display-name", { displayName: next });
      await refreshView();
    } catch (error) { setLocalError(errorTarget, error.message); }
  });
}
function authCapableCredentials() {
  return credentialCatalog.filter(credential => credential.enabled && (credential.type === "ssh"
    ? credential.capabilities.includes("ssh-authentication")
    : credential.capabilities.some(capability => capability === "https-git" || capability === "github-cli" || capability === "gitlab-cli")));
}
function signingCapableCredentials() {
  return credentialCatalog.filter(credential => credential.enabled
    && credential.capabilities.some(capability => capability === "ssh-signing" || capability === "openpgp-signing"));
}
function fillCredentialSelect(select, credentials, emptyLabel) {
  const selected = select.value;
  select.replaceChildren(new Option(emptyLabel, ""));
  for (const credential of credentials) {
    select.appendChild(new Option(credential.name + " · " + credentialHost(credential), credential.id));
  }
  if ([...select.options].some(option => option.value === selected)) select.value = selected;
}
// Keeps an authentication-host input coherent with the selected credential:
// tokens pin their provider host; SSH keys need the user's chosen host.
function syncAuthHost(select, hostInput) {
  const credential = credentialCatalog.find(item => item.id === select.value);
  if (!credential) {
    hostInput.disabled = true;
    hostInput.value = "";
    return;
  }
  if (credential.type === "token") {
    hostInput.value = credential.metadata.host;
    hostInput.disabled = true;
    return;
  }
  hostInput.disabled = false;
  if (!hostInput.value.trim()) hostInput.value = "github.com";
}
function authSelectionFrom(select, hostInput, errorTarget) {
  if (!select.value) return [];
  const host = hostInput.value.trim();
  if (!host) {
    setLocalError(errorTarget, "Enter the provider host the authentication default applies to.");
    return null;
  }
  return [{ credentialId: select.value, host }];
}

// The Add workspace browser: one directory level at a time, drill in by
// name, configure the current candidate with its button. The server starts
// pathless listings at the effective default workspace parent; the resolved
// path comes back with every listing.
let browsePath = null;
let browseParent = null;
// Assigned by initClonePage — loadBrowser rows open the dialog through it.
let openAddWorkspaceDialog = () => {};
function childFolderPath(parent, name) {
  const separator = parent.includes("\\\\") && !parent.includes("/") ? "\\\\" : "/";
  return parent + (parent.endsWith("/") || parent.endsWith("\\\\") ? "" : separator) + name;
}
async function refreshWorkspaceState() {
  const state = await readHubState();
  if (!state) return;
  dashboardWorkspaces = state.workspaces || [];
  updateDefaultsFallbackNotice(state.workspaceDefaults);
}
// A configured default parent that later became missing or unreadable
// silently falls back to the Hub user's home for pathless browsing; the
// page must say so, or the user creates and clones into home believing
// the configured location is still in effect.
function updateDefaultsFallbackNotice(defaults) {
  const notice = document.getElementById("defaults-fallback-notice");
  if (!notice) return;
  if (defaults && defaults.configured && !defaults.configuredAvailable) {
    notice.textContent = "Configured default workspace parent " + defaults.configured
      + " is currently unavailable — showing " + defaults.effective + " instead. Fix the folder or update it in Settings.";
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }
}
async function requestFolderMutation(endpoint, request) {
  try {
    return await api(endpoint, request);
  } catch (error) {
    if (!error.payload?.needsStop) throw error;
    const workspaceIds = error.payload.workspaceIds || [];
    const names = workspaceIds.length ? workspaceIds.map(id => '"' + id + '"').join(", ") : "the affected workspaces";
    if (!(await askConfirm({ title: "Stop " + names + " and continue?", body: ["Their agents and terminals will stop."], confirm: "Stop and continue", danger: true }))) {
      return null;
    }
    return api(endpoint, { ...request, stop: true });
  }
}
async function refreshAfterFolderMutation() {
  await Promise.all([
    loadBrowser({ fallbackToParent: true }),
    refreshWorkspaceState().catch(() => {}),
  ]);
}
let pendingRename = null;
function openRenameFolder(folder, name, button) {
  pendingRename = { folder, name, button };
  const dialog = document.getElementById("rename-folder-dialog");
  const input = document.getElementById("rename-folder-name");
  input.value = name;
  setLocalError(document.getElementById("rename-folder-error"), "");
  dialog.showModal();
  input.focus();
  input.select();
}
async function removeFolder(folder, name, button) {
  if (!(await askConfirm({ title: 'Remove empty folder "' + name + '"?', body: ["Only empty folders can be removed. This cannot be undone."], confirm: "Remove folder", danger: true }))) return;
  const errorTarget = actionErrorFor(button);
  setLocalError(errorTarget, "");
  await withBusy(button, "Removing…", async () => {
    try {
      const result = await requestFolderMutation("/api/hub/folders/remove", { path: folder });
      if (result) await refreshAfterFolderMutation();
    } catch (error) {
      setLocalError(errorTarget, 'Could not remove "' + name + '": ' + error.message);
    }
  });
}
// Goes to another folder. The page stays where it was if that cannot be read.
async function openFolder(target) {
  if (!(await loadBrowser({ target }))) return false;
  const browser = document.getElementById("browser");
  const count = browser.querySelectorAll("[data-folder]").length;
  document.getElementById("browser-status").hidden = true;
  announce("Showing " + browsePath + ", " + (count === 1 ? "1 folder" : count + " folders"));
  if (document.activeElement === document.body) (browser.querySelector("a") || document.getElementById("browse-path")).focus();
  return true;
}
// What a folder offers as a workspace: Add when it is not one, else Open or
// Start.
function folderAction(dir, folder) {
  const name = dir.displayName || dir.name;
  if (!dir.registeredId) return { label: "Add workspace", ariaLabel: "Add workspace for " + dir.name, onClick: () => openAddWorkspaceDialog(folder, dir.name, dir.git) };
  if (dir.running) return { label: "Open", ariaLabel: "Open " + name, onClick: () => openSession(dir.registeredId) };
  return { label: "Start and open", ariaLabel: "Start and open " + name, onClick: button => startRegisteredWorkspace(workspaceById(dir.registeredId), button) };
}
// The folder being shown can itself be added, not only the ones in it. Its
// parent's listing is what says whether it is a workspace or a repository; a
// folder that listing leaves out can be added all the same, and is asked
// about Git then. The filesystem root has no name and is not offered.
async function currentFolder(listing) {
  if (!listing.parent) return null;
  const name = listing.path.split(/[\\\\/]/).filter(Boolean).pop();
  const response = await fetch("/api/hub/browse?path=" + encodeURIComponent(listing.parent)).catch(() => null);
  const around = response?.ok ? await response.json().catch(() => null) : null;
  return around?.dirs.find(dir => dir.name === name) || { name, git: true, registeredId: null, unlisted: true };
}
function currentFolderRow(listing, current) {
  const action = folderAction(current, listing.path);
  // The section's one filled button: the folder itself, not each one in it.
  action.className = "primary";
  return row({
    title: current.name,
    owner: ["data-current-folder", listing.path],
    detail: current.registeredId ? "This folder is a workspace" : "The folder you are in",
    chip: current.unlisted ? undefined : current.registeredId ? (current.running ? "running" : "stopped") : (current.git ? "git" : "no git"),
    chipWarn: !current.registeredId && !current.git,
    button: action,
  });
}
async function loadBrowser({ fallbackToParent = false, target = browsePath } = {}) {
  let listing;
  try {
    const query = target === null ? "" : "?path=" + encodeURIComponent(target);
    const response = await fetch("/api/hub/browse" + query);
    if (!response.ok) {
      if (fallbackToParent && response.status === 404 && browseParent) {
        const pathField = document.getElementById("browse-path");
        // The vanished folder's path is not one being typed.
        if (pathField.value === browsePath) pathField.value = "";
        browsePath = browseParent;
        if (await loadBrowser()) {
          setLocalError(document.getElementById("browser-error"), "The folder being viewed is no longer available. Showing its parent; another client may have renamed or removed it.");
          return true;
        }
      }
      const payload = await response.json().catch(() => ({}));
      setLocalError(document.getElementById("browser-error"), payload.error || "This folder could not be refreshed. Check that it still exists and is readable.");
      return false;
    }
    listing = await response.json();
  } catch (error) {
    setLocalError(document.getElementById("browser-error"), error.message || "This folder could not be refreshed. Check the Hub connection.");
    return false;
  }
  const current = await currentFolder(listing);
  // A repaint of the same folder leaves a path being typed alone.
  const pathField = document.getElementById("browse-path");
  if (target !== browsePath || pathField.value === "" || pathField.value === browsePath) pathField.value = listing.path;
  const browser = document.getElementById("browser");
  // The list keeps its place while it shows the same folder.
  const scrolled = listing.path === browsePath ? browser.querySelector(".folder-list")?.scrollTop ?? 0 : 0;
  browsePath = listing.path;
  browseParent = listing.parent;
  setLocalError(document.getElementById("browser-error"), "");
  for (const name of document.querySelectorAll("[data-browse-target]")) name.textContent = listing.path;
  const rows = [];
  if (listing.parent) {
    const up = el("a", "row parent-row");
    const arrow = el("span", null, "↑");
    arrow.setAttribute("aria-hidden", "true");
    up.append(arrow, el("span", null, "Parent folder"));
    up.href = "#";
    up.onclick = event => { event.preventDefault(); openFolder(listing.parent); };
    rows.push(up);
  }
  if (current) rows.push(currentFolderRow(listing, current));
  const list = el("div", "folder-list");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Folders in here");
  for (const dir of listing.dirs) {
    const folder = childFolderPath(listing.path, dir.name);
    const registered = Boolean(dir.registeredId);
    // Lifecycle-aware rows: unregistered folders offer Add workspace,
    // registered stopped ones Start (through the credential-aware flow),
    // running ones Open. Filesystem actions keep explicit folder nouns.
    const entry = row({
      title: dir.name,
      owner: ["data-folder", folder],
      titleClick: () => openFolder(folder),
      detail: registered && dir.displayName && dir.displayName !== dir.name ? 'workspace "' + dir.displayName + '"' : undefined,
      chip: registered ? (dir.running ? "running" : "stopped") : (dir.git ? "git" : "no git"),
      chipWarn: !registered && !dir.git,
      buttons: [
        folderAction(dir, folder),
        { label: "Rename folder", onClick: button => openRenameFolder(folder, dir.name, button.standIn) },
        { label: "Remove folder", className: "danger", onClick: button => removeFolder(folder, dir.name, button.standIn) },
      ],
    });
    const link = entry.querySelector(".row-title a");
    link.className = "folder-link";
    link.innerHTML = ${JSON.stringify(FOLDER_LINK_ICONS)};
    link.firstElementChild.after(el("span", null, dir.name));
    // The folder's own upkeep is in More, as a workspace's is on the dashboard.
    const actions = entry.querySelector(".row-actions");
    actions.append(renderDashboardGroups.fold([...actions.children].slice(1), dir.name));
    list.append(entry);
  }
  renderInto(browser, [...rows, listing.dirs.length ? list : el("p", "empty", "No folders in here.")], "");
  list.scrollTop = scrolled;
  const cue = () => list.toggleAttribute("data-overflow-below", hidesBelow(list));
  list.onscroll = cue;
  new ResizeObserver(cue).observe(list);
  return true;
}
// The dashboard has no session channel. While a worktree dialog is open,
// its source owns the page's one brokered stream (never one per repository).
// Reconnect with the same cursor-free subscription; every attach brings fresh
// invalidation. The dialog alone decides whether its view is idle.
function initDashboardWorktreeLive() {
  let active = null;
  let stream = null;
  let retryTimer = null;
  let failures = 0;
  let pageHidden = false;
  const suspend = () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    if (stream) stream.close();
    stream = null;
  };
  const resume = () => {
    if (!active || active.signal.aborted || pageHidden || document.visibilityState === "hidden" || retryTimer !== null) return;
    if (stream?.readyState === 2) { stream.close(); stream = null; }
    if (stream) return;
    const source = active.source;
    const current = new EventSource("/api/hub/live?ws=" + encodeURIComponent(source) + "&subs=" + encodeURIComponent(JSON.stringify([{ topic: "worktrees" }])));
    stream = current;
    current.addEventListener("open", () => { if (stream === current) failures = 0; });
    current.addEventListener("error", () => {
      if (stream !== current) return;
      // Match live-channel's capped exponential retry. Close first so the
      // browser's native retry cannot race ours, including terminal CLOSED.
      current.close();
      stream = null;
      if (!active || active.signal.aborted || pageHidden || document.visibilityState === "hidden") return;
      failures = Math.min(failures + 1, 5);
      retryTimer = setTimeout(() => { retryTimer = null; resume(); }, Math.min(1000 * 2 ** (failures - 1), 15000));
    });
    current.addEventListener("live", event => {
      if (stream !== current || active?.source !== source) return;
      let envelope;
      try { envelope = JSON.parse(event.data); } catch { return; }
      if (envelope?.ws === source && envelope.topic === "worktrees" && envelope.event?.kind === "data") {
        window.dispatchEvent(new Event("uatu:worktrees-invalidated"));
      }
    });
  };
  window.addEventListener("uatu:worktree-dialog-opened", event => {
    suspend();
    const scope = event.detail;
    active = scope;
    failures = 0;
    scope.signal.addEventListener("abort", () => {
      if (active !== scope) return;
      active = null;
      suspend();
    }, { once: true });
    resume();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { suspend(); return; }
    // Standalone iOS can wake after pagehide without emitting pageshow.
    // Visible is itself a return signal, even if no dialog was open before it.
    pageHidden = false;
    resume();
  });
  window.addEventListener("pagehide", () => { pageHidden = true; suspend(); });
  window.addEventListener("pageshow", () => { pageHidden = false; resume(); });
  window.addEventListener("online", resume);
}
async function refresh(force) {
  if (!force && uiBusy > 0) return;
  if (!force && document.querySelector('dialog[open], [role="menu"]')) return;
  let state;
  try {
    state = await readHubState();
  } catch { return; }
  if (!state) return;
  // A dialog or menu may have opened while the request was out; a repaint would pull
  // the row out from under it.
  if (!force && (uiBusy > 0 || document.querySelector('dialog[open], [role="menu"]'))) return;

  // Capture at render time, not before the request: the user may have moved
  // focus while it was in flight. Rebuilt rows are matched by owner + action.
  const focused = document.activeElement;
  const anchor = focused instanceof HTMLElement && focused.closest('#sessions, #workspaces') ? focusAnchor(focused) : null;

  const versionLine = document.getElementById("hub-version");
  const builtAt = new Date(versionLine.dataset.built || "");
  const built = Number.isNaN(builtAt.getTime()) ? "" : builtAt.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  versionLine.textContent = (state.version || "") + (state.version && built ? " · built " + built : "");
  dashboardWorkspaces = state.workspaces || [];

  // Without the grouped rows there is no More, so every row keeps the line.
  const grouped = Boolean(state.worktreeApi);
  const credentials = w => !grouped || showsCredentials(w) ? { detail: workspaceCredentialSummary(w), detailLink: assignCredentialsLink(w) } : {};
  const running = state.workspaces.filter(w => w.running);
  renderInto(
    document.getElementById("sessions"),
    running.map(w => row({
      title: workspaceLabel(w),
      href: sessionUrl(w.id),
      path: w.path,
      ...credentials(w),
      activity: shellSummary(w.shells),
      owner: ["data-workspace", w.id],
      live: true,
      workspace: w,
      buttons: [
        {
          label: "Open",
          ariaLabel: "Open " + workspaceLabel(w),
          className: "primary",
          onClick: () => openSession(w.id),
        },
        {
          label: "Stop",
          ariaLabel: "Stop " + workspaceLabel(w),
          className: "danger",
          onClick: async pressed => {
            const button = pressed.standIn || pressed;
            if (!(await askConfirm({ title: 'Stop workspace "' + workspaceLabel(w) + '"?', body: stopConsequences(w), confirm: "Stop workspace", danger: true }))) return;
            const errorTarget = actionErrorFor(button);
            setLocalError(errorTarget, "");
            await withBusy(button, "Stopping…", async () => {
              try { await api("/api/hub/sessions/" + encodeURIComponent(w.id) + "/stop"); await refresh(true); focusStart(w.id); announce(workspaceLabel(w) + " stopped"); }
              catch (error) { setLocalError(errorTarget, error.message); }
            });
          },
        },
        {
          label: "Rename workspace",
          ariaLabel: "Rename workspace " + workspaceLabel(w),
          onClick: button => renameWorkspace(w, button.standIn || button, () => refresh(true)),
        },
        ...copyPathAction(w),
        ...(grouped ? assignCredentialsAction(w) : []),
      ],
    })),
    "No workspaces running. Start one below.",
  );

  const stopped = state.workspaces.filter(w => !w.running);
  const rows = [
    ...stopped.map(w => row({
      title: workspaceLabel(w),
      path: w.path,
      ...credentials(w),
      owner: ["data-workspace", w.id],
      live: false,
      workspace: w,
      buttons: [
        {
          label: "Start and open",
          ariaLabel: "Start and open " + workspaceLabel(w),
          className: "primary",
          onClick: button => startRegisteredWorkspace(w, button),
        },
        {
          label: "Rename workspace",
          ariaLabel: "Rename workspace " + workspaceLabel(w),
          onClick: button => renameWorkspace(w, button.standIn || button, () => refresh(true)),
        },
        {
          // Unregisters only; the folder stays on disk.
          label: "Remove from UatuCode",
          ariaLabel: "Remove " + workspaceLabel(w) + " from UatuCode",
          onClick: async button => {
            const errorTarget = actionErrorFor(button.standIn || button);
            setLocalError(errorTarget, "");
            try {
              await api("/api/hub/workspaces/" + encodeURIComponent(w.id) + "/forget");
              await refresh();
              announce(workspaceLabel(w) + " removed from UatuCode. Its folder is unchanged.");
            } catch (error) { setLocalError(errorTarget, error.message); }
          },
        },
        ...copyPathAction(w),
        ...(grouped ? assignCredentialsAction(w) : []),
      ],
    })),
  ];
  renderInto(
    document.getElementById("workspaces"),
    rows,
    "No stopped workspaces. Use Add workspace to add one.",
  );
  if (state.worktreeApi) {
    const nodes = new Map();
    for (const [container, entries] of [["sessions", running], ["workspaces", stopped]]) {
      const rendered = document.getElementById(container).querySelectorAll(".row");
      entries.forEach((w, index) => {
        const node = rendered[index]; if (!node) return;
        nodes.set(w.id, node); node.setAttribute("data-workspace", w.id);
        // The JSON family's presence AND value: state.worktreeApi is both
        // the capability signal and the family's base path. Every worktree
        // view is rendered here by the same client module the in-workspace
        // switcher embeds; nothing navigates to a server-rendered page.
        const parent = workspacePolicyOwner(w);
        const target = {
          api: state.worktreeApi,
          source: {
            id: parent.id,
            name: workspaceLabel(parent),
            authentication: ((parent.credentialAssignments || {}).authentication || []).join(", ") || undefined,
            signing: ((parent.credentialAssignments || {}).signing || []).join(", ") || undefined,
          },
        };
        const actions = node.querySelector(".row-actions");
        const action = (label, view) => {
          const button = el("button", null, label);
          if (view === "delete") button.className = "danger";
          button.onclick = () => openWorktreeDialog({ ...target, view, id: w.id }, button.standIn || button);
          actions.append(button); return button;
        };
        // F9: no per-repository Configure button. It only ever navigated to
        // the Hub's own Settings page, which the site navigation already
        // reaches; parent credentials and shared policy are managed there,
        // for every repository, as they always were.
        let forget = actions.querySelector('[aria-label^="Remove "]');
        // A workspace still running when its folder was deleted (its child
        // can outlive an unlinked cwd) is a running row, which has no Remove
        // button of its own. It is offered one: the forget route stops the
        // workspace before unregistering it, as its dialog says. On any other
        // running row the action is listed in More with what it waits for.
        if (!forget) {
          forget = el("button", null, "Remove from UatuCode");
          forget.setAttribute("aria-label", "Remove " + workspaceLabel(w) + " from UatuCode");
          if (!w.availability) forget.dataset.unavailable = "Stop the workspace first";
          actions.append(forget);
        }
        // Capability is Hub-wide, not proof that this row is a repository.
        // Docs folders must keep the ordinary unregister path, which needs
        // no Git inventory. Repository families retain the guarded dialog.
        // So does a row whose folder is gone (#504): with no .git left the
        // Hub cannot tell a repository from a docs folder, and either way the
        // dialog's confirmation says that no files are changed. The rule is
        // the inlined module's worktreeRowActions, which the switcher's row
        // menus use too.
        const allowed = worktreeRowActions(w, dashboardWorkspaces, workspaceLabel(w));
        const checkout = workspaceIsCheckout(w, dashboardWorkspaces);
        if (forget && allowed.forget) {
          forget.textContent = "Remove from UatuCode";
          forget.setAttribute("aria-label", "Remove " + workspaceLabel(w) + " from UatuCode");
          forget.onclick = () => openWorktreeDialog({ ...target, ...allowed.forget }, forget.standIn || forget);
        }
        if (w.availability) {
          // A top-level row with no worktree and no .git left may have been
          // a plain docs folder; it is not called a checkout.
          const noun = checkout ? "checkout" : "folder";
          const state = w.availability === "missing" ? "Missing " + noun : "Identity conflict — path replaced";
          const warning = el("p", "action-error", state + ". Restore the original " + noun + " externally, then retry, or remove it from UatuCode. Nothing will be recreated.");
          warning.setAttribute("role", "alert");
          // W3: appended to .row directly, the warning took width as a flex
          // item in .row's row-direction flexbox and squeezed .row-main
          // (min-width:0) to min-content, breaking the title/path down to
          // one character per line. .row-main is itself a column flexbox,
          // so a paragraph appended there takes the full width for free and
          // the title/path column keeps its size.
          node.querySelector(".row-main").append(warning);
          const start = actions.querySelector('[aria-label^="Start "]'); if (start) start.remove();
          const openAction = actions.querySelector('[aria-label^="Open "]'); if (openAction) openAction.remove();
          // Drive-by: the selector below used to be "a.row-title" (an <a>
          // carrying its own "row-title" class), which never matches —
          // row()'s <a> is unclassed, nested inside a *div* with that
          // class (see this file's own SHARED_STYLE selectors, e.g.
          // '.row-title a, .row-title strong'). A missing/replaced
          // checkout's title link was therefore never actually defused;
          // fix the selector so it is.
          const title = node.querySelector(".row-title a"); if (title) title.removeAttribute("href");
        }
        // Retry refresh is the shared rule's, as in the switcher's row menus;
        // the warning above is this row's own.
        if (allowed.refresh) {
          const retry = el("button", null, "Retry refresh");
          retry.onclick = () => retryWorktreeRefresh(state.worktreeApi, w, () => refresh(true));
          actions.append(retry);
        }
        if (w.parentId) {
          // The same muted provenance rule the register list uses
          // (worktreeProvenanceLabel, from the inlined dialog module):
          // a tree Uatu did not create reads "External worktree", never
          // "origin unknown".
          const provenance = el("span", "worktree-provenance", worktreeProvenanceLabel(w));
          provenance.style.cssText = "font-size:0.6875rem;font-weight:400;color:var(--text-subtle);overflow-wrap:anywhere";
          (node.querySelector(".row-place") || node.querySelector(".row-title")).prepend(provenance);
          // F8: no inset. The Active-groups repository heading and the
          // main checkout's own row already place a child, exactly as
          // the switcher's repository headings do, so every row in a
          // group shares one left edge and nothing is drawn as a tree.
          node.dataset.parent = w.parentId;
          const rename = actions.querySelector('[aria-label^="Rename workspace"]'); if (rename) rename.remove();
          if (allowed.delete) action("Delete worktree", "delete");
        } else if (w.createWorktree === true) {
          const fork = el("button"); fork.setAttribute("aria-label", "New worktree in " + workspaceLabel(w)); fork.setAttribute("aria-haspopup", "menu");
          fork.innerHTML = worktreeForkIcon + "<span>New worktree</span>";
          fork.className = "add-worktree";
          fork.onclick = () => openWorktreeFork(target, fork.standIn || fork); actions.append(fork);
        }
      });
    }
    renderDashboardGroups(dashboardWorkspaces, nodes);
  }
  restoreFocus(anchor);
}
// What a rebuilt list needs to give a control its focus back: whose row or
// card it was in, what it was, and the pane around it.
function focusAnchor(node) {
  const keys = ["data-workspace", "data-disclosure", "data-repository", "data-credential-id", "data-folder", "data-current-folder"];
  const owner = node.closest(keys.map(key => "[" + key + "]").join(", "));
  const key = owner && keys.find(name => owner.hasAttribute(name));
  return { node, key, value: key && owner.getAttribute(key), tag: node.tagName, label: node.dataset.control || node.getAttribute("aria-label") || node.textContent, pane: node.closest(".pane") };
}
// Inside a closed disclosure a control can still have a box, so that alone
// does not say it is on screen.
function canFocus(node) {
  return node.isConnected && !node.disabled && node.getClientRects().length > 0 && (!node.checkVisibility || node.checkVisibility());
}
// Only focus that fell to the page is given back, never focus the user has
// since put elsewhere. In order: the same control, the same action on the
// same row, the Start of a workspace that stopped, that row's first control,
// the heading of its pane.
function restoreFocus(anchor) {
  if (!anchor || document.activeElement !== document.body || document.querySelector('dialog[open], [role="menu"]')) return;
  if (canFocus(anchor.node)) { anchor.node.focus({ preventScroll: true }); return; }
  const owner = anchor.key && Array.from(document.querySelectorAll("[" + anchor.key + "]")).find(node => node.getAttribute(anchor.key) === anchor.value);
  const controls = owner ? Array.from(owner.querySelectorAll("button, a[href], summary")).filter(canFocus) : [];
  const same = controls.find(node => node.tagName === anchor.tag && (anchor.tag === "SUMMARY" || (node.dataset.control || node.getAttribute("aria-label") || node.textContent) === anchor.label));
  if (!same && anchor.key === "data-workspace" && focusStart(anchor.value)) return;
  const target = same || controls[0] || (anchor.pane && anchor.pane.querySelector("h2"));
  if (!target) return;
  if (target.tagName === "H2") target.tabIndex = -1;
  target.focus({ preventScroll: true });
}
// Focus for a workspace that has just stopped, true when it took it: its new
// Start. A folded worktree is unfolded, so its row is there to act on.
function focusStart(id) {
  if (document.activeElement !== document.body) return false;
  const node = Array.from(document.querySelectorAll("[data-workspace]")).find(entry => entry.getAttribute("data-workspace") === id);
  const start = node && node.querySelector('button[aria-label^="Start "]');
  if (!start) return false;
  for (let fold = node.closest("details"); fold; fold = fold.parentElement.closest("details")) fold.open = true;
  if (canFocus(start)) start.focus();
  return document.activeElement === start;
}
// Says what an action did, for someone who cannot see the row move.
function announce(text) {
  const live = document.getElementById("hub-announcement");
  if (!live) return;
  live.textContent = "";
  setTimeout(() => { live.textContent = text; }, 50);
}
// The device-session list: every active session of the signed-in user,
// with per-session revocation. Revoking the current session IS sign-out and
// goes through the real /logout form post — not the revoke API — so native
// wrappers that watch for the logout navigation (UatuCode Desktop discards
// its Keychain credentials on it) see this sign-out too; a background fetch
// followed by a location change would be invisible to them.
async function loadDevices() {
  let listing;
  try {
    const response = await fetch("/api/hub/sessions");
    if (!response.ok) return;
    listing = await response.json();
  } catch { return; }
  const rows = listing.sessions.map(s => row({
    title: s.deviceLabel,
    chip: s.current ? "this device" : undefined,
    detail: "signed in " + new Date(s.issuedAt * 1000).toLocaleString(),
    button: s.current
      ? {
          label: "Sign out",
          className: "danger",
          onClick: () => {
            const form = document.createElement("form");
            form.method = "post";
            form.action = "/logout";
            form.hidden = true;
            document.body.appendChild(form);
            form.submit();
          },
        }
      : {
          label: "Revoke",
          className: "danger",
          onClick: async button => {
            const errorTarget = actionErrorFor(button);
            setLocalError(errorTarget, "");
            await withBusy(button, "Revoking…", async () => {
              try {
                await api("/api/hub/sessions/" + encodeURIComponent(s.handle) + "/revoke");
                await loadDevices();
              } catch (error) { setLocalError(errorTarget, error.message); }
            });
          },
        },
  }));
  renderInto(document.getElementById("devices"), rows, "No signed-in devices.");
}
function initClonePage() {
initSharedUidAdvisory();
const newFolderForm = document.getElementById("new-folder-form");
const newFolderName = document.getElementById("new-folder-name");
const newFolderError = document.getElementById("new-folder-error");
const renameFolderDialog = document.getElementById("rename-folder-dialog");
const renameFolderForm = document.getElementById("rename-folder-form");
const renameFolderName = document.getElementById("rename-folder-name");
const renameFolderError = document.getElementById("rename-folder-error");
const renameFolderCancel = document.getElementById("rename-folder-cancel");
const renameFolderSubmit = document.getElementById("rename-folder-submit");
const cloneForm = document.getElementById("clone-form");
const clonePanel = document.getElementById("clone-panel");
const clonePhase = document.getElementById("clone-phase");
const cloneOutput = document.getElementById("clone-output");
const cloneIndicator = document.getElementById("clone-indicator");
const cloneResponseForm = document.getElementById("clone-response-form");
const cloneResponse = document.getElementById("clone-response");
const cloneResponseLabel = document.getElementById("clone-response-label");
const cloneCancel = document.getElementById("clone-cancel");
const cloneCredential = document.getElementById("clone-credential");
const cloneDisplayName = document.getElementById("clone-display-name");
const cloneRetainedAuth = document.getElementById("clone-retained-auth");
const cloneSigning = document.getElementById("clone-signing");
const cloneStartAfter = document.getElementById("clone-start-after");
const cloneUnlock = document.getElementById("clone-unlock");
const cloneUnlockPassphrase = document.getElementById("clone-unlock-passphrase");
const cloneFormError = document.getElementById("clone-form-error");
const cloneActionError = document.getElementById("clone-action-error");
const cloneSubmit = cloneForm.querySelector('button[type="submit"]');
const cloneOutputLimit = 64 * 1024;
const cloneJobStorageKey = "uatu.activeCloneJob";
let cloneJobId = sessionStorage.getItem(cloneJobStorageKey);
let cloneEvents = null;
let cloneBusy = false;
let clonePromptText = "";

document.getElementById("browse-form").onsubmit = async event => {
  event.preventDefault();
  const field = document.getElementById("browse-path");
  const error = document.getElementById("browser-error");
  const typed = field.value.trim();
  if (!typed) { refuseField(field, error, "Enter a folder path."); return; }
  if (!(await openFolder(typed)) && !error.hidden) refuseField(field, error, error.textContent);
};
for (const change of document.querySelectorAll("[data-change-folder]")) change.onclick = event => {
  event.preventDefault();
  const field = document.getElementById("browse-path");
  field.closest(".pane").scrollIntoView({ block: "start" });
  field.focus({ preventScroll: true });
  field.select();
};
// Why a new folder cannot have this name, or "".
function folderNameProblem(name) {
  if (!name.trim()) return "Enter a name for the folder.";
  return isVisibleFolderName(name) ? "" : "Use a plain folder name: no slashes, and no dot at the start.";
}
function folderRow(folder) {
  return [...document.querySelectorAll("[data-folder]")].find(entry => entry.dataset.folder === folder);
}
document.getElementById("create-folder").onclick = async event => {
  // Same contract as the rename dialog: the server accepts visible padded
  // names, so only emptiness is judged trimmed and the typed name is
  // submitted as-is.
  const name = newFolderName.value;
  const problem = folderNameProblem(name);
  if (problem) { refuseField(newFolderName, newFolderError, problem); return; }
  setLocalError(newFolderError, "");
  document.getElementById("new-folder-status").textContent = "";
  const button = event.currentTarget;
  let failure = null;
  await withBusy(button, "Creating…", async () => {
    try {
      await api("/api/hub/folders/create", { parent: browsePath, name });
      newFolderName.value = "";
      await refreshAfterFolderMutation();
      // Its row may be out of sight in the list, and the list above.
      const made = folderRow(childFolderPath(browsePath, name));
      if (made) made.parentElement.scrollTop += made.getBoundingClientRect().top - made.parentElement.getBoundingClientRect().top;
      document.getElementById("new-folder-status").textContent = 'Folder "' + name + '" created. It is in the list of folders above.';
    } catch (error) { failure = error; }
  });
  if (failure) refuseField(newFolderName, newFolderError, 'Could not create "' + name + '": ' + failure.message);
};
renameFolderCancel.onclick = () => {
  pendingRename = null;
  setLocalError(renameFolderError, "");
  renameFolderDialog.close();
};
renameFolderDialog.addEventListener("cancel", event => {
  if (renameFolderSubmit.disabled) {
    event.preventDefault();
    return;
  }
  pendingRename = null;
  setLocalError(renameFolderError, "");
});
renameFolderForm.onsubmit = async event => {
  event.preventDefault();
  if (!pendingRename) return;
  const rename = pendingRename;
  // Emptiness is judged on the trimmed value, but the submitted name keeps
  // its whitespace: the server accepts visible padded names, and the field
  // is pre-filled with the current basename — trimming here would silently
  // rename " project " on an untouched submit.
  const name = renameFolderName.value;
  if (!name.trim()) { refuseField(renameFolderName, renameFolderError, "Enter a name for the folder."); return; }
  setLocalError(renameFolderError, "");
  renameFolderSubmit.disabled = true;
  renameFolderCancel.disabled = true;
  renameFolderName.disabled = true;
  let failure = null;
  await withBusy(rename.button, "Renaming…", async () => {
    try {
      const result = await requestFolderMutation("/api/hub/folders/rename", { path: rename.folder, name });
      if (!result) return;
      pendingRename = null;
      renameFolderDialog.close();
      await refreshAfterFolderMutation();
    } catch (error) { failure = error; }
  });
  renameFolderSubmit.disabled = false;
  renameFolderCancel.disabled = false;
  renameFolderName.disabled = false;
  // Disabling the form dropped its focus.
  if (failure) refuseField(renameFolderName, renameFolderError, 'Could not rename "' + rename.name + '": ' + failure.message);
  else if (renameFolderDialog.open) renameFolderSubmit.focus();
};

async function loadCloneCredentials() {
  try {
    const response = await fetch(credentialPath);
    if (!response.ok) return;
    const payload = await response.json();
    credentialCatalog = payload.credentials || [];
    updateCloneCredentials();
    updateOnboardingCredentialSelects();
  } catch (error) { showError(error.message); }
}

// --- Add workspace (existing folder) dialog -------------------------------
const addWorkspaceDialog = document.getElementById("add-workspace-dialog");
const addWorkspaceForm = document.getElementById("add-workspace-form");
const addWorkspacePath = document.getElementById("add-workspace-path");
const addWorkspaceName = document.getElementById("add-workspace-name");
const addWorkspaceAuth = document.getElementById("add-workspace-auth");
const addWorkspaceHost = document.getElementById("add-workspace-host");
const addWorkspaceSigning = document.getElementById("add-workspace-signing");
const addWorkspaceError = document.getElementById("add-workspace-error");
const addWorkspaceCancel = document.getElementById("add-workspace-cancel");
const addWorkspaceOnly = document.getElementById("add-workspace-only");
const addWorkspaceSubmit = document.getElementById("add-workspace-submit");
const createWorkspaceDialog = document.getElementById("create-workspace-dialog");
const createWorkspaceForm = document.getElementById("create-workspace-form");
const createWorkspaceParent = document.getElementById("create-workspace-parent");
const createWorkspaceFolder = document.getElementById("create-workspace-folder");
const createWorkspaceName = document.getElementById("create-workspace-name");
const createWorkspaceAuth = document.getElementById("create-workspace-auth");
const createWorkspaceHost = document.getElementById("create-workspace-host");
const createWorkspaceSigning = document.getElementById("create-workspace-signing");
const createWorkspaceError = document.getElementById("create-workspace-error");
const createWorkspaceNameError = document.getElementById("create-workspace-name-error");
const createWorkspaceCancel = document.getElementById("create-workspace-cancel");
const createWorkspaceOnly = document.getElementById("create-workspace-only");
const createWorkspaceFolderLabel = document.getElementById("create-workspace-folder-label");
const createWorkspaceSubmit = document.getElementById("create-workspace-submit");
let pendingAddWorkspace = null;
let addWorkspaceBusy = false;
let createWorkspaceBusy = false;

// A list with nothing in it but "None" is no question: it is left out, with
// the text that explains it (its next line, or the label it governs).
function offerWithChoices(...selects) {
  for (const select of selects) {
    const label = select.closest("label");
    const none = select.options.length < 2;
    label.hidden = none;
    const governed = label.nextElementSibling;
    if (governed && (governed.id === select.getAttribute("aria-describedby") || governed.id === select.id.replace(/-auth$/, "-host-label"))) governed.hidden = none;
  }
  return selects.some(select => select.options.length > 1);
}
function updateOnboardingCredentialSelects() {
  fillCredentialSelect(addWorkspaceAuth, authCapableCredentials(), "None");
  fillCredentialSelect(addWorkspaceSigning, signingCapableCredentials(), "None");
  fillCredentialSelect(createWorkspaceAuth, authCapableCredentials(), "None");
  fillCredentialSelect(createWorkspaceSigning, signingCapableCredentials(), "None");
  syncAuthHost(addWorkspaceAuth, addWorkspaceHost);
  syncAuthHost(createWorkspaceAuth, createWorkspaceHost);
  addWorkspaceForm.querySelector(".dialog-options").hidden = !offerWithChoices(addWorkspaceAuth, addWorkspaceSigning);
  createWorkspaceForm.querySelector("[data-names-credentials]").hidden = !offerWithChoices(createWorkspaceAuth, createWorkspaceSigning);
}
addWorkspaceAuth.addEventListener("change", () => syncAuthHost(addWorkspaceAuth, addWorkspaceHost));
createWorkspaceAuth.addEventListener("change", () => syncAuthHost(createWorkspaceAuth, createWorkspaceHost));

function setAddWorkspaceBusy(busy) {
  addWorkspaceBusy = busy;
  for (const control of [addWorkspaceName, addWorkspaceAuth, addWorkspaceHost, addWorkspaceSigning, addWorkspaceCancel, addWorkspaceOnly, addWorkspaceSubmit]) {
    control.disabled = busy;
  }
  if (!busy) syncAuthHost(addWorkspaceAuth, addWorkspaceHost);
}
openAddWorkspaceDialog = (folder, name, git) => {
  pendingAddWorkspace = { folder, git };
  addWorkspacePath.textContent = folder;
  addWorkspaceName.value = name;
  document.getElementById("add-workspace-git").hidden = Boolean(git);
  setLocalError(addWorkspaceError, "");
  updateOnboardingCredentialSelects();
  setAddWorkspaceBusy(false);
  addWorkspaceDialog.showModal();
  addWorkspaceName.focus();
  addWorkspaceName.select();
};
addWorkspaceCancel.onclick = () => {
  // Cancellation is mutation-free: nothing was sent.
  pendingAddWorkspace = null;
  addWorkspaceDialog.close();
};
addWorkspaceDialog.addEventListener("cancel", event => {
  if (addWorkspaceBusy) { event.preventDefault(); return; }
  pendingAddWorkspace = null;
});
// Commits the configuration, and asks for the first start with it. Returns the
// onboarding result, or null when the user declined or an error was shown;
// the form is preserved for correction on failure.
function gitInitQuestion(folder) {
  return { title: "Initialize a Git repository?", body: ['"' + folder + '" is not a Git repository. UatuCode can run git init there and add it.'], confirm: "Initialize and add" };
}
async function submitAddWorkspace(start) {
  if (!pendingAddWorkspace) return null;
  const folder = pendingAddWorkspace.folder;
  const authentication = authSelectionFrom(addWorkspaceAuth, addWorkspaceHost, addWorkspaceError);
  if (authentication === null) return null;
  const request = {
    path: folder,
    displayName: addWorkspaceName.value.trim(),
    authentication,
    signing: addWorkspaceSigning.value || null,
  };
  if (start) request.start = true;
  if (!pendingAddWorkspace.git) {
    if (!(await askConfirm(gitInitQuestion(folder)))) return null;
    request.init = true;
  }
  try {
    return await api("/api/hub/workspaces/configure", request);
  } catch (error) {
    if (error.payload && error.payload.needsInit) {
      if (!(await askConfirm(gitInitQuestion(folder)))) return null;
      try { return await api("/api/hub/workspaces/configure", { ...request, init: true }); }
      catch (inner) { setLocalError(addWorkspaceError, inner.message); return null; }
    }
    setLocalError(addWorkspaceError, error.message);
    return null;
  }
}
// Resolves whether the credentials picked for a workspace that is to start
// can be used: true when none is locked, or once they have been unlocked.
async function unlockSelectedForStart(...selects) {
  // The requested first start runs inside the commit's lifecycle section
  // on the server — a separate start after the commit could target an
  // entry another client already forgot. Locked selected credentials
  // would doom that in-commit start, so they go through the masked
  // unlock dialog first.
  const lockedSelected = [...new Set(selects.map(select => select.value)
    .filter(Boolean)
    .map(id => credentialCatalog.find(item => item.id === id))
    .filter(item => item && isCredentialLocked(item)))];
  return lockedSelected.length === 0 || await unlockCredentialsDialog(
    "Unlock credentials to start the workspace",
    "The selected workspace credentials must be unlocked before the started session can use them.",
    "Unlock and start",
    lockedSelected,
    loadCloneCredentials,
  );
}
// Where a workspace that was just added but is not open leaves the user: its
// folder's row above, with the outcome in words and its Start in focus.
function showAddedWorkspace(result) {
  const label = result.workspace.displayName || result.workspace.id;
  const node = Array.from(document.querySelectorAll("[data-folder], [data-current-folder]")).find(entry => (entry.dataset.folder || entry.dataset.currentFolder) === result.workspace.path);
  const start = node && node.querySelector('button[aria-label^="Start "]');
  if (result.startError || result.recoveryRequired) {
    setLocalError(
      start ? actionErrorFor(start) : document.getElementById("browser-error"),
      result.startError
        ? 'Could not start "' + label + '": ' + result.startError
        : '"' + label + '" was added stopped: ' + result.recoveryRequired,
    );
  } else {
    const status = document.getElementById("browser-status");
    status.textContent = '"' + label + '" was added. It is stopped; press Start and open to use it.';
    status.hidden = false;
    announce(status.textContent);
  }
  if (start) start.focus();
}
async function addWorkspace(button, start) {
  if (addWorkspaceBusy) return;
  setLocalError(addWorkspaceError, "");
  if (start && !(await unlockSelectedForStart(addWorkspaceAuth, addWorkspaceSigning))) return;
  setAddWorkspaceBusy(true);
  const original = button.textContent;
  button.textContent = "Adding…";
  const result = await submitAddWorkspace(start);
  setAddWorkspaceBusy(false);
  button.textContent = original;
  if (!result) {
    if (document.activeElement === document.body) button.focus();
    return;
  }
  pendingAddWorkspace = null;
  addWorkspaceDialog.close();
  await refreshAfterFolderMutation();
  // The configuration committed; a failed requested start (or a pending
  // recovery) leaves the stopped workspace in place.
  if (result.started) openSession(result.workspace.id);
  else showAddedWorkspace(result);
}
addWorkspaceForm.onsubmit = event => { event.preventDefault(); addWorkspace(addWorkspaceSubmit, true); };
addWorkspaceOnly.onclick = () => addWorkspace(addWorkspaceOnly, false);

// --- Create workspace dialog ---------------------------------------------
// Folder and workspace names track each other until the workspace name is
// edited on its own.
let createNameLinked = true;
createWorkspaceFolder.addEventListener("input", () => {
  if (createNameLinked) createWorkspaceName.value = createWorkspaceFolder.value;
});
createWorkspaceName.addEventListener("input", () => {
  createNameLinked = createWorkspaceName.value === createWorkspaceFolder.value;
});
function setCreateWorkspaceBusy(busy) {
  createWorkspaceBusy = busy;
  for (const control of [createWorkspaceFolder, createWorkspaceName, createWorkspaceAuth, createWorkspaceHost, createWorkspaceSigning, createWorkspaceCancel, createWorkspaceOnly, createWorkspaceSubmit]) {
    control.disabled = busy;
  }
  if (!busy) syncAuthHost(createWorkspaceAuth, createWorkspaceHost);
}
newFolderForm.onsubmit = event => {
  event.preventDefault();
  document.getElementById("new-folder-status").textContent = "";
  setLocalError(newFolderError, "");
  // The name is asked for once, here: one that cannot be used is refused at
  // its field, and the dialog shows a good one as part of the path. Only a
  // name the Hub then refuses brings a field for it into the dialog.
  const name = newFolderName.value;
  const problem = folderNameProblem(name)
    || (browsePath && folderRow(childFolderPath(browsePath, name)) ? '"' + name + '" is already in this folder. Choose another name, or use its row in the list above.' : "");
  if (problem) { refuseField(newFolderName, newFolderError, problem); return; }
  createWorkspaceParent.textContent = browsePath ? childFolderPath(browsePath, name) : name + " in the default workspace folder";
  createWorkspaceFolderLabel.hidden = true;
  createWorkspaceFolder.value = name;
  createWorkspaceName.value = createWorkspaceFolder.value;
  createNameLinked = true;
  setLocalError(createWorkspaceError, "");
  setLocalError(createWorkspaceNameError, "");
  updateOnboardingCredentialSelects();
  setCreateWorkspaceBusy(false);
  createWorkspaceDialog.showModal();
  createWorkspaceSubmit.focus();
};
createWorkspaceCancel.onclick = () => createWorkspaceDialog.close();
createWorkspaceDialog.addEventListener("cancel", event => {
  if (createWorkspaceBusy) event.preventDefault();
});
async function createWorkspace(button, start) {
  if (createWorkspaceBusy) return;
  setLocalError(createWorkspaceError, "");
  setLocalError(createWorkspaceNameError, "");
  const problem = folderNameProblem(createWorkspaceFolder.value);
  if (problem) { refuseField(createWorkspaceFolder, createWorkspaceError, problem); return; }
  const authentication = authSelectionFrom(createWorkspaceAuth, createWorkspaceHost, createWorkspaceError);
  if (authentication === null) return;
  if (start && !(await unlockSelectedForStart(createWorkspaceAuth, createWorkspaceSigning))) return;
  setCreateWorkspaceBusy(true);
  const original = button.textContent;
  button.textContent = "Creating…";
  let failure = null;
  try {
    const request = {
      parent: browsePath,
      folderName: createWorkspaceFolder.value,
      displayName: createWorkspaceName.value.trim() || createWorkspaceFolder.value.trim(),
      authentication,
      signing: createWorkspaceSigning.value || null,
    };
    if (start) request.start = true;
    const result = await api("/api/hub/workspaces/create", request);
    createWorkspaceDialog.close();
    newFolderName.value = "";
    await refreshAfterFolderMutation();
    if (result.started) openSession(result.workspace.id);
    else showAddedWorkspace(result);
  } catch (error) {
    // Actionable failures preserve the form. A retained initialized
    // repository is called out with its retry path.
    const retained = error.payload && error.payload.retainedPath;
    failure = retained
      ? error.message + ' Use "Add workspace" on the retained folder to finish adding it.'
      : error.message;
  }
  setCreateWorkspaceBusy(false);
  button.textContent = original;
  if (!failure) return;
  // The Hub names what it refuses: the workspace name, or the folder and the
  // place it was to go. Anything else is no field's fault.
  if (/^workspace display name /.test(failure)) {
    createWorkspaceName.closest("details").open = true;
    refuseField(createWorkspaceName, createWorkspaceNameError, failure.replace(/^workspace display name/, "The workspace name"));
  } else if (/^(folderName|destination) /.test(failure)) {
    createWorkspaceFolderLabel.hidden = false;
    createWorkspaceParent.textContent = "In " + (browsePath || "the default workspace folder");
    refuseField(createWorkspaceFolder, createWorkspaceError, failure);
  } else {
    setLocalError(createWorkspaceError, failure);
    button.focus();
  }
}
createWorkspaceForm.onsubmit = event => { event.preventDefault(); createWorkspace(createWorkspaceSubmit, true); };
createWorkspaceOnly.onclick = () => createWorkspace(createWorkspaceOnly, false);

function remoteKind(url) {
  const value = url.trim().toLowerCase();
  if (value.startsWith("https://")) return "https";
  if (value.startsWith("ssh://") || value.startsWith("git+ssh://")) return "ssh";
  if (/^(?:[^@/:\\s]+@)?(?:\\[[^\\]]+\\]|[^/:\\s]+):[^/].*$/.test(value) && !/^[a-z]:[\\\\/]/.test(value)) return "ssh";
  return null;
}
function normalizedUrlHost(url) {
  const value = url.trim();
  try {
    const parsed = new URL(value);
    if (!parsed.hostname) return null;
    const hostname = parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname;
    // WHATWG URL parsing erases an explicit default HTTPS port. Preserve the
    // original authority spelling so an SSH assignment to :443 does not
    // broaden into an all-ports host match.
    const authority = value.slice(value.indexOf("://") + 3).split("/")[0].split("?")[0].split("#")[0] || parsed.host;
    const port = parsed.port || (parsed.protocol === "https:" && /:0*443$/.test(authority) ? "443" : "");
    return hostname.toLowerCase() + (port ? ":" + port : "");
  } catch { return null; }
}
function cloneCompatible(credential, kind, url) {
  if (!credential.enabled || !kind) return false;
  if (kind === "ssh") return credential.type === "ssh" && credential.capabilities.includes("ssh-authentication");
  if (credential.type !== "token" || !credential.capabilities.includes("https-git")) return false;
  // Mirror the server's provider-host normalization (trailing dot, case)
  // so every URL the backend accepts for a stored token is selectable here.
  const host = normalizedUrlHost(url);
  return host !== null && host === credential.metadata.host.toLowerCase();
}
// Host a retained authentication selection applies to: tokens pin their
// provider host; SSH keys use the clone URL's remote host.
function remoteHostFromUrl(url) {
  const value = url.trim();
  const urlHost = normalizedUrlHost(value);
  if (urlHost !== null) return urlHost;
  // The server's clone-remote pattern, inlined so a bracketed IPv6 literal
  // is captured whole instead of being cut at its first colon. Brackets
  // survive on an address (that is the stored host form) and are stripped
  // from a decorative bracketing of a plain host, exactly as the server
  // does before normalizing.
  const scp = /${SCP_REMOTE_PATTERN.source}/.exec(value);
  if (!scp) return null;
  const literal = scp[1].toLowerCase();
  return literal.startsWith("[") && !literal.includes(":") ? literal.replace(/^\\[|\\]$/g, "") : literal;
}
function retainedHostFor(credential) {
  if (!credential) return null;
  if (credential.type === "token") return credential.metadata.host;
  return remoteHostFromUrl(document.getElementById("clone-url").value) || "github.com";
}
function updateCloneCredentials() {
  const selected = cloneCredential.value;
  const url = document.getElementById("clone-url").value;
  const kind = remoteKind(url);
  cloneCredential.replaceChildren(new Option("None (ask me if needed)", ""));
  for (const credential of credentialCatalog.filter(item => cloneCompatible(item, kind, url))) {
    const suffix = isCredentialLocked(credential) ? " (unlock required)" : "";
    cloneCredential.appendChild(new Option(credential.name + " · " + credentialHost(credential) + suffix, credential.id));
  }
  if ([...cloneCredential.options].some(option => option.value === selected)) cloneCredential.value = selected;
  fillCredentialSelect(cloneRetainedAuth, authCapableCredentials(), "None");
  fillCredentialSelect(cloneSigning, signingCapableCredentials(), "None");
  const offered = offerWithChoices(cloneCredential, cloneRetainedAuth, cloneSigning);
  document.getElementById("clone-no-credentials").hidden = offered || credentialCatalog.length > 0;
  showSharedUidAdvisory();
  // Folded away, a credential made for this URL would be missed.
  const fitting = cloneCredential.options.length - 1;
  document.getElementById("clone-options-hint").textContent = fitting < 1 ? "" : fitting === 1 ? "1 stored credential fits this URL" : fitting + " stored credentials fit this URL";
  updateCloneCredentialState();
}
// The retained workspace authentication is an explicit choice: selecting a
// clone credential NEVER pre-fills this control — a submit with it untouched
// must retain nothing, so the only way an assignment persists is the user
// picking it here.
function updateCloneCredentialState() {
  const selected = credentialCatalog.find(item => item.id === cloneCredential.value);
  cloneUnlock.hidden = !selected || !isCredentialLocked(selected);
  if (cloneUnlock.hidden) cloneUnlockPassphrase.value = "";
}
document.getElementById("clone-url").addEventListener("input", updateCloneCredentials);
cloneCredential.addEventListener("change", updateCloneCredentialState);
// The workspace display name tracks the checkout folder name until edited.
let cloneNameTouched = false;
cloneDisplayName.addEventListener("input", () => {
  cloneNameTouched = cloneDisplayName.value !== document.getElementById("clone-folder-name").value;
});
document.getElementById("clone-folder-name").addEventListener("input", () => {
  if (!cloneNameTouched) cloneDisplayName.value = document.getElementById("clone-folder-name").value;
});

function setCloneActive(active) {
  cloneResponseForm.hidden = !active;
  cloneResponse.disabled = !active;
  cloneResponseForm.querySelector('button[type="submit"]').disabled = !active;
  cloneCancel.disabled = !active;
  // Nothing reads an answer once Git has ended.
  document.getElementById("clone-response-help").hidden = !active;
  cloneIndicator.classList.toggle("is-live", active);
  cloneSubmit.disabled = active;
  document.getElementById("clone-url").disabled = active;
  document.getElementById("clone-folder-name").disabled = active;
  cloneDisplayName.disabled = active;
  cloneCredential.disabled = active;
  cloneRetainedAuth.disabled = active;
  cloneSigning.disabled = active;
  cloneStartAfter.disabled = active;
  cloneUnlockPassphrase.disabled = active;
}
function setClonePhase(phase, label, failed = false) {
  clonePanel.classList.toggle("is-failed", failed);
  const labels = {
    cloning: "Cloning…",
    registering: "Registering workspace…",
    starting: "Starting workspace…",
  };
  clonePhase.textContent = label || labels[phase] || phase || "Working…";
}
function appendCloneOutput(text) {
  if (!text) return;
  cloneOutput.textContent += text;
  if (cloneOutput.textContent.length > cloneOutputLimit) {
    cloneOutput.textContent = cloneOutput.textContent.slice(-cloneOutputLimit);
  }
  cloneOutput.scrollTop = cloneOutput.scrollHeight;
  clonePromptText = (clonePromptText + text).slice(-2048).toLowerCase();
  classifyClonePrompt();
}
function classifyClonePrompt() {
  let label = "Terminal response";
  if (/passphrase[^\\n]*:?\\s*$/.test(clonePromptText)) label = "Passphrase";
  else if (/(password|token)[^\\n]*:?\\s*$/.test(clonePromptText)) label = "Password or token";
  else if (/username[^\\n]*:?\\s*$/.test(clonePromptText)) label = "Username";
  else if (/(authenticity of host|continue connecting|yes\\/no)[^\\n]*$/.test(clonePromptText)) label = "Host trust response";
  else if (/(verification|one[- ]time|otp|code)[^\\n]*:?\\s*$/.test(clonePromptText)) label = "Verification response";
  cloneResponseLabel.textContent = label;
  if (label !== "Terminal response" && !cloneResponse.disabled && document.activeElement !== cloneResponse) {
    cloneResponse.focus({ preventScroll: true });
    bringIntoView(cloneResponseForm);
  }
}
// What in Git's answer is about the address itself, said at its field; empty
// for every other failure, which the log and its heading explain.
function cloneAddressProblem(output) {
  if (/could not resolve host/i.test(output)) return "The host in this address could not be found. Check its spelling.";
  if (/connection refused|failed to connect|couldn't connect|no route to host|network is unreachable/i.test(output)) return "The host in this address did not answer. Check the address.";
  if (/unable to find remote helper|remote helper .* aborted|transport .* not allowed/i.test(output)) return "Git cannot clone this kind of address. Use an https or ssh address, or a folder on this machine.";
  if (/repository .*(not found|does not exist)|repository not found|does not appear to be a git repository|not a git repository/i.test(output)) return "No repository was found at this address. Check it, or log in if the repository is private.";
  return "";
}
// Whether the clone still has the user's attention: focus is in its panel, or
// fell to the page when the form was disabled.
function cloneHasFocus() {
  return document.activeElement === document.body || clonePanel.contains(document.activeElement);
}
function closeCloneEvents() {
  if (cloneEvents) cloneEvents.close();
  cloneEvents = null;
}
function clearCloneState() {
  closeCloneEvents();
  cloneJobId = null;
  sessionStorage.removeItem(cloneJobStorageKey);
  setCloneActive(false);
  if (cloneBusy) {
    cloneBusy = false;
    uiBusy -= 1;
  }
}
// The submitted form survives the whole job. An accepted job can still end in
// clone-failed or register-failed, and finishClone re-enables this same form
// for the retry, so only a successful terminal result clears it — exactly as
// a failure to create the job preserves it. A page reload mid-job renders a
// fresh empty form and the job's events carry no form values, so a failure
// after a reload starts blank.
function resetCloneForm() {
  document.getElementById("clone-url").value = "";
  document.getElementById("clone-folder-name").value = "";
  cloneDisplayName.value = "";
  cloneNameTouched = false;
  cloneCredential.value = "";
  cloneRetainedAuth.value = "";
  cloneSigning.value = "";
  updateCloneCredentials();
  cloneStartAfter.checked = false;
}
function parseCloneEvent(event) {
  try { return JSON.parse(event.data); }
  catch { return {}; }
}
function handleCloneEvent(payload) {
  const data = payload.data || payload;
  if (payload.type === "output") appendCloneOutput(data.text || data.output || "");
  else if (payload.type === "phase") setClonePhase(data.phase, data.label);
  else if (payload.type === "result") finishClone(data);
}
async function finishClone(result) {
  const attended = cloneHasFocus();
  clearCloneState();
  const status = result.status || result.result;
  const labels = {
    cancelled: "Clone cancelled.",
    "timed-out": "Clone timed out.",
    "clone-failed": "Clone failed.",
    "register-failed": "Workspace registration failed.",
    "start-failed": result.workspaceId
      ? "Workspace added stopped, but it could not be started. Start it from its folder row or the dashboard."
      : "Clone completed, but the workspace could not be started.",
    "cleanup-failed": "Clone cleanup failed; review the output and workspace state.",
    succeeded: result.running === false
      ? "Workspace added. Start it from its folder row or the dashboard."
      : "Clone complete. Opening workspace…",
  };
  const error = result.error || result.message;
  setClonePhase(status, labels[status] || error || "Clone ended.", status !== "succeeded" && status !== "cancelled");
  cloneResponse.value = "";
  cloneResponseLabel.textContent = "Terminal response";
  if (error && status !== "succeeded") appendCloneOutput((cloneOutput.textContent ? "\\n" : "") + error + "\\n");
  if (status === "succeeded") {
    resetCloneForm();
    const workspaceId = result.workspaceId || result.id;
    if (workspaceId && result.running !== false) {
      // Only an explicitly requested successful start navigates.
      await loadBrowser();
      openSession(workspaceId);
      return;
    }
  }
  // After a reload the field is empty, and there is no address to mark.
  const input = document.getElementById("clone-url");
  const refused = status === "clone-failed" && input.value.trim() ? cloneAddressProblem(cloneOutput.textContent) : "";
  if (refused) refuseField(input, cloneFormError, refused, attended);
  else if (attended) clonePanel.focus({ preventScroll: true });
  await Promise.all([loadBrowser(), refreshWorkspaceState().catch(() => {})]);
  if (attended && cloneHasFocus() && !cloneJobId) bringIntoView(clonePanel);
}
function connectCloneEvents() {
  closeCloneEvents();
  if (!cloneJobId) return;
  const jobId = cloneJobId;
  const events = new EventSource("/api/hub/clone-jobs/" + encodeURIComponent(jobId) + "/events");
  cloneEvents = events;
  events.addEventListener("output", event => {
    const payload = parseCloneEvent(event);
    const data = payload.data || payload;
    appendCloneOutput(data.text || data.output || "");
  });
  events.addEventListener("phase", event => {
    const payload = parseCloneEvent(event);
    const data = payload.data || payload;
    setClonePhase(data.phase, data.label);
  });
  events.addEventListener("result", event => {
    const payload = parseCloneEvent(event);
    finishClone(payload.data || payload);
  });
  // Accept typed JSON on the default SSE message event as well as named SSE
  // events; the payload contract remains identical in both transports.
  events.onmessage = event => handleCloneEvent(parseCloneEvent(event));
  events.onopen = () => { if (cloneJobId === jobId) setClonePhase(null, clonePhase.textContent === "Reconnecting…" ? "Connected." : clonePhase.textContent); };
  events.onerror = async () => {
    if (cloneJobId !== jobId) return;
    setClonePhase(null, "Reconnecting…");
    try {
      const response = await fetch("/api/hub/clone-jobs/" + encodeURIComponent(jobId) + "/events", { method: "HEAD" });
      if (response.status === 404 && cloneJobId === jobId) {
        clearCloneState();
        setClonePhase(null, "Previous clone job is no longer available.");
      }
    } catch {}
  };
}
cloneForm.onsubmit = async event => {
  event.preventDefault();
  setLocalError(cloneFormError, "");
  const input = document.getElementById("clone-url");
  const folderNameInput = document.getElementById("clone-folder-name");
  const url = input.value.trim();
  const folderName = folderNameInput.value.trim();
  const selectedCredential = credentialCatalog.find(item => item.id === cloneCredential.value);
  if (!url) { refuseField(input, cloneFormError, "Enter the URL of the repository to clone."); return; }
  const button = cloneSubmit;
  uiBusy += 1;
  cloneBusy = true;
  button.disabled = true;
  document.getElementById("clone-url").disabled = true;
  folderNameInput.disabled = true;
  button.textContent = "Starting…";
  clonePanel.hidden = true;
  cloneOutput.textContent = "";
  clonePromptText = "";
  cloneResponseLabel.textContent = "Terminal response";
  try {
    if (selectedCredential && isCredentialLocked(selectedCredential)) {
      // Empty is a valid unlock for an unencrypted SSH key; the server
      // rejects an empty passphrase whenever the key actually needs one.
      const passphrase = cloneUnlockPassphrase.value;
      cloneUnlockPassphrase.value = "";
      await api(credentialPath + "/" + encodeURIComponent(selectedCredential.id) + "/unlock", { passphrase });
      await loadCloneCredentials();
    }
    const retainedCredential = credentialCatalog.find(item => item.id === cloneRetainedAuth.value);
    const signingCredential = credentialCatalog.find(item => item.id === cloneSigning.value);
    if (cloneStartAfter.checked) {
      // A requested start resolves the retained and signing credentials at
      // session launch; a locked one would turn the finished clone into a
      // deterministic start failure, so they go through the masked unlock
      // dialog now (the clone credential was unlocked above).
      const lockedForStart = [...new Set([retainedCredential, signingCredential]
        .filter(item => item && (!selectedCredential || item.id !== selectedCredential.id))
        .filter(isCredentialLocked))];
      if (lockedForStart.length > 0 && !(await unlockCredentialsDialog(
        "Unlock credentials to start after clone",
        "The selected workspace credentials must be unlocked before the started session can use them.",
        "Unlock and clone",
        lockedForStart,
        loadCloneCredentials,
      ))) {
        throw new Error("start after clone needs the selected workspace credentials unlocked");
      }
    }
    const request = { url, dest: browsePath, folderName, start: cloneStartAfter.checked };
    const displayName = cloneDisplayName.value.trim();
    if (displayName) request.displayName = displayName;
    if (selectedCredential) request.credentialId = selectedCredential.id;
    if (retainedCredential) {
      request.retainedAuthentication = [{ credentialId: retainedCredential.id, host: retainedHostFor(retainedCredential) }];
    }
    if (cloneSigning.value) request.signing = cloneSigning.value;
    const result = await api("/api/hub/clone-jobs", request);
    cloneJobId = result.jobId;
    if (!cloneJobId) throw new Error("clone job did not return an id");
    sessionStorage.setItem(cloneJobStorageKey, cloneJobId);
    button.textContent = "Clone";
    setClonePhase("cloning");
    setCloneActive(true);
    clonePanel.hidden = false;
    if (cloneHasFocus()) clonePanel.focus({ preventScroll: true });
    bringIntoView(clonePanel);
    connectCloneEvents();
  } catch (error) {
    // The form is preserved on an actionable failure.
    setLocalError(cloneFormError, error.message);
    setCloneActive(false);
    cloneBusy = false;
    uiBusy -= 1;
    button.disabled = false;
    input.disabled = false;
    folderNameInput.disabled = false;
    cloneDisplayName.disabled = false;
    cloneCredential.disabled = false;
    cloneRetainedAuth.disabled = false;
    cloneSigning.disabled = false;
    cloneStartAfter.disabled = false;
    cloneUnlockPassphrase.disabled = false;
    button.textContent = "Clone";
    // Disabling the form dropped its focus. The field the Hub refused gets
    // it, marked; for any other reason the address does.
    const named = { url: input, folderName: folderNameInput }[error.payload?.field];
    if (named === folderNameInput) document.getElementById("clone-options").open = true;
    if (named) refuseField(named, cloneFormError, error.message);
    else if (document.activeElement === button || document.activeElement === document.body) input.focus();
  }
};
cloneResponseForm.onsubmit = async event => {
  event.preventDefault();
  if (!cloneJobId) return;
  const input = cloneResponse.value;
  cloneResponse.value = "";
  setLocalError(cloneActionError, "");
  try { await api("/api/hub/clone-jobs/" + encodeURIComponent(cloneJobId) + "/input", { input }); }
  catch (error) { setLocalError(cloneActionError, error.message); }
};
cloneCancel.onclick = async () => {
  if (!cloneJobId) return;
  cloneCancel.disabled = true;
  setLocalError(cloneActionError, "");
  setClonePhase(null, "Cancelling…");
  try { await api("/api/hub/clone-jobs/" + encodeURIComponent(cloneJobId) + "/cancel"); }
  catch (error) { setLocalError(cloneActionError, error.message); cloneCancel.disabled = false; }
};
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  for (const overlay of document.querySelectorAll(".nav-overlay")) overlay.remove();
  closeCloneEvents();
  uiBusy = cloneJobId ? 1 : 0;
  cloneBusy = Boolean(cloneJobId);
  if (cloneJobId) connectCloneEvents();
  loadBrowser();
  loadCloneCredentials();
  refreshWorkspaceState().catch(() => {});
});
// The list decides where a clone still running from before a reload lies.
loadBrowser().then(() => { if (!clonePanel.hidden) bringIntoView(clonePanel); });
loadCloneCredentials();
refreshWorkspaceState().catch(() => {});
if (cloneJobId) {
  clonePanel.hidden = false;
  cloneBusy = true;
  uiBusy = 1;
  setCloneActive(true);
  setClonePhase(null, "Reconnecting…");
  connectCloneEvents();
}
}
function values(form, name) {
  return [...form.querySelectorAll('[name="' + name + '"]:checked')].map(input => input.value);
}
function bindCredentialForm(id, endpoint, buildBody) {
  const form = document.getElementById(id);
  const errorTarget = form.querySelector("[data-form-error]");
  form.onsubmit = async event => {
    event.preventDefault();
    setLocalError(errorTarget, "");
    const button = form.querySelector('button[type="submit"]');
    let created = null;
    await withBusy(button, "Working…", async () => {
      try {
        const data = new FormData(form);
        const body = await buildBody(data, form);
        created = (await api(endpoint, body)).credential;
        form.reset();
        await loadCredentials();
      } catch (error) {
        setLocalError(errorTarget, error.message);
      } finally {
        form.querySelectorAll('input[type="password"], input[type="file"], textarea').forEach(input => { input.value = ""; });
      }
    });
    // The result is a card in the list above, which may be out of sight.
    const card = created && document.querySelector('[data-credential-id="' + CSS.escape(created.id) + '"]');
    if (!card) return;
    announce("Credential " + created.name + " saved");
    form.closest("details").open = false;
    card.querySelector("summary").focus({ preventScroll: true });
    bringIntoView(card);
  };
}
function describeWorkspaceDefaults(state) {
  if (!state.configured) return "No default configured — Add workspace starts at the Hub user's home directory (" + state.effective + ").";
  if (state.configuredAvailable) return "Configured default: " + state.configured;
  return "Configured default " + state.configured + " is currently unavailable; Add workspace falls back to " + state.effective + ".";
}
function setWorkspaceDefaultsAvailable(available) {
  for (const control of document.querySelectorAll("#workspace-defaults-parent, #workspace-defaults-form button:not(#workspace-defaults-retry)")) control.disabled = !available;
  const retry = document.getElementById("workspace-defaults-retry-row");
  if (retry) retry.hidden = available;
}
// Clear is for a saved default: with none there is nothing to clear.
function syncWorkspaceDefaultsClear() {
  document.getElementById("workspace-defaults-clear").disabled = document.getElementById("workspace-defaults-form").dataset.configured !== "true";
}
// Why the setting cannot be changed, and after a retry that did not help,
// what still works and who can help.
function workspaceDefaultsUnavailable(retried) {
  setWorkspaceDefaultsAvailable(false);
  document.getElementById("workspace-defaults-status").textContent = retried
    ? "Tried again at " + new Date().toLocaleTimeString() + " and the Hub still could not answer. You can still add workspaces: go to any folder in Add workspace. If this goes on, restart the Hub or ask whoever runs it to check its log."
    : "The Hub could not load this setting, so it cannot be changed right now.";
}
async function loadWorkspaceDefaults(retried) {
  const status = document.getElementById("workspace-defaults-status");
  try {
    const response = await fetch("/api/hub/settings/workspace-defaults");
    if (!response.ok) { workspaceDefaultsUnavailable(retried); return; }
    const state = await response.json();
    setWorkspaceDefaultsAvailable(true);
    document.getElementById("workspace-defaults-form").dataset.configured = String(Boolean(state.configured));
    syncWorkspaceDefaultsClear();
    status.textContent = describeWorkspaceDefaults(state);
    const input = document.getElementById("workspace-defaults-parent");
    if (!input.value.trim() || input.dataset.autofilled === "true") {
      input.value = state.configured || "";
      input.dataset.autofilled = "true";
    }
  } catch { workspaceDefaultsUnavailable(retried); }
}
function initWorkspaceDefaults() {
  const form = document.getElementById("workspace-defaults-form");
  const input = document.getElementById("workspace-defaults-parent");
  const errorTarget = document.getElementById("workspace-defaults-error");
  input.addEventListener("input", () => { input.dataset.autofilled = "false"; });
  form.onsubmit = async event => {
    event.preventDefault();
    setLocalError(errorTarget, "");
    const value = input.value;
    if (!value.trim()) { refuseField(input, errorTarget, form.dataset.configured === "true" ? "Enter an absolute directory path, or use Clear." : "Enter an absolute directory path."); return; }
    const button = form.querySelector('button[type="submit"]');
    await withBusy(button, "Saving…", async () => {
      try {
        await api("/api/hub/settings/workspace-defaults", { defaultWorkspaceParent: value });
        input.dataset.autofilled = "true";
        await loadWorkspaceDefaults();
      } catch (error) { setLocalError(errorTarget, error.message); }
    });
  };
  document.getElementById("workspace-defaults-clear").onclick = async event => {
    setLocalError(errorTarget, "");
    await withBusy(event.target, "Clearing…", async () => {
      try {
        await api("/api/hub/settings/workspace-defaults", { defaultWorkspaceParent: null });
        input.value = "";
        input.dataset.autofilled = "true";
        await loadWorkspaceDefaults();
      } catch (error) { setLocalError(errorTarget, error.message); }
    });
    // Nothing left to clear: the field has the focus the button gives up.
    const focused = document.activeElement === event.target;
    syncWorkspaceDefaultsClear();
    if (focused && event.target.disabled) input.focus();
  };
  const retry = document.getElementById("workspace-defaults-retry");
  retry.onclick = async () => {
    await withBusy(retry, "Retrying…", async () => {
      await loadWorkspaceDefaults(true);
      // Retry goes away once it has helped.
      if (!input.disabled && document.activeElement === document.body) input.focus();
    });
  };
  loadWorkspaceDefaults();
}
// A workspace's "Assign credentials" link lands on the assignment form, on
// that workspace, once the form is there. With nothing to assign it lands on
// the ways to store a credential; the form follows once one is stored.
async function openLinkedAssignment(loaded) {
  if (location.hash !== "#workspace-assignments") return;
  assignTarget = new URLSearchParams(location.search).get("assign");
  const section = document.getElementById("workspace-assignments");
  section.open = true;
  await loaded;
  // Until the page has loaded the browser may still go to the address's
  // fragment, which takes the focus away again.
  if (document.readyState !== "complete") await new Promise(resolve => window.addEventListener("load", () => setTimeout(resolve), { once: true }));
  const place = section.hidden ? document.getElementById("credentials-pane") : section;
  place.scrollIntoView({ block: "start" });
  const field = place.querySelector(section.hidden ? ".credential-create > summary" : "form select");
  if (field && document.activeElement === document.body) field.focus({ preventScroll: true });
}
function initSettingsPage() {
  initSharedUidAdvisory();
  createPersonalChatPreferencesPane(document, window).start();
  initWorkspaceDefaults();
  const agentAccountsPane = createAgentAccountsPane(askConfirm);
  agentAccountsPane.start();
  for (const reveal of document.querySelectorAll("[data-reveal-secret]")) {
    const field = document.getElementById(reveal.dataset.revealSecret);
    reveal.onclick = () => {
      const masked = field.classList.toggle("secret-paste-masked");
      reveal.textContent = masked ? "Reveal" : "Hide";
      reveal.setAttribute("aria-pressed", String(!masked));
      field.focus();
    };
  }
  bindCredentialForm("ssh-generate-form", credentialPath + "/ssh/generate", (data, form) => ({
    name: data.get("name"), capabilities: values(form, "capabilities"), passphrase: data.get("passphrase"),
  }));
  bindCredentialForm("ssh-import-form", credentialPath + "/ssh/import", async (data, form) => {
    const file = data.get("privateKeyFile");
    const pastedKey = String(data.get("privateKey") || "");
    const hasFile = file instanceof File && file.name !== "";
    const hasPaste = pastedKey.trim() !== "";
    if (hasFile === hasPaste) throw new Error("Choose exactly one private key source: upload a file or paste a key.");
    if (hasFile && file.size > 1024 * 1024) throw new Error("SSH private key exceeds the 1 MiB size limit.");
    const privateKey = hasFile ? await file.text() : pastedKey;
    return { name: data.get("name"), capabilities: values(form, "capabilities"), privateKey, passphrase: data.get("passphrase") };
  });
  bindCredentialForm("openpgp-generate-form", credentialPath + "/openpgp/generate", data => ({
    name: data.get("name"), userId: data.get("userId"), passphrase: data.get("passphrase"),
  }));
  bindCredentialForm("openpgp-import-form", credentialPath + "/openpgp/import", data => ({
    name: data.get("name"), privateKey: data.get("privateKey"),
  }));
  bindCredentialForm("token-form", credentialPath + "/token", (data, form) => {
    const username = String(data.get("username") || "").trim();
    const body = { name: data.get("name"), host: data.get("host"), token: data.get("token"), capabilities: values(form, "capabilities") };
    if (username) body.username = username;
    return body;
  });
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    agentAccountsPane.reload();
    loadSettingsState();
    loadDevices();
    loadCredentials();
    loadTools();
    loadWorkspaceDefaults();
  });
  openLinkedAssignment(Promise.all([loadSettingsState(), loadCredentials()]));
  loadDevices();
  loadTools();
}
if (pageMode === "dashboard") {
  initDashboardWorktreeLive();
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    for (const overlay of document.querySelectorAll(".nav-overlay")) overlay.remove();
    uiBusy = 0;
    refresh(true);
  });
  loadDashboardCredentials().catch(() => {});
  refresh();
  window.addEventListener("uatu:worktrees-changed", event => {
    if (event.detail?.createdId) renderDashboardGroups.reveal(event.detail.createdId);
    refresh(true);
  });
  setInterval(refresh, 5000);
} else if (pageMode === "settings") {
  initSettingsPage();
} else if (pageMode === "clone") {
  initClonePage();
}
</script>`,
  );
}

export function dashboardPage(authenticatedUser: string): string {
  return authenticatedPage("dashboard", authenticatedUser);
}

export function clonePage(authenticatedUser: string): string {
  return authenticatedPage("clone", authenticatedUser);
}

export function settingsPage(authenticatedUser: string): string {
  return authenticatedPage("settings", authenticatedUser);
}

export function stoppedSessionPage(
  workspaceId: string,
  registered: boolean,
  displayName?: string,
  returnContext?: { user: string; path: string },
  // The workspace to assign credentials to, when this one has none: itself,
  // or the parent whose credentials a linked worktree uses.
  unassigned?: string,
): string {
  const name = displayName || workspaceId;
  const label = escapeHtml(name);
  const detail = registered
    ? `<strong>${label}</strong> is stopped.`
    : `No workspace <strong>${escapeHtml(workspaceId)}</strong> is registered on this hub.`;
  const jsonInScript = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const recordReturn = registered && returnContext
    ? `\n  <script type="module">(${recordStoppedHubReturn.toString()})(document, window, ${jsonInScript(hubReturnKey(returnContext.user))}, ${jsonInScript(workspaceId)}, ${jsonInScript(returnContext.path)}, ${jsonInScript(name)}, ${jsonInScript(sessionBasePath(encodeURIComponent(workspaceId)))}, (${createHubReturnRules.toString()})().hubReturnLocation, ${writeWhileShown.toString()});</script>`
    : "";
  // A registered stopped workspace offers Start directly
  // instead of dead-ending on a link back to the dashboard.
  const actions = registered
    ? `${unassigned === undefined ? "" : `<p class="row-detail" style="margin: 0; padding: 0 1rem 0.9rem;">No credentials are assigned to it, so Git sign-in and commit signing may not work. <a style="display: block;" href="/settings?assign=${encodeURIComponent(unassigned)}#workspace-assignments">Assign credentials</a></p>`}
  <div class="form-row" style="padding: 0 1rem 1rem; flex-wrap: wrap;">
    <button id="stopped-start" class="primary" type="button">Start and open</button>
    <a class="button" href="/">Dashboard</a>
    <a class="button" href="/settings">Settings</a>
  </div>
  <p id="stopped-error" class="local-error" role="alert" hidden style="margin: 0 1rem 1rem;"></p>
  <script>
    document.getElementById("stopped-start").onclick = async () => {
      const button = document.getElementById("stopped-start");
      const errorTarget = document.getElementById("stopped-error");
      errorTarget.hidden = true;
      button.disabled = true;
      button.textContent = "Starting…";
      try {
        const response = await fetch("/api/hub/sessions/${encodeURIComponent(workspaceId)}/start", { method: "POST" });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || ("start failed (" + response.status + ")"));
        location.reload();
      } catch (error) {
        if (/locked|unlock/i.test(error.message)) {
          // This page has no passphrase surface; the dashboard's
          // credential-aware start flow collects it.
          button.textContent = "Unlock in Hub…";
          location.href = "/";
          return;
        }
        errorTarget.textContent = error.message;
        errorTarget.hidden = false;
        button.disabled = false;
        button.textContent = "Start and open";
        if (document.activeElement === document.body) button.focus();
      }
    };
  </script>${recordReturn}`
    : `<div class="form-row" style="padding: 0 1rem 1rem;"><a class="button" href="/">Back to the dashboard</a></div>`;
  return page(
    registered ? "UatuCode Hub — workspace not running" : "UatuCode Hub — workspace not found",
    `${brandHeader()}
<section class="pane">
  <div class="pane-header"><h2>${registered ? "Workspace not running" : "Workspace not found"}</h2></div>
  <p class="empty" style="font-size: 0.85rem;">${detail}</p>
  ${actions}
</section>`,
  );
}
