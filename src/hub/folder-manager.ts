import { promises as nodeFs } from "node:fs";
import path from "node:path";

import type { CredentialMetadataStore } from "./credential-store";
import type { PersonalWorkspaceStateStore } from "./personal-state";
import { isPathAtOrBelow, normalizeAbsolutePath, PathReservationCoordinator } from "./path-reservations";
import { defaultWorkspaceDisplayName, validateWorkspaceDisplayName, type WorkspaceEntry, type WorkspaceRegistry } from "./registry";
import { loadNoReplaceRename, type NoReplaceRename } from "./rename-no-replace";
import type { WorktreeDependencyProbe } from "./worktree-rename-guard";
import type { SessionManager, SessionsStoppedResult } from "./sessions";

const JOURNAL_VERSION = 1 as const;

export type FolderManagerErrorCode =
  | "invalid-input"
  | "not-found"
  | "conflict"
  | "permission-denied"
  | "not-empty"
  | "internal";

export class FolderManagerError extends Error {
  constructor(
    readonly code: FolderManagerErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FolderManagerError";
  }
}

export type CreateFolderInput = { parent: string; name: string };
export type RenameFolderInput = { path: string; name: string; stop?: boolean };
export type RemoveFolderInput = { path: string; stop?: boolean };

export type CreateFolderResult = { path: string };
export type RenameFolderResult = { path: string; workspaceIds: string[] };
export type RemoveFolderResult = { path: string; workspaceId?: string };
export type CoordinatedFolderResult<T> = SessionsStoppedResult<T>;

// dev+ino as strings, captured and compared through bigint lstat — 64-bit
// inode numbers exceed safe JSON integers AND Number precision, and a
// rounded ino could make two distinct directories serialize identically.
// Recorded so recovery can tell the successfully renamed folder — and, on
// the claimed-placeholder fallback path, our own empty destination claim —
// from a foreign directory.
type DirectoryIdentity = { dev: string; ino: string };

type RenameJournal = {
  version: typeof JOURNAL_VERSION;
  operation: "rename";
  source: string;
  destination: string;
  before: WorkspaceEntry[];
  after: WorkspaceEntry[];
  // Absent in journals from builds that predate identities; recovery then
  // treats a both-exist state as ambiguous, exactly as before. claim is
  // recorded only by the claimed-placeholder strategy — neither the
  // no-replace rename path nor the Windows plain rename creates a
  // placeholder.
  identities?: { source: DirectoryIdentity; claim?: DirectoryIdentity };
};

type RemoveJournal = {
  version: typeof JOURNAL_VERSION;
  operation: "remove";
  source: string;
  entry: WorkspaceEntry;
  // The removed directory's identity, recorded before the rmdir. Absent in
  // journals from builds that predate identities; recovery then falls back
  // to existence alone, exactly as before.
  identity?: DirectoryIdentity;
};

export type PendingFolderMutation = RenameJournal | RemoveJournal;

type FileSystem = Pick<typeof nodeFs, "lstat" | "realpath" | "mkdir" | "readdir" | "rename" | "rmdir" | "readFile" | "open" | "unlink" | "chmod" | "rm">;

type FolderRegistry = Pick<WorkspaceRegistry,
  "atOrBelow" | "byId" | "byPath" | "list" | "remove" | "replacePathPrefix" | "restoreEntries"
>;

type FolderSessions = Pick<SessionManager, "runWithSessionsStopped">;
type PersonalState = Pick<PersonalWorkspaceStateStore, "forgetWorkspace" | "recoverPendingForgets" | "removeWorkspace">;
type CredentialState = Pick<CredentialMetadataStore, "removeWorkspaceAssignments">;

export type FolderManagerOptions = {
  journalPath: string;
  // Journals of sibling coordinators (the onboarding journal) whose pending
  // record also freezes folder mutations: a committed-but-uncleared
  // onboarding is recognized during its recovery by id + path, so its
  // folder must not move before that recovery reconciles.
  recoveryJournalPaths?: readonly string[];
  registry: FolderRegistry;
  sessions: FolderSessions;
  personalState: PersonalState;
  credentials: CredentialState;
  reservations: PathReservationCoordinator;
  // The Git worktree-dependency guard consulted before a rename. Absent in
  // fixtures that have no Git concern at all; present in the real Hub, where
  // an unestablished verdict must refuse the move.
  worktreeDependencies?: WorktreeDependencyProbe;
  fs?: FileSystem;
  // Test seam for the kernel no-replace rename; defaults to the platform
  // primitive on the real filesystem and to none with an injected fs.
  renameNoReplace?: NoReplaceRename | null;
  // Test seam for the platform whose rename semantics apply; defaults to
  // the running platform. Only "win32" vs everything else matters.
  platform?: NodeJS.Platform;
};

function closedObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FolderManagerError("invalid-input", "request must be an object");
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set(fields);
  if (Object.keys(record).some(key => !allowed.has(key))) {
    throw new FolderManagerError("invalid-input", "request contains an unknown field");
  }
  return record;
}

function absolutePath(value: unknown, field: string): string {
  if (typeof value !== "string" || value.includes("\0") || !path.isAbsolute(value)) {
    throw new FolderManagerError("invalid-input", `${field} must be an absolute path`);
  }
  return normalizeAbsolutePath(value);
}

/**
 * The name rule itself, exported so the published `FolderName` pattern is
 * checked against this predicate rather than against a copy of it.
 * Self-contained: the Hub's Add workspace page embeds its source.
 *
 * The whole control category (Cc — the C0 range, DEL, and the C1 range
 * U+0080–U+009F) AND Unicode format characters (Cf — the zero-width family,
 * the bidi embedding and override controls, and the BOM) are rejected: the
 * same class validateWorkspaceDisplayName holds a display name to. None of
 * them survive a nonempty check — trim() leaves them in place — so a name
 * made only of them would create a directory that renders blank, and one
 * containing a bidi control can make the created folder display a name
 * other than the path it occupies.
 */
