## MODIFIED Requirements

### Requirement: Failed document loads are classified as final or transient
The server SHALL classify failed document requests using the status and logging rules below, without exposing underlying error messages or filesystem causes in error bodies. The preview SHALL retry only transient outcomes on a bounded schedule and show cause-specific final notices. Reselecting after a final failure SHALL issue exactly one new request unless that request fails transiently.

#### Scenario: A document is missing, unreadable, or binary
- **WHEN** a requested document is absent from the workspace index or its indexed path cannot resolve to a readable file because it is missing, a component is not a directory, it is a directory, a symbolic-link loop exists, or the path name is too long
- **THEN** the server SHALL answer not found (HTTP 404)

#### Scenario: A document read is denied or its content is binary
- **WHEN** a document request fails with permission denied or operation not permitted
- **THEN** the server SHALL answer forbidden (HTTP 403) with a body identifying the document as not readable
- **WHEN** the requested document is binary
- **THEN** the server SHALL answer not viewable (HTTP 415)

#### Scenario: Expected document failures do not enter the session log
- **WHEN** a document request answers not-found, forbidden, or not-viewable
- **THEN** the answer MUST NOT be logged

#### Scenario: A document request fails for another reason
- **WHEN** a renderer error, resource exhaustion such as too many open files, an I/O error, or any other unrecognized failure prevents delivery
- **THEN** the server SHALL answer server failure (HTTP 500) and record the document and cause in the session log

#### Scenario: Any document error body preserves private failure details
- **WHEN** a document request returns an error body, for any failure class
- **THEN** it MUST NOT include the underlying error message or filesystem cause

#### Scenario: The preview classifies a complete or interrupted response
- **WHEN** a document load fails
- **THEN** it SHALL be transient only for 5xx, 408 (Request Timeout), 429 (Too Many Requests), a failed request with no complete answer, or a successful response whose body stops before completion
- **AND** transient failures SHALL retry on the bounded schedule without reading `Retry-After`
- **AND** every other outcome SHALL be final and MUST NOT retry automatically, including all other 4xx statuses and a successful status with an unparseable document payload
- **AND** a failure answer with a non-server-JSON body (such as proxy HTML) or an incomplete body SHALL be classified by status alone

#### Scenario: A final failure or exhausted retry is displayed
- **WHEN** a document load reaches a final failure
- **THEN** a forbidden notice SHALL read "Uatu doesn't have permission to read this file. Change its permissions, then select it again."
- **AND** a not-found notice SHALL read "File unavailable. It may have been removed or excluded from this workspace."
- **AND** every other final failure SHALL read "This file couldn't be loaded. Select it again to retry."
- **AND** selecting the document again after a final failure SHALL make exactly one new request and MUST NOT restart a retry cycle unless that request fails transiently

#### Scenario: A transient document load is retrying or exhausts its budget
- **WHEN** transient retries remain and the preview is not already showing a render of that document that covers the requested view and layout
- **THEN** the preview SHALL show "This file couldn't be loaded. Retrying…"
- **WHEN** those retries are exhausted and no render of that document is on screen
- **THEN** the preview SHALL show "This file couldn't be loaded. Select it again to retry."

