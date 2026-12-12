// Where a Hub user last was in a workspace, so the Hub's dashboard, Add
// workspace and Settings can offer "← Back to <label>". A workspace session page writes it
// (shell/hub-return.ts) and a stopped session page writes it too (hub/hub-return.ts);
// the Hub's pages read it (hub/hub-return.ts). All are served from the Hub's one
// origin (sessions under /s/<slug>/), so they share this device's localStorage.
// The key is scoped to the Hub user, whose scope the Hub hands each page; the
// record holds paths and labels only. It names the registration it was written
// for, not just the slug: a record whose slug now belongs to another folder is
// stale.

// The <meta> tags the Hub's proxy adds to a session page: the user scope and
// the registered folder path that served this HTML response.
export const HUB_USER_SCOPE_META = "uatu-hub-user";
export const HUB_WORKSPACE_PATH_META = "uatu-hub-path";

export function hubReturnStorageKey(userScope: string): string {
  return `uatu.hub.return-v1:${userScope}`;
}

export type HubReturnLocation = {
  // The workspace's slug: its session lives at /s/<slug>/.
  workspace: string;
  // The registered folder on the Hub host. A slug freed by a forget is
  // minted again for the next folder with the same basename; the path tells
  // that registration from the remembered one, and a display-name rename
  // keeps it.
  path: string;
  // The workspace name plus what was open ("uatu · docs/hub.md").
  label: string;
  // Origin-relative: the session path with its query and fragment.
  href: string;
};

// Self-contained pure rules shared by the running SPA and the inlined
// stopped-session page (`createHubReturnRules.toString()`), so URL parsing,
// commit labels, and credential stripping have one authoritative definition.
export function createHubReturnRules() {
  // Query parameters that carry a credential: the workspace token `t`
  // (terminal/client.ts hoists it out of the URL, but leaves it there when its
  // sessionStorage write fails). The record must never hold one.
  const CREDENTIAL_PARAMS: readonly string[] = ["t"];

  // What is open, from the URL: a pull request (`#n`, with its title when
  // `pullRequestTitle` knows it), a commit, or a document's path. Null for the
  // workspace's root.
  const hubLocationDetail = (
    url: URL,
    basePath: string,
    pullRequestTitle?: (number: number) => string | null,
  ): string | null => {
    const pr = url.searchParams.get("pr");
    if (pr && /^[1-9]\d*$/.test(pr)) {
      const title = pullRequestTitle?.(Number(pr)) ?? null;
      return title ? `#${pr} ${title}` : `#${pr}`;
    }
    const commit = url.searchParams.get("commit");
    if (commit) return `commit ${commit.slice(0, 7)}`;
    const prefix = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
    if (prefix && !url.pathname.startsWith(`${prefix}/`)) return null;
    const tail = prefix ? url.pathname.slice(prefix.length + 1) : url.pathname.replace(/^\/+/, "");
    if (!tail) return null;
    try {
      return decodeURIComponent(tail);
    } catch {
      return tail;
    }
  };

  const hubLocationLabel = (name: string, detail: string | null): string =>
    detail ? `${name} · ${detail}` : name;

  // The in-app location without its credentials.
  const hubReturnHref = (url: URL): string => {
    const clean = new URL(url.href);
    for (const name of CREDENTIAL_PARAMS) clean.searchParams.delete(name);
    return `${clean.pathname}${clean.search}${clean.hash}`;
  };

  const hubReturnLocation = (
    workspace: string,
    folder: string,
    name: string,
    url: URL,
    basePath: string,
    pullRequestTitle?: (number: number) => string | null,
  ): HubReturnLocation => ({
    workspace,
    path: folder,
    label: hubLocationLabel(name, hubLocationDetail(url, basePath, pullRequestTitle)),
    href: hubReturnHref(url),
  });

  return { hubLocationDetail, hubLocationLabel, hubReturnHref, hubReturnLocation };
}

export const {
  hubLocationDetail,
  hubLocationLabel,
  hubReturnHref,
  hubReturnLocation,
} = createHubReturnRules();

// Calls `write` whenever this page is shown and its location may have moved:
// now, on a page-cache restore, on Back/Forward, as the page is left, and
// as it comes back into view. Never while hidden, so a tab going into the
// background cannot overwrite the one coming to the front, whichever of
// their events comes first. Returns the same guarded write for callers that
// move the location themselves. Self-contained (no imports, no closure over
// module scope): the stopped-session page inlines it with toString().
export function writeWhileShown(doc: Document, win: Window, write: () => void): () => void {
  const shown = () => {
    if (doc.visibilityState === "visible") write();
  };
  shown();
  win.addEventListener("pageshow", shown);
  win.addEventListener("popstate", shown);
  win.addEventListener("pagehide", shown);
  doc.addEventListener("visibilitychange", shown);
  return shown;
}
