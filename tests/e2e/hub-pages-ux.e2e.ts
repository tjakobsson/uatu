// The Hub's own pages: the dashboard's row actions and dialogs, the login
// form after a refusal, and what Settings and Add workspace name and offer.
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import type { Locator, Page } from "@playwright/test";

import { chooseMore, chooseNewWorktree, forgetHubWorkspace, registerHubFolder, signIn, test, expect } from "./hub-fixtures";
import { captureScreenshot } from "./evidence";
import { emulateDuoDevice } from "./duo-device";
import { cssInsets, DUO } from "./foldable-helpers";

test.use({ hubWorkspaces: ["alpha", "beta", "gamma"], hubCredentials: true, hubWorktrees: true });

// WCAG contrast of an element's text against its own background, or the
// nearest ancestor's when it is transparent. A canvas turns any CSS colour
// syntax into numbers.
async function contrast(locator: Locator): Promise<number> {
  return locator.evaluate(element => {
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (color: string) => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data;
    };
    const luminance = (data: Uint8ClampedArray) => {
      const [r, g, b] = [data[0]!, data[1]!, data[2]!].map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    let node: Element | null = element;
    let background = rgba("transparent");
    while (node && background[3] === 0) { background = rgba(getComputedStyle(node).backgroundColor); node = node.parentElement; }
    if (background[3] === 0) background = rgba(getComputedStyle(document.documentElement).backgroundColor);
    const [a, b] = [luminance(rgba(getComputedStyle(element).color)), luminance(background)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

const section = (page: Page, name: string) => page.locator("section.dashboard-repository", { has: page.getByRole("heading", { name, exact: true }) });

for (const size of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
  test(`${size.name}: the dashboard leads with Open, and asks in its own dialogs`, async ({ hub, hubContext }, info) => {
    const page = await hubContext.newPage();
    await page.setViewportSize(size);
    page.on("dialog", dialog => { throw new Error(`native dialog: ${dialog.message()}`); });
    await page.goto(`${hub.origin}/`);
    const alpha = section(page, "alpha");
    const open = alpha.getByRole("button", { name: "Open alpha", exact: true });
    await expect(open).toHaveClass(/primary/);
    // One checkout is one row, and its actions share the name's line. Rare
    // actions are in More alone; on a phone Stop and New worktree join them.
    const phone = size.width < 600;
    const middle = async (locator: Locator) => { const box = (await locator.boundingBox())!; return box.y + box.height / 2; };
    const link = alpha.getByRole("link", { name: "alpha: main (main checkout)", exact: true });
    await expect(link).toHaveText("alpha");
    await expect(alpha.locator(".row-branch")).toHaveText("main");
    await expect(alpha.locator(".row")).toHaveCount(1);
    // The end of the path tells folders apart, and stays when room is short.
    const place = alpha.locator(".row-path");
    await expect(place).toHaveAttribute("title", /\/alpha$/);
    expect(await place.locator(".row-path-name").evaluate(node => [node.textContent, node.scrollWidth <= node.clientWidth + 1])).toEqual(["/alpha", true]);
    expect(Math.abs(await middle(link) - await middle(open))).toBeLessThan(4);
    const more = alpha.getByRole("button", { name: "More actions for alpha", exact: true });
    expect(Math.abs(await middle(more) - await middle(open))).toBeLessThan(2);
    for (const name of ["Stop alpha", "New worktree in alpha"]) await expect(alpha.getByRole("button", { name, exact: true })).toBeVisible({ visible: !phone });
    // Nothing is assigned on this Hub, so no row spends a line on that.
    await expect(alpha).not.toContainText("credentials");
    await expect(alpha.getByRole("button", { name: /^(Rename|Remove)/ })).toHaveCount(0);
    expect((await alpha.boundingBox())!.height).toBeLessThan(phone ? 100 : 75);
    // A row's text keeps a readable width beside or above its actions.
    expect((await alpha.locator(".row-place").boundingBox())!.width).toBeGreaterThan(size.width < 600 ? 280 : 250);
    const tops = await page.locator(".hub-nav :is(a, button)").evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)));
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(10);
    // The masthead leaves the first row well above the fold.
    expect((await alpha.boundingBox())!.y).toBeLessThan(size.width < 600 ? 260 : 220);
    await captureScreenshot(page, info, `dashboard-${size.name}`);

    if (phone) await chooseMore(alpha, "Stop workspace");
    else await alpha.getByRole("button", { name: "Stop alpha", exact: true }).click();
    const stop = page.getByRole("dialog", { name: 'Stop workspace "alpha"?' });
    await expect(stop.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await expect(stop).toContainText("Its agents and terminals will stop. Your files stay as they are.");
    await page.keyboard.press("Escape");
    await expect(stop).toHaveCount(0);
    await expect(open).toBeVisible();
    if (phone) await expect(more).toBeFocused();

    // By keyboard: More opens on its first item, Escape comes back to it.
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: phone ? "New worktree" : "Rename workspace", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    if (phone) { await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown"); }
    await page.keyboard.press("Enter");
    const rename = page.getByRole("dialog", { name: 'Rename workspace "alpha"' });
    const field = rename.getByLabel("Workspace name");
    await expect(field).toBeFocused();
    // Escape keeps the name and the place.
    await field.fill("not this");
    await page.keyboard.press("Escape");
    await expect(rename).toHaveCount(0);
    await expect(more).toBeFocused();
    await expect(section(page, "alpha")).toBeVisible();
    await page.keyboard.press("Enter");
    if (phone) { await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown"); }
    await page.keyboard.press("Enter");
    await expect(field).toHaveValue("alpha");
    await field.fill("alpha docs");
    await page.keyboard.press("Enter");
    await expect(section(page, "alpha docs")).toBeVisible();
    // The repainted row gives the keyboard its control back.
    await expect(section(page, "alpha docs").getByRole("button", { name: "More actions for alpha docs", exact: true })).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The worker's hub keeps a new name between tests.
    const back = await hubContext.request.post(`${hub.origin}/api/hub/workspaces/alpha/display-name`, { headers: { Origin: hub.origin }, data: { displayName: "alpha" } });
    expect(back.ok(), await back.text()).toBe(true);
  });
}

test("stopping, starting and removing by keyboard keep the user's place, and a start asks nothing about credentials", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/`);
  const said = page.locator("#hub-announcement");
  const gammaPath = hub.workspaces.find(workspace => workspace.id === "gamma")!.path;
  await page.getByRole("button", { name: "Stop gamma", exact: true }).focus();
  await page.keyboard.press("Enter");
  const stop = page.getByRole("dialog", { name: 'Stop workspace "gamma"?' });
  await expect(stop.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  // The confirmed button is the workspace page's: filled, white on red.
  const confirm = stop.getByRole("button", { name: "Stop workspace", exact: true });
  expect(await confirm.evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color])).toEqual(["rgb(209, 36, 47)", "rgb(255, 255, 255)"]);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  // Its row, now stopped, has Start in the place of Open and Stop.
  const start = page.getByRole("button", { name: "Start and open gamma", exact: true });
  await expect(start).toBeFocused();
  await expect(said).toHaveText("gamma stopped");
  await expect(start).toHaveCSS("outline-style", "solid");

  // More leads to where credentials are assigned.
  await chooseMore(section(page, "gamma"), "Assign credentials");
  await expect(page).toHaveURL(`${hub.origin}/settings?assign=gamma#workspace-assignments`);
  // With none stored there is nothing to assign: it lands on storing one, and
  // the form follows, on that workspace.
  const generate = page.locator("#credentials-pane summary", { hasText: "Generate SSH key" });
  await expect(generate).toBeFocused();
  await expect(generate).toBeInViewport();
  await expect(page.locator("#workspace-assignments")).toBeHidden();
  const stored = await hubContext.request.post(`${hub.origin}/api/hub/credentials/token`, { headers: { Origin: hub.origin }, data: { name: "forge", host: "forge.example", token: "example-token", capabilities: ["https-git"] } });
  const { credential } = await stored.json() as { credential: { id: string } };
  await page.reload();
  const workspace = page.locator(".workspace-assignment-form select").first();
  await expect(workspace).toHaveValue("gamma");
  await expect(workspace).toBeFocused();
  await expect(workspace).toBeInViewport();
  await hubContext.request.post(`${hub.origin}/api/hub/credentials/${credential.id}/delete`, { headers: { Origin: hub.origin }, data: { confirm: true, unassign: true } });

  // The stopped page says the same, with the same link, and starts at once.
  await page.goto(`${hub.origin}/s/gamma/`);
  await expect(page.getByText("No credentials are assigned to it")).toBeVisible();
  await expect(page.getByRole("link", { name: "Assign credentials", exact: true })).toHaveAttribute("href", "/settings?assign=gamma#workspace-assignments");
  for (const name of ["Dashboard", "Settings"]) await expect(page.getByRole("link", { name, exact: true })).toHaveCSS("border-top-style", "solid");

  // A failed start leaves the user on Start, with the reason in the row.
  await page.goto(`${hub.origin}/`);
  await page.route(url => url.pathname === "/api/hub/sessions/gamma/start", route => route.fulfill({ status: 500, json: { error: "no free port" } }), { times: 1 });
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(section(page, "gamma").getByRole("alert")).toHaveText("no free port");
  await expect(section(page, "gamma").getByRole("button", { name: "Start and open gamma", exact: true })).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Removing takes the row away: focus goes to the list it was in.
  await chooseMore(section(page, "gamma"), "Remove from UatuCode");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(section(page, "gamma").getByRole("button", { name: "More actions for gamma", exact: true })).toBeFocused();
  await chooseMore(section(page, "gamma"), "Remove from UatuCode");
  await page.getByRole("dialog").getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start and open gamma", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Inactive", exact: true })).toBeFocused();
  // The worker's hub resets every workspace it started with, this one too.
  const back = await hubContext.request.post(`${hub.origin}/api/hub/workspaces`, { headers: { Origin: hub.origin }, data: { path: gammaPath } });
  expect(back.ok(), await back.text()).toBe(true);
});

