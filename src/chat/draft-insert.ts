// Adding text to the chat composer from outside the chat (the preview's
// "Add to chat" and element picker, design D5). The chat surface (ui.ts)
// registers the sink once it has a composer; callers never reach into the
// chat's internals.

// `existing` with `addition` at its end, separated by a blank line, and a
// blank line after it so the user's note starts a new paragraph (a line
// right after a `>` line would continue the block quote).
export function appendToDraft(existing: string, addition: string): string {
  const base = existing.replace(/\s+$/, "");
  return `${base ? `${base}\n\n` : ""}${addition}\n\n`;
}

export type ChatDraftInsertOptions = {
  // Where to anchor the agent menu when no conversation is selected.
  anchor?: DOMRect;
};

export type ChatDraftSink = {
  // Appends to the selected conversation's draft, keeping its text and
  // placing the caret at the end. With no conversation selected, offers the
  // agent menu for a new one first. Resolves false when nothing was added
  // (the menu was dismissed, creation failed, or there is no chat).
  append(text: string, options?: ChatDraftInsertOptions): Promise<boolean>;
};

// The sink over the chat's own pieces: the selected conversation, its drafts
// adapter, the creation path (the agent menu, null when dismissed) and the
// caret placement.
export function createChatDraftSink(chat: {
  // Resolves once the chat knows its conversations and agents (it loads them
  // when first shown, which may not have happened yet).
  ready(): Promise<void>;
  selected(): string | null;
  read(id: string): string;
  write(id: string, text: string): void;
  create(options: ChatDraftInsertOptions): Promise<string | null>;
  placeCaret(id: string): void;
}): ChatDraftSink {
  return {
    async append(text, options = {}) {
      await chat.ready();
      const id = chat.selected() ?? await chat.create(options);
      if (!id) return false;
      chat.write(id, appendToDraft(chat.read(id), text));
      chat.placeCaret(id);
      return true;
    },
  };
}

let sink: ChatDraftSink | null = null;

export function registerChatDraftSink(next: ChatDraftSink | null): void {
  sink = next;
}

export function addToChatDraft(text: string, options: ChatDraftInsertOptions = {}): Promise<boolean> {
  return sink ? sink.append(text, options) : Promise.resolve(false);
}
