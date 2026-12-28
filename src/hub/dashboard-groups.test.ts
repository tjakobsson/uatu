// createDashboardGroups() reshapes the dashboard's already-rendered rows
// (built by pages.ts's row()) into repository groups. It never builds a row
// itself — only regroups, chips and captions the ones it is handed — so
// these tests hand it small hand-built rows shaped the way pages.ts's row()
// shapes them (a .row-title it replaces, a .row-actions it reads buttons
// out of) and assert on the resulting DOM and its own stylesheet text.

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { createDashboardGroups, dashboardGroupsStyle } from "./dashboard-groups";

type Workspace = {
  id: string;
  displayName?: string;
  branch?: string;
  detached?: boolean;
  parentId?: string;
  repositoryId?: string;
  running: boolean;
  createWorktree?: boolean;
  availability?: "missing" | "replaced";
};

// A repository with a worktree has a heading and a row per checkout.
const child: Workspace = { id: "atlas-a", parentId: "atlas", branch: "feature/a", running: false };

function setup() {
  const { document, window } = parseHTML(
    '<html><body><section><h2></h2><div id="sessions"></div></section><section><h2></h2><div id="workspaces"></div></section></body></html>',
  );
  Reflect.set(globalThis, "document", document);
  Reflect.set(globalThis, "window", window);
  const render = createDashboardGroups();
  const row = (id: string, label: string, withFork: boolean) => {
    const node = document.createElement("div");
    node.className = "row";
    node.dataset.workspace = id;
    const title = document.createElement("div");
    title.className = "row-title";
    const link = document.createElement("a");
    link.textContent = label;
    title.append(link);
    const actions = document.createElement("div");
    actions.className = "row-actions";
    if (withFork) {
      const fork = document.createElement("button");
      fork.setAttribute("aria-label", `New worktree in ${label}`);
      actions.append(fork);
    }
    node.append(title, actions);
    return node;
  };
  return { document, render, row };
}

describe("W8 the repository heading band has a background in both schemes", () => {
  test("uses a token defined in the Hub's own SHARED_STYLE, not the undefined --surface-hover", () => {
    expect(dashboardGroupsStyle).toContain(".dashboard-group-heading{background:var(--surface-muted)}");
    expect(dashboardGroupsStyle).not.toContain("--surface-hover");
  });
});

describe("W10 the 'Main checkout' chip and fork wording are truthful about createWorktree", () => {
  test("a real repository main checkout (createWorktree true) keeps 'Main checkout' and the fork wording", () => {
    const { document, render, row } = setup();
    const main = row("atlas", "Atlas", true);
    document.getElementById("sessions")!.append(main);
    const workspaces: Workspace[] = [{ id: "atlas", displayName: "Atlas", branch: "main", running: false, createWorktree: true }, child];
    render(workspaces, new Map([["atlas", main], ["atlas-a", row("atlas-a", "feature/a", false)]]));
    const chip = main.querySelector(".chip")!;
    expect(chip.textContent).toBe("Main checkout");
    // Stopped or not, its row is there to act on; only its stopped
    // worktrees are folded.
    expect(main.parentElement!.parentElement!.id).toBe("workspaces");
    expect([...document.querySelectorAll("#workspaces summary")].map(node => node.textContent)).toEqual(["1 stopped worktree"]);
  });

  // W10: registering a linked worktree folder on its own through Add
  // workspace is a supported path (its .git is a FILE, so the Hub never
  // sets createWorktree) — it must never be labelled as this repository's
  // main checkout.
  test("a standalone-registered linked worktree (createWorktree false/undefined) is never chipped 'Main checkout'", () => {
    const { document, render, row } = setup();
    const standalone = row("orbit-desktop-standalone", "orbit-desktop-standalone", false);
    document.getElementById("sessions")!.append(standalone);
    const workspaces: Workspace[] = [{ id: "orbit-desktop-standalone", displayName: "orbit-desktop-standalone", branch: "feature/x", running: false, createWorktree: false }];
    render(workspaces, new Map([["orbit-desktop-standalone", standalone]]));
    const chip = standalone.querySelector(".chip")!;
    expect(chip.textContent).toBe("Linked worktree");
    expect(chip.textContent).not.toBe("Main checkout");
    expect(document.querySelector("#workspaces details")).toBeNull();
  });

  test("createWorktree undefined (an unset state) is treated the same as false", () => {
    const { document, render, row } = setup();
    const standalone = row("solo", "solo", false);
    document.getElementById("sessions")!.append(standalone);
    const workspaces: Workspace[] = [{ id: "solo", displayName: "solo", branch: "topic", running: false }];
    render(workspaces, new Map([["solo", standalone]]));
    expect(standalone.querySelector(".chip")!.textContent).toBe("Linked worktree");
  });
});

