# agent-render-tools Specification

## Purpose

Lets a chat agent see and operate rendered workspace pages — HTML, SVG,
Markdown and AsciiDoc — by having the user's open Uatu tab render them and
report back.

## Requirements

### Requirement: Render tools are offered as the uatu-render group
The `uatu-render` group SHALL offer `render_open`, `render_screenshot`, `render_snapshot`, `render_click`, `render_fill`, `render_press` and `render_scroll`. Each conversation SHALL have at most one render page at a time, and `render_open` SHALL replace it.

#### Scenario: Opening a page replaces the previous one
- **WHEN** an agent calls `render_open` for `a.html` and then for `b.md`
- **THEN** later render calls act on the rendered `b.md`

#### Scenario: Acting before opening fails clearly
- **WHEN** an agent calls `render_click` with no render page open
- **THEN** the tool returns an error telling it to call `render_open` first

### Requirement: render_open renders a workspace file at a viewport
`render_open` SHALL take a workspace-relative path and a viewport (desktop by default, or phone, or explicit width and height within bounds). It SHALL render HTML under the html-preview sandbox, Markdown and AsciiDoc as the Rendered preview shows them, and SVG as an inert image. It SHALL report the page title and size.

#### Scenario: Open an HTML page at phone size
- **WHEN** an agent calls `render_open` with `site/index.html` and viewport `phone`
- **THEN** the page renders at the phone viewport and the result names its title and dimensions

#### Scenario: Open an SVG
- **WHEN** an agent calls `render_open` with `diagrams/flow.svg`
- **THEN** the SVG renders as an image and its scripts do not run

#### Scenario: A watched root reached through a symlink
- **WHEN** the agent opens a file beneath a symlinked workspace root
- **THEN** the indexed file is found and its relative assets resolve beside it

#### Scenario: A path outside the workspace policy is refused
- **WHEN** an agent calls `render_open` with a path that is missing, denied, ignored or outside the workspace
- **THEN** the tool returns an error and nothing renders

#### Scenario: Per-file switches follow the user's choice
- **WHEN** an agent opens a page whose file has no external-resources allowance, or has scripts disabled, on the rendering device
- **THEN** the page renders with those settings and the result names them
- **AND** no tool argument can loosen them

### Requirement: Agent render frames restrict network access
Uatu SHALL block cross-origin navigation of the agent's render frame. Markdown, AsciiDoc and SVG wrappers SHALL load workspace resources only, with page scripts disabled.

#### Scenario: A page script tries to navigate away
- **WHEN** the rendered page tries to navigate its frame to a different origin
- **THEN** the destination receives no request

#### Scenario: A rendered document references an external image
- **WHEN** an agent opens Markdown or AsciiDoc with an external image
- **THEN** the image is not requested

### Requirement: render_screenshot returns an image the agent can see
`render_screenshot` SHALL return a PNG of the visible viewport, the full page, or one element chosen by a snapshot reference. Images SHALL be bounded in pixel size and bytes and scaled down rather than refused when larger. The result SHALL state that it is a DOM-based capture.

#### Scenario: Screenshot the viewport
- **WHEN** an agent calls `render_screenshot` after `render_open`
- **THEN** the tool returns a PNG image of the visible viewport

#### Scenario: Screenshot one element
- **WHEN** an agent calls `render_screenshot` with a snapshot reference to a card element
- **THEN** the image shows only that element

#### Scenario: An oversized full page is scaled down
- **WHEN** a full-page capture exceeds the size bounds
- **THEN** the image is scaled to fit the bounds and the result says it was scaled

### Requirement: render_snapshot describes the page as text with references
`render_snapshot` SHALL return a bounded text outline of the page's visible structure — headings, landmarks, text, links, buttons and form fields — with a reference for each actionable or capturable element and its source line range when known. A line whose element has an id or class SHALL also show the element as `<tag#id.class>`, with long ids and classes clipped and at most two classes. The outline MUST NOT show any other attribute value. References SHALL remain the way to act on elements.

#### Scenario: Snapshot lists actionable elements
- **WHEN** an agent calls `render_snapshot` on a page with a "Buy" button
- **THEN** the outline includes the button's name and a reference the agent can pass to `render_click`

#### Scenario: Snapshot lines show ids and classes
- **WHEN** an agent calls `render_snapshot` on a page with `<p id="clicks">Clicks: 0</p>` and `<button id="buy" class="btn primary large" data-secret="token">Buy</button>`
- **THEN** the outline shows `text "Clicks: 0" <p#clicks>` and `button "Buy" <button#buy.btn.primary>`, each with its reference
- **AND** the outline does not contain the third class or the `data-secret` value

#### Scenario: References expire after the page changes
- **WHEN** an agent uses a reference from before a reload or a new `render_open`
- **THEN** the tool returns an error asking for a fresh snapshot

### Requirement: Interaction tools act on the render page
`render_click`, `render_fill`, `render_press` and `render_scroll` SHALL act on the render page through snapshot references or page scrolling and SHALL return a short description of what changed. They MUST stay inside the sandbox: no form submission, navigation outside the token route, popups, or Uatu access.

