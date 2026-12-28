## Hub 15 / Workspace 39 (agent-declared login)

Compatibility: breaking (workspace)

### Changes

- `ChatAgentDescriptor` gains required `login: { command, hubManaged }`. `command` is the agent's own login command. `hubManaged` says whether the Hub's Agent accounts manage that login. The descriptor rides every conversation summary and every agent's chat status, so the login is known in every availability state.
- OpenCode declares `opencode auth login` and Claude Code declares `claude auth login`; the Hub manages both. Agent accounts still lists exactly these two agents, with unchanged login commands.
- The Hub API and stored data are unchanged.

### Migration

Regenerate strict workspace validators for revision 39: revision 38's closed `ChatAgentDescriptor` rejects `login`. Read `login.hubManaged` before linking to Agent accounts: link to `/settings#agent-accounts/{agentId}` only on a Hub-served page and only when it is true; otherwise show `login.command` to run where UatuCode runs. Do not derive a login command from the agent id. No stored-data migration is required. Hub revision remains 15. Bundled-web revision 5 refreshes cached web assets whose validators would reject the new field.