// Issue #504 (demo 04a/06a): once a repository's folder is deleted outside
// Uatu there is no `.git` left, so createWorktree is gone and the main row
// was chipped "Linked worktree". A missing row with registered worktrees
// under it is still their main checkout; one with none left is not claimed
// to be either kind of checkout.
describe("#504 a missing top-level row is never chipped a linked checkout", () => {
  test("a missing main workspace with registered worktrees keeps 'Main checkout'", () => {
    const { document, render, row } = setup();
    const main = row("atlas", "Atlas", false);
    const child = row("atlas-a", "feature/a", false);
    document.getElementById("workspaces")!.append(main, child);
    const workspaces: Workspace[] = [
      { id: "atlas", displayName: "Atlas", repositoryId: "r", running: false, availability: "missing" },
      { id: "atlas-a", parentId: "atlas", repositoryId: "r", branch: "feature/a", running: false, availability: "missing" },
    ];
    render(workspaces, new Map([["atlas", main], ["atlas-a", child]]));
    expect(main.querySelector(".chip")!.textContent).toBe("Main checkout");
  });

  test("a missing row with nothing under it carries no checkout chip at all", () => {
    const { document, render, row } = setup();
    const lone = row("atlas", "Atlas", false);
    document.getElementById("workspaces")!.append(lone);
    render([{ id: "atlas", displayName: "Atlas", running: false, availability: "missing" }], new Map([["atlas", lone]]));
    expect(lone.querySelector(".chip")).toBeNull();
    expect(lone.textContent).not.toContain("Linked worktree");
  });
});

describe("Bug 2 a running main checkout's title stays the link it is on main", () => {
  test("re-labels the existing <a> in place instead of replacing it with plain text", () => {
    const { document, render, row } = setup();
    const main = row("atlas", "Atlas", true);
    // row() gives a running row's title an <a href="/s/<id>/">; simulate
    // that here since this fixture's row() (unlike pages.ts's real row())
    // doesn't set one itself.
    main.querySelector("a")!.setAttribute("href", "/s/atlas/");
    document.getElementById("sessions")!.append(main);
    const workspaces: Workspace[] = [{ id: "atlas", displayName: "Atlas", branch: "main", running: true, createWorktree: true }, child];
    render(workspaces, new Map([["atlas", main], ["atlas-a", row("atlas-a", "feature/a", false)]]));
    const link = main.querySelector<HTMLAnchorElement>(".row-title a");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/s/atlas/");
    expect(link!.textContent).toBe("main");
    expect(main.querySelector(".chip")!.textContent).toBe("Main checkout");
  });

  test("a stopped main checkout's <strong> title is re-labeled the same way, never turned into a bare text node", () => {
    const { document, render, row } = setup();
    const main = row("atlas", "Atlas", true);
    // Stopped rows render a <strong>, not an <a> — swap the fixture's <a>
    // for one to mirror row()'s actual stopped-row shape.
    const strong = document.createElement("strong");
    strong.textContent = "Atlas";
    main.querySelector(".row-title")!.replaceChildren(strong);
    document.getElementById("sessions")!.append(main);
    const workspaces: Workspace[] = [{ id: "atlas", displayName: "Atlas", detached: true, running: false, createWorktree: true }, child];
    render(workspaces, new Map([["atlas", main], ["atlas-a", row("atlas-a", "feature/a", false)]]));
    const title = main.querySelector(".row-title strong");
    expect(title).not.toBeNull();
    expect(title!.textContent).toBe("Detached HEAD");
  });
});

