// Served directly to hub pages and bundled into the workspace SPA. URLs are
// injected by each host's shared URL helper; this module owns no mount paths.
// Enrollment (the dialog and its trigger) lives in the Hub's Settings page,
// in its site navigation; the Hub's other pages and a workspace page only keep
// an existing enrollment's worker registered (reconcileNotifications).

function notificationRuntime(options) {
  let deviceId;
  try { deviceId = localStorage.getItem("uatu:push-device") || undefined; } catch {}
  const runtime = {
    get deviceId() { return deviceId; },
    set deviceId(value) { deviceId = value; },
    apiUrl: () => options.apiUrl + (deviceId ? `?device=${encodeURIComponent(deviceId)}` : ""),
    request: async (url, init) => {
      const response = await fetch(url, { ...init, credentials: "same-origin" });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error || `Notification request failed (${response.status})`);
      return value;
    },
    prepare: async () => {
      await options.beforeRegister?.();
      const intended = new URL(options.workerUrl, location.href);
      const root = new URL(".", intended).href;
      const existing = (await navigator.serviceWorker.getRegistrations()).find(item => item.scope === root);
      if (existing) {
        const scripts = [existing.active, existing.waiting, existing.installing].filter(Boolean).map(worker => worker.scriptURL);
        if (!scripts.includes(intended.href)) {
          if (scripts.length && scripts.every(script => script === new URL("sw.js", root).href)) await existing.unregister();
          else throw new Error("Another application's service worker owns this scope. Notification enrollment cannot replace it.");
        }
      }
      const result = await navigator.serviceWorker.register(intended.href, { scope: root, updateViaCache: "none" });
      if (!result.active) await new Promise((resolve, reject) => {
        const worker = result.installing || result.waiting;
        if (!worker) { reject(new Error("Push worker did not start")); return; }
        const timer = setTimeout(() => { worker.removeEventListener("statechange", changed); reject(new Error("Push worker activation timed out")); }, 10_000);
        const changed = () => {
          if (worker.state !== "activated" && worker.state !== "redundant") return;
          clearTimeout(timer); worker.removeEventListener("statechange", changed);
          worker.state === "activated" ? resolve() : reject(new Error("Push worker installation failed"));
        };
        worker.addEventListener("statechange", changed); changed();
      });
      return result;
    },
  };
  return runtime;
}

// Reconcile an existing registration on return, without prompting or
// silently authorizing a different login. Explicit re-enable binds a login.
export function reconcileNotifications(options) {
  const runtime = notificationRuntime(options);
  if (!runtime.deviceId || !("serviceWorker" in navigator) || !("Notification" in window)) return;
  void runtime.request(runtime.apiUrl()).then(async state => {
    if (Notification.permission === "denied" && state.device) await runtime.request(runtime.apiUrl(), { method: "DELETE" });
    else if (Notification.permission === "granted" && state.device?.active) await runtime.prepare();
  }).catch(() => {});
}

// Each workspace followed by its worktrees, and a worktree named after both:
// branches alike in two repositories are otherwise the same line twice. The
// branch is the name the dashboard gives it (shell/checkout-model.ts).
function workspaceChoices(workspaces) {
  const name = workspace => workspace.displayName || workspace.id;
  const ids = new Set(workspaces.map(workspace => workspace.id));
  return workspaces.filter(workspace => !ids.has(workspace.parentId)).flatMap(workspace => [
    { id: workspace.id, label: name(workspace) },
    ...workspaces.filter(child => child.parentId === workspace.id)
      .map(child => ({ id: child.id, label: `${name(workspace)} · ${(!child.detached && child.branch) || name(child)}` })),
  ]);
}

