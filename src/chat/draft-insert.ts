// Adding quotes to the chat composer from outside the chat (the preview's
// "Add to chat", element picker and review mode, design D5). A quote is an
// attachment of the draft, never draft text: the composer shows it as a chip
// beside staged images and adds its text after the user's words on send
// (preview/quote.ts quotedPrompt). The chat surface (ui.ts) registers the
// sink once it has a composer; callers never reach into the chat's internals.

export type ChatDraftInsertOptions = {
  // Where to anchor the agent menu when no conversation is selected.
  anchor?: DOMRect;
};

export type ChatDraftSink = {
  // Attaches `quotes`, in order, to the selected conversation's draft,
  // leaving its text as typed. With no conversation selected, offers the
  // agent menu for a new one first. Resolves false when nothing was added
  // (the wait or the menu was cancelled, creation failed, or there is no
  // chat).
  add(quotes: readonly string[], options?: ChatDraftInsertOptions): Promise<boolean>;
};

// What the user sees while an add waits for the chat to load: the agent
// menu, opened at once with a loading row. Only the user's Cancel (or
// Escape) ends the wait; a press elsewhere does not.
export type ChatDraftWait = {
  // Settles when the user cancels the wait.
  cancelled: Promise<void>;
  // Removes it without counting as a cancel.
  close(): void;
};

// The sink over the chat's own pieces: the selected conversation, the
// creation path (the agent menu, null when dismissed) and the composer that
// keeps the conversation's staged quotes.
export function createChatDraftSink(chat: {
  // Whether the chat knows its conversations and agents yet (it loads them
  // when first shown, which may not have happened).
  isReady(): boolean;
  // Resolves once it does.
  ready(): Promise<void>;
  // Shows at once that an add is waiting for the chat to load.
  wait(options: ChatDraftInsertOptions): ChatDraftWait;
  selected(): string | null;
  // Offers the agent menu and creates the conversation; given the wait, the
  // menu takes over its place instead of opening anew.
  create(options: ChatDraftInsertOptions, wait: ChatDraftWait | null): Promise<string | null>;
  attach(id: string, quotes: readonly string[]): void;
}): ChatDraftSink {
  return {
    async add(quotes, options = {}) {
      if (quotes.length === 0) return false;
      const wait = chat.isReady() ? null : chat.wait(options);
      if (wait) {
        const loaded = await Promise.race([
          chat.ready().then(() => true, () => true),
          wait.cancelled.then(() => false),
        ]);
        if (!loaded) return false;
      }
      const selected = chat.selected();
      if (selected) wait?.close();
      const id = selected ?? await chat.create(options, wait);
      if (!id) return false;
      chat.attach(id, quotes);
      return true;
    },
  };
}

let sink: ChatDraftSink | null = null;

export function registerChatDraftSink(next: ChatDraftSink | null): void {
  sink = next;
}

export function addQuotesToChat(quotes: readonly string[], options: ChatDraftInsertOptions = {}): Promise<boolean> {
  return sink ? sink.add(quotes, options) : Promise.resolve(false);
}
