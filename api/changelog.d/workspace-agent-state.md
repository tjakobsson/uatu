## Hub 17 / Workspace 41 (workspace agent state)

Compatibility: breaking (Hub)

### Changes

- Workspaces in `GET /api/hub/state` gain optional `working` and `awaiting`. Each is present, and `true`, only while the Hub last observed an agent in that running workspace working or waiting for the user's answer. Their absence can also mean that the Hub has not observed the workspace yet.
- A 400 answer to `POST /api/hub/clone-jobs` gains optional `field`, `url` or `folderName`, when one of the two was refused.
- The workspace API and stored data are unchanged.

### Migration

Regenerate strict Hub validators for revision 17: revision 16's closed `HubWorkspace` and `Error` reject the new properties. Clients that ignore unknown properties need no change. For live updates keep using the activity topic of the live stream. No stored-data migration is required.
