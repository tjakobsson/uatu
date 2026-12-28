# Spec Delta

## ADDED Requirements

### Requirement: Claude transcripts of several gigabytes stay readable

Reading a Claude Code transcript SHALL NOT hold the whole file as one string or buffer, so a transcript beyond the runtime's limits stays readable. A transcript read or existence check that a decision depends on (resumed crons, revert-commit recovery, the paused-wakeup listing, whether a session start resumes) MUST report a failure other than a missing file.

#### Scenario: A resumed session reads its rebuilt crons without rereading the transcript
- **WHEN** a conversation that was just opened is resumed
- **THEN** its rebuilt crons are read from the conversation's existing transcript reading under an unchanged model attribution, reading only bytes appended since
- **AND** the transcript is never read as one string

#### Scenario: Recovery of an interrupted revert commit reads only as far as its answer
- **WHEN** a restart finds a revert commit that may not have reached its fork
- **THEN** the fork's transcript is scanned in bounded chunks until a turn past the boundary is found or the file ends
- **AND** the outcome is the same as reading the whole transcript

#### Scenario: An unreadable transcript is reported
- **WHEN** a transcript exists but cannot be read while restoring a resumed session's crons or recovering a revert commit
- **THEN** the failure is logged without transcript content and the read is treated as empty, as before

#### Scenario: An unreadable transcript is reported once when listing paused wakeups
- **WHEN** listing a conversation's paused wakeups fails to read its transcript for a reason other than its absence
- **THEN** the failure is logged by error code, once until its code changes or the conversation's history is read successfully
- **AND** a check of the session's details, which samples the transcript, does not make the same failure log again

#### Scenario: A transcript whose existence cannot be checked is reported at session start
- **WHEN** starting a session finds that the transcript's existence check fails with an error other than a missing file
- **THEN** the failure is logged without transcript content and the start does not resume that transcript, as before

### Requirement: Huge Claude transcripts stay within a memory ceiling

For huge transcripts, a workspace session SHALL hold under 512 MiB for them.

#### Scenario: A huge transcript stays within the memory ceiling
- **WHEN** a workspace session opens and pages a Claude transcript of several gigabytes
- **THEN** the memory it holds for Claude transcripts stays under 512 MiB
- **AND** pages are read from a normalized item log, with bytes read per page bounded by the page

### Requirement: Undo and redo do not reread a Claude transcript

Moving a staged revert boundary (undo, redo, restore) and changing model attribution SHALL NOT reread, reparse or renormalize a retained Claude transcript. Pages after such a change SHALL equal the pages a full reread would produce.

#### Scenario: Undo and redo on a long transcript
- **WHEN** the user undoes and redoes turns of a retained long conversation
- **THEN** no transcript bytes are read and no entries are normalized again
- **AND** each page shows exactly the turns before the boundary

#### Scenario: Attribution changes without a reread
- **WHEN** the conversation's model selection or the model catalog changes
- **THEN** pages show the new attribution without the transcript being reread

### Requirement: A large Claude transcript opens newest first

When a Claude transcript has no valid cached reading, opening it SHALL show the newest part of the conversation first, without an older-history cursor, while a background pass reads the rest; older history SHALL become available when the pass finishes. A cached reading SHALL be kept on disk only in a user-private, size-capped location and SHALL be used only while it still matches the transcript.

#### Scenario: First open without a cache
- **WHEN** a multi-gigabyte transcript with no cached reading is opened
- **THEN** the newest turns appear before the whole file has been read, with no Load older
- **AND** once the background pass finishes the page refreshes and Load older appears

#### Scenario: Reopening with a valid cache
- **WHEN** a transcript whose cached reading still matches is opened after a restart
- **THEN** only bytes appended since the cached reading are read

#### Scenario: A cached reading no longer matches
- **WHEN** the transcript was replaced, truncated, or rewritten before the cached offset, or the cache's format version changed
- **THEN** the cached reading is discarded and the transcript is read again from the beginning

#### Scenario: The cache stays bounded and private
- **WHEN** cached readings exceed the size cap
- **THEN** the least recently used are removed
- **AND** the cache directory is readable only by its owner
