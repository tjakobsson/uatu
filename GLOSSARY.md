# Uatu

Uatu brings document review and agent conversations into a workspace. These terms describe its conversation workflows and how the Hub runs workspaces.

## Language

### Conversations

**Composer**:
A conversation's input workflow, encompassing its draft and attachments, message submission, pending-message actions, side questions, and reversible history changes.

**Draft**:
The editable text and attachments being prepared for a conversation, distinct from input already submitted for delivery.

**Dock**:
A conversation's one ordered list of pending messages: steers waiting in the agent's inbox first, then queued messages Uatu holds, in submission order. Part of the Composer.
_Avoid_: Queue (the held messages are only part of the dock), pending list

**History position**:
A place in a conversation's timeline where an older-history page continues, named by the entries before it. It stays valid while the conversation only grows; a rewrite of the entries before it makes it stale.

**Transcript index**:
Uatu's incrementally maintained reading of one Claude Code transcript file, from which history pages, reversible turns and paused wakeups are derived without rereading the file.

**Native history**:
The conversation transcript stored by its owning agent, distinct from Uatu's displayed or reconstructed conversation.

**Stop eligibility**:
The ability to offer Stop for a worker based on current execution and ownership evidence. Eligibility is not authorization to perform the action without fresh revalidation.

**Stop authorization**:
The fresh confirmation that a particular worker may be stopped when the action is performed, distinct from its previously displayed Stop eligibility.

### Hub and workspaces

**Workspace session**:
The private process the Hub starts to serve one workspace, distinct from the Hub itself and from a browser page viewing that workspace.
_Avoid_: child, serve process, backend

**Session contract**:
The private agreement between the Hub and a workspace session: how a session is started, proves it is ready, is addressed and is trusted. It is not part of the published Hub API.
_Avoid_: child protocol, internal API

**Session link**:
The Hub's handle to one running workspace session, through which every request to that session is addressed and trusted.
_Avoid_: running session, child link

**Workspace switcher**:
The one dialog on a Hub-served page, opened from touch mode's switcher button or the desktop chip, that names the checkout the page works in and leads to another workspace, a new worktree in the current repository, the Hub dashboard or Settings. Each other checkout's row also offers what can be done to it from there: delete the worktree, remove it from Uatu, or retry refreshing a missing or replaced one. It is absent outside a Hub.
_Avoid_: hub menu, workspace picker
_Legacy DOM ids_: the dialog is `#hub-menu` and the desktop chip `#hub-toggle` (in `#hub-control`), ids kept from the menu the switcher replaced because the page's code, styles and tests address them. They are ids only; code, tests and prose call it the workspace switcher.

**Checkouts**:
The workspace switcher's list of every Hub workspace except the one the page works in, ordered by who needs you and grouped under repository headings when it spans more than one repository.

**Back location**:
The place a Hub user last had open in a workspace on this device: the workspace (its slug and registered folder, so a slug given to another folder later does not lead there), its in-app path and a label naming what was open. A session page remembers it so the Hub's dashboard, Settings and Add workspace pages can offer `← Back to <label>`. It holds paths and labels only.

**User scope**:
The Hub user's name in base64url form, which the Hub names in `<meta name="uatu-hub-user">` on session pages so per-user browser storage, such as the Back location, stays separate for each Hub user on a shared device. It is not a credential.
