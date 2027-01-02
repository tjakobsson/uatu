## MODIFIED Requirements

### Requirement: Web page JavaScript dialogs present natively

The embedded WebView SHALL present `alert()`, `confirm()`, and `prompt()` as native window-attached panels and return the user's answer. File inputs SHALL use the system open panel, honor single-or-multiple selection, and return chosen files or none on cancel. WKWebView otherwise silently answers false, null, or nothing, disabling page confirmations and private-key selection.

#### Scenario: Complete a JavaScript dialog
- **WHEN** any embedded page calls `alert()`, `confirm()`, or `prompt()`
- **THEN** alert returns after dismissal, confirm returns true only on confirmation, and prompt returns entered text on OK or null on Cancel
- **AND** the prompt field is prefilled with the page's default text

#### Scenario: Choose multiple files when the input permits them
- **WHEN** an embedded page activates `<input type="file">`
- **THEN** the system picker permits one or multiple files according to that input and returns the selected files; cancellation returns none

#### Scenario: Dashboard confirmations work in the desktop
- **WHEN** a page in the embedded WebView calls `confirm()`
- **THEN** a native dialog appears in the window
- **AND** confirming returns true to the page so the action proceeds

#### Scenario: A prompt returns the entered text
- **WHEN** a page in the embedded WebView calls `prompt("Name?", "draft")`
- **THEN** a native panel with a text field prefilled with `draft` appears
- **AND** OK returns the field's text to the page and Cancel returns null

#### Scenario: A file input opens the system picker
- **WHEN** the user activates the hub dashboard's "Private key file" input
- **THEN** the system open panel appears
- **AND** choosing a file populates the input, and cancelling leaves it empty
