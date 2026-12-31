/** Keep the initial visit's links stable; tool/task rows still name their
 * underlying call as `tool:<call>` and `task:<task>` in every visit. */
export function publicRow(segment: number, id: string): string {
  if (!segment) return id;
  const prefix = id.startsWith("tool:") || id.startsWith("task:") ? id.slice(0, 5) : "";
  return `${prefix}visit:${segment}:${id.slice(prefix.length)}`;
}

export function visitKey(segment: number, id: string): string {
  return segment ? `visit:${segment}:${id}` : id;
}
