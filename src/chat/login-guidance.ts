// The composer's "not logged in" notice, and the status re-reads behind it:
// while the selected agent has no known login, status is polled until one
// works. It owns the notice, the poll and the re-read in flight; the
// coordinator holds the statuses and calls `render` when they, or the selected
// agent, changed. login-action.ts says where a login is fixed.

import { loginActionElement, loginActionFor } from "./login-action";
import type { AgentChatStatus, ChatLoginState } from "./types";

export interface LoginGuidanceContext {
  readStatuses(): Promise<AgentChatStatus[]>;
  /** Installs what a re-read returned, which ends in a `render`. */
  install(statuses: AgentChatStatus[]): void;
  /** The status of the agent the composer is typing to. */
  selectedStatus(): AgentChatStatus | undefined;
}

export interface LoginGuidance {
  render(): void;
  reread(): void;
}

/** A login state only a ready agent can report. */
export function loginStateOf(status: AgentChatStatus | undefined): ChatLoginState | undefined {
  const availability = status?.availability;
  return availability?.state === "ready" ? availability.login : undefined;
}

export function createLoginGuidance(context: LoginGuidanceContext): LoginGuidance {
  const loginNotice = document.querySelector<HTMLElement>("#chat-login-notice");

  // Status re-reads that land together collapse into one, plus one more if
  // another was asked for while it ran.
  let statusReread: Promise<void> | null = null;
  let statusRereadQueued = false;
  const rereadStatuses = () => {
    if (statusReread) {
      statusRereadQueued = true;
      return;
    }
    statusReread = (async () => {
      try {
        context.install(await context.readStatuses());
      } catch {
        // The next tick asks again. A login poll whose read failed has nothing
        // else to wake it, so it is scheduled again from the last known state.
        scheduleLoginPoll(loginStateOf(context.selectedStatus()));
      }
    })().finally(() => {
      statusReread = null;
      if (statusRereadQueued) {
        statusRereadQueued = false;
        rereadStatuses();
      }
    });
  };
  // While the selected agent has no usable login, or has not said yet,
  // status is re-read now and then: a login made outside UatuCode (a
  // terminal) sends no tick, and a first login read lands after the agent
  // is ready. Nothing is polled once the login is known to work.
  const LOGIN_POLL_MS = 5_000;
  let loginPoll: ReturnType<typeof setTimeout> | null = null;
  const scheduleLoginPoll = (state: ChatLoginState | undefined) => {
    if (state !== "missing" && state !== "unknown") {
      if (loginPoll !== null) { clearTimeout(loginPoll); loginPoll = null; }
      return;
    }
    if (loginPoll !== null) return;
    loginPoll = setTimeout(() => {
      loginPoll = null;
      if (document.visibilityState === "hidden") {
        scheduleLoginPoll(loginStateOf(context.selectedStatus()));
        return;
      }
      rereadStatuses();
    }, LOGIN_POLL_MS);
  };
  // The selected agent cannot run a turn: said where a message is typed,
  // with the way to log in. Present for a new conversation and an existing
  // one alike, since both are typed into here.
  const renderLoginNotice = () => {
    const state = loginStateOf(context.selectedStatus());
    scheduleLoginPoll(state);
    if (!loginNotice) return;
    const status = context.selectedStatus();
    const missing = state === "missing" && status !== undefined;
    loginNotice.hidden = !missing;
    if (!missing) {
      loginNotice.replaceChildren();
      return;
    }
    const text = document.createElement("span");
    text.className = "chat-login-notice-text";
    text.textContent = `${status.agent.name} is not logged in.`;
    loginNotice.replaceChildren(text, " ", loginActionElement(document, loginActionFor(status.agent)));
  };

  return { render: renderLoginNotice, reread: rereadStatuses };
}