#### Scenario: Click a button
- **WHEN** an agent calls `render_click` with the "Buy" button's reference
- **THEN** the page's click handlers run and the result reports success

#### Scenario: An empty fragment is not a page load
- **WHEN** `render_click` follows a same-document `href="#"` link
- **THEN** it runs the handler and reports the in-page click without waiting for a document load
- **AND** an empty `href=""` remains a page navigation

#### Scenario: An inline or assigned click handler cancels a link
- **WHEN** a link's `onclick` handler returns `false` during `render_click`
- **THEN** the handler's changes remain and the link is not followed
- **AND** rewriting a link or stopping propagation cannot make the browser follow an unapproved target

#### Scenario: Fill and press
- **WHEN** an agent fills a text field and presses Enter
- **THEN** the field holds the text and the key event reaches the page

#### Scenario: Fragment links stay on the render page
- **WHEN** a browser click or `render_click` follows a fragment-only link in a Markdown or AsciiDoc wrapper
- **THEN** it jumps to the matching anchor if present, including a sanitizer-prefixed id
- **AND** the page remains available for the next snapshot even if no target exists

#### Scenario: A cross-document link names a section
- **WHEN** `render_click` follows a link to a fragment in another Markdown or AsciiDoc document
- **THEN** the destination wrapper resolves the fragment against the rendered ids, including sanitizer prefixes
- **AND** the requested section is in the viewport when navigation completes if the target exists

#### Scenario: Navigation away is contained
- **WHEN** a click follows a link to a workspace page
- **THEN** the render page shows that page
- **AND** a link to an external site is not followed and the result says so
- **AND** an SVG link (`href` or `xlink:href`) is treated the same way

### Requirement: The user's open tab carries out render work
Render work SHALL run in a visible Uatu tab of the conversation's workspace belonging to the Hub user who sent the conversation's latest prompt, whichever conversation that tab shows, in a hidden frame that leaves the user's view unchanged. The first such tab to accept performs it; with none, the tool fails within a bounded time and says why.

#### Scenario: Rendering does not disturb the user
- **WHEN** an agent renders `b.html` while the user reads `a.md`
- **THEN** the user's preview, scroll position, selection and focus are unchanged

#### Scenario: Rendering works while another conversation is shown
- **WHEN** the user's only visible tab shows conversation B and conversation A's agent calls `render_open`
- **THEN** that tab performs the request

#### Scenario: An older open is claimed late
- **WHEN** a newer `render_open` for the conversation has already been claimed
- **THEN** a late claim for an older unclaimed open is refused without replacing the newer holder

#### Scenario: Two tabs, one performer
- **WHEN** two of the user's visible tabs of the workspace receive the same render request
- **THEN** exactly one tab performs it and returns the result

#### Scenario: Another user's tab never performs it
- **WHEN** only a different Hub user has a visible tab of the workspace
- **THEN** that tab does not perform the request and the tool returns the no-tab error

#### Scenario: No suitable tab
- **WHEN** the prompting user has no visible Uatu tab of the workspace
- **THEN** the tool returns an error within the timeout explaining that Uatu must be open on this workspace

#### Scenario: The performing tab goes away
- **WHEN** the tab holding the render page is closed or hidden
- **THEN** the next render call returns an error saying the render page was lost and to call `render_open` again

#### Scenario: A new prompter does not reach the previous prompter's page
- **WHEN** Alice's tab holds the conversation's render page and Bob then prompts the conversation
- **THEN** a render call for the existing page fails at once with the no-page error asking for `render_open`
- **AND** no tab receives the request, so Alice's page is unchanged

### Requirement: Render results are bounded and attributed
Each render call SHALL be bounded in time and result size, settle exactly once, and appear in the conversation's timeline as an ordinary tool call.

#### Scenario: A slow page times out
- **WHEN** a page does not finish rendering within the time bound
- **THEN** the tool returns a timeout error and later replies for that request are ignored

#### Scenario: Render calls are visible in chat
- **WHEN** an agent takes a screenshot
- **THEN** the conversation timeline shows the `render_screenshot` tool call and its outcome

### Requirement: The user can see what the agent is viewing
While the selected conversation has a render page, its composer SHALL show which file the agent is viewing, the preview header SHALL say so while it shows that file, and the touch Chat tab SHALL carry a viewing mark. All three SHALL follow the selected conversation. In the tab holding the render page, a Watch control SHALL show that page live and view-only, in a floating panel on desktop and a full-screen sheet in touch mode.

#### Scenario: The indicator names the file
- **WHEN** an agent's `render_open` for `site/index.html` succeeds
- **THEN** that conversation's composer shows that the agent is viewing `site/index.html`

#### Scenario: Watching is view-only
- **WHEN** the user opens Watch and clicks inside the shown page
- **THEN** the page does not receive the click and the agent's render page is unchanged

#### Scenario: Watch in touch mode
- **WHEN** the user opens Watch in touch mode
- **THEN** the render page shows in a full-screen sheet that can be closed

#### Scenario: The indicator clears when the render page ends
- **WHEN** the render page is lost or replaced by none
- **THEN** the indicator disappears

