## Why

A structured UX evaluation of every browser surface (Hub, Files, Preview, Chat, Terminal, on desktop, tablet and phone) found problems that hinder daily use: Chat cannot be opened in narrow desktop windows, syntax colours in diffs fall to 1.5:1 contrast, a workspace marked as awaiting an answer does not lead to the waiting conversation, floating controls cover text, and keyboard and touch access is uneven.

## What Changes

- Make every panel reachable at every desktop width, and keep Preview visible when the window is narrow.
- Show the workspace name with the branch wherever the switcher says where the user works.
- Lead from an "awaiting you" signal to the conversation and request that wait.
- Mark stopped replies, queued submissions, required answers and unavailable settings where the user acts.
- Keep the date label and copy buttons clear of chat and code text.
- Meet WCAG AA contrast in diffs, chips and buttons; give controls consistent focus indicators, names, keyboard behaviour and target sizes.
- Render GitHub alerts and task lists, and AsciiDoc callouts, as readers expect.
- Edit a queued message in place: it keeps its position in the queue, and nothing behind it is sent automatically until the edit is saved or cancelled. This adds a session route and `editId` to the Workspace API (revision 42).
- List the files a commit changed on its page, through a new session route, and say at the clone form's own field what the Hub refused, through a `field` in its answer.
- Say in the Hub API (revision 17) which running workspaces have an agent working or waiting for an answer, for the dashboard and the switcher.
- Use one vocabulary (workspace, worktree) and the app's own dialogs on Hub pages.

## Non-goals

No new visual identity, no removed features or shortcuts, no change to the Hub or session APIs beyond what the changes above need, and no change to the macOS app.

## Impact

Client code and styles in `src/`, Hub pages in `src/hub/`, their unit and end-to-end tests, and the affected capability specs. No new dependencies.
