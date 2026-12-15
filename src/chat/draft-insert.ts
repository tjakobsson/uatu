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
  // (the menu was dismissed, creation failed, or there is no chat).
  add(quotes: readonly string[], options?: ChatDraftInsertOptions): Promise<boolean>;
};

// The sink over the chat's own pieces: the selected conversation, the
// creation path (the agent menu, null when dismissed) and the composer that
// keeps the conversation's staged quotes.
export function createChatDraftSink(chat: {
  // Resolves once the chat knows its conversations and agents (it loads them
  // when first shown, which may not have happened yet).
  ready(): Promise<void>;
  selected(): string | null;
  create(options: ChatDraftInsertOptions): Promise<string | null>;
  attach(id: string, quotes: readonly string[]): void;
}): ChatDraftSink {
  return {
    async add(quotes, options = {}) {
      if (quotes.length === 0) return false;
      await chat.ready();
      const id = chat.selected() ?? await chat.create(options);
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
