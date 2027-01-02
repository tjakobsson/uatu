/** A prompt's opening words on one line, cut between words with an ellipsis. */
export function promptSnippet(text: string, limit = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit - 1);
  // A next character that is a space means the cut already falls between words.
  const space = line[limit - 1] === " " ? cut.length : cut.lastIndexOf(" ");
  // One long word (a path, a URL) has no boundary worth keeping to.
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
