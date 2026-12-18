## Hub 14 / Workspace 36 (ignored folders listed on demand)

Compatibility: breaking (workspace)

### Changes

- Uatu hides only VS Code's `files.exclude` defaults (`.git`, `.svn`, `.hg`, `.jj`, `.DS_Store`, `Thumbs.db`). Dependency, build, cache and secret-like paths are no longer excluded by name; Git-ignore visibility and explicit `.uatu.json` exclusions govern them.
- A folder Git ignores as a whole is published as a `FolderEntry` instead of being read up front. Snapshot roots carry `folders`, and document patches carry `folderUpserts` and `folderRemovals`. A client lists one level of such a folder on demand; the listing reaches every client as an ordinary patch that upserts the level's documents and subfolder entries and marks the entry `listed`.
- Files written inside unlisted levels during the session are indexed with `gitIgnoreStatus: "ignored"`, at most 2,000 per root, newest first. Files inside ignored folders arrive already classified and are never Follow targets.

### Migration

Workspace revision 36 consumers must regenerate document and live-topic readers for the closed-object `folders` field on snapshot roots and the `folderUpserts` and `folderRemovals` patch fields. Apply folder upserts and removals with the same revision ordering as document upserts and removals. Do not infer that a folder entry is empty: an unlisted entry's contents are unknown until it is listed. Files formerly hidden by name, including secret-like files, now appear unless the project excludes them in `.uatu.json`.
