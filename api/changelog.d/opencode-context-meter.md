## Hub 15 / Workspace 39 (OpenCode context meter)

Compatibility: additive

### Changes

- OpenCode declares `context-total`. Its meter divides the latest call's input, cache reads and writes, output and reasoning by total model capacity. The internal model catalog reports `inputLimit` and `outputLimit` separately from `contextLimit`.
- A `notice` with code `context-compacted` marks a completed compaction. Earlier usage no longer describes the current context.

### Migration

Bundled-web revision 6 refreshes cached clients whose model validators reject the new fields. Clients displaying a total meter should wait for fresh usage after a completed compaction and omit the percentage when capacity is unknown.
