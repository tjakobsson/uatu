// A table that needs more than the reading column grows out of it to both
// sides (styles.css). One that needs only a few pixels more would stand out by
// those few and look misplaced: it wraps a cell instead and keeps to the
// column.

const KEPT_CLASS = "keeps-to-column";
/** How much more than the column a table may ask for and still be kept in it. */
const SLIGHT = 1.1;

let sizes: ResizeObserver | null = null;

/** Decided once per table, as soon as it is laid out with room to spare: squeezed by the card, it does not show what it needs. */
function decide(tables: HTMLElement[]): void {
  const open = tables.map(table => ({ table, needs: table.offsetWidth }))
    .filter(({ table, needs }) => needs > 0 && needs < (table.parentElement?.clientWidth ?? 0));
  for (const { table } of open) {
    sizes?.unobserve(table);
    table.classList.add(KEPT_CLASS);
  }
  const kept = open.map(({ table, needs }) => needs <= table.offsetWidth * SLIGHT && table.scrollWidth <= table.clientWidth);
  open.forEach(({ table }, index) => { if (!kept[index]) table.classList.remove(KEPT_CLASS); });
}

/** Measured after the mount's layout: a read during it would lay out a document whose images have no size yet. */
export function fitTables(content: ParentNode): void {
  if (typeof ResizeObserver !== "function") return;
  sizes?.disconnect();
  sizes = new ResizeObserver(entries => decide(entries.map(entry => entry.target as HTMLElement)));
  for (const table of content.querySelectorAll<HTMLElement>("table")) sizes.observe(table);
}
