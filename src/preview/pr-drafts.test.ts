import { describe, expect, test } from "bun:test";

import { createDraftStore, draftAlreadySent, draftKey, lineDraftLocation, matchingComments, sameDiff, sendThenClearDraft } from "./pr-drafts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

const PR = { repository: "repo", number: 642, expectedRepository: { host: "github.com", owner: "octo", name: "widgets" } };

describe("pull request drafts", () => {
  test("path-only keys stay in storage but are never attributed to a GitHub repository", () => {
    const storage = memoryStorage();
    const key = 'pr-draft:["repo",642,"inline","a.md","RIGHT",3,"head","base"]';
    storage.setItem(key, JSON.stringify({ text: "unattributed", at: 1 }));
    const drafts = createDraftStore(() => storage);
    expect(drafts.list(PR, "inline")).toEqual([]);
    expect(storage.getItem(key)).toContain("unattributed");
  });

  for (const field of ["host", "owner", "name"] as const) {
    test(`a different ${field} at the same path cannot read or clear earlier drafts`, () => {
      const storage = memoryStorage();
      const drafts = createDraftStore(() => storage);
      const other = { ...PR, expectedRepository: { ...PR.expectedRepository, [field]: "other" } };
      const location = { kind: "reply", threadId: "same" } as const;
      drafts.markSending(PR, location, "first", []);
      expect(drafts.get(other, location)).toBeNull();
      expect(drafts.list(other, "reply")).toEqual([]);
      drafts.set(other, location, "second");
      drafts.clear(PR, location);
      expect(drafts.text(other, location)).toBe("second");
    });
  }

  test("a line has separate drafts by head and base, including text from before revisions were saved", () => {
    const storage = memoryStorage();
    const drafts = createDraftStore(() => storage);
    const line = { path: "a.md", line: 3, side: "RIGHT" as const };
    drafts.set(PR, { kind: "inline", ...line }, "legacy");
    const revision = { headRefOid: "head", baseRefOid: "base" };
    const old = lineDraftLocation(line, revision);
    const head = lineDraftLocation(line, { ...revision, headRefOid: "new" });
    const base = lineDraftLocation(line, { ...revision, baseRefOid: "new" });
    expect(drafts.get(PR, old)).toBeNull();
    drafts.markSending(PR, old, "sending", []);
    drafts.set(PR, head, "new head");
    drafts.set(PR, base, "new base");
    const restored = createDraftStore(() => storage);
    const entries = restored.list(PR, "inline");
    expect(entries).toHaveLength(4);
    expect(entries.filter(({ location }) => location.kind === "inline" && sameDiff(location.revision, revision))
      .map(entry => entry.draft.text)).toEqual(["sending"]);
    restored.clear(PR, old);
    expect(restored.text(PR, head)).toBe("new head");
    expect(restored.text(PR, base)).toBe("new base");
    expect(restored.text(PR, { kind: "inline", ...line })).toBe("legacy");
  });

  test("a late response does not own text typed after the send began", () => {
    const storage = memoryStorage();
    const drafts = createDraftStore(() => storage);
    const location = { kind: "conversation" } as const;
    drafts.markSending(PR, location, "comment", []);
    expect(drafts.isSending(PR, location, "comment")).toBe(true);
    drafts.set(PR, location, "comment");
    expect(drafts.isSending(PR, location, "comment")).toBe(false);
  });

  test("keeps text per pull request and location", () => {
    const storage = memoryStorage();
    const drafts = createDraftStore(() => storage);
    drafts.set(PR, { kind: "conversation" }, "hello");
    drafts.set(PR, { kind: "inline", path: "a.md", side: "RIGHT", line: 3 }, "nit");
    drafts.set({ ...PR, number: 7 }, { kind: "conversation" }, "other");
    expect(drafts.text(PR, { kind: "conversation" })).toBe("hello");
    expect(drafts.text(PR, { kind: "inline", path: "a.md", side: "RIGHT", line: 3 })).toBe("nit");
    expect(drafts.text(PR, { kind: "inline", path: "a.md", side: "LEFT", line: 3 })).toBe("");
    expect(drafts.text({ ...PR, number: 7 }, { kind: "conversation" })).toBe("other");
  });

  test("drops a draft emptied to whitespace", () => {
    const storage = memoryStorage();
    const drafts = createDraftStore(() => storage);
    drafts.set(PR, { kind: "reply", threadId: "t" }, "x");
    drafts.set(PR, { kind: "reply", threadId: "t" }, "  ");
    expect(storage.length).toBe(0);
    drafts.set(PR, { kind: "review" }, "Looks good");
    expect(drafts.get(PR, { kind: "review" })).toMatchObject({ text: "Looks good" });
    drafts.set(PR, { kind: "review" }, " \n ");
    expect(drafts.get(PR, { kind: "review" })).toBeNull();
  });

  test("lists one pull request's drafts of a kind, newest first", () => {
    const storage = memoryStorage();
    let clock = 0;
    const drafts = createDraftStore(() => storage, () => ++clock);
    drafts.set(PR, { kind: "inline", path: "a.md", side: "RIGHT", line: 3 }, "first");
    drafts.set(PR, { kind: "inline", path: "b.md", side: "LEFT", line: 9 }, "second");
    drafts.set({ ...PR, number: 6420 }, { kind: "inline", path: "c.md", side: "RIGHT", line: 1 }, "elsewhere");
    drafts.set(PR, { kind: "reply", threadId: "t" }, "reply");
    expect(drafts.list(PR, "inline").map(entry => entry.location)).toEqual([
      { kind: "inline", path: "b.md", side: "LEFT", line: 9 },
      { kind: "inline", path: "a.md", side: "RIGHT", line: 3 },
    ]);
    expect(drafts.list(PR, "reply").map(entry => entry.draft.text)).toEqual(["reply"]);
  });

  test("works without storage", () => {
    const drafts = createDraftStore(() => null);
    drafts.set(PR, { kind: "conversation" }, "lost");
    expect(drafts.text(PR, { kind: "conversation" })).toBe("");
    expect(draftKey(PR, { kind: "conversation" })).toBe('pr-draft:[["repo","github.com","octo","widgets"],642,"conversation"]');
  });
});

