// Which rows of a diff make one change, and which change comes next.

export type Span = { top: number; bottom: number };

// Changed rows that touch are one change. The split layout has both sides'
// rows, in two columns: sorted by position they join up the same way.
export function groupChanges(rows: Span[]): Span[] {
  const changes: Span[] = [];
  for (const row of [...rows].sort((a, b) => a.top - b.top)) {
    const last = changes.at(-1);
    if (last && row.top <= last.bottom + 1) last.bottom = Math.max(last.bottom, row.bottom);
    else changes.push({ top: row.top, bottom: row.bottom });
  }
  return changes;
}

// The change to go to from `line`, the height a jump puts a change at. Past
// the last change comes the first again, and the other way round.
export function stepChange(changes: Span[], line: number, direction: 1 | -1): number {
  const index = direction === 1
    ? changes.findIndex(change => change.top > line + 2)
    : changes.findLastIndex(change => change.top < line - 2);
  if (index !== -1) return index;
  return direction === 1 ? 0 : changes.length - 1;
}