#### Scenario: Another user's tab taking over the render page clears the indicator
- **WHEN** Alice's tab holds the conversation's render page and Bob's tab claims a new one after Bob prompts
- **THEN** the indicator that named Alice's file disappears at once in every tab that shows the conversation
- **AND** it names a file again only when Bob's page reports one

#### Scenario: The preview says the agent is viewing the shown file
- **WHEN** the selected conversation's render page is `site/index.html` and the preview shows `site/index.html`
- **THEN** the preview header shows "Agent is viewing this file"

#### Scenario: The preview badge is only for the shown file
- **WHEN** the preview shows another file, or the render page navigates to another file
- **THEN** the preview header shows no viewing badge

#### Scenario: The indicator follows a page that navigates itself
- **WHEN** the render page's own script navigates it to another workspace file after a render call returned
- **THEN** the composer's line and the preview badge name the new file without another render call

#### Scenario: The indicator ends when the page leaves the workspace
- **WHEN** the render page's own script navigates it to a same-origin document outside the workspace after a render call returned
- **THEN** the composer's line and the preview badge disappear without another render call
- **AND** an open Watch panel closes, and nothing more is sent into the frame
- **AND** they stay hidden when a later render call fails because the page left, until a new `render_open` succeeds

#### Scenario: The indicator shows the page's latest file
- **WHEN** the render page navigates itself from one workspace file to a second and then a third, and the tab's report of the second reaches the session after its report of the third
- **THEN** the composer's line and the preview badge name the third file

#### Scenario: A late result does not bring back an older file
- **WHEN** a render call finishes on one file, the page then navigates itself to a second file, and the tab's report of the move reaches the session before the call's result
- **THEN** the composer's line and the preview badge keep naming the second file

#### Scenario: Watch from the preview badge
- **WHEN** the user presses Watch beside the preview's badge in the tab holding the render page
- **THEN** the same Watch panel opens as from the composer, and other tabs show the badge without Watch

#### Scenario: The preview badge clears when the render page ends
- **WHEN** the render page is lost
- **THEN** the preview header's viewing badge disappears

#### Scenario: The Chat tab marks a render page in touch mode
- **WHEN** the selected conversation has a render page and another tab is in front in touch mode
- **THEN** the Chat tab shows a viewing mark, distinct from its unread and attention dots, and its accessible name says "agent is viewing a page"

#### Scenario: The indicator shows on a fresh tab before Chat is opened
- **WHEN** a tab loads while the selected conversation has a render page, and the user has not opened the Chat surface in it
- **THEN** the preview header's badge (for the matching file) and the touch Chat tab's viewing mark show, at desktop and touch sizes
- **AND** loading them does not start the agent runtime

#### Scenario: A fresh tab's indicator clears when another tab's page ends
- **WHEN** a tab that has not opened the Chat surface shows the viewing badge, and the other tab holding the render page closes
- **THEN** the badge and the touch Chat tab's viewing mark disappear without a reload, a render call or polling
- **AND** the session tells that user's tabs their render pages changed, naming only the conversation

#### Scenario: The badge and mark follow the selected conversation
- **WHEN** the user selects a conversation without a render page
- **THEN** the composer, the preview header and the Chat tab show no viewing indicator

### Requirement: Screenshots appear in the conversation timeline
An image returned by a Uatu tool SHALL show as a thumbnail in that tool call's timeline row and open in the shared media viewer. If the agent's history does not retain the image, the row SHALL show a "Screenshot not retained" placeholder. Image data MUST NOT appear as text.

#### Scenario: A screenshot shows as a thumbnail
- **WHEN** a Claude Code agent's `render_screenshot` returns an image
- **THEN** the tool row shows its thumbnail and clicking it opens the media viewer

#### Scenario: A dropped image shows a placeholder
- **WHEN** the agent's history returns the tool call without its image
- **THEN** the tool row shows "Screenshot not retained" and no encoded image text

### Requirement: Uatu tools have readable names in the timeline
A Uatu tool call's timeline step and the media viewer's caption for its images SHALL name the tool as its group and action ("Render: open"), whichever agent made the call, by one rule from the group and tool names, for only the groups and tools Uatu offers. The raw tool name SHALL stay available on the step. Other tools, including those of a server named `uatu-<group>` that Uatu does not offer, SHALL render as before.

#### Scenario: Claude Code and OpenCode 2.x calls read the same
- **WHEN** a Claude Code agent calls `mcp__uatu-render__render_screenshot`, or an OpenCode 2.x agent calls `uatu-render_render_screenshot`
- **THEN** the step reads "Render: screenshot", hovering its name shows the raw tool name, and its image opens in the media viewer captioned "Render: screenshot image 1"

#### Scenario: Another server's tool keeps its name
- **WHEN** an agent calls `mcp__playwright__browser_take_screenshot`
- **THEN** the step and the viewer caption show `mcp__playwright__browser_take_screenshot` as before

#### Scenario: A server named like Uatu's that Uatu does not offer keeps its name
- **WHEN** an agent calls `mcp__uatu-audit__audit_scan` from an MCP server the user configured
- **THEN** the step shows `mcp__uatu-audit__audit_scan` as before, not a Uatu tool name