describe("sending a draft", () => {
  const location = { kind: "inline" as const, path: "a.md", side: "RIGHT" as const, line: 3 };

  test("drops the draft once the send succeeds, before the page is updated", async () => {
    const storage = memoryStorage();
    const store = createDraftStore(() => storage);
    store.set(PR, location, "nit");
    const seen: string[] = [];
    await sendThenClearDraft(async () => {
      seen.push(`sent with draft "${store.text(PR, location)}"`);
      return () => seen.push(`applied with draft "${store.text(PR, location)}"`);
    }, () => store.clear(PR, location));
    expect(seen).toEqual(['sent with draft "nit"', 'applied with draft ""']);
    expect(store.list(PR, "inline")).toEqual([]);
  });

  test("keeps the draft when the send fails", async () => {
    const storage = memoryStorage();
    const store = createDraftStore(() => storage);
    store.set(PR, location, "nit");
    await expect(sendThenClearDraft(async () => { throw new Error("409"); }, () => store.clear(PR, location))).rejects.toThrow("409");
    expect(store.text(PR, location)).toBe("nit");
  });

  test("a page update that fails after the send still drops the draft", async () => {
    const storage = memoryStorage();
    const store = createDraftStore(() => storage);
    store.set(PR, location, "nit");
    const error = console.error;
    console.error = () => undefined;
    try {
      await sendThenClearDraft(async () => () => { throw new Error("render"); }, () => store.clear(PR, location));
    } finally {
      console.error = error;
    }
    expect(store.text(PR, location)).toBe("");
  });
});

