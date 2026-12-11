// Reading a watched file without following a link out of its watch root.
//
// The index, the preview, search, and diff address a file by the path its
// observer reported under a watch root. A directory on that path, or the file
// itself, can be replaced by a symbolic link after the file was indexed, and
// the polling observer (`fs.watchFile`) reports the link target's metadata.
// Every read of a watched file's content or metadata goes through here.
//
// The rule: the watch root is trusted as given (a root may itself be a
// symlink; `resolveWatchRoots` accepts it through `fs.stat`), and nothing
// between the root and the file may be a link. The file must be a regular
// file. A file that fails the rule is refused with `UNCONTAINED`, which every
// caller treats like a missing file: the index drops the path, render answers
// 404, search skips it.
//
// Static fallback serving (`server/static-files.ts`) applies a looser rule on
// purpose — an in-root directory link that resolves inside the root may serve
// an image — and checks real-path containment itself.

import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";

export const UNCONTAINED = "EUNCONTAINED";

export class UncontainedFileError extends Error {
  readonly code = UNCONTAINED;
  constructor(target: string) {
    super(`not a regular file inside its watch root: ${target}`);
  }
}

export function isUncontained(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === UNCONTAINED;
}

function segmentsBelow(rootPath: string, target: string): string[] {
  const relative = path.relative(rootPath, target);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new UncontainedFileError(target);
  }
  return relative.split(path.sep);
}

// Return the exact path we walked. Opening the raw input instead could give
// `..` a different meaning if the preceding component were a link.
// The walk is not atomic: an ancestor can change between successive lstats.
// Node does not expose a directory-relative open with beneath-root semantics.
async function walkContainedFile(rootPath: string, target: string) {
  let current = rootPath;
  let stats: Stats | undefined;
  for (const segment of segmentsBelow(rootPath, target)) {
    current = path.join(current, segment);
    stats = await fs.lstat(current);
    if (stats.isSymbolicLink()) throw new UncontainedFileError(target);
  }
  if (!stats?.isFile()) throw new UncontainedFileError(target);
  return { filePath: current, stats };
}

// Missing paths keep their fs error; links and non-files are UNCONTAINED.
export async function statContainedFile(rootPath: string, target: string): Promise<Stats> {
  return (await walkContainedFile(rootPath, target)).stats;
}

// Not following a final link, and not blocking on a FIFO that was swapped in.
// Neither flag exists on Windows, which uatu does not serve from.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

// Check every component before open: O_NOFOLLOW only guards the last one.
// An atomic save can replace the file between the walk and open. Accept the
// replacement only if a fresh walk names the file we actually opened.
export async function openContainedFile(rootPath: string, target: string): Promise<{ handle: fs.FileHandle; stats: Stats }> {
  const { filePath, stats: before } = await walkContainedFile(rootPath, target);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, OPEN_FLAGS);
  } catch (error) {
    // O_NOFOLLOW on a final link fails with ELOOP (EMLINK on FreeBSD).
    if (["ELOOP", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new UncontainedFileError(target);
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new UncontainedFileError(target);
    if (!sameFile(opened, before) && !sameFile(opened, await statContainedFile(rootPath, filePath))) {
      throw new UncontainedFileError(target);
    }
    return { handle, stats: opened };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

// The contained file's text and metadata, read through the handle that was
// checked. With `maxBytes`, a larger file is not read: `text` is null.
export async function readContainedFile(
  rootPath: string,
  target: string,
  options: { maxBytes?: number } = {},
): Promise<{ text: string | null; stats: Stats }> {
  const { handle, stats } = await openContainedFile(rootPath, target);
  try {
    if (options.maxBytes !== undefined && stats.size > options.maxBytes) return { text: null, stats };
    return { text: await handle.readFile({ encoding: "utf8" }), stats };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