export function isVisibleFolderName(value: string): boolean {
  return !(
    value.trim() === ""
    || value === "."
    || value === ".."
    || value.startsWith(".")
    || value.includes("/")
    || value.includes("\\")
    || /[\p{Cc}\p{Cf}]/u.test(value)
  );
}

function folderName(value: unknown): string {
  if (typeof value !== "string" || !isVisibleFolderName(value)) {
    throw new FolderManagerError("invalid-input", "name must be one visible non-hidden path segment");
  }
  return value;
}

function stopFlag(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new FolderManagerError("invalid-input", "stop must be a boolean");
  return value;
}

function parseCreate(value: unknown): CreateFolderInput {
  const input = closedObject(value, ["parent", "name"]);
  return { parent: absolutePath(input.parent, "parent"), name: folderName(input.name) };
}

function parseRename(value: unknown): RenameFolderInput {
  const input = closedObject(value, ["path", "name", "stop"]);
  return { path: absolutePath(input.path, "path"), name: folderName(input.name), stop: stopFlag(input.stop) };
}

function parseRemove(value: unknown): RemoveFolderInput {
  const input = closedObject(value, ["path", "stop"]);
  return { path: absolutePath(input.path, "path"), stop: stopFlag(input.stop) };
}

function safeFsError(error: unknown, fallback: string): FolderManagerError {
  if (error instanceof FolderManagerError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return new FolderManagerError("not-found", "folder was not found", { cause: error });
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return new FolderManagerError("permission-denied", "filesystem permission denied", { cause: error });
  }
  if (code === "ENOTEMPTY") return new FolderManagerError("not-empty", "folder is not empty", { cause: error });
  if (code === "EEXIST" || code === "EBUSY") {
    return new FolderManagerError("conflict", "folder operation conflicts with an existing filesystem entry", { cause: error });
  }
  if (code === "ENOTDIR" || code === "EISDIR") {
    return new FolderManagerError("invalid-input", "folder path is not a directory", { cause: error });
  }
  if (error instanceof Error && /workspace path collision/.test(error.message)) {
    return new FolderManagerError("conflict", "folder operation conflicts with a registered workspace path", { cause: error });
  }
  return new FolderManagerError("internal", fallback, { cause: error });
}

function parseEntry(value: unknown): WorkspaceEntry {
  const entry = closedJournalObject(value, ["id", "path", "backend", "displayName"], "workspace entry");
  if (typeof entry.id !== "string" || entry.id === "" || entry.backend !== "local") {
    throw new Error("invalid workspace entry");
  }
  const source = journalAbsolutePath(entry.path);
  // Journals written before display names existed lack the field; default it
  // exactly like registry migration so recovery restores a valid entry.
  const displayName = entry.displayName === undefined
    ? defaultWorkspaceDisplayName(source)
    : validateWorkspaceDisplayName(entry.displayName);
  return { id: entry.id, path: source, backend: "local", displayName };
}

function closedJournalObject(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  const allowed = new Set(fields);
  if (Object.keys(record).some(key => !allowed.has(key))) throw new Error(`${label} contains an unknown field`);
  return record;
}

function parseIdentity(value: unknown): DirectoryIdentity {
  const record = closedJournalObject(value, ["dev", "ino"], "directory identity");
  if (typeof record.dev !== "string" || record.dev === "" || typeof record.ino !== "string" || record.ino === "") {
    throw new Error("invalid directory identity");
  }
  return { dev: record.dev, ino: record.ino };
}

function parseIdentities(value: unknown): { source: DirectoryIdentity; claim?: DirectoryIdentity } {
  const record = closedJournalObject(value, ["source", "claim"], "rename journal identities");
  return {
    source: parseIdentity(record.source),
    ...(record.claim === undefined ? {} : { claim: parseIdentity(record.claim) }),
  };
}

function directoryIdentity(stats: { dev: number | bigint; ino: number | bigint }): DirectoryIdentity {
  return { dev: String(stats.dev), ino: String(stats.ino) };
}

function journalAbsolutePath(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0") || !path.isAbsolute(value)) throw new Error("journal path must be absolute");
  return normalizeAbsolutePath(value);
}

function parseJournal(value: unknown): PendingFolderMutation {
  const base = closedJournalObject(
    value,
    (value as { operation?: unknown })?.operation === "rename"
      ? ["version", "operation", "source", "destination", "before", "after", "identities"]
      : ["version", "operation", "source", "entry", "identity"],
    "folder mutation journal",
  );
  if (base.version !== JOURNAL_VERSION) throw new Error("unsupported folder mutation journal version");
  if (base.operation === "rename") {
    if (!Array.isArray(base.before) || !Array.isArray(base.after) || base.before.length === 0 || base.before.length !== base.after.length) {
      throw new Error("invalid rename journal entries");
    }
    const before = base.before.map(parseEntry);
    const after = base.after.map(parseEntry);
    if (before.some((entry, index) => entry.id !== after[index]?.id || entry.backend !== after[index]?.backend)) {
      throw new Error("rename journal identity mismatch");
    }
    return {
      version: JOURNAL_VERSION,
      operation: "rename",
      source: journalAbsolutePath(base.source),
      destination: journalAbsolutePath(base.destination),
      before,
      after,
      ...(base.identities === undefined ? {} : { identities: parseIdentities(base.identities) }),
    };
  }
  if (base.operation === "remove") {
    return {
      version: JOURNAL_VERSION,
      operation: "remove",
      source: journalAbsolutePath(base.source),
      entry: parseEntry(base.entry),
      ...(base.identity === undefined ? {} : { identity: parseIdentity(base.identity) }),
    };
  }
  throw new Error("unsupported folder mutation journal operation");
}