describe("draftAlreadySent", () => {
  const comment = { id: "p1", body: "nit\n", bodyHtml: "", createdAt: "", path: "a.md", line: 3, side: "RIGHT" as const };
  const detail = {
    viewer: "me",
    pendingReview: { id: "r", commitOid: "c", comments: [comment, { ...comment, id: "p2", body: "thanks", threadId: "t1" }] },
    timeline: [{ kind: "comment" as const, comment: { id: "c1", author: "me", body: "posted", bodyHtml: "", createdAt: "" } }],
  };

  // A send began before any of these comments existed.
  const sent = (text: string) => ({ text, sending: [] as string[] });

  test("recognises an inline note, a reply and a conversation comment a send attempt made", () => {
    expect(draftAlreadySent({ kind: "inline", path: "a.md", side: "RIGHT", line: 3 }, sent("nit"), detail)).toBe(true);
    expect(draftAlreadySent({ kind: "reply", threadId: "t1" }, sent("thanks"), detail)).toBe(true);
    expect(draftAlreadySent({ kind: "conversation" }, sent("posted"), detail)).toBe(true);
  });

  test("keeps different text, another line, and a summary", () => {
    expect(draftAlreadySent({ kind: "inline", path: "a.md", side: "RIGHT", line: 3 }, sent("nit, longer"), detail)).toBe(false);
    expect(draftAlreadySent({ kind: "inline", path: "a.md", side: "RIGHT", line: 4 }, sent("nit"), detail)).toBe(false);
    expect(draftAlreadySent({ kind: "review" }, sent("nit"), detail)).toBe(false);
    expect(draftAlreadySent({ kind: "conversation" }, sent(""), detail)).toBe(false);
  });

  test("keeps the same words typed again on purpose: never sent, or only matched by comments older than the send", () => {
    for (const [location, text, id] of [
      [{ kind: "inline", path: "a.md", side: "RIGHT", line: 3 }, "nit", "p1"],
      [{ kind: "reply", threadId: "t1" }, "thanks", "p2"],
      [{ kind: "conversation" }, "posted", "c1"],
    ] as const) {
      expect(draftAlreadySent(location, { text }, detail)).toBe(false);
      expect(draftAlreadySent(location, { text, sending: [id] }, detail)).toBe(false);
    }
    // A repeat whose send went through: the new comment is not the old one.
    const twice = { ...detail, timeline: [...detail.timeline, { kind: "comment" as const, comment: { id: "c2", author: "me", body: "posted", bodyHtml: "", createdAt: "" } }] };
    expect(draftAlreadySent({ kind: "conversation" }, { text: "posted", sending: ["c1"] }, twice)).toBe(true);
  });

  test("the store records a send attempt, and typing drops it", () => {
    const storage = memoryStorage();
    const store = createDraftStore(() => storage);
    const where = { kind: "conversation" as const };
    store.set(PR, where, "posted");
    expect(store.get(PR, where)?.sending).toBeUndefined();
    store.markSending(PR, where, "posted", matchingComments(where, "posted", detail));
    expect(store.get(PR, where)).toMatchObject({ text: "posted", sending: ["c1"] });
    store.set(PR, where, "posted");
    expect(store.get(PR, where)?.sending).toBeUndefined();
  });

  test("an edit is sent when the comment says it, or when the comment is gone", () => {
    expect(draftAlreadySent({ kind: "edit", commentId: "p1" }, { text: "nit" }, detail)).toBe(true);
    expect(draftAlreadySent({ kind: "edit", commentId: "p1" }, { text: "nit, reworded" }, detail)).toBe(false);
    expect(draftAlreadySent({ kind: "edit", commentId: "gone" }, { text: "anything" }, detail)).toBe(true);
  });

  test("a missing pending comment only retires its draft after a complete read", () => {
    const edit = { kind: "edit", commentId: "p1" } as const;
    const draft = { text: "my unfinished edit" };
    const omitted = { timeline: 0, threads: false, files: false, unavailable: [] };
    const missing = { ...detail, pendingReview: null };
    expect(draftAlreadySent(edit, draft, { ...missing, omitted: { ...omitted, unavailable: ["threads"] } })).toBe(false);
    expect(draftAlreadySent(edit, draft, { ...missing, omitted: { ...omitted, pendingReview: true } })).toBe(false);
    expect(draftAlreadySent(edit, draft, { ...missing, omitted: { ...omitted, unavailable: ["checks"] } })).toBe(true);
    expect(draftAlreadySent(edit, draft, { ...detail, omitted })).toBe(false);
  });
});