test("Remove from UatuCode is last in More, after a line, and says what a running workspace needs first", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/`);
  const more = section(page, "alpha").getByRole("button", { name: "More actions for alpha", exact: true });
  await more.click();
  const menu = page.getByRole("menu", { name: "Actions for alpha" });
  const remove = menu.getByRole("menuitem", { name: "Remove from UatuCode", exact: true });
  await expect(menu.locator(":scope > *").last()).toHaveText("Remove from UatuCodeStop the workspace first");
  await expect(menu.locator(":scope > *").nth(-2)).toHaveRole("separator");
  await expect(remove).toBeDisabled();
  await expect(remove).toHaveAccessibleDescription("Stop the workspace first");
  // The keyboard reaches it and hears why; it does nothing.
  await page.keyboard.press("End");
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
});

test.describe("touch", () => {
  test.use({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
  for (const width of [390, 820]) {
    test(`${width}px: every action is a finger's size, and Stop keeps its distance from Open`, async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await page.setViewportSize({ width, height: 844 });
      for (const address of ["/", "/clone", "/settings"]) {
        await page.goto(`${hub.origin}${address}`);
        await expect(page.getByText("Loading…").filter({ visible: true })).toHaveCount(0);
        const small = await page.locator("main :is(button, summary, select, a[href]):visible").evaluateAll(nodes => nodes
          .map(node => ({ name: node.getAttribute("aria-label") || node.textContent, box: node.getBoundingClientRect() }))
          .filter(({ box }) => box.height < 44 || box.width < 44).map(({ name, box }) => `${name} ${box.width}x${box.height}`));
        expect(small, address).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), address).toBe(true);
      }
      await page.goto(`${hub.origin}/`);
      // A phone's row has Stop in More, away from Open.
      if (width === 390) return;
      const open = (await page.getByRole("button", { name: "Open beta", exact: true }).boundingBox())!;
      const stop = (await page.getByRole("button", { name: "Stop beta", exact: true }).boundingBox())!;
      expect(stop.x - (open.x + open.width)).toBeGreaterThanOrEqual(12);
    });
  }
});

