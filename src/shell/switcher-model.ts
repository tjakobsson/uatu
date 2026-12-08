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
// name is the workspace's display name.
export function switcherSpokenName(input: {
  repository: string | null;
  name: string;
  badge: string;
  stopped?: boolean;
}): string {
  const where = input.repository && input.repository !== input.name ? `${input.repository}, ${input.name}` : input.name;
  const parts = [`Switch. Working in ${where}${input.stopped ? ", stopped" : ""}.`];
  if (input.badge) parts.push(`${input.badge}.`);
  return parts.join(" ");
}

// --- Search -------------------------------------------------------------------

export function searchNeedle(query: string): string {
  return query.trim().toLowerCase().replace(/^#/, "");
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