export function mountNotifications(options) {
  if (document.getElementById("uatu-notifications")) return;
  const dialog = document.createElement("dialog");
  dialog.id = "uatu-notifications";
  dialog.setAttribute("aria-labelledby", "uatu-notifications-title");
  // Its look is the Hub's own dialog (hub/pages.ts); the rules here are what
  // only a list of checkboxes needs.
  dialog.className = "credential-dialog";
  dialog.innerHTML = `<div class="form-stack"><h2 id="uatu-notifications-title">Notifications</h2>
    <p role="status" aria-live="polite"></p>
    <fieldset><legend>Notify me about</legend>
    <label><input type="checkbox" name="needsAnswer" checked> Questions and permission requests</label>
    <label><input type="checkbox" name="completed" checked> Finished replies</label></fieldset>
    <fieldset class="notification-workspaces"><legend>Workspaces on this device</legend>
    <label class="notification-all"><input type="checkbox" name="allWorkspaces"> All workspaces, including ones added later</label></fieldset>
    <p class="notification-help">Notifications use this browser or installed app's permission. Signing out or expiration of this login stops future notifications.</p>
    <div class="dialog-actions"><button type="button" class="danger" data-disable hidden>Disable on this device</button><button type="button" data-close>Close</button><button type="button" class="primary" data-enable disabled>Enable notifications</button></div></div>`;
  const style = document.createElement("style");
  style.textContent = `#uatu-notifications p{margin:0;color:var(--text-subtle);font-size:var(--dialog-text-size)}#uatu-notifications .notification-help{font-size:.76rem}#uatu-notifications fieldset{min-width:0;margin:0;padding:0;border:0}#uatu-notifications legend{padding:0;color:var(--text-subtle);font-size:.72rem;font-weight:600}#uatu-notifications label{display:flex;gap:.5rem;align-items:center;min-height:2.25rem;color:var(--text-strong);font-size:.85rem;font-weight:400;overflow-wrap:anywhere}#uatu-notifications label>input{margin:0}#uatu-notifications [data-disable]{margin-inline-end:auto}#uatu-notifications .notification-workspaces label:not(.notification-all):has(input:disabled){opacity:.5}@media(any-pointer:coarse),(max-width:600px){#uatu-notifications label{min-height:var(--touch-target,44px)}}.hub-nav .uatu-notifications-trigger{font:inherit;cursor:pointer}`;
  document.head.append(style);
  document.body.append(dialog);
  const status = dialog.querySelector('[role="status"]');
  const enable = dialog.querySelector("[data-enable]");
  const disable = dialog.querySelector("[data-disable]");
  const workspaces = dialog.querySelector(".notification-workspaces");
  const all = dialog.querySelector('[name="allWorkspaces"]');
  // The rule stands in for the list; the ticks stay so turning it off restores them.
  const applyMode = () => { for (const input of workspaces.querySelectorAll('input:not([name="allWorkspaces"])')) input.disabled = all.checked; };
  all.addEventListener("change", applyMode);
  // Enabling needs a workspace to be about. A device that has notifications
  // may save an empty choice. `ready` is the rest: this browser can have them.
  let ready = false;
  const syncEnable = (say = true) => {
    const active = enable.textContent === "Save preferences";
    const chosen = active || workspaces.querySelector("input:checked") !== null;
    enable.disabled = !ready || busy || !chosen;
    if (say && ready && !busy && !active) status.textContent = chosen ? "Notifications are off on this device." : "Choose at least one workspace to enable notifications on this device.";
  };
  workspaces.addEventListener("change", () => syncEnable());
  const enabledText = () => all.checked ? "Notifications are enabled for all workspaces on this device." : "Notifications are enabled for this device.";
  const runtime = notificationRuntime(options);
  const { apiUrl, request, prepare } = runtime;
  let registration;
  let remote;
  let busy = false;
  const unsupported = () => {
    if (!window.isSecureContext) return "Notifications require HTTPS on this device.";
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      return "Web Push is unavailable here. On iPhone or iPad, add Uatu to the Home Screen and open the installed app.";
    }
    if (Notification.permission === "denied") return "Notifications are blocked. Allow them in your browser or system notification settings.";
    return null;
  };
  const open = async () => {
    if (busy) return;
    dialog.showModal();
    status.textContent = "Loading notification settings…";
    ready = false; syncEnable();
    try {
      const [state, hub] = await Promise.all([request(apiUrl()), request(options.stateUrl)]);
      remote = state.device;
      disable.hidden = !remote;
      workspaces.querySelectorAll("label:not(.notification-all)").forEach(label => label.remove());
      all.checked = remote?.allWorkspaces ?? false;
      for (const workspace of workspaceChoices(hub.workspaces)) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox"; input.value = workspace.id;
        input.checked = remote ? remote.workspaceIds.includes(workspace.id) : false;
        label.append(input, document.createTextNode(workspace.label));
        workspaces.append(label);
      }
      applyMode();
      dialog.querySelector('[name="needsAnswer"]').checked = remote?.needsAnswer ?? true;
      dialog.querySelector('[name="completed"]').checked = remote?.completed ?? true;
      const reason = unsupported();
      if (reason || !state.configured) {
        status.textContent = reason || "The hub needs notifications.contact configured before it can send notifications.";
        if (remote && "Notification" in window && Notification.permission === "denied") {
          await request(apiUrl(), { method: "DELETE" }); remote = null; disable.hidden = true;
        }
        return;
      }
      registration = await prepare();
      const subscribed = await registration.pushManager.getSubscription();
      const publicKey = Uint8Array.from(atob(state.publicKey.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
      enable._applicationServerKey = publicKey;
      enable.textContent = remote && subscribed && remote.active ? "Save preferences" : "Enable notifications";
      if (remote && subscribed && remote.active) status.textContent = enabledText();
      ready = true; syncEnable();
    } catch (error) { status.textContent = error.message; }
  };
  enable.addEventListener("click", () => {
    if (!registration || busy) return;
    busy = true; syncEnable();
    // Invoke permission synchronously from the click, after worker setup.
    const permission = Notification.permission === "default" ? Notification.requestPermission() : Promise.resolve(Notification.permission);
    void permission.then(async verdict => {
      if (verdict !== "granted") throw new Error(verdict === "denied" ? "Notifications are blocked in browser settings." : "Notification permission was not granted.");
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && !remote && runtime.deviceId) {
        await subscription.unsubscribe(); subscription = null; runtime.deviceId = undefined;
      }
      subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: enable._applicationServerKey });
      const state = await request(options.apiUrl, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
        ...(runtime.deviceId ? { id: runtime.deviceId } : {}), subscription: subscription.toJSON(),
        allWorkspaces: all.checked,
        workspaceIds: [...workspaces.querySelectorAll('input:checked:not([name="allWorkspaces"])')].map(input => input.value),
        needsAnswer: dialog.querySelector('[name="needsAnswer"]').checked,
        completed: dialog.querySelector('[name="completed"]').checked,
      }) });
      remote = state.device; runtime.deviceId = remote.id;
      try { localStorage.setItem("uatu:push-device", remote.id); } catch {}
      status.textContent = all.checked ? "Notification preferences saved: all workspaces on this device." : "Notification preferences saved for this device.";
      disable.hidden = false; enable.textContent = "Save preferences";
    }).catch(error => { status.textContent = error.message; }).finally(() => { busy = false; ready = !unsupported(); syncEnable(false); });
  });
  disable.addEventListener("click", async () => {
    if (busy || !runtime.deviceId) return;
    busy = true; disable.disabled = true;
    try {
      await request(apiUrl(), { method: "DELETE" });
      const current = registration || ("serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration(options.workerUrl) : null);
      await (await current?.pushManager.getSubscription())?.unsubscribe();
      runtime.deviceId = undefined; remote = null;
      try { localStorage.removeItem("uatu:push-device"); } catch {}
      status.textContent = "Notifications are disabled on this device.";
      disable.hidden = true; enable.textContent = "Enable notifications";
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; disable.disabled = false; syncEnable(false); }
  });
  dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
  for (const host of document.querySelectorAll(options.hosts)) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "uatu-notifications-trigger";
    button.textContent = "Manage notifications";
    button.setAttribute("aria-haspopup", "dialog"); button.setAttribute("aria-controls", dialog.id);
    button.addEventListener("click", open); host.append(button);
    host.hidden = false;
  }
  reconcileNotifications(options);
}