#### Scenario: A same-document reload keeps the last good render while it retries
- **WHEN** the preview shows a render of a document and a reload of that document in the same view and layout fails transiently
- **THEN** the preview SHALL keep that render, its outline and its facts strip in place instead of the notices above
- **AND** in the Side-by-side and Stacked layouts a transient failure of the request for either view SHALL keep both panes, and a single pane that a split fell back to SHALL count as the render of that document on screen
- **AND** while retries remain it SHALL show the non-modal header notice "This file couldn't be reloaded. Retrying…"
- **AND** a failed or overtaken reload SHALL NOT signal the document as updated; the reload that later lands an on-disk change SHALL
- **AND** once those retries are exhausted it SHALL keep the render and show the persistent header notice "This file couldn't be reloaded." with a Retry button labelled "Retry loading this file", and the status region SHALL announce "This file couldn't be reloaded. Retry is available."
- **AND** activating Retry SHALL make exactly one new request, showing "This file couldn't be reloaded. Retrying…" without the button while it is in flight, and that request restarts the bounded schedule only if it fails transiently
- **AND** when the page's live stream reconnects after an interruption while Retry is offered, the preview SHALL make that same single request once on its own
- **AND** a successful reload SHALL replace the render and hide the notice
- **AND** a load in Side-by-side or Stacked that fails transiently while a single pane of the document in the requested view is on screen SHALL keep that pane the same way, with the chosen layout shown in the header
- **AND** a Side-by-side or Stacked render on screen SHALL cover both its views in either split orientation and in Rendered or Source alone, so switching the arrangement, or between Rendered, Both and Source, while a reload is failing SHALL keep that split the same way, with the chosen layout and view shown in the header
- **AND** a navigation that scrolls to a fragment after loading the document (a cross-document link or a history step) SHALL NOT scroll when that load did not present the document
- **AND** a final failure of the reload, or a load of another document, or of a view or layout that no render on screen covers, SHALL hide the notice and follow the other scenarios of this requirement

#### Scenario: A permission-denied document is final
- **WHEN** the selected document exists in the index but the server process is not permitted to read it
- **THEN** the server answers 403 and writes nothing to the session log for that request
- **AND** the preview shows the permission notice without first showing "Retrying…"
- **AND** the preview makes no further request for that document until the user selects it again or the document changes

#### Scenario: Selecting a permission-denied document again makes one request
- **WHEN** the preview shows the permission notice and the user selects the same document again
- **THEN** the preview makes exactly one request for that document
- **AND** if the file is now readable the preview renders it, otherwise the permission notice remains without retries

#### Scenario: A document path that became a directory is not found
- **WHEN** an indexed document's path is replaced by a directory before the index catches up, and the document is requested
- **THEN** the server answers 404 and the preview shows the not-found notice without retrying

#### Scenario: A renderer failure is still retried
- **WHEN** the document is readable but rendering it fails
- **THEN** the server answers 500 and logs the document and the cause
- **AND** the preview shows "This file couldn't be loaded. Retrying…" and retries on its bounded schedule

#### Scenario: Resource exhaustion is still retried
- **WHEN** reading the document fails because the server has too many open files
- **THEN** the server answers 500 and the preview retries on its bounded schedule

#### Scenario: An unanswered request is retried
- **WHEN** the document request fails without any response, for example because the network dropped or the hub reports the session unreachable with a 5xx
- **THEN** the preview treats the failure as transient and retries on its bounded schedule

#### Scenario: A request timeout or rate limit in the path is retried
- **WHEN** the document request is answered 408 or 429, for example by a proxy in front of the session
- **THEN** the preview shows "This file couldn't be loaded. Retrying…" and retries on its bounded schedule
- **AND** once the schedule is used up it shows "This file couldn't be loaded. Select it again to retry."

#### Scenario: A proxy's error page is classified by its status
- **WHEN** the document request is answered 403 or 404 with a body that is not JSON
- **THEN** the preview does not retry
- **AND** a 403 shows "This file couldn't be loaded. Select it again to retry." and a 404 shows the not-found notice

#### Scenario: A failure answer whose body breaks is classified by its status
- **WHEN** the document request is answered with a failure status but the response body stops arriving before it is complete
- **THEN** a 403, 404 or 415 is final and is not retried, and a 403 shows "This file couldn't be loaded. Select it again to retry."
- **AND** a 408, 429 or 5xx is retried on the bounded schedule

#### Scenario: A successful answer whose body breaks is retried
- **WHEN** the document request is answered with a successful status but the response body stops arriving before it is complete
- **THEN** the preview treats the failure as transient and retries on its bounded schedule

#### Scenario: An unparseable successful answer is final
- **WHEN** the server answers the document request with a successful status but the body is not a valid document payload
- **THEN** the preview shows "This file couldn't be loaded. Select it again to retry." without retrying
