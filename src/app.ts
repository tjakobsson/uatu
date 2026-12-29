import { captureTerminalToken, waitForWorkspaceCredential } from "./terminal/client";
import { initHubNav } from "./shell/hub-nav";
import { initSwitcher, switcherOpen } from "./shell/switcher";
import { injectPwaLinks, unregisterLegacyServiceWorkers } from "./shell/pwa";
import { reconcileNotifications } from "./pwa/notification-client.js";
import { hubUrl, isHubPage } from "./shared/app-url";
import { attachPopstateHandler } from "./shell/history";
import { loadInitialState } from "./shell/boot";
import { installAnchorHandlers } from "./preview/anchors";
import { initPreviewMediaZoom } from "./preview/media-zoom";
import { initViewModeControls, scheduleDiffPrewarmWhenIdle } from "./preview/view-mode";
import { initLinkScroll } from "./preview/link-scroll";
import { initOutline } from "./preview/outline";
import { initPinnedFocus } from "./preview/pinned-focus";
import { initBothPanes } from "./preview/both-panes";
import { initTabPlace } from "./preview/tab-place";
import { initDiffStyleControl } from "./preview/diff";
import { initDiffNavigation } from "./preview/diff-navigation";
import { startFileFactsAges } from "./preview/file-facts-strip";
import { attachPreviewHeaderWidth } from "./shell/preview-header-width";
import { initAddToChat } from "./preview/add-to-chat";
import { initElementPicker } from "./preview/element-picker";
import { initReviewMode } from "./preview/review";
import { startRenderPerformer } from "./preview/render-performer";
import { initRenderWatch } from "./preview/render-watch";
import { connectRenderWatch } from "./chat/render-indicator";
import { initPreviewRenderBadge } from "./preview/render-badge";
import { attachAutoStackObserver } from "./preview/layout";
import { initSidebarWidth } from "./sidebar/shell";
import { initSidebarCollapse } from "./shell/sidebar-visibility";
import { initSidebarPanes } from "./sidebar/panes";
import { initPreviewTextSize } from "./preview/text-size";
import { initGitLogClickHandler, initGitLogControls } from "./sidebar/git-log";
import { startCommitAgeTicker } from "./shell/commit-ages";
import { initChangeOverviewClickHandler } from "./sidebar/change-overview";
import { initFilesPaneFilterControls } from "./sidebar/files-filter";
import { initMediaDock } from "./media/dock";
import { mediaPlayer } from "./media/controller";
import { initFollowToggle, setFollowEnabled, syncFollowToggle } from "./shell/follow";
import { onPreviewAudition } from "./media/preview";
import { initActiveSurfaceTracking } from "./find/active-surface";
import { initFindBar } from "./find/find-bar";
import { initFindShortcuts, registerProjectSearch } from "./find/shortcut";
import { holdShortcutsWhile } from "./shared/shortcut-hold";
import { initSearchPane, openSearchPane } from "./sidebar/search-pane";
import { initUiMode } from "./shell/ui-mode";
import { initNarrowLayoutOffer } from "./shell/narrow-layout-offer";
import { initDesktopViewport } from "./shell/desktop-viewport";
import { keepTextControlsZoomFree } from "./shared/zoom-free-text";
import { initTabBar } from "./shell/tab-bar";
import { initSkipLinks } from "./shell/skip-links";
import { initScreenEdges } from "./shell/screen-edges-stamp";
import { initReadingAnchor } from "./shell/reading-anchor";
import { initSplit } from "./shell/split";
import { initScrollClamp } from "./shell/scroll-clamp";
import { initChatPanel } from "./chat/surface";
import { initChat } from "./chat/ui";

const appShellElement = document.querySelector<HTMLDivElement>(".app-shell");
const previewBaseElement = document.querySelector<HTMLBaseElement>("#preview-base");
const treeElement = document.querySelector<HTMLDivElement>("#tree");
const treeEmptyMessageElement = document.querySelector<HTMLElement>("#tree-empty-message");
const changeOverviewElement = document.querySelector<HTMLDivElement>("#change-overview");
const gitLogElement = document.querySelector<HTMLDivElement>("#git-log");
const gitLogLimitElement = document.querySelector<HTMLSelectElement>("#git-log-limit");
const panelsToggleElement = document.querySelector<HTMLButtonElement>("#panels-toggle");
const panelsMenuElement = document.querySelector<HTMLDivElement>("#panels-menu");
const sidebarResizerElement = document.querySelector<HTMLDivElement>("#sidebar-resizer");
const previewElement = document.querySelector<HTMLElement>("#preview");
const previewTitleElement = document.querySelector<HTMLElement>("#preview-title");
const previewPathElement = document.querySelector<HTMLElement>("#preview-path");
const previewTypeElement = document.querySelector<HTMLElement>("#preview-type");
const followToggleElement = document.querySelector<HTMLButtonElement>("#follow-toggle");
const viewControlElement = document.querySelector<HTMLDivElement>("#view-control");
const viewRenderedButton = document.querySelector<HTMLButtonElement>("#view-rendered");
const viewSourceButton = document.querySelector<HTMLButtonElement>("#view-source");
const viewDiffButton = document.querySelector<HTMLButtonElement>("#view-diff");
const previewShellElement = document.querySelector<HTMLElement>(".preview-shell");
const documentCountElement = document.querySelector<HTMLElement>("#document-count");
const filesPaneFilterElement = document.querySelector<HTMLDivElement>("#files-pane-filter");
const filesPaneFilterAllButton = document.querySelector<HTMLButtonElement>("#files-pane-filter-all");
const filesPaneFilterChangedButton = document.querySelector<HTMLButtonElement>("#files-pane-filter-changed");
const connectionStateElement = document.querySelector<HTMLElement>("#connection-state");
const connectionLabelElement = connectionStateElement?.querySelector<HTMLElement>(".connection-label") ?? null;
const buildBadgeElement = document.querySelector<HTMLElement>("#build-badge");
const sidebarCollapseElement = document.querySelector<HTMLButtonElement>("#sidebar-collapse");
const sidebarExpandElement = document.querySelector<HTMLButtonElement>("#sidebar-expand");

