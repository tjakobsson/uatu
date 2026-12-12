# Uatu

Uatu brings document review and agent conversations into a workspace. These terms describe its conversation workflows.

## Language

**Composer**:
A conversation's input workflow, encompassing its draft and attachments, message submission, pending-message actions, side questions, and reversible history changes.

**Draft**:
The editable text and attachments being prepared for a conversation, distinct from input already submitted for delivery.

**History position**:
A place in a conversation's timeline where an older-history page continues, named by the entries before it. It stays valid while the conversation only grows; a rewrite of the entries before it makes it stale.

**Transcript index**:
Uatu's incrementally maintained reading of one Claude Code transcript file, from which history pages, reversible turns and paused wakeups are derived without rereading the file.