describe("grouping and disclosure (unchanged behavior, sanity-checked alongside the W10 fix)", () => {
  test("children group under their parent and active repositories are never folded", () => {
    const { document, render, row } = setup();
    const main = row("atlas", "Atlas", true);
    const child = row("atlas-child", "feature/a", false);
    document.getElementById("sessions")!.append(main, child);
    const workspaces: Workspace[] = [
      { id: "atlas", displayName: "Atlas", branch: "main", running: true, createWorktree: true, repositoryId: "repo" },
      { id: "atlas-child", branch: "feature/a", running: false, parentId: "atlas", repositoryId: "repo" },
    ];
    render(workspaces, new Map([["atlas", main], ["atlas-child", child]]));
    expect(document.getElementById("sessions")!.contains(main)).toBe(true);
    expect(document.querySelector('[data-repository="atlas"]')!.contains(child)).toBe(true);
    expect(document.querySelectorAll("#workspaces > details").length).toBe(0);
  });
});

describe("rare actions fold into one More menu", () => {
  type Menu = { label: string; items: { label: string; danger?: boolean; divided?: boolean; choose: () => void }[] };
  const mounted = (workspaces: Workspace[], labels: Record<string, string[]>) => {
    const { document, row } = setup();
    const opened: Menu[] = [];
    const pressed: string[] = [];
    const render = createDashboardGroups(options => opened.push(options));
    const nodes = new Map(workspaces.map(workspace => {
      const node = row(workspace.id, workspace.branch ?? workspace.id, workspace.createWorktree === true);
      for (const label of labels[workspace.id] ?? []) {
        const button = document.createElement("button");
        button.textContent = label;
        if (label === "Delete worktree") button.className = "danger";
        button.addEventListener("click", () => { pressed.push(`${workspace.id}: ${label}`); });
        node.querySelector(".row-actions")!.append(button);
      }
      document.getElementById(workspace.running ? "sessions" : "workspaces")!.append(node);
      return [workspace.id, node] as const;
    }));
    render(workspaces, nodes);
    const press = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
    return { document, nodes, opened, pressed, press };
  };
  const shown = (node: Element) => [...node.querySelectorAll(".row-actions button")].map(button => button.textContent || button.getAttribute("aria-label"));

  test("every checkout's stay on its row, main and worktree alike, and each still runs its own action", () => {
    const page = mounted([
      { id: "atlas", displayName: "Atlas", branch: "main", repositoryId: "r", running: true, createWorktree: true },
      { id: "child", parentId: "atlas", branch: "topic", repositoryId: "r", running: true },
    ], { atlas: ["Open", "Stop", "Rename workspace"], child: ["Open", "Stop", "Delete worktree"] });
    expect(shown(page.document.querySelector(".dashboard-group-heading")!)).toEqual(["New worktree in main"]);
    expect(shown(page.nodes.get("atlas")!)).toEqual(["Open", "Stop", "More"]);
    expect(shown(page.nodes.get("child")!)).toEqual(["Open", "Stop", "More"]);
    page.press('[aria-label="More actions for Atlas"]');
    page.press('[aria-label="More actions for topic"]');
    expect(page.opened.map(menu => menu.items.map(item => [item.label, item.danger]))).toEqual([[["Rename workspace", false]], [["Delete worktree", true]]]);
    for (const menu of page.opened) menu.items[0]!.choose();
    expect(page.pressed).toEqual(["atlas: Rename workspace", "child: Delete worktree"]);
  });

  test("a lone checkout's More leads with what its narrow row hides, and only with that", () => {
    // The stylesheet's part, which has no layout here.
    let narrow = false;
    const original = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
    Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, writable: true, value: () => ({ display: narrow ? "none" : "block" }) });
    try {
      const page = mounted([{ id: "atlas", displayName: "Atlas", branch: "main", repositoryId: "r", running: true, createWorktree: true }], { atlas: ["Open", "Stop Atlas", "Rename workspace"] });
      page.document.querySelector('[aria-label="New worktree in main"]')!.textContent = "New worktree";
      page.press('[aria-label="More actions for Atlas"]');
      narrow = true;
      page.press('[aria-label="More actions for Atlas"]');
      expect(page.opened.map(menu => menu.items.map(item => item.label))).toEqual([["Rename workspace"], ["New worktree", "Stop Atlas", "Rename workspace"]]);
      page.opened[1]!.items[1]!.choose();
      expect(page.pressed).toEqual(["atlas: Stop Atlas"]);
    } finally {
      if (original) Object.defineProperty(globalThis, "getComputedStyle", original); else Reflect.deleteProperty(globalThis, "getComputedStyle");
    }
  });

  test("what takes something away comes last, after one line, Remove at the end", () => {
    const page = mounted([{ id: "atlas", displayName: "Atlas", branch: "main", running: false }], { atlas: ["Start and open", "Rename workspace", "Remove from UatuCode", "Copy path", "Delete worktree", "Assign credentials"] });
    page.press('[aria-label="More actions for Atlas"]');
    expect(page.opened[0]!.items.map(item => [item.label, item.divided])).toEqual([
      ["Rename workspace", false], ["Copy path", false], ["Assign credentials", false], ["Delete worktree", true], ["Remove from UatuCode", false],
    ]);
  });

  test("a missing checkout keeps its removal beside the warning, and nothing rare means no menu", () => {
    const page = mounted([
      { id: "gone", displayName: "Gone", branch: "main", running: false, availability: "missing" },
      { id: "other", displayName: "Other", branch: "main", repositoryId: "r", running: true, createWorktree: true },
      { id: "child", parentId: "other", branch: "topic", repositoryId: "r", running: true },
    ], { gone: ["Rename workspace", "Remove from UatuCode", "Retry refresh"], child: ["Open", "Stop"] });
    // One checkout is one row, so its menu is on it.
    expect(shown(page.nodes.get("gone")!)).toEqual(["Remove from UatuCode", "Retry refresh", "More"]);
    expect(shown(page.nodes.get("child")!)).toEqual(["Open", "Stop"]);
  });

  test("links say whose checkout they open, and an ordinary folder is not called a worktree", () => {
    const page = mounted([
      { id: "atlas", displayName: "Atlas", branch: "main", repositoryId: "r", running: true, createWorktree: true },
      { id: "child", parentId: "atlas", branch: "topic", repositoryId: "r", running: true },
      { id: "docs", displayName: "Docs", running: true },
    ], {});
    const link = (id: string) => page.nodes.get(id)!.querySelector("a")!;
    expect([link("atlas"), link("child"), link("docs")].map(node => [node.textContent, node.getAttribute("aria-label")])).toEqual([
      ["main", "Atlas: main (main checkout)"], ["topic", "Atlas: topic (worktree)"], ["Docs", "Docs: Folder"],
    ]);
    expect(page.nodes.get("docs")!.querySelector(".chip")).toBeNull();
  });
});

describe("a repository with one checkout is one row", () => {
  test("the row leads with the repository's name, then its branch, and carries the heading's actions", () => {
    const { document, render, row } = setup();
    const main = row("atlas", "Atlas", true);
    render([{ id: "atlas", displayName: "Atlas", branch: "main", running: true, createWorktree: true }], new Map([["atlas", main]]));
    const group = document.querySelector('[data-repository="atlas"]')!;
    expect(group.querySelector(".dashboard-group-heading")).toBeNull();
    expect(group.querySelectorAll(".row")).toHaveLength(1);
    expect(main.querySelector("h3 > a")!.textContent).toBe("Atlas");
    expect(main.querySelector(".row-branch")!.textContent).toBe("main");
    expect(main.querySelector(".chip")).toBeNull();
    expect(main.querySelector('.row-below [aria-label="New worktree in Atlas"]')).not.toBeNull();
  });
});
