// The pure half of the workspace switcher (shell/switcher.ts): what its
// button and chip say, how its search matches rows, and how the arrow keys
// move through them. The switcher names the checkout you are *working in*
// (its files, terminal and agent) in the same words everywhere.
//
// No DOM and no imports, so both the Hub's part (hub-nav.ts) and the
// switcher can use it.

// --- The button and the chip ------------------------------------------------

// A long name is cut in the middle, so both its start (the branch's kind,
// `feat/`, `fix/`) and its end (what it is about) stay readable.
export function middleTruncate(text: string, max: number): string {
  if (text.length <= max || max < 5) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
}

// The spoken name of the touch button (and the chip): where you work, then
// the badge. `repository` is null outside a repository family, where the
// name is the workspace's display name. Inside one the repository always
// leads, even when the branch shares its name (`docs, docs`), as the status
// card reads.
export function switcherSpokenName(input: {
  repository: string | null;
  name: string;
  badge: string;
  stopped?: boolean;
}): string {
  const where = input.repository ? `${input.repository}, ${input.name}` : input.name;
  const parts = [`Switch. Working in ${where}${input.stopped ? ", stopped" : ""}.`];
  if (input.badge) parts.push(`${input.badge}.`);
  return parts.join(" ");
}

// What a start from the switcher (a row, or the status card's Start) says
// while it is under way or after it failed.
export const START_WORDS = { starting: "Starting…", unlock: "Unlock in Hub…", failed: "Start failed" } as const;
// Where a Start the switcher asked for stands.
export type StartState = keyof typeof START_WORDS;

// What the switcher's faces badge about OTHER workspaces. Awaiting outranks
// finished, which outranks working: a question the user has to answer is the
// thing worth a glance; work done that they have not seen is worth a look;
// agents merely busy elsewhere are a quieter note.
export type SwitcherBadge =
  | { kind: "awaiting"; count: number }
  | { kind: "finished"; count: number }
  | { kind: "working"; count: number }
  | null;

// What the badge shows: how many OTHER workspaces, and what they are doing or
// want. A narrow bar or rail has room for the number alone.
const BADGE_WORDS = { awaiting: "waiting", finished: "done", working: "working" } as const;

export function switcherBadgeText(badge: SwitcherBadge, compact = false): string {
  if (badge === null) return "";
  return compact ? String(badge.count) : `${badge.count} other ${BADGE_WORDS[badge.kind]}`;
}

// The badge's spoken form — each face's accessible name and tooltip carry it,
// so the state is never colour alone. It names the workspaces it counts, the
// first few of a long list.
const NAMED_WORKSPACES = 3;

export function switcherBadgeLabel(badge: SwitcherBadge, names: readonly string[] = []): string {
  if (badge === null) return "";
  const one = badge.count === 1;
  const others = `${badge.count} other ${one ? "workspace" : "workspaces"}`;
  const more = names.length - NAMED_WORKSPACES;
  const which = names.length === 0 ? "" : `: ${names.slice(0, NAMED_WORKSPACES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  switch (badge.kind) {
    case "awaiting":
      return `${others} ${one ? "needs" : "need"} your answer${which}`;
    case "finished":
      return `Work finished in ${others}${which}`;
    case "working":
      return `Agents working in ${others}${which}`;
  }
}

// --- Repository headings -------------------------------------------------------

// Repositories that share a name are told apart by their paths. A phone's
// heading has room for little, so each shows only the shortest tail of its
// path that no other one shares (`…/work/atlas` against `…/play/atlas`), and
// the whole path when nothing shorter tells it apart.
export function distinguishingTails(paths: readonly string[]): string[] {
  const segments = paths.map(path => path.split("/").filter(Boolean));
  return paths.map((path, index) => {
    const own = segments[index]!;
    for (let length = 1; length < own.length; length += 1) {
      const tail = own.slice(-length).join("/");
      const shared = segments.some((other, otherIndex) => otherIndex !== index && other.slice(-length).join("/") === tail);
      if (!shared) return `…/${tail}`;
    }
    return path;
  });
}

// --- Search -------------------------------------------------------------------

function searchNeedle(query: string): string {
  return query.trim().toLowerCase();
}

export function matchesSearch(fields: readonly (string | null | undefined)[], query: string): boolean {
  const needle = searchNeedle(query);
  if (!needle) return true;
  return fields.some(field => typeof field === "string" && field.toLowerCase().includes(needle));
}

// ArrowDown / ArrowUp over the rows, wrapping: with nothing active (or the
// active row filtered away) Down starts at the first row and Up at the last.
export function nextListSelection<T>(keys: readonly T[], selected: T | null, key: "ArrowDown" | "ArrowUp"): T | null {
  if (keys.length === 0) return null;
  const index = selected === null ? -1 : keys.indexOf(selected);
  if (index === -1) return key === "ArrowDown" ? keys[0]! : keys.at(-1)!;
  return keys[(index + (key === "ArrowDown" ? 1 : keys.length - 1)) % keys.length]!;
}

// The workspace's name on the collapsed sidebar's rail: one line, or two that
// meet at one of the name's own separators, as even as they get. A line that is
// still too long is cut at its end (styles.css), never broken inside a word.
export function railNameLines(name: string): string[] {
  let best = [name];
  let longest = Infinity;
  for (const { index } of name.matchAll(/(?<=[-_./\s])(?=[^-_./\s])/g)) {
    const lines = [name.slice(0, index), name.slice(index)];
    const length = Math.max(lines[0]!.trimEnd().length, lines[1]!.length);
    if (length < longest) [best, longest] = [lines, length];
  }
  return best;
}
