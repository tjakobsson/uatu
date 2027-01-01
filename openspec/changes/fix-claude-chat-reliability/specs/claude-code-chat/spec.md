# Spec Delta

## ADDED Requirements

### Requirement: Incomplete plan readings recover without restarting Claude

Chat SHALL distinguish an unavailable plan reading from a confirmed login without plan limits. An unavailable reading MUST NOT erase or refresh the age of the same login's last valid plan. Chat SHALL accept the next valid reading on the same live session and show reported conversation totals independently of plan availability.

#### Scenario: An incomplete reading follows a valid plan
- **WHEN** a subscription reports session and weekly windows, then returns totals but no usable plan details
- **THEN** the usage pane and conversation readout keep the previous windows and their original read time, indicate that the refresh failed, and show the updated totals in the conversation
- **AND** reopening the workspace recovers the last valid windows, not the failed reading

#### Scenario: The first reading is inconclusive
- **WHEN** no previous report exists and a subscription returns an empty or malformed plan
- **THEN** the usage pane reports that limits are unavailable and offers a retry without inventing limits
- **AND** an existing rate-limit warning and any reported conversation cost remain accessible

#### Scenario: Limits return during the same live session
- **WHEN** a later automatic or manual read reports valid limits after an inconclusive read
- **THEN** the new figures and read time replace the old ones and the failure indication clears without a new prompt or restart
- **AND** a valid report containing only one window replaces the earlier set rather than mixing readings

#### Scenario: The login has no plan limits
- **WHEN** Claude confirms an API-key login without plan limits
- **THEN** Chat shows no subscription windows or plan-read failure and still shows the conversation's reported cost

#### Scenario: An old reading arrives after a login change
- **WHEN** the workspace changes Claude accounts while a read for the previous login is pending
- **THEN** neither retained limits nor the late answer from the previous login are presented as the new login's usage

### Requirement: Claude question previews are available before answering

Each supplied text preview SHALL be readable with its own option in pending Claude questions, including recovered requests. Previews MUST NOT be interpreted as executable content, included as answers, or required for options that have none.

#### Scenario: Compare two drafts
- **WHEN** the reader focuses or selects an option with a preview using the keyboard or touch
- **THEN** the corresponding text is readable in full, preserving line breaks and literal markup
- **AND** inspecting a preview does not submit the form or change other selections

#### Scenario: Return to a pending question
- **WHEN** a reader reconnects to a multi-select question with a mix of ordinary and preview-bearing options
- **THEN** each preview remains associated with the right option and ordinary options need no extra action
- **AND** submitting sends only the chosen labels and any free-form answer

### Requirement: Claude session warnings identify what went wrong

Chat SHALL distinguish lost session writes, denied tool permissions and model refusals without fallback in the owning conversation. Each native event SHALL produce at most one warning, without exposing raw payloads, requesting approval, changing the selected model or independently ending the turn.

#### Scenario: Claude cannot save part of the session
- **WHEN** Claude reports lost session writes
- **THEN** the warning explains that reopened history may be incomplete without claiming that workspace files were lost

#### Scenario: A tool is denied
- **WHEN** Claude reports that permission to run a tool was denied
- **THEN** the reader sees a denial outcome, not a pending permission, and later activity still appears

#### Scenario: A refusal has no fallback
- **WHEN** Claude reports a model refusal without a fallback
- **THEN** the warning does not claim another model continued the request
- **AND** a subsequent native turn result still determines its outcome

#### Scenario: A warning is delivered twice
- **WHEN** a warning with the same native identity arrives again or is recovered from stored history
- **THEN** it appears only once and a separate event with the same wording remains distinct
