# Spec Delta

## Purpose

Shows workspace HTML files as rendered pages inside a sandbox, so a page's
own styles and scripts work while it cannot act as the user inside Uatu.

## ADDED Requirements

### Requirement: HTML files are a renderable document kind
Workspace files ending in `.html` or `.htm` SHALL be classified as HTML documents. Rendered SHALL be their default view, as for Markdown and AsciiDoc, and Source and Diff SHALL show their text as before.

#### Scenario: Selecting an HTML file shows the rendered page
- **WHEN** a user selects `site/index.html` with the Rendered view preferred
- **THEN** the preview shows the page as a browser would render it
- **AND** the preview header's type chip identifies the file as HTML

#### Scenario: Source view still shows the HTML text
- **WHEN** the user chooses Source for an HTML file
- **THEN** the preview shows the file's verbatim text, highlighted as HTML, with the line-number gutter

#### Scenario: SVG files stay on the image path
- **WHEN** a user selects an `.svg` file
- **THEN** it is shown as an inert image as before, not as a rendered HTML page

### Requirement: Rendered HTML runs in an isolated sandbox
A rendered HTML page SHALL run with an opaque origin. Its scripts MAY run, but it MUST NOT read Uatu's page, cookies, storage or API responses, open popups, submit forms, or navigate the Uatu window. The same isolation SHALL apply wherever the page URL is opened.

#### Scenario: Page scripts run but cannot reach Uatu
- **WHEN** a rendered page's script tries to read `parent.document`, `document.cookie` or Uatu's local storage
- **THEN** the browser refuses the access
- **AND** the script's own DOM work on its page succeeds

#### Scenario: Page cannot read Uatu's API
- **WHEN** a rendered page's script fetches a Uatu API path
- **THEN** the request is refused or its response is unreadable to the script

#### Scenario: Opening the page directly keeps the sandbox
- **WHEN** the page URL is opened as a top-level tab
- **THEN** the page still has an opaque origin and the same restrictions

### Requirement: A capability-token route serves the page and its workspace files
Rendered pages and the workspace files they reference SHALL be served read-only under a path carrying an unguessable token minted per view and bound to one watched root and one view mode. Relative URLs SHALL resolve under that path. The route MUST apply the same deny and ignore policy as other workspace file delivery, and only `GET`/`HEAD`.

#### Scenario: Relative assets load through the token path
- **WHEN** `site/index.html` references `style.css` and `img/logo.png`
- **THEN** both load from the same token path without Uatu cookies

#### Scenario: Wrong token is refused
- **WHEN** a request presents a token the session did not mint, or a token for another root
- **THEN** the route responds with a not-found or unauthorized status and no file content

#### Scenario: A token expires after an hour without use
- **WHEN** no request has used a token for one hour
- **THEN** later requests with it are refused
- **AND** each accepted request extends the token's life by another hour

#### Scenario: The preview recovers from an expired token
- **WHEN** the preview's frame token has expired and the file is shown again or reloads
- **THEN** the preview obtains a new token and reloads the page without user action

#### Scenario: An expired new-tab link explains itself
- **WHEN** a user opens an expired page link in a browser tab
- **THEN** the response says the link expired and to reopen the page from Uatu

#### Scenario: A session restart revokes all tokens
- **WHEN** the workspace session restarts
- **THEN** every previously minted token is refused

#### Scenario: Denied and ignored paths stay unavailable
- **WHEN** a page references a file the workspace's deny or ignore policy hides
- **THEN** the route does not serve it

#### Scenario: Mutating methods are refused
- **WHEN** a request to the route uses a method other than `GET` or `HEAD`
- **THEN** the route refuses it without touching the workspace

#### Scenario: The Hub forwards the token route without its login cookie
- **WHEN** a Hub-served session's sandboxed page requests a token-route file
- **THEN** the Hub forwards it to the session, which authorizes it by the token alone

#### Scenario: Markup cannot send the token URL as a referrer
- **WHEN** a served page sets `referrerpolicy="unsafe-url"` on an element or has `<meta name="referrer" content="unsafe-url">`
- **THEN** the served markup carries no `referrerpolicy` attribute and the meta says `no-referrer`
- **AND** every other byte of the page is unchanged

#### Scenario: An encoded workspace slug reveals nothing
- **WHEN** an anonymous request names a running workspace's slug in a percent-encoded spelling
- **THEN** the Hub answers exactly as it does for an unknown workspace

### Requirement: External resources are blocked unless allowed per file
By default a rendered page SHALL load resources only from its token path. A visible per-file "Allow external resources" control SHALL let the page load resources from other hosts. The choice SHALL persist per device and file, and be shown while it is on.

#### Scenario: A CDN stylesheet is blocked by default
- **WHEN** a page links a stylesheet from an external host and the file has no allowance
- **THEN** the stylesheet does not load
- **AND** the preview indicates that external resources were blocked and offers the allow control

#### Scenario: Allowing external resources reloads the page with them
- **WHEN** the user turns on "Allow external resources" for that file
- **THEN** the page reloads and the external stylesheet loads
- **AND** returning to the file later on the same device keeps the allowance

#### Scenario: An allowance never grants access to Uatu
- **WHEN** a page with external resources allowed fetches a Uatu API path
- **THEN** the request is still refused or unreadable

### Requirement: Page scripts can be disabled per file
A visible per-file "Disable scripts" control SHALL stop the page's own scripts and inline event handlers from running while Uatu's marking and rendering support keeps working. The choice SHALL persist per device and file and be shown while it is on.

#### Scenario: Disabling scripts stops page scripts
- **WHEN** the user turns on "Disable scripts" for a page whose script changes its heading
- **THEN** the page reloads and the heading is unchanged
- **AND** returning to the file later on the same device keeps scripts disabled

#### Scenario: Marking still works with scripts disabled
- **WHEN** scripts are disabled for a page and the user picks an element
- **THEN** the quote is added with its element path and line range

### Requirement: Rendered HTML follows file edits in place
When the shown HTML file or a workspace file it loads changes, the rendered page SHALL reload with the new content and keep its scroll position where the page allows. A reload MUST apply only if the file and selection are still current.

#### Scenario: Saving the file refreshes the page
- **WHEN** the shown HTML file is saved with new content
- **THEN** the rendered page shows the new content
- **AND** the vertical scroll position is restored

#### Scenario: A stale reload is discarded
- **WHEN** the user selects another document before a reload of the previous HTML file completes
- **THEN** the old page's reload does not replace the newly selected preview

### Requirement: Rendered HTML can open in a new tab
The preview header SHALL offer "Open in new tab" for a rendered HTML document. It SHALL open the same sandboxed page with the file's current external-resources choice.

#### Scenario: Open in new tab
- **WHEN** the user chooses "Open in new tab" on a rendered HTML file
- **THEN** a new browser tab shows the page from the token route under the same sandbox

### Requirement: Find in rendered HTML explains its limit
Find SHALL NOT search inside the rendered HTML frame in this release. Invoking Find there SHALL explain that it is unavailable and offer to switch to Source.

#### Scenario: Find in rendered HTML offers Source
- **WHEN** the user presses the find shortcut with a rendered HTML preview active
- **THEN** the find bar states that Find is unavailable in rendered HTML
- **AND** it offers a control that switches to Source view with the query preserved
