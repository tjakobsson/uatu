## Hub 16 / Workspace 40 (HTML document kind)

Compatibility: breaking (Hub and workspace)

### Changes

- `DocumentMeta.kind` gains `html`. Workspace files ending in `.html` or `.htm` are classified as HTML documents instead of `text`; `.svg` stays `binary`. The kind rides every live `document` snapshot and patch.
- The `tool` `ConversationItem` gains optional `images` (one to four `ToolImage` objects: `mimeType` png, jpeg, gif or webp, and base64 `data` of at most 3145728 characters) or `imagesOmitted: true` when a result's image could not be carried. Clients treat the fields as optional. The chat `capabilities` list gains the value `uatu-tools`, declared by Claude Code and OpenCode 2.x when Uatu tool groups are registered.
- The workspace child serves rendered HTML pages through a token-authorized, sandboxed route (`/s/{workspaceId}/html-view/...`) for the web client shipped in the same build. It is internal, recorded in `exclusions.yaml` as `workspace-html-view`; the Hub forwards its `GET` and `HEAD` requests without its login cookie and answers other methods 405. For a stopped or unknown workspace the Hub answers exactly what a running child answers for a token it never minted, so the route does not reveal which workspaces exist or run. The Hub API is otherwise unchanged.

### Migration

Regenerate strict workspace validators for revision 40: the closed tool item rejects `images` and `imagesOmitted`, and revision 39's closed `kind` enum rejects `html`. Treat an unknown kind as text if a validator must be lenient. The Hub's live stream carries these payloads, so strict Hub stream validators need revision 16. Bundled-web revision 7 refreshes cached web clients that do not know the new kind.