if (
  !appShellElement ||
  !previewBaseElement ||
  !treeElement ||
  !treeEmptyMessageElement ||
  !changeOverviewElement ||
  !gitLogElement ||
  !gitLogLimitElement ||
  !panelsToggleElement ||
  !panelsMenuElement ||
  !sidebarResizerElement ||
  !previewElement ||
  !previewTitleElement ||
  !previewPathElement ||
  !previewTypeElement ||
  !followToggleElement ||
  !viewControlElement ||
  !viewRenderedButton ||
  !viewSourceButton ||
  !viewDiffButton ||
  !previewShellElement ||
  !documentCountElement ||
  !filesPaneFilterElement ||
  !filesPaneFilterAllButton ||
  !filesPaneFilterChangedButton ||
  !connectionStateElement ||
  !connectionLabelElement ||
  !buildBadgeElement ||
  !sidebarCollapseElement ||
  !sidebarExpandElement
) {
  throw new Error("uatu UI failed to initialize");
}

// Mode + tab chrome first: everything layout-related keys on the
// data-ui-mode / data-active-tab attributes these two stamp on <html>.
initUiMode();
initDesktopViewport();
keepTextControlsZoomFree(document, window);
initScreenEdges();
initTabBar();
initSkipLinks();
initSplit();
initReadingAnchor();
initScrollClamp();
initNarrowLayoutOffer();
initMediaDock();
// A cached page can return with its JS heap intact. End the audition before
// page departure so pageshow/foreground recovery cannot restore playback.
window.addEventListener("pagehide", () => mediaPlayer.close());
// The sidebar before Chat, which divides the room the sidebar leaves.
initSidebarCollapse();
initSidebarWidth();
initChatPanel();

initActiveSurfaceTracking();
initFindBar();
initSearchPane();
registerProjectSearch(openSearchPane);
initFindShortcuts();
initSidebarPanes();
initPreviewTextSize();
// The switcher first: the Hub's part registers with it once the Hub answers.
initSwitcher();
// The switcher is modal: while it is open, find, project search and the
// terminal's shortcuts do not act on the surfaces behind it.
holdShortcutsWhile(switcherOpen);
initHubNav();
initGitLogControls();
initGitLogClickHandler();
startCommitAgeTicker();
initChangeOverviewClickHandler();
initFilesPaneFilterControls();
initFollowToggle();
onPreviewAudition(() => { setFollowEnabled(false); syncFollowToggle(); });
installAnchorHandlers();
initPreviewMediaZoom();
initViewModeControls();
initDiffNavigation();
initDiffStyleControl();
initBothPanes();
initTabPlace();
initPinnedFocus();
initOutline();
initLinkScroll();
initAddToChat();
initElementPicker();
initReviewMode();
attachAutoStackObserver();
attachPreviewHeaderWidth();
startFileFactsAges();
// Agents' render work for this user (render tools): this page performs it
// in hidden frames, and Watch shows a held page from the composer's chip
// or the preview header's badge.
{
  const renderPerformer = startRenderPerformer();
  const renderWatch = initRenderWatch(renderPerformer);
  connectRenderWatch({ holds: renderPerformer.holds, watch: renderWatch.open, onChange: renderPerformer.onChange, onRequest: renderPerformer.onRequest, onPagesChange: renderPerformer.onPagesChange });
  initPreviewRenderBadge();
}

// Pull the URL token into sessionStorage and strip it from `location.search`
// before anything else reads the URL. Pathname/hash are preserved.
captureTerminalToken();

injectPwaLinks();
// Boot does not wait for cleanup. Notification enrollment lives on the Hub's
// pages (Settings); a workspace page only keeps an existing enrollment's push
// worker registered, awaiting cleanup first.
unregisterLegacyServiceWorkers();
if (isHubPage()) reconcileNotifications({
  apiUrl: hubUrl("/api/hub/notifications"), workerUrl: hubUrl("/push-worker.js"), beforeRegister: unregisterLegacyServiceWorkers,
});
attachPopstateHandler();

void loadInitialState(() => {
  void waitForWorkspaceCredential().then(() => initChat());
}).then(() => {
  // Prewarm the diff renderer at idle once we know whether this is a
  // git-backed session — off the critical path, so the first Diff open
  // skips the library + highlighter stall.
  scheduleDiffPrewarmWhenIdle();
});