test("Add workspace goes straight to a typed folder, up by its whole row, and creates without asking twice", async ({ hub, hubContext }, info) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-hub-add-")));
  await mkdir(path.join(root, "nested"));
  await mkdir(path.join(root, "closed"));
  const page = await hubContext.newPage();
  try {
    await page.goto(`${hub.origin}/clone`);
    const folder = page.getByLabel("Folder path", { exact: true });
    await expect(folder).not.toHaveValue("");
    const start = await folder.inputValue();
    // A path that is not there changes nothing but the message.
    await folder.fill(path.join(root, "absent"));
    await page.keyboard.press("Enter");
    const refusal = page.locator("#browser-error");
    await expect(refusal).toHaveText(`This folder does not exist: ${path.join(root, "absent")}`);
    await expect(folder).toHaveValue(path.join(root, "absent"));
    // Pressed with the pointer too, the field comes back to be corrected.
    const go = page.getByRole("button", { name: "Go to folder", exact: true });
    await go.click();
    await expect(folder).toBeFocused();
    await expect(folder).toHaveAccessibleDescription(/does not exist/);
    // One that is there but closed says so. Root reads every folder.
    if (process.getuid?.() !== 0) {
      await chmod(path.join(root, "closed"), 0o000);
      await folder.fill(path.join(root, "closed"));
      await go.click();
      await expect(refusal).toHaveText(`UatuCode may not read this folder: ${path.join(root, "closed")}`);
    }
    await rm(path.join(root, "closed"), { recursive: true });
    await folder.fill("");
    await expect(refusal).toBeHidden();
    await expect(folder).not.toHaveAttribute("aria-invalid");
    await go.click();
    await expect(refusal).toHaveText("Enter a folder path.");
    await expect(folder).toBeFocused();
    await expect(page.locator("[data-browse-target]").first()).toHaveText(start);
    await folder.fill(path.join(root, "nested"));
    await page.keyboard.press("Enter");
    await expect(page.locator("#browser-error")).toBeHidden();
    await expect(page.locator("[data-browse-target]").first()).toHaveText(path.join(root, "nested"));

    // An empty folder says so, and is itself what can be added.
    const browser = page.locator("#browser");
    await expect(browser).toContainText("No folders in here.");
    await browser.getByRole("button", { name: "Add workspace for nested", exact: true }).click();
    const adding = page.getByRole("dialog", { name: "Add workspace", exact: true });
    await expect(adding).toContainText(path.join(root, "nested"));
    await expect(adding.getByLabel("Workspace name")).toHaveValue("nested");
    await adding.getByRole("button", { name: "Cancel", exact: true }).click();

    // The far end of the row, well away from its words.
    const up = page.getByRole("link", { name: "Parent folder", exact: true });
    const box = (await up.boundingBox())!;
    expect(box.width).toBeGreaterThan(600);
    await up.click({ position: { x: box.width - 10, y: box.height / 2 } });
    await expect(folder).toHaveValue(root);
    await expect(up).toBeFocused();
    await expect(page.locator("#hub-announcement")).toHaveText(`Showing ${root}, 1 folder`);
    // Into a folder and out again by keyboard.
    await page.getByRole("link", { name: "nested", exact: true }).press("Enter");
    await expect(folder).toHaveValue(path.join(root, "nested"));
    await page.keyboard.press("Enter");
    await expect(folder).toHaveValue(root);
    // A folder's upkeep is in More, as on the dashboard: Remove red and last.
    // Of each section's buttons one is filled.
    const more = page.getByRole("button", { name: "More actions for nested", exact: true });
    await expect(page.getByRole("button", { name: /^(Rename|Remove) folder/ })).toHaveCount(0);
    await more.press("Enter");
    await expect(page.getByRole("menuitem")).toHaveText(["Rename folder", "Remove folder"]);
    await expect(page.getByRole("menuitem", { name: "Remove folder", exact: true })).toHaveCSS("color", "rgb(207, 34, 46)");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(more).toBeFocused();
    await more.click();
    await page.getByRole("menuitem", { name: "Rename folder", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Rename folder", exact: true }).getByLabel("Folder name")).toHaveValue("nested");
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    // Renamed, the focus is on the same row under its new name.
    await page.route("**/api/hub/folders/rename", async route => {
      const body = route.request().postDataJSON() as { path: string; name: string };
      const renamed = path.join(path.dirname(body.path), body.name);
      await rename(body.path, renamed);
      await route.fulfill({ json: { path: renamed } });
    });
    for (const [from, to] of [["nested", "renamed"], ["renamed", "nested"]] as const) {
      await page.getByRole("button", { name: `More actions for ${from}`, exact: true }).click();
      await page.getByRole("menuitem", { name: "Rename folder", exact: true }).click();
      await page.getByRole("dialog", { name: "Rename folder", exact: true }).getByLabel("Folder name").fill(to);
      await page.keyboard.press("Enter");
      await expect(page.getByRole("button", { name: `More actions for ${to}`, exact: true })).toBeFocused();
    }
    await expect(page.locator(".add-section button.primary")).toHaveText(["Add workspace", "Create workspace", "Clone"]);

    await captureScreenshot(page, info, "add-workspace-folder");

    // The folder in view goes away while something is made in it: its parent
    // comes up, and the path says so.
    await mkdir(path.join(root, "vanishing"));
    await folder.fill(path.join(root, "vanishing"));
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-browse-target]").first()).toHaveText(path.join(root, "vanishing"));
    await page.route("**/api/hub/folders/create", async route => {
      await rm(path.join(root, "vanishing"), { recursive: true });
      await route.fulfill({ json: {} });
    });
    await page.getByLabel("New folder name").fill("late");
    await page.getByRole("button", { name: "Create folder only", exact: true }).click();
    await expect(refusal).toContainText("no longer available. Showing its parent");
    await expect(folder).toHaveValue(root);
    await page.unroute("**/api/hub/folders/create");

    // The typed name is not asked for again, and the action in focus opens the
    // new workspace; Create stopped leaves it stopped.
    // A name that cannot be used is refused at that field, before any dialog.
    const newName = page.getByLabel("New folder name");
    const create = page.getByRole("button", { name: "Create workspace", exact: true });
    const problem = page.locator("#new-folder-error");
    const refused = async (name: string, reason: string | RegExp) => {
      await newName.fill(name);
      await create.click();
      await expect(problem).toHaveText(reason);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(newName).toBeFocused();
      await expect(newName).toHaveAttribute("aria-invalid", "true");
      await expect(newName).toHaveAccessibleDescription(reason);
    };
    await refused("", "Enter a name for the folder.");
    for (const name of ["a/b", ".hidden"]) await refused(name, /^Use a plain folder name/);
    await refused("nested", /^"nested" is already in this folder/);
    // Under the field, with no button between, on a phone too.
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const [field, reason] = [(await newName.boundingBox())!, (await problem.boundingBox())!];
      expect(reason.y - field.y - field.height, `${width}px`).toBeLessThan(16);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await newName.fill("atlas demo");
    await expect(problem).toBeHidden();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Create workspace", exact: true });
    await expect(dialog).toContainText(path.join(root, "atlas demo"));
    await expect(dialog.getByLabel("Folder name", { exact: true })).toBeHidden();
    await expect(dialog.getByLabel("Workspace name")).toBeHidden();
    await expect(dialog.getByRole("button", { name: "Create and open", exact: true })).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Create and open", exact: true })).toHaveClass(/primary/);
    await captureScreenshot(page, info, "create-workspace");
    await dialog.getByRole("button", { name: "Create stopped", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("#browser-status")).toHaveText('"atlas demo" was added. It is stopped; press Start and open to use it.');
    await expect(page.getByRole("button", { name: "Start and open atlas demo", exact: true })).toBeFocused();

    // A name only the Hub can refuse (a file has it) brings its field back.
    await writeFile(path.join(root, "taken"), "");
    await newName.fill("taken");
    await create.click();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toBeVisible();
    const name = dialog.getByLabel("Folder name", { exact: true });
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    // A refused workspace name is said at that field, though it was folded away.
    await name.fill("n".repeat(65));
    await page.keyboard.press("Enter");
    const workspaceName = dialog.getByLabel("Workspace name", { exact: true });
    await expect(workspaceName).toBeFocused();
    await expect(workspaceName).toHaveAccessibleDescription("The workspace name must be at most 64 characters");
    await expect(name).not.toHaveAttribute("aria-invalid");
    // What is no field's fault marks none, and leaves the focus on the action.
    await page.route("**/api/hub/workspaces/create", route => route.fulfill({ status: 500, json: { error: "workspace registration failed" } }));
    await dialog.getByRole("button", { name: "Create stopped", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("workspace registration failed");
    await expect(dialog.getByRole("button", { name: "Create stopped", exact: true })).toBeFocused();
    await expect(dialog.locator("[aria-invalid]")).toHaveCount(0);
    await page.unroute("**/api/hub/workspaces/create");
    await name.fill("second demo");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/s\/second-demo\//);
  } finally {
    // The Hub outlives this test, and so would its workspaces.
    const { workspaces } = await hubContext.request.get(`${hub.origin}/api/hub/state`).then(response => response.json()) as { workspaces: { id: string; path: string }[] };
    for (const { id } of workspaces.filter(entry => entry.path.startsWith(root))) {
      for (const step of ["sessions/ID/stop", "workspaces/ID/forget"]) await hubContext.request.post(`${hub.origin}/api/hub/${step.replace("ID", id)}`, { headers: { Origin: hub.origin } });
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("a refused sign-in keeps the user name and puts the caret in the password", async ({ hub, browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${hub.origin}/login`);
  for (const name of [hub.user.name, "nobody-here"]) {
    await page.getByLabel("User").fill(name);
    await page.getByLabel("Password").fill("wrong");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toHaveText("Wrong user name or password.");
    await expect(page.getByLabel("User")).toHaveValue(name);
    await expect(page.getByLabel("Password")).toBeFocused();
    await expect(page.getByLabel("Password")).toHaveValue("");
    await expect(page.getByLabel("Password")).toHaveAccessibleDescription("Wrong user name or password.");
  }
  await context.close();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`${colorScheme}: Settings names its fields, keeps navigation still, and reads at 4.5:1`, async ({ hub, hubContext }, info) => {
    const page = await hubContext.newPage();
    await page.emulateMedia({ colorScheme });
    const links = () => page.locator(".hub-nav a").evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().x)));
    await page.goto(`${hub.origin}/`);
    const before = await links();
    // The answers stand in for a store that is down, then back.
    let available = false;
    let configured: string | null = null;
    await page.route(url => url.pathname === "/api/hub/settings/workspace-defaults", route => {
      if (route.request().method() === "POST") configured = route.request().postDataJSON().defaultWorkspaceParent;
      return route.fulfill(available
        ? { json: { configured, effective: "/srv", configuredAvailable: true } }
        : { status: 503, json: { error: "unavailable" } });
    });
    await page.goto(`${hub.origin}/settings`);
    await expect(page.getByRole("button", { name: "Manage notifications", exact: true })).toBeVisible();
    expect(await links()).toEqual(before);

    await page.getByText("Import SSH private key", { exact: true }).click();
    await page.getByText("Paste a private key instead").click();
    await expect(page.getByRole("textbox", { name: "SSH private key" })).toBeVisible();
    await page.getByText("Import OpenPGP private key", { exact: true }).click();
    await expect(page.getByRole("textbox", { name: "OpenPGP private key" })).toBeVisible();

    const parent = page.getByLabel("Default workspace parent");
    const defaults = page.locator("#workspace-defaults-status");
    await expect(defaults).toHaveText("The Hub could not load this setting, so it cannot be changed right now.");
    await expect(parent).toBeDisabled();
    await expect(page.getByRole("button", { name: "Save default parent" })).toBeDisabled();
    // A retry that did not help says so, and what still works.
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(defaults).toContainText("the Hub still could not answer");
    await expect(defaults).toContainText("You can still add workspaces");
    await expect(retry).toBeFocused();
    available = true;
    await page.keyboard.press("Enter");
    await expect(parent).toBeEnabled();
    await expect(parent).toBeFocused();
    // With no default saved there is nothing to clear.
    const clear = page.getByRole("button", { name: "Clear", exact: true });
    await expect(defaults).toContainText("No default configured");
    await expect(clear).toBeDisabled();
    await parent.fill("/srv/workspaces");
    await page.getByRole("button", { name: "Save default parent" }).click();
    await expect(defaults).toContainText("Configured default");
    await clear.click();
    await expect(defaults).toContainText("No default configured");
    await expect(clear).toBeDisabled();
    await expect(parent).toBeFocused();
    // An example does not look like a value.
    await expect(parent).toHaveAttribute("placeholder", /^e\.g\. /);
    await expect(parent).toHaveCSS("font-weight", "400");
    // A disclosure opens anywhere along its row.
    const generate = page.locator("details", { has: page.locator("#ssh-generate-form") });
    const summary = generate.locator("summary");
    const row = (await summary.boundingBox())!;
    expect(row.height).toBeGreaterThanOrEqual(24);
    await summary.click({ position: { x: row.width - 5, y: 3 } });
    await expect(generate).toHaveAttribute("open", "");
    await expect(generate.getByLabel("Passphrase (required)", { exact: true })).toBeVisible();

    expect(await contrast(page.getByRole("button", { name: "Save default parent" }))).toBeGreaterThanOrEqual(4.5);
    await captureScreenshot(page, info, `settings-${colorScheme}`);

    await page.goto(`${hub.origin}/clone`);
    for (const heading of ["Open an existing folder", "Create a workspace", "Clone a repository"]) {
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    }
    await page.getByText("More options", { exact: true }).click();
    for (const label of ["Folder path", "New folder name", "Git URL", "Folder name (optional", "Workspace name (optional"]) {
      await expect(page.getByLabel(label).first()).toBeVisible();
    }
    await expect(page.locator("#browser .chip").first()).toBeVisible();
    for (const chip of await page.locator("#browser .chip").all()) {
      expect(await contrast(chip)).toBeGreaterThanOrEqual(4.5);
      expect(await chip.evaluate(node => Number.parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(11);
    }
    await captureScreenshot(page, info, `add-workspace-${colorScheme}`);
  });
}

for (const size of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
  test(`${size.name}: every dialog has one look: a small title, the middle of the screen, the action last at the right`, async ({ hub, hubContext }, info) => {
    const page = await hubContext.newPage();
    await page.setViewportSize(size);
    const look = async (name: string) => {
      const dialog = page.getByRole("dialog");
      await expect(dialog).toHaveCount(1);
      // Read in one step: a live refresh may draw the dialog's content anew.
      const read = () => dialog.evaluate((node, width) => {
        // The worktree dialog keeps its content in a shadow tree.
        const content = [...node.querySelectorAll("*")].find(child => child.shadowRoot)?.shadowRoot ?? node;
        const heading = getComputedStyle(content.querySelector("h2")!);
        const last = [...content.querySelectorAll("button")].filter(button => button.getClientRects().length > 0).at(-1)!;
        const box = node.getBoundingClientRect();
        const action = last.getBoundingClientRect();
        return { style: `${heading.fontSize} ${heading.fontWeight}`, width: Math.round(box.width), centre: Math.abs(box.x + box.width / 2 - width / 2) < 2, right: Math.round(box.right - action.right), bottom: Math.round(box.bottom - action.bottom), height: Math.round(action.height), radius: getComputedStyle(node).borderTopLeftRadius, top: box.y, tall: box.height };
      }, size.width);
      const measured = await read();
      await captureScreenshot(page, info, `dialog-${name}-${size.name}`);
      return measured;
    };
    const shared = ({ top, tall, ...rest }: Awaited<ReturnType<typeof look>>) => rest;
    const middle = ({ top, tall }: Awaited<ReturnType<typeof look>>) => Math.abs(top + tall / 2 - size.height / 2);

    await page.goto(`${hub.origin}/`);
    if (size.width < 600) await chooseMore(section(page, "alpha"), "Stop workspace");
    else await page.getByRole("button", { name: "Stop alpha", exact: true }).click();
    const stop = await look("stop");
    expect(middle(stop)).toBeLessThan(2);
    await page.keyboard.press("Escape");
    await chooseNewWorktree(page, "alpha");
    await page.getByRole("menuitem", { name: "Add existing worktree", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("already in UatuCode");
    const existing = await look("add-existing");
    expect(shared(existing)).toEqual(shared(stop));
    expect(middle(existing)).toBeLessThan(2);
    await page.keyboard.press("Escape");
    await chooseNewWorktree(page, "alpha");
    await page.getByRole("menuitem", { name: "From a new branch", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const branch = dialog.getByRole("combobox");
    await expect(branch).toHaveValue("main");
    expect(shared(await look("new-worktree"))).toEqual(shared(stop));
    // The list opens under the field without moving it.
    const before = (await branch.boundingBox())!;
    await branch.click();
    await expect(dialog.getByRole("option", { name: /^main/ })).toBeVisible();
    expect((await branch.boundingBox())!.y).toBeCloseTo(before.y, 0);
    const open = (await dialog.boundingBox())!;
    expect(open.y + open.height).toBeLessThanOrEqual(size.height);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    await page.goto(`${hub.origin}/settings`);
    await page.getByRole("button", { name: "Manage notifications", exact: true }).click();
    const notifications = await look("notifications");
    expect(shared(notifications)).toEqual(shared(stop));
    expect(middle(notifications)).toBeLessThan(2);
    await expect(page.getByRole("dialog").getByRole("group", { name: "Notify me about" })).toBeVisible();
  });
}

test("a dot folder that is a workspace is offered to start, not to add", async ({ hub, hubContext }) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-dot-")));
  const folder = path.join(root, ".settings");
  await mkdir(folder);
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/clone`);
  const id = await registerHubFolder(page, folder);
  try {
    await page.getByLabel("Folder path", { exact: true }).fill(folder);
    await page.keyboard.press("Enter");
    const current = page.locator("[data-current-folder]");
    await expect(current).toContainText("This folder is a workspace");
    await expect(current.getByRole("button", { name: /^Start and open/ })).toBeVisible();
  } finally {
    await forgetHubWorkspace(page, id);
    await rm(root, { recursive: true, force: true });
  }
});

test("a list of credentials that could not be read is not called empty", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  const answered = page.waitForResponse("**/api/hub/credentials");
  await page.route("**/api/hub/credentials", route => route.fulfill({ status: 503, json: { error: "busy" } }));
  await page.goto(`${hub.origin}/clone`);
  await answered;
  const clone = page.getByRole("region", { name: "Clone a repository", exact: true });
  await clone.getByLabel("Git URL").fill("https://forge.example/one/two.git");
  await expect(clone.getByRole("button", { name: "Clone", exact: true })).toBeEnabled();
  await clone.getByText("More options").click();
  await expect(clone.getByLabel("Folder name (optional")).toBeVisible();
  await expect(page.locator("#clone-no-credentials")).toBeHidden();
});

test("cloning asks for a URL first, offers only credentials there are, and leads to its folder", async ({ hub, hubContext }, info) => {
  const page = await hubContext.newPage();
  const post = async (address: string, data: object) => {
    const response = await hubContext.request.post(`${hub.origin}${address}`, { headers: { Origin: hub.origin }, data });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  await page.goto(`${hub.origin}/clone`);
  const clone = page.getByRole("region", { name: "Clone a repository", exact: true });
  const url = clone.getByLabel("Git URL");
  const submit = clone.getByRole("button", { name: "Clone", exact: true });
  const options = clone.getByText("More options");
  // The whole task without a disclosure: URL, Clone, destination, start.
  await url.focus();
  for (const next of [submit, clone.getByRole("link", { name: "Change folder", exact: true }), clone.getByLabel("Start after clone")]) {
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  }
  // Clone without a URL asks for one, where it goes.
  const missing = clone.getByRole("alert").filter({ hasText: "Enter the URL of the repository to clone." });
  await submit.click();
  await expect(missing).toBeVisible();
  await expect(url).toBeFocused();
  await expect(clone.locator("#clone-panel")).toBeHidden();
  await captureScreenshot(page, info, "clone-without-url");
  await page.keyboard.type("h");
  await expect(missing).toBeHidden();
  // One that is refused leaves the focus with it as well.
  await url.fill("https://");
  await submit.click();
  await expect(clone.locator("#clone-form-error")).toBeVisible();
  await expect(url).toBeFocused();
  // A folder name that is refused is refused at its own field.
  await url.fill("https://forge.example/a/b.git");
  await options.click();
  const folderName = clone.getByLabel("Folder name");
  await folderName.fill("a/b");
  await options.click();
  await submit.click();
  await expect(folderName).toBeFocused();
  await expect(folderName).toHaveAccessibleDescription("checkout folder name must be a single folder name");
  await expect(clone.locator("#clone-folder-error")).toBeInViewport({ ratio: 1 });
  await expect(clone.locator("#clone-form-error")).toBeHidden();
  await folderName.fill("ab");
  await expect(clone.locator("#clone-folder-error")).toBeHidden();
  await page.reload();
  await options.click();
  await expect(clone.getByLabel("Folder name")).toBeVisible();
  await expect(clone.getByRole("combobox")).toHaveCount(0);
  await expect(clone).toContainText("No credentials are stored on this Hub.");
  await expect(clone.locator("[data-shared-uid-warning]")).toBeHidden();

  // The folder is chosen in one place; the link goes there.
  await clone.getByRole("link", { name: "Change folder", exact: true }).click();
  const folder = page.getByLabel("Folder path", { exact: true });
  await expect(folder).toBeFocused();
  await expect(folder).toBeInViewport();
  expect(await folder.evaluate((node: HTMLInputElement) => node.selectionEnd! - node.selectionStart! === node.value.length)).toBe(true);

  const { credential } = await post("/api/hub/credentials/token", { name: "forge", host: "forge.example", token: "example-token", capabilities: ["https-git"] });
  try {
    await page.reload();
    await url.fill("https://elsewhere.example/a/b.git");
    await expect(options).toHaveText("More options");
    await url.fill("https://forge.example/a/b.git");
    await expect(options).toHaveText("More options1 stored credential fits this URL");
    await options.click();
    await expect(clone.getByLabel("Clone credential")).toBeVisible();
    // The credential notice belongs to Clone, whose fields it is about, and
    // comes with the first stored credential.
    await expect(clone.locator("[data-shared-uid-warning]")).toBeVisible();
    await expect(page.locator("[data-shared-uid-warning]")).toHaveCount(1);
    await expect(clone.getByLabel("Workspace authentication")).toBeVisible();
    // A token signs nothing, so there is no list for it.
    await expect(clone.getByLabel("Commit signing")).toBeHidden();
    await captureScreenshot(page, info, "clone-options");
    // A finished clone empties the form, and with it what is said of its URL.
    await page.route("**/api/hub/clone-jobs", route => route.fulfill({ json: { jobId: "done" } }));
    await page.route("**/api/hub/clone-jobs/done/events", route => route.fulfill({ contentType: "text/event-stream", body: 'event: result\ndata: {"status":"succeeded","running":false}\n\n' }));
    await submit.click();
    await expect(clone.locator("#clone-phase")).toContainText("Workspace added.");
    await expect(url).toHaveValue("");
    await expect(options).toHaveText("More options");
    await page.locator("#browser").getByRole("button", { name: /^Add workspace for/ }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add workspace", exact: true });
    await dialog.getByText("Credentials (optional)").click();
    await expect(dialog.getByRole("combobox")).toHaveCount(1);
  } finally {
    await post(`/api/hub/credentials/${credential.id}/delete`, { confirm: true, unassign: true });
  }
});

test("a list refreshed as a clone ends does not take back the folder just opened", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-browse-")));
  await mkdir(path.join(root, "inner"));
  let end = (): void => {};
  const ended = new Promise<void>(resolve => { end = resolve; });
  await page.route("**/api/hub/clone-jobs", route => route.fulfill({ json: { jobId: "slow" } }));
  await page.route("**/api/hub/clone-jobs/slow/events", async route => {
    await ended;
    await route.fulfill({ contentType: "text/event-stream", body: 'event: result\ndata: {"status":"cancelled","running":false}\n\n' });
  });
  try {
    await page.goto(`${hub.origin}/clone`);
    await page.getByLabel("Folder path", { exact: true }).fill(root);
    await page.keyboard.press("Enter");
    const destination = page.locator("#clone-form [data-browse-target]");
    await expect(destination).toHaveText(root);
    await page.getByLabel("Git URL").fill("https://forge.example/a/b.git");
    await page.locator("#clone-form").getByRole("button", { name: "Clone", exact: true }).click();
    await expect(page.locator("#clone-panel")).toBeVisible();
    // The folder opened is slow to answer, the first look at the one left slower still.
    let looks = 0;
    let refreshed = (): void => {};
    const late = new Promise<void>(resolve => { refreshed = resolve; });
    await page.route("**/api/hub/browse?*", async route => {
      const asked = new URL(route.request().url()).searchParams.get("path");
      const response = await route.fetch();
      const first = asked === root && looks++ === 0;
      await new Promise(resolve => setTimeout(resolve, first ? 1200 : asked === root ? 0 : 300));
      await route.fulfill({ response });
      if (first) refreshed();
    });
    await page.locator("#browser [data-folder]", { hasText: "inner" }).getByRole("link").first().click();
    end();
    await late;
    await expect(destination).toHaveText(path.join(root, "inner"));
    await page.waitForTimeout(500);
    await expect(destination).toHaveText(path.join(root, "inner"));
  } finally {
    await page.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const size of [{ name: "desktop", width: 1440, height: 900 }, { name: "Duo, folded on its side", width: 905, height: 621 }, { name: "phone", width: 390, height: 844 }]) {
  test(`${size.name}: a clone shows itself as it runs, and its failure is said at the address`, async ({ hub, hubContext }, info) => {
    const page = await hubContext.newPage();
    await page.setViewportSize(size);
    await page.goto(`${hub.origin}/clone`);
    const clone = page.getByRole("region", { name: "Clone a repository", exact: true });
    const url = clone.getByLabel("Git URL");
    const panel = clone.locator("#clone-panel");
    const phase = clone.locator("#clone-phase");
    const problem = clone.locator("#clone-form-error");
    // Into a folder of the test's own.
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-clone-")));
    await page.getByLabel("Folder path", { exact: true }).fill(root);
    await page.keyboard.press("Enter");
    await expect(clone.locator("[data-browse-target]")).toHaveText(root);

    // What Git could only read as a path, with nothing there, starts nothing.
    await url.fill("not a url");
    await page.keyboard.press("Enter");
    await expect(problem).toContainText("This is not a Git address");
    await expect(problem).toBeInViewport({ ratio: 1 });
    await expect(url).toBeFocused();
    await expect(url).toHaveAttribute("aria-invalid", "true");
    await expect(panel).toBeHidden();
    await captureScreenshot(page, info, `clone-refused-${size.width}`);

    // A host that takes the connection and says nothing keeps a clone running.
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => { sockets.add(socket); socket.on("error", () => {}); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = `git://127.0.0.1:${(server.address() as net.AddressInfo).port}/quiet.git`;
    const within = () => panel.evaluate(node => { const box = node.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight + 1; });
    try {
      await url.fill(address);
      await expect(problem).toBeHidden();
      await page.keyboard.press("Enter");
      await expect(phase).toHaveText("Cloning…");
      await expect(panel).toBeFocused();
      await expect.poll(within).toBe(true);
      await expect(clone.getByText("Available for any Git or SSH prompt.")).toBeVisible();
      await captureScreenshot(page, info, `clone-running-${size.width}`);
      await clone.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(phase).toHaveText("Clone cancelled.");
      await expect(phase).not.toHaveCSS("color", "rgb(207, 34, 46)");
      await expect(panel).toBeFocused();
      await expect(clone.getByText("Available for any Git or SSH prompt.")).toBeHidden();
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }

    // Nobody listens there now: Git says so, and so does the field.
    await url.press("Enter");
    await expect(phase).toHaveText("Clone failed.");
    await expect(phase).toHaveCSS("color", "rgb(207, 34, 46)");
    await expect(problem).toHaveText("The host in this address did not answer. Check the address.");
    await expect(url).toBeFocused();
    await expect(url).toHaveAttribute("aria-invalid", "true");
    await expect(url).toHaveValue(address);
    await expect(url).toBeInViewport({ ratio: 1 });
    await expect(problem).toBeInViewport({ ratio: 1 });
    await expect(clone.getByText("Available for any Git or SSH prompt.")).toBeHidden();
    await captureScreenshot(page, info, `clone-failed-${size.width}`);
    await rm(root, { recursive: true, force: true });
  });
}

for (const input of ["mouse", "touch"] as const) {
  test(`${input}: a credential's purposes and Start after clone are whole rows to press`, async ({ hub, browser }) => {
    const context = await browser.newContext({ viewport: { width: input === "touch" ? 820 : 1440, height: 1180 }, hasTouch: input === "touch" });
    try {
      const page = await context.newPage();
      await signIn(page, hub);
      await page.goto(`${hub.origin}/settings`);
      const token = page.locator("details", { has: page.locator("#token-form") });
      const press = async (label: Locator) => {
        const tick = label.getByRole("checkbox");
        const box = (await label.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(input === "touch" ? 44 : 36);
        const square = (await tick.boundingBox())!;
        expect(Math.abs(square.y + square.height / 2 - (box.y + box.height / 2))).toBeLessThan(1);
        const before = await tick.isChecked();
        // The row's lower right corner, away from the square and the words' line.
        const position = { x: box.width - 3, y: box.height - 3 };
        await (input === "touch" ? label.tap({ position }) : label.click({ position }));
        await expect(tick).toBeChecked({ checked: !before });
      };
      await token.locator("summary").click();
      for (const label of await token.locator(".choice-row label").all()) await press(label);
      await page.goto(`${hub.origin}/clone`);
      await press(page.locator("label", { hasText: "Start after clone" }));
    } finally { await context.close(); }
  });
}

test("every row has its actions in the same columns, worktrees and stopped workspaces included", async ({ hub, hubContext }, info) => {
  const page = await hubContext.newPage();
  const post = async (address: string, data: object = {}) => {
    const response = await hubContext.request.post(`${hub.origin}${address}`, { headers: { Origin: hub.origin }, data });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const { checkout } = await post("/api/hub/worktrees/create", { sourceWorkspaceId: "alpha", mode: "new-branch", branch: "columns/a-rather-long-branch-name", base: { kind: "local", ref: "main" } });
  await post(`/api/hub/sessions/${checkout.workspaceId}/start`);
  await post("/api/hub/sessions/gamma/stop");
  try {
    for (const { width, wide } of [{ width: 1440, wide: true }, { width: 800, wide: true }, { width: 390, wide: false }]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${hub.origin}/`);
      const row = (id: string) => page.locator(`.workspace-row[data-workspace="${id}"]`);
      const ids = ["alpha", checkout.workspaceId as string, "beta"];
      await expect(row("gamma")).toBeVisible();
      const edges = async (locator: Locator) => { const box = (await locator.boundingBox())!; return [Math.round(box.x), Math.round(box.x + box.width)] as const; };
      const first = async (id: string) => edges(row(id).locator("button.primary"));
      const open = await first("beta");
      const more = await edges(row("beta").getByRole("button", { name: /^More actions/ }));
      const near = (a: readonly number[], b: readonly number[]) => a.forEach((value, i) => expect(Math.abs(value - b[i]!), `${width}: ${a} / ${b}`).toBeLessThanOrEqual(1));
      for (const id of ids) {
        near(await first(id), open);
        near(await edges(row(id).getByRole("button", { name: /^More actions/ })), more);
        await expect(row(id).getByRole("button", { name: /^Stop / })).toBeVisible({ visible: wide });
      }
      if (wide) {
        const stop = await edges(row("beta").getByRole("button", { name: "Stop beta", exact: true }));
        for (const id of ids) near(await edges(row(id).getByRole("button", { name: /^Stop / })), stop);
        // Start and open takes the place of the two, and a repository's New
        // worktree the place it has in a row.
        near(await first("gamma"), [open[0], stop[1]]);
        near(await edges(section(page, "alpha").getByRole("button", { name: "New worktree in alpha", exact: true })), await edges(page.getByRole("button", { name: "New worktree in beta", exact: true })));
      }
      near(await edges(row("gamma").getByRole("button", { name: /^More actions/ })), more);
      // The repository's rows are in an outline that ends before the next one.
      const group = (await section(page, "alpha").boundingBox())!;
      const next = (await section(page, "beta").boundingBox())!;
      expect(next.y - (group.y + group.height)).toBeGreaterThanOrEqual(8);
      expect(group.x).toBeGreaterThan(next.x + 4);
      await expect(section(page, "alpha")).toHaveCSS("border-left-style", "solid");
      await captureScreenshot(page, info, `dashboard-columns-${width}`);
    }
    // The main checkout's Stop is in its More on a phone, like any other's.
    await chooseMore(page.locator('.workspace-row[data-workspace="alpha"]'), "Stop workspace");
    await expect(page.getByRole("dialog", { name: 'Stop workspace "alpha"?' })).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await post(`/api/hub/sessions/${checkout.workspaceId}/stop`);
    await post("/api/hub/worktrees/delete", { sourceWorkspaceId: "alpha", reference: checkout.reference, confirm: true });
    await post("/api/hub/sessions/gamma/start");
  }
});

test("the dashboard uses a desktop's width, and a path fits its row", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  for (const width of [1440, 1024, 800]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${hub.origin}/`);
    const alpha = section(page, "alpha");
    await expect(alpha).toBeVisible();
    expect((await alpha.boundingBox())!.width).toBeGreaterThan(Math.min(width - 60, 980));
    expect(await alpha.locator(".row-path-parents").evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

test("the add and create dialogs lead with opening, on one line on a phone", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${hub.origin}/clone`);
  await page.getByLabel("New folder name").fill("not made");
  await page.keyboard.press("Enter");
  const oneLine = async (name: string, labels: string[]) => {
    const dialog = page.getByRole("dialog", { name, exact: true });
    const buttons = dialog.locator(".dialog-actions button");
    await expect(buttons).toHaveText(labels);
    await expect(buttons.last()).toHaveClass(/primary/);
    expect(new Set(await buttons.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))).size).toBe(1);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  };
  await oneLine("Create workspace", ["Cancel", "Create stopped", "Create and open"]);
  await page.locator("#browser").getByRole("button", { name: /^Add workspace for/ }).first().click();
  await oneLine("Add workspace", ["Cancel", "Add stopped", "Add and open"]);
});

for (const { name, size } of [{ name: "iPhone Duo, folded on its side", size: null }, { name: "a short desktop window", size: { width: 1280, height: 600 } }]) {
  test(`${name}: brand and navigation share one line, and the build is at the end`, async ({ hub, hubContext }, info) => {
    const page = await hubContext.newPage();
    if (size) await page.setViewportSize(size);
    else { await emulateDuoDevice(page); await page.setViewportSize(DUO.foldedLandscape.viewport); }
    const places: number[][] = [];
    for (const address of ["/", "/clone", "/settings"]) {
      await page.goto(`${hub.origin}${address}`);
      const middles = await page.locator(".hub-header, .hub-nav :is(a, button)").evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return box.top + box.height / 2; }));
      expect(middles).toHaveLength(5);
      expect(Math.max(...middles) - Math.min(...middles), address).toBeLessThan(3);
      places.push(await page.locator(".hub-nav a").evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().x))));
    }
    expect(places[1]).toEqual(places[2]!);
    expect(places[0]).toEqual(places[1]!);
    await page.goto(`${hub.origin}/`);
    await expect(page.locator("#hub-version")).toHaveText(/\S/);
    const version = (await page.locator("#hub-version").boundingBox())!;
    const last = (await page.locator(".pane").last().boundingBox())!;
    expect(version.y).toBeGreaterThan(last.y + last.height);
    expect((await page.locator(".pane").first().boundingBox())!.y).toBeLessThan(size ? 100 : 130);
    await captureScreenshot(page, info, `short-window-${size ? "desktop" : "duo"}`);
  });
}

for (const name of ["folded", "foldedLandscape", "unfoldedLandscape", "unfoldedPortrait"] as const) {
  test.describe(`iPhone Duo, ${name}`, () => {
    test.use({ viewport: DUO[name].viewport, screen: DUO[name].viewport, hasTouch: true, isMobile: true });
    test("nothing on a Hub page can be pressed under the home indicator, wherever it is scrolled", async ({ hub, hubContext, browser }) => {
      const { width, height } = DUO[name].viewport;
      const inset = cssInsets(DUO[name]).bottom;
      const check = async (page: Page, address: string) => {
        await page.goto(`${hub.origin}${address}`);
        await expect(page.getByText("Loading…").filter({ visible: true })).toHaveCount(0);
        // More than the screen holds, so every page scrolls.
        await page.evaluate(() => { const more = document.querySelector(".pane")!; for (let i = 0; i < 12; i++) more.after(more.cloneNode(true)); });
        const found = await page.evaluate(async ({ width, height, inset }) => {
          const under: string[] = [];
          for (let top = 0; top <= document.documentElement.scrollHeight - innerHeight; top += 37) {
            scrollTo(0, top);
            for (let x = 4; x < width; x += 24) for (const y of [height - inset + 1, height - 14, height - 2]) {
              const hit = document.elementFromPoint(x, y);
              if (hit && hit !== document.body && hit !== document.documentElement) under.push(`${top}: ${hit.tagName} ${hit.textContent?.slice(0, 20)}`);
            }
          }
          scrollTo(0, document.documentElement.scrollHeight);
          return under.slice(0, 3);
        }, { width, height, inset });
        expect(found, address).toEqual([]);
      };
      const page = await hubContext.newPage();
      await emulateDuoDevice(page);
      for (const address of ["/", "/clone", "/settings", "/s/not-registered/"]) await check(page, address);
      const signedOut = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true });
      const login = await signedOut.newPage();
      await emulateDuoDevice(login);
      await check(login, "/login");
      await signedOut.close();
    });
  });
}

for (const name of ["folded", "foldedLandscape", "unfoldedLandscape", "unfoldedPortrait"] as const) {
  test.describe(`iPhone Duo, ${name}: sizes`, () => {
    test.use({ viewport: DUO[name].viewport, screen: DUO[name].viewport, hasTouch: true, isMobile: true });
    test("controls are 44 points and text 11, and nothing is cut", async ({ hub, hubContext, browser }, info) => {
      const page = await hubContext.newPage();
      await emulateDuoDevice(page);
      const scale = DUO[name].rest;
      const check = async (page: Page, address: string) => {
        await page.goto(`${hub.origin}${address}`);
        await expect(page.getByText("Loading…").filter({ visible: true })).toHaveCount(0);
        const found = await page.evaluate(scale => {
          const shown = (node: Element) => node.getClientRects().length > 0 && (node as HTMLElement).checkVisibility();
          const small = [...document.querySelectorAll("main :is(button, summary, select, a[href], input:not([type=checkbox], [type=radio]))")].filter(shown)
            .filter(node => Math.min(node.getBoundingClientRect().height, node.getBoundingClientRect().width) * scale < 43.9)
            .map(node => `${node.getAttribute("aria-label") || node.textContent} ${node.getBoundingClientRect().height * scale}`);
          const texts = [...document.querySelectorAll("main *")].filter(node => shown(node) && !node.closest(".visually-hidden, svg") && [...node.childNodes].some(child => child.nodeType === 3 && child.textContent!.trim()))
            .filter(node => Number.parseFloat(getComputedStyle(node).fontSize) * scale < 10.95).map(node => node.textContent);
          return { small, texts, wide: document.documentElement.scrollWidth - innerWidth };
        }, scale);
        expect(found, address).toEqual({ small: [], texts: [], wide: 0 });
      };
      for (const address of ["/clone", "/settings", "/s/not-registered/", "/"]) await check(page, address);
      await captureScreenshot(page, info, `dashboard-duo-${name}`);
      // The menu and the worktree dialog grow by the same share.
      await chooseNewWorktree(page, "alpha");
      const item = page.getByRole("menuitem", { name: "From a new branch", exact: true });
      expect((await item.boundingBox())!.height * scale).toBeGreaterThanOrEqual(43.9);
      await item.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("combobox")).toHaveValue("main");
      for (const control of await dialog.locator("button:visible, input:visible").all()) expect((await control.boundingBox())!.height * scale).toBeGreaterThanOrEqual(43.9);
      const signedOut = await browser.newContext({ viewport: DUO[name].viewport, hasTouch: true, isMobile: true });
      const login = await signedOut.newPage();
      await emulateDuoDevice(login);
      await check(login, "/login");
      await signedOut.close();
    });
  });
}

test("a menu near the bottom opens clear of its button, whose row stays marked", async ({ hub, hubContext }, info) => {
  const page = await hubContext.newPage();
  for (const size of [{ width: 905, height: 621 }, { width: 844, height: 390 }, { width: 390, height: 500 }]) {
    await page.setViewportSize(size);
    await page.goto(`${hub.origin}/`);
    const row = page.locator(".workspace-row").last();
    const more = row.locator("[data-control=more]");
    const plain = await row.evaluate(node => getComputedStyle(node).backgroundColor);
    // The row at the bottom of the window.
    await more.evaluate(node => node.scrollIntoView({ block: "end" }));
    await more.click();
    const menu = page.getByRole("menu");
    await expect(menu).toHaveAccessibleName(/^Actions for /);
    const [button, box] = [(await more.boundingBox())!, (await menu.boundingBox())!];
    const apart = box.y + box.height <= button.y || box.y >= button.y + button.height || box.x + box.width <= button.x || box.x >= button.x + button.width;
    expect(apart, `${size.width}x${size.height}`).toBe(true);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    expect(await row.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe(plain);
    await captureScreenshot(page, info, `menu-last-row-${size.width}`);
    // Its last item can still be reached.
    await page.keyboard.press("End");
    await expect(menu.getByRole("menuitem").last()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
  }
});

test("a stored credential is shown where it went, and Settings puts agent logins before credentials", async ({ hub, hubContext }, info) => {
  const page = await hubContext.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${hub.origin}/settings`);
  const headings = await page.locator(".pane-header h2").allTextContents();
  expect(headings.indexOf("Agent accounts")).toBeLessThan(headings.indexOf("Credentials"));
  // Nothing to share or to assign yet, so neither the notice nor the form.
  const note = page.locator("[data-shared-uid-warning]");
  const assignments = page.locator("#workspace-assignments");
  await expect(page.locator("#credentials")).toContainText("No credentials are stored.");
  await expect(note).toBeHidden();
  await expect(assignments).toBeHidden();
  await captureScreenshot(page, info, "settings-order");
  const form = page.locator("details", { has: page.locator("#token-form") });
  await form.locator("summary").click();
  await form.getByLabel("Name", { exact: true }).fill("forge");
  await form.getByLabel("Provider host").fill("forge.example");
  await form.getByLabel("Token", { exact: true }).fill("example-token");
  await page.keyboard.press("Enter");
  const card = page.locator("[data-credential-id]", { hasText: "forge" });
  try {
    await expect(card.locator("summary").first()).toBeFocused();
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#hub-announcement")).toHaveText("Credential forge saved");
    await expect(form.getByLabel("Token", { exact: true })).toBeHidden();
    await expect(assignments).toBeVisible();
    // One disclosure, one sign for it: Details, without a triangle.
    await expect(note.locator("summary")).toHaveCSS("list-style-type", "none");
    await note.getByText("Details", { exact: true }).click();
    await expect(note.locator("[data-shared-uid-details]")).toBeVisible();
    await captureScreenshot(page, info, "settings-stored");
  } finally {
    const id = await card.getAttribute("data-credential-id");
    await hubContext.request.post(`${hub.origin}/api/hub/credentials/${id}/delete`, { headers: { Origin: hub.origin }, data: { confirm: true, unassign: true } });
  }
});

test("a folder without Git says what adding it does, and a refused folder is marked", async ({ hub, hubContext }, info) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-plain-")));
  await mkdir(path.join(root, "notes"));
  try {
    const page = await hubContext.newPage();
    await page.goto(`${hub.origin}/clone`);
    await page.getByLabel("Folder path", { exact: true }).fill(root);
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Add workspace for notes", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add workspace", exact: true });
    await expect(dialog).toContainText("This folder is not a Git repository");
    await captureScreenshot(page, info, "add-without-git");
    // Declining the question changes nothing and leaves the focus in place.
    await dialog.getByRole("button", { name: "Add stopped", exact: true }).click();
    await page.getByRole("dialog", { name: "Initialize a Git repository?" }).getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Add stopped", exact: true })).toBeFocused();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    // The test Hub has no folder manager; the page's part is what counts here.
    await page.route("**/api/hub/folders/create", async route => {
      const { parent, name } = route.request().postDataJSON() as { parent: string; name: string };
      const made = await mkdir(path.join(parent, name)).then(() => true, () => false);
      await route.fulfill({ status: made ? 200 : 409, json: made ? {} : { error: "it already exists" } });
    });
    const name = page.getByLabel("New folder name");
    const only = page.getByRole("button", { name: "Create folder only", exact: true });
    await name.fill("notes");
    await only.click();
    await expect(page.locator("#new-folder-error")).toContainText('Could not create "notes"');
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await name.fill("drafts");
    await expect(page.locator("#new-folder-error")).toBeHidden();
    await only.click();
    await expect(page.locator("#new-folder-status")).toHaveText('Folder "drafts" created. It is in the list of folders above.');
    await expect(only).toBeFocused();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const size of [{ name: "desktop", width: 1440, height: 900, hasTouch: false }, { name: "phone", width: 390, height: 844, hasTouch: true }]) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: size.hasTouch, isMobile: size.hasTouch });
    test("a long folder list scrolls in its own box, and its names show that they lead in", async ({ hub, hubContext }, info) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-many-")));
      for (let i = 10; i < 50; i++) await mkdir(path.join(root, `folder-${i}`));
      try {
        const page = await hubContext.newPage();
        await page.goto(`${hub.origin}/clone`);
        await expect(page.locator("[data-current-folder]")).toBeVisible();
        await page.getByLabel("Folder path", { exact: true }).fill(root);
        await page.keyboard.press("Enter");
        const list = page.getByRole("group", { name: "Folders in here", exact: true });
        await expect(list.locator("[data-folder]")).toHaveCount(40);
        // Forty folders or four, Create a workspace starts at about the first
        // screen's end.
        expect((await page.getByRole("heading", { name: "Create a workspace", exact: true }).boundingBox())!.y).toBeLessThan(size.height + 60);
        await expect(list).toHaveAttribute("data-overflow-below", "");
        await captureScreenshot(page, info, `folder-list-${size.name}`);
        // A folder and a chevron around each name; the shown folder has none.
        const first = list.getByRole("link", { name: "folder-10", exact: true });
        await expect(first.locator("svg")).toHaveCount(2);
        await expect(page.locator("[data-current-folder] :is(a, svg)")).toHaveCount(0);
        await first.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(first).toBeFocused();
        await expect(first.locator("span")).toHaveCSS("text-decoration-line", "underline");
        // Tab goes through the rows, each brought clear of the fade.
        for (let i = 0; i < 24; i++) await page.keyboard.press("Tab");
        const reached = list.getByRole("link", { name: "folder-18", exact: true });
        await expect(reached).toBeFocused();
        await expect(reached).toBeInViewport({ ratio: 1 });
        // The list is scrolled now.
        const scrolled = await list.evaluate(node => node.scrollTop);
        expect(scrolled).toBeGreaterThan(0);
        await page.route("**/api/hub/folders/create", async route => {
          const { parent, name } = route.request().postDataJSON() as { parent: string; name: string };
          await mkdir(path.join(parent, name));
          await route.fulfill({ json: {} });
        });
        await page.getByLabel("New folder name").fill("folder-49-b");
        await page.getByRole("button", { name: "Create folder only", exact: true }).click();
        // The new folder's row is brought into the list's view, its end.
        await expect(list.locator("[data-folder]")).toHaveCount(41);
        await expect(list).not.toHaveAttribute("data-overflow-below");
        expect(await list.evaluate(node => {
          const [box, row] = [node.getBoundingClientRect(), node.lastElementChild!.getBoundingClientRect()];
          return row.top >= box.top - 1 && row.bottom <= box.bottom + 1;
        })).toBe(true);
        // Up and in again starts at the top.
        if (size.hasTouch) await list.getByRole("link", { name: "folder-49", exact: true }).tap();
        else await list.getByRole("link", { name: "folder-49", exact: true }).click();
        await expect(page.locator("#browser")).toContainText("No folders in here.");
        await expect(list).toHaveCount(0);
        await page.getByRole("link", { name: "Parent folder", exact: true }).click();
        await expect(list.locator("[data-folder]")).toHaveCount(41);
        expect(await list.evaluate(node => node.scrollTop)).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}

test("Copy path gives the whole path of a shortened row", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  // The clipboard itself is the browser's; what the page hands it is ours.
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { document.documentElement.dataset.copied = text; } } }));
  await page.goto(`${hub.origin}/`);
  await chooseMore(section(page, "alpha"), "Copy path");
  const alpha = hub.workspaces.find(workspace => workspace.id === "alpha")!.path;
  await expect(page.locator("html")).toHaveAttribute("data-copied", alpha);
  await expect(page.locator("[data-worktree-confirmation]")).toContainText(`Copied ${alpha}`);
});

for (const width of [1440, 390]) {
  test(`at twice the text size a row's texts and buttons keep apart, ${width}px`, async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${hub.origin}/`);
    const alpha = section(page, "alpha");
    await expect(alpha).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    const overlaps = await alpha.evaluate(root => {
      const boxes = [...root.querySelectorAll("button, a, .row-branch")]
        .map(node => ({ name: node.textContent ?? "", box: node.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0);
      return boxes.flatMap((a, i) => boxes.slice(i + 1)
        .filter(b => a.box.left < b.box.right - 1 && b.box.left < a.box.right - 1 && a.box.top < b.box.bottom - 1 && b.box.top < a.box.bottom - 1)
        .map(b => `${a.name} / ${b.name}`));
    });
    expect(overlaps).toEqual([]);

    await chooseMore(alpha, "Stop workspace");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  });
}