class FolderMutationJournal {
  private counter = 0;

  constructor(
    private readonly filePath: string,
    private readonly fs: FileSystem,
    // POSIX only; see syncDirectory.
    private readonly syncsDirectory: boolean,
  ) {}

  // Persists the journal's own DIRECTORY ENTRY. handle.sync() below makes
  // the temporary file's contents durable, and nothing more: the rename
  // that publishes the journal, and the unlink that clears it, are
  // directory metadata that a host crash can still lose. Without this
  // fsync a power loss right after a write can drop the journal while the
  // folder rename or rmdir it fences survives the reboot — the registry
  // left pointing at the old path with no recovery record, which is the
  // exact crash window the journal exists to close.
  //
  // Directory fsync is a POSIX primitive. Windows has no equivalent —
  // opening a directory through fs.open fails outright there — but NTFS
  // journals its own metadata, and this file already degrades to what the
  // platform offers (the plain-rename fallback), so it degrades here too.
  private async syncDirectory(): Promise<void> {
    if (!this.syncsDirectory) return;
    const handle = await this.fs.open(path.dirname(this.filePath), "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async read(): Promise<PendingFolderMutation | undefined> {
    try {
      const stats = await this.fs.lstat(this.filePath);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) throw new Error("journal must be a single regular file");
      if ((stats.mode & 0o777) !== 0o600) throw new Error("journal permissions must be 0600");
      if (typeof process.getuid === "function" && stats.uid !== process.getuid()) throw new Error("journal is not owned by the current user");
      return parseJournal(JSON.parse(await this.fs.readFile(this.filePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("pending folder mutation journal is invalid", { cause: error });
    }
  }

  async write(record: PendingFolderMutation): Promise<void> {
    const temp = `${this.filePath}.${process.pid}.${this.counter += 1}.tmp`;
    let created = false;
    try {
      const handle = await this.fs.open(temp, "wx", 0o600);
      created = true;
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.fs.rename(temp, this.filePath);
      created = false;
      await this.fs.chmod(this.filePath, 0o600);
      // Fails the write: an unpersisted publication is no journal at all,
      // and the caller must not cross the filesystem mutation boundary
      // behind it. The error propagates raw, like every other failure
      // here, and callers map it through safeFsError.
      await this.syncDirectory();
    } catch (error) {
      if (created) await this.fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async clear(): Promise<void> {
    try {
      await this.fs.unlink(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Nothing was unlinked, so there is no directory entry to persist.
      return;
    }
    // Swallowed, unlike the write path's sync above. The unlink already
    // removed the journal from the live namespace, so the clear IS done;
    // only its durability is in doubt. Reporting failure here would make
    // every caller's catch branch act on a journal that no longer exists —
    // and the rename's branch reverses the committed filesystem rename,
    // a mutation now fenced by nothing. A crash between that reverse
    // rename and restoreEntries leaves startup with no pending mutation,
    // the registry pointing at the destination, and the folder back at the
    // source: the exact divergence this journal exists to prevent.
    // The residue of an unpersisted unlink is far milder — a power loss
    // can resurrect the journal, and it resurrects describing a mutation
    // that COMPLETED, which is ordinary work for recover() (its
    // both-exist and committed-state branches resolve it and clear it
    // again). A fence until the next startup beats an unjournaled
    // rollback. So after this point clear() throws only when the journal
    // is still present, which is what its callers treat it as.
    await this.syncDirectory().catch(() => undefined);
  }
}

// Canonicalizes a possibly-missing path: the deepest existing ancestor is
// resolved with realpath and the missing remainder rejoined verbatim (its
// components do not exist, so they cannot traverse further symlinks).
// Returns undefined when no ancestor resolves; missing-path errors on an
// ancestor walk down, everything else (EACCES) propagates.
async function canonicalizeNearestAncestor(
  persisted: string,
  fileSystem: Pick<FileSystem, "realpath">,
): Promise<string | undefined> {
  let prefix = persisted;
  const suffix: string[] = [];
  for (;;) {
    const parent = path.dirname(prefix);
    if (parent === prefix) return undefined;
    suffix.unshift(path.basename(prefix));
    prefix = parent;
    try {
      return path.join(await fileSystem.realpath(prefix), ...suffix);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
  }
}

// Registries persisted before path canonicalization can hold alias paths
// (a registration reached through a symlinked ancestor). Canonical-path
// lookups would treat those entries as unrelated — a folder mutation would
// skip their session stops and path updates, workspace registration would
// mint a duplicate id for the same repository, and a stale claim would not
// block its canonical destination — so all of them reconcile stored
// aliases to their canonical form before any exact-path lookup. A vanished
// folder stays registered, but at its canonical spelling: the missing leaf
// is rejoined onto its deepest existing ancestor's resolution.
// Returns the canonical paths of unresolvable duplicate pairs (both the
// alias and canonical spelling registered): callers that mutate folders
// must refuse operations overlapping those paths, since lookups see only
// the canonical twin.
export async function reconcileRegisteredAliasPaths(
  registry: Pick<WorkspaceRegistry, "list" | "replacePathPrefix">,
  fileSystem: Pick<FileSystem, "realpath"> = nodeFs,
): Promise<string[]> {
  const collided: string[] = [];
  // Every rewrite invalidates the snapshot: a parent prefix replacement
  // also moves its descendants, and a rewritten descendant may still
  // traverse a further symlink. Each pass therefore restarts from a fresh
  // snapshot after the first rewrite and the loop runs to a fixpoint —
  // realpath is deterministic and every rewrite strictly resolves at least
  // one link, so a pass with no rewrite terminates the loop.
  for (;;) {
    let rewrote = false;
    for (const entry of registry.list()) {
      const persisted = normalizeAbsolutePath(entry.path);
      let canonical: string | undefined;
      try {
        canonical = normalizeAbsolutePath(await fileSystem.realpath(persisted));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        // Anything but a missing path (EACCES on an alias ancestor) fails
        // the caller closed: skipping would silently exempt this entry
        // from canonical-path matching while its directory may still be
        // affected.
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw safeFsError(error, "registered workspace path reconciliation failed");
        }
        try {
          const rejoined = await canonicalizeNearestAncestor(persisted, fileSystem);
          canonical = rejoined === undefined ? undefined : normalizeAbsolutePath(rejoined);
        } catch (ancestorError) {
          throw safeFsError(ancestorError, "registered workspace path reconciliation failed");
        }
      }
      if (canonical === undefined || canonical === persisted) continue;
      try {
        await registry.replacePathPrefix(persisted, canonical);
      } catch (error) {
        if (error instanceof Error && /workspace path collision/.test(error.message)) {
          // A legacy registry can hold BOTH the alias and the canonical
          // spelling of one repository — a state the old lexical
          // registration flow allowed. Neither entry can be rewritten or
          // merged automatically (each carries its own stable id,
          // personal state, and assignments), so the alias twin stays as
          // recorded and the collided canonical path is reported to the
          // caller: unrelated folders keep working, while mutations that
          // would touch the collided tree must refuse.
          if (!collided.includes(canonical)) collided.push(canonical);
          continue;
        }
        throw safeFsError(error, "registered workspace path reconciliation failed");
      }
      rewrote = true;
      break;
    }
    if (!rewrote) return collided;
  }
}

export class FolderManager {
  private readonly fs: FileSystem;
  private readonly journal: FolderMutationJournal;
  private readonly renameNoReplace: NoReplaceRename | null;
  private readonly claimsDestination: boolean;
  private operationChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: FolderManagerOptions) {
    this.fs = options.fs ?? nodeFs;
    // The one platform question this class asks: POSIX or Windows. It
    // decides both the rename fallback below and whether the journal can
    // fsync its containing directory.
    const posix = (options.platform ?? process.platform) !== "win32";
    this.journal = new FolderMutationJournal(options.journalPath, this.fs, posix);
    // The kernel-level no-replace rename applies only to the real
    // filesystem; an injected fs (failure-injection tests) exercises the
    // claimed-placeholder fallback its hooks can observe.
    this.renameNoReplace = options.renameNoReplace !== undefined
      ? options.renameNoReplace
      : options.fs
        ? null
        : loadNoReplaceRename();
    // Which fallback the rename degrades to when no kernel no-replace
    // primitive is available. POSIX rename() silently replaces an EMPTY
    // destination directory, so the fallback must claim the destination
    // itself (mkdir) and replace only that claim. Windows rename refuses
    // ANY existing destination, an empty directory included — a plain
    // rename is already a no-replace rename there, and loadNoReplaceRename()
    // returns null on win32, so claiming first would make the placeholder we
    // just created block every rename, registered or not. There is no
    // Windows CI, so that path stays as simple as the platform allows:
    // probe the destination, then rename.
    this.claimsDestination = posix;
  }

  create(input: unknown): Promise<CreateFolderResult> {
    return this.enqueue(async () => {
      const parsed = parseCreate(input);
      await this.assertNoPendingMutation();
      const parent = await this.canonicalDirectory(parsed.parent);
      const destination = path.join(parent, parsed.name);
      const reservation = this.reserve([destination]);
      try {
        // A missing directory's registration is deliberately retained;
        // creating an unrelated empty folder at that path would hand it
        // the old workspace's stable id, personal state, and credential
        // assignments. Reconciled first, so an alias-spelled stale claim
        // matches its canonical destination too.
        this.assertNoCollidedOverlap(await this.reconcileRegisteredAliases(), destination);
        if (this.options.registry.atOrBelow(destination).length > 0) {
          throw new FolderManagerError("conflict", "destination is claimed by a registered workspace");
        }
        await this.assertMissing(destination);
        await this.fs.mkdir(destination);
        return { path: destination };
      } catch (error) {
        throw safeFsError(error, "folder creation failed");
      } finally {
        reservation.release();
      }
    });
  }

  rename(input: unknown): Promise<CoordinatedFolderResult<RenameFolderResult>> {
    return this.enqueue(async () => {
      const parsed = parseRename(input);
      await this.assertNoPendingMutation();
      const source = await this.canonicalDirectory(parsed.path);
      const destination = path.join(path.dirname(source), parsed.name);
      if (destination === source) throw new FolderManagerError("conflict", "source and destination are the same folder");
      const reservation = this.reserve([source, destination]);
      try {
        // Before anything else, and before any stop authorization is even
        // considered: stopping Uatu sessions cannot make a move that breaks
        // Git links safe, and an inconclusive answer fails closed.
        await this.assertNoWorktreeDependencies(source);
        await this.assertMissing(destination);
        const collided = await this.reconcileRegisteredAliases();
        this.assertNoCollidedOverlap(collided, source);
        this.assertNoCollidedOverlap(collided, destination);
        const affected = this.options.registry.atOrBelow(source);
        // A destination absent on disk can still be claimed by a registered
        // workspace — missing paths are deliberately retained. Renaming
        // onto it would point that stable workspace id (and its personal
        // state and credential assignments) at unrelated content.
        if (this.options.registry.atOrBelow(destination).length > 0) {
          throw new FolderManagerError("conflict", "destination is claimed by a registered workspace");
        }
        return await this.options.sessions.runWithSessionsStopped(
          affected.map(entry => entry.id),
          parsed.stop === true,
          async () => {
            await this.assertDirectory(source);
            await this.assertMissing(destination);
            // Predecessors in the lifecycle queue (a concurrent forget) may
            // have unregistered entries after the capture above; the
            // re-read keeps a forgotten entry out of the journal, which
            // recovery would otherwise resurrect with its personal state
            // and assignments already deleted.
            const current = this.options.registry.atOrBelow(source);
            if (current.length === 0) {
              try {
                await this.renameWithoutReplacement(source, destination);
              } catch (error) {
                throw safeFsError(error, "folder rename failed");
              }
              return { path: destination, workspaceIds: [] };
            }
            return await this.renameRegistered(source, destination, current);
          },
        );
      } finally {
        reservation.release();
      }
    });
  }

  remove(input: unknown): Promise<CoordinatedFolderResult<RemoveFolderResult>> {
    return this.enqueue(async () => {
      const parsed = parseRemove(input);
      await this.assertNoPendingMutation();
      const source = await this.canonicalDirectory(parsed.path);
      const reservation = this.reserve([source]);
      try {
        this.assertNoCollidedOverlap(await this.reconcileRegisteredAliases(), source);
        const entry = this.options.registry.byPath(source);
        return await this.options.sessions.runWithSessionsStopped(
          entry ? [entry.id] : [],
          parsed.stop === true,
          async () => {
            await this.assertDirectory(source);
            // Predecessors in the lifecycle queue (a concurrent forget of
            // this workspace) may have unregistered the folder after the
            // capture above; the re-read turns an already-forgotten entry
            // into a plain unregistered removal instead of a registered
            // removal that would journal an entry it can no longer remove.
            const current = this.options.registry.byPath(source);
            if (!current) {
              try {
                await this.fs.rmdir(source);
              } catch (error) {
                throw safeFsError(error, "folder removal failed");
              }
              return { path: source };
            }
            return await this.removeRegistered(source, current);
          },
        );
      } finally {
        reservation.release();
      }
    });
  }

  recover(): Promise<void> {
    return this.enqueue(async () => {
      const pending = await this.journal.read();
      if (!pending) return;
      if (pending.operation === "rename") {
        const [sourceExists, destinationExists] = await Promise.all([
          this.isDirectDirectory(pending.source),
          this.isDirectDirectory(pending.destination),
        ]);
        let renamed: boolean;
        if (sourceExists && destinationExists) {
          // Both existing is resolvable only through the journaled
          // identities: the destination carrying the recorded claim
          // identity is our crashed empty placeholder (reclaimed —
          // rmdir refuses anything non-empty), while the recorded
          // source identity means the rename completed and something
          // foreign recreated the source. Emptiness alone proves
          // nothing, and a journal predating identities stays a loud
          // failure.
          const destinationStats = await this.fs.lstat(pending.destination, { bigint: true });
          const matches = (identity: DirectoryIdentity | undefined) =>
            identity !== undefined
            && String(destinationStats.dev) === identity.dev
            && String(destinationStats.ino) === identity.ino;
          if (matches(pending.identities?.claim)) {
            try {
              await this.fs.rmdir(pending.destination);
            } catch (error) {
              throw new Error("ambiguous pending folder rename: expected exactly one of source or destination to exist", { cause: error });
            }
            renamed = false;
          } else if (matches(pending.identities?.source)) {
            renamed = true;
          } else {
            throw new Error("ambiguous pending folder rename: expected exactly one of source or destination to exist");
          }
        } else if (!sourceExists && !destinationExists) {
          throw new Error("ambiguous pending folder rename: expected exactly one of source or destination to exist");
        } else {
          renamed = destinationExists;
        }
        // With recorded identities, the surviving directory must BE the
        // journaled source — moved or not. An unrelated directory created
        // at either pathname during the crash window must not inherit the
        // registrations, their personal state, or their assignments.
        if (pending.identities) {
          const survivor = renamed ? pending.destination : pending.source;
          const stats = await this.fs.lstat(survivor, { bigint: true });
          if (String(stats.dev) !== pending.identities.source.dev || String(stats.ino) !== pending.identities.source.ino) {
            throw new Error("pending folder rename recovery found an unrecognized directory; manual reconciliation required");
          }
        }
        await this.options.registry.restoreEntries(renamed ? pending.after : pending.before);
        await this.journal.clear();
        return;
      }

      const sourceExists = await this.isDirectDirectory(pending.source);
      // Every step below is keyed by the journaled id alone, and that id can
      // have been re-minted for a DIFFERENT folder: a registration admitted
      // before this removal wrote its journal is past the fence (mutations
      // check the record only at admission) and reserves its own
      // non-overlapping path, so once the removal frees the basename slug
      // the registry hands it straight to that newcomer. The registry's
      // current occupant therefore counts as the journaled workspace only
      // when it IS the complete journaled entry — same id, same path, same
      // backend. Anything else is a live workspace this journal knows
      // nothing about.
      const registered = this.options.registry.byId(pending.entry.id);
      const reusedId = registered !== undefined && (
        normalizeAbsolutePath(registered.path) !== pending.entry.path
        || registered.backend !== pending.entry.backend
      );
      if (sourceExists) {
        // A surviving source must plausibly BE the journaled directory.
        // The identity check catches path swaps, but inode numbers are
        // reusable after an rmdir, so emptiness is the load-bearing
        // proof: the removal only ever deletes an EMPTY directory, and
        // restoring the registration over an empty directory recreates
        // the exact pre-removal state — while any content marks a
        // directory that was never the one this journal removed.
        if (pending.identity) {
          const stats = await this.fs.lstat(pending.source, { bigint: true });
          if (String(stats.dev) !== pending.identity.dev || String(stats.ino) !== pending.identity.ino) {
            throw new Error("pending folder removal recovery found an unrecognized directory; manual reconciliation required");
          }
        }
        if ((await this.fs.readdir(pending.source)).length > 0) {
          throw new Error("pending folder removal recovery found an unrecognized directory; manual reconciliation required");
        }
        // restoreEntries reconciles by id, so restoring onto a reused id
        // would repoint the new owner's registration at the journaled path
        // and strand its folder unregistered. The journaled registration is
        // dropped instead: its directory survives on disk, and registering
        // it again mints a fresh id.
        if (!reusedId) await this.options.registry.restoreEntries([pending.entry]);
      } else if (!reusedId) {
        // Finishing the removal follows the same ordering rule as
        // removeRegistered: the assignments go before the registry entry
        // that holds the id, so a crash inside recovery cannot free the
        // slug while this workspace's credentials still answer to it. (An
        // absent registration implies !reusedId — reuse is a live occupant
        // that is not the journaled entry — so this branch covers both the
        // still-registered forget and the registry-less cleanup.)
        await this.options.credentials.removeWorkspaceAssignments(pending.entry.id);
        if (registered) {
          await this.options.personalState.forgetWorkspace(
            pending.entry.id,
            () => this.options.registry.remove(pending.entry.id),
          );
        } else {
          await this.options.personalState.removeWorkspace(pending.entry.id);
        }
      }
      // A reused id leaves nothing to finish under it. Anything still filed
      // under it belongs to the new workspace — deleting by id would
      // destroy live data, and restoring the pending-forget records would
      // overwrite it — so recovery drops only the pending-forget journal
      // (dead records of a workspace whose registration is already gone)
      // and touches nothing else keyed by the id.
      // The journaled workspace's own credential assignments cannot be
      // among those leftovers: this build deletes them before the registry
      // removal that frees the slug, so an id is only reusable once its
      // predecessor's assignments are gone. A journal written by a build
      // that deleted them after the registry removal can still have left
      // them behind, and they are then indistinguishable from the new
      // owner's — leaving them is the lesser harm next to stripping the
      // credentials of a workspace this journal never described.
      const journaledIdReused = (workspaceId: string) => reusedId && workspaceId === pending.entry.id;
      await this.options.personalState.recoverPendingForgets(
        workspaceId => !journaledIdReused(workspaceId) && this.options.registry.byId(workspaceId) !== undefined,
        async workspaceId => {
          if (journaledIdReused(workspaceId)) return;
          await this.options.credentials.removeWorkspaceAssignments(workspaceId);
        },
      );
      await this.journal.clear();
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operationChain.then(operation, operation);
    this.operationChain = next.catch(() => undefined);
    return next;
  }

  private reserve(paths: readonly string[]) {
    const reservation = this.options.reservations.acquire(paths);
    if (!reservation) throw new FolderManagerError("conflict", "folder path is reserved by another operation");
    return reservation;
  }

  private async assertDirectory(folderPath: string): Promise<void> {
    let stats;
    try {
      stats = await this.fs.lstat(folderPath);
    } catch (error) {
      throw safeFsError(error, "folder inspection failed");
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new FolderManagerError("invalid-input", "folder path must name a direct non-symbolic-link directory");
    }
  }

  private reconcileRegisteredAliases(): Promise<string[]> {
    return reconcileRegisteredAliasPaths(this.options.registry, this.fs);
  }

  // A collided pair (both the alias and canonical spelling registered)
  // cannot be coordinated: lookups see only the canonical twin, so a
  // mutation touching that physical tree could skip the alias twin's
  // session stops and strand its registration at a missing path. Refused
  // until one twin is removed from the registry.
  private assertNoCollidedOverlap(collided: readonly string[], target: string): void {
    for (const canonical of collided) {
      if (isPathAtOrBelow(canonical, target) || isPathAtOrBelow(target, canonical)) {
        throw new FolderManagerError("conflict", "folder has duplicate alias registrations that require manual cleanup");
      }
    }
  }

  // A journal that outlives its mutation is the only recovery record for a
  // workspace whose directory and registered state no longer agree. Every
  // mutation refuses while it exists, not just registered ones: a later
  // registered mutation would replace the single-record journal (and, on
  // success, clear it), while even an unregistered create or rename can
  // flip the existence probes recovery relies on — recreating a removed
  // journal source would restore the old registration onto an unrelated
  // directory. Sibling recovery journals (the onboarding journal) freeze
  // mutations the same way: their recovery matches entries by recorded
  // path, which a rename would invalidate. Nothing proceeds until the
  // pending record is recovered. Public because workspace registration is
  // fenced by the same records: it mints a stable id for a directory
  // recovery may still have to restore an older entry onto, and a
  // collision there leaves the Hub unstartable.
  async assertNoPendingMutation(): Promise<void> {
    for (const journalPath of [this.options.journalPath, ...this.options.recoveryJournalPaths ?? []]) {
      let pending = true;
      try {
        await this.fs.lstat(journalPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw safeFsError(error, "recovery journal inspection failed");
        }
        pending = false;
      }
      if (pending) {
        throw new FolderManagerError("conflict", "a pending recovery journal requires Hub recovery before further folder changes");
      }
    }
  }

  private async canonicalDirectory(folderPath: string): Promise<string> {
    await this.assertDirectory(folderPath);
    try {
      return normalizeAbsolutePath(await this.fs.realpath(folderPath));
    } catch (error) {
      throw safeFsError(error, "folder inspection failed");
    }
  }

  // Attempts the kernel no-replace rename. True on success; false when the
  // exported syscall is rejected while the destination stays absent (the
  // running kernel or filesystem does not support it — the caller degrades
  // to the claimed strategy); throws the conflict when the destination is
  // visible. errno does not cross the FFI boundary, hence the probing.
  private async tryNativeRename(source: string, destination: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.renameNoReplace!(source, destination) === 0) return true;
      if (await this.fs.lstat(destination).then(() => true, () => false)) {
        throw new FolderManagerError("conflict", "destination already exists");
      }
    }
    return false;
  }

  // Generic folder renames are refused when a Git worktree dependency would
  // break: linked checkouts, main checkouts, common Git directories, or an
  // ancestor of any of them — registered in Uatu or not. Uncertainty is
  // refused too; Uatu never repairs or moves Git structures on the user's
  // behalf. Display-name edits do not reach this path.
  private async assertNoWorktreeDependencies(source: string): Promise<void> {
    const probe = this.options.worktreeDependencies;
    if (!probe) return;
    let verdict: Awaited<ReturnType<WorktreeDependencyProbe>>;
    try {
      verdict = await probe(source);
    } catch (error) {
      throw new FolderManagerError(
        "conflict",
        "UatuCode could not establish whether moving this folder would break Git worktree links, so the rename was refused. Nothing was moved.",
        { cause: error },
      );
    }
    if (verdict.kind === "safe") return;
    throw new FolderManagerError("conflict", verdict.reason);
  }

  private async renameWithoutReplacement(source: string, destination: string): Promise<void> {
    // The kernel refuses an existing destination atomically — no claim, no
    // placeholder, no ownership question. An unsupported syscall degrades
    // to the platform's fallback: on Windows a plain rename, which refuses
    // an existing destination by itself, and on POSIX the claimed strategy
    // below, which surfaces genuine errors faithfully and never replaces
    // anything beyond its own placeholder — a plain POSIX rename would
    // reopen the hole.
    if (this.renameNoReplace && await this.tryNativeRename(source, destination)) return;
    if (!this.claimsDestination) {
      // Windows: the rename below refuses an existing destination itself;
      // the probe only turns that refusal into the conflict error shape.
      await this.assertMissing(destination);
      await this.fs.rename(source, destination);
      return;
    }
    let claim: DirectoryIdentity | undefined;
    try {
      // Fallback: mkdir atomically claims the absent name and POSIX rename
      // replaces our empty claim. Best-effort only — a claim swapped by a
      // foreign process between these steps is caught by identity where
      // inode numbers cooperate.
      await this.fs.mkdir(destination);
      claim = directoryIdentity(await this.fs.lstat(destination, { bigint: true }));
      await this.fs.rename(source, destination);
      claim = undefined;
    } catch (error) {
      if (claim) await this.removeOwnedClaim(destination, claim);
      throw error;
    }
  }

  // Removes the destination only while it still IS our recorded claim —
  // never a directory some other process put there after ours. rmdir
  // additionally refuses anything non-empty.
  private async removeOwnedClaim(destination: string, claim: DirectoryIdentity): Promise<void> {
    try {
      const stats = await this.fs.lstat(destination, { bigint: true });
      if (String(stats.dev) !== claim.dev || String(stats.ino) !== claim.ino) return;
      await this.fs.rmdir(destination);
    } catch {
      // Already gone, or not ours to judge — leave it.
    }
  }

  // Re-checks that the destination still carries our claim's identity right
  // before the rename that replaces it. POSIX offers no portable no-replace
  // directory rename (renameat2(RENAME_NOREPLACE) is Linux-only and not
  // exposed by the runtime), so a same-user process swapping the claim
  // between this check and the rename remains theoretically able to lose
  // its just-created EMPTY directory (anything non-empty survives via
  // ENOTEMPTY); the check reduces that window from the whole journal write
  // to one lstat-to-rename step.
  private async assertClaimOwned(destination: string, claim: DirectoryIdentity): Promise<void> {
    let stats;
    try {
      stats = await this.fs.lstat(destination, { bigint: true });
    } catch (error) {
      throw safeFsError(error, "rename destination claim inspection failed");
    }
    if (String(stats.dev) !== claim.dev || String(stats.ino) !== claim.ino) {
      throw new FolderManagerError("conflict", "destination changed during the rename");
    }
  }

  private async assertMissing(candidate: string): Promise<void> {
    try {
      await this.fs.lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw safeFsError(error, "destination inspection failed");
    }
    throw new FolderManagerError("conflict", "destination already exists");
  }

  // Clears the journal a FAILED mutation left behind and returns the error
  // to throw. A journal that survives its own mutation fences every later
  // folder change, workspace registration, and session start until
  // recover() resolves it — and recovery of a source the operation never
  // managed to touch (a still-populated directory) refuses as
  // unrecognized, which leaves the Hub unstartable. So a clear failure must
  // not disappear behind the original error, which is routinely an
  // ordinary retryable 409 ("folder is not empty") that would tell the
  // caller to empty the directory and try again — a retry the surviving
  // journal refuses. Both facts travel in one internal error, the original
  // first inside the cause, mirroring the rename rollback below.
  private async failedMutationError(error: unknown, fallback: string): Promise<FolderManagerError> {
    const original = safeFsError(error, fallback);
    try {
      await this.journal.clear();
    } catch (clearError) {
      return new FolderManagerError(
        "internal",
        `${original.message}, and its pending folder mutation journal could not be cleared; restart the Hub to recover before further folder changes`,
        { cause: new AggregateError([original, clearError]) },
      );
    }
    return original;
  }

  private async isDirectDirectory(candidate: string): Promise<boolean> {
    try {
      const stats = await this.fs.lstat(candidate);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error("pending folder mutation path is not a direct directory");
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private async renameRegistered(source: string, destination: string, before: WorkspaceEntry[]): Promise<RenameFolderResult> {
    const after = before.map(entry => ({
      ...entry,
      path: path.join(destination, path.relative(source, entry.path)),
    }));
    let claim: DirectoryIdentity | undefined;
    try {
      // The journaled source identity lets recovery recognize the moved
      // folder if a crash lands between the rename and the registry update
      // while something foreign recreates the source.
      const sourceIdentity = directoryIdentity(await this.fs.lstat(source, { bigint: true }));
      const base = { version: JOURNAL_VERSION, operation: "rename", source, destination, before, after } as const;
      let moved = false;
      if (this.renameNoReplace) {
        await this.journal.write({ ...base, identities: { source: sourceIdentity } });
        moved = await this.tryNativeRename(source, destination);
      }
      if (!moved && this.claimsDestination) {
        // Claimed fallback: the destination is claimed BEFORE the journal
        // so the claim's identity can be recorded in it — recovery can
        // then tell our empty placeholder from a foreign directory or the
        // renamed folder itself. A source-only journal from an unsupported
        // native attempt above must not survive into this window (a crash
        // between the mkdir and the claim-bearing journal would read as
        // ambiguous), so it is cleared first: every crash state is then
        // either journal-less — an inert empty directory at worst — or
        // claim-bearing.
        if (this.renameNoReplace) await this.journal.clear();
        await this.fs.mkdir(destination);
        claim = directoryIdentity(await this.fs.lstat(destination, { bigint: true }));
        await this.journal.write({ ...base, identities: { source: sourceIdentity, claim } });
        // The journal write above is real I/O; re-verify the claim is
        // still ours before the rename that replaces it.
        await this.assertClaimOwned(destination, claim);
        await this.fs.rename(source, destination);
        claim = undefined;
      } else if (!moved) {
        // Windows: no placeholder exists to record, so the journal carries
        // the source identity alone — exactly the shape the native
        // no-replace path writes, and recovery reads it the same way. A
        // crash before the rename leaves the destination absent; a foreign
        // directory appearing there is the ambiguous both-exist state,
        // which is a loud failure rather than a silent replacement.
        await this.assertMissing(destination);
        await this.journal.write({ ...base, identities: { source: sourceIdentity } });
        await this.fs.rename(source, destination);
      }
    } catch (error) {
      if (claim) await this.removeOwnedClaim(destination, claim);
      throw await this.failedMutationError(error, "registered folder rename failed");
    }

    let registryUpdated = false;
    try {
      await this.options.registry.replacePathPrefix(source, destination);
      registryUpdated = true;
      await this.journal.clear();
      return { path: destination, workspaceIds: before.map(entry => entry.id) };
    } catch (error) {
      try {
        await this.renameWithoutReplacement(destination, source);
        if (registryUpdated) await this.options.registry.restoreEntries(before);
        await this.journal.clear();
      } catch (rollbackError) {
        throw new FolderManagerError("internal", "registered folder rename failed and recovery is required", {
          cause: new AggregateError([error, rollbackError]),
        });
      }
      throw safeFsError(error, "registered folder rename failed");
    }
  }

  private async removeRegistered(source: string, entry: WorkspaceEntry): Promise<RemoveFolderResult> {
    try {
      // The recorded identity lets recovery refuse a directory some other
      // process recreated at the source after the rmdir committed.
      const pending: RemoveJournal = {
        version: JOURNAL_VERSION,
        operation: "remove",
        source,
        entry,
        identity: directoryIdentity(await this.fs.lstat(source, { bigint: true })),
      };
      await this.journal.write(pending);
      await this.fs.rmdir(source);
    } catch (error) {
      throw await this.failedMutationError(error, "registered folder removal failed");
    }
    try {
      // Ordering is the whole defense against a reused id inheriting this
      // workspace's credentials. The registry entry is what holds the
      // basename slug: the instant it is removed, a registration already
      // past the journal fence can re-mint that exact id, and credential
      // resolution selects assignments by workspace id alone. So everything
      // keyed by the id is deleted BEFORE the registry removal commits —
      // the assignments here, and the personal-state records inside
      // forgetWorkspace, which journals and deletes them before it calls
      // the registry. Every crash point then leaves either the entry still
      // present (the id was never freed, and recovery finishes the removal)
      // or the entry gone with its id-keyed state already gone with it.
      // Deleting first cannot strand a LIVE workspace without its
      // assignments: the directory is already rmdir'd and the journal
      // fences every later mutation, so a failure below leaves a doomed
      // workspace that recovery finishes removing, never a usable one.
      await this.options.credentials.removeWorkspaceAssignments(entry.id);
      await this.options.personalState.forgetWorkspace(
        entry.id,
        () => this.options.registry.remove(entry.id),
      );
      await this.journal.clear();
      return { path: source, workspaceId: entry.id };
    } catch (error) {
      // Past the point of no return: the directory is gone and the journal
      // is its only remaining record. Whichever step failed — the forget or
      // the clear — that record survives and fences everything, so the
      // answer is always the recovery-required internal error and never an
      // errno-shaped 403/409 that reads as a retryable filesystem problem.
      throw new FolderManagerError(
        "internal",
        "registered folder removal requires recovery; restart the Hub to resolve the pending folder mutation journal",
        { cause: error },
      );
    }
  }
}
