// Self-contained for the server-rendered Settings script, like the agent
// accounts pane. Browser storage never supplies authoritative policy.
//
// The switch saves the moment it changes. While a save is out it stays usable:
// a further change is saved after it. Whatever goes wrong, the switch ends on
// the value the Hub says is saved, never on one that was only asked for.
export function createPersonalChatPreferencesPane(document: Document, window: Window, fetcher: typeof fetch = fetch) {
  const input = document.querySelector<HTMLInputElement>("#personal-chat-auto-background")!;
  const status = document.querySelector<HTMLElement>("#personal-chat-preferences-status")!;
  const error = document.querySelector<HTMLElement>("#personal-chat-preferences-error")!;
  const endpoint = "/api/hub/settings/chat-preferences";
  let saved: { revision: number; checked: boolean } | null = null;
  // Reads and saves in flight are dropped once something newer has begun.
  let epoch = 0;
  let saving = false;
  const showPersonalError = (message: string) => { error.textContent = message; error.hidden = !message; };
  const parse = (state: unknown) => {
    const value = state as { version?: unknown; revision?: unknown; autoBackgroundOnSteer?: unknown };
    if (!value || value.version !== 1 || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0 || typeof value.autoBackgroundOnSteer !== "boolean") throw new Error("Personal chat preferences are unavailable.");
    return { revision: value.revision as number, checked: value.autoBackgroundOnSteer };
  };
  const show = (state: { revision: number; checked: boolean }) => { saved = state; input.checked = state.checked; input.disabled = false; };
  // True once the saved value is shown.
  const read = async () => {
    const generation = ++epoch;
    try {
      const response = await fetcher(endpoint, { cache: "no-store" });
      if (!response.ok) throw new Error("Personal chat preferences are unavailable.");
      const state = parse(await response.json());
      if (generation !== epoch) return false;
      show(state);
      return true;
    } catch {
      if (generation !== epoch) return false;
      saved = null;
      input.disabled = true;
      status.textContent = "Personal chat preferences are unavailable.";
      showPersonalError("Personal chat preferences are unavailable on this page; it cannot confirm the saved setting. Existing saved preferences may still apply to steering in other tabs or devices. Reload the page to try again.");
      return false;
    }
  };
  const reload = async () => {
    if (saving) return;
    const before = saved?.checked;
    if (!(await read())) return;
    // A refresh that found nothing new leaves the last message standing.
    if (before === saved!.checked) return;
    status.textContent = "";
    showPersonalError("");
  };
  const save = async () => {
    // A change made while a save is out is picked up when that one ends.
    if (saving || saved === null) return;
    saving = true;
    showPersonalError("");
    try {
      while (saved !== null && input.checked !== saved.checked) {
        const generation = ++epoch;
        const selected = input.checked;
        status.textContent = "Saving…";
        const response = await fetcher(endpoint, {
          method: "PUT", cache: "no-store", headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: 1, expectedRevision: saved.revision, autoBackgroundOnSteer: selected }),
        });
        const payload = await response.json() as { current?: unknown };
        if (generation !== epoch) return;
        if (response.status === 409) {
          const current = parse(payload.current);
          show(current);
          status.textContent = current.checked === selected ? "Saved" : "";
          if (current.checked !== selected) showPersonalError(`Not saved: this setting was changed on another device. It is ${current.checked ? "ON" : "OFF"} now; switch it again to change it.`);
          return;
        }
        if (!response.ok) throw new Error("not saved");
        saved = parse(payload);
      }
      status.textContent = "Saved";
    } catch {
      // The Hub may or may not have saved it, so ask.
      status.textContent = "";
      if (await read()) showPersonalError(`Could not confirm the change. The saved setting is ${input.checked ? "ON" : "OFF"}; switch it to try again.`);
    } finally {
      saving = false;
    }
  };
  input.onchange = save;
  const resume = () => { void reload(); };
  const visible = () => { if (document.visibilityState === "visible") resume(); };
  return {
    reload,
    start() {
      window.addEventListener("focus", resume);
      window.addEventListener("online", resume);
      window.addEventListener("pageshow", resume);
      document.addEventListener("visibilitychange", visible);
      return reload();
    },
    stop() {
      ++epoch;
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", visible);
    },
  };
}
