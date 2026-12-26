## MODIFIED Requirements

### Requirement: Hub-served sessions expose hub navigation
Hub-served sessions SHALL expose the workspace switcher (workspace-switcher) for dashboard, Settings and workspace navigation. Opening it SHALL never interrupt the current page or its terminal connections; outside a hub the switcher MUST offer no hub navigation, and MUST stay hidden unless the session serves GitHub data (workspace-switcher). The hub's brand header SHALL show the logo centered with the wordmark beneath it and no tagline.

#### Scenario: Hub context exposes named navigation
- **WHEN** the Hub proxy's page marker (`<meta name="uatu-hub">`), a hub-session-shaped base path and an answering hub API at the origin root establish hub serving
- **THEN** the switcher SHALL name the current checkout and list every other registered workspace under Checkouts by name with its running or stopped state, with `Hub dashboard` and `Settings` in its footer
- **AND** duplicate names SHALL be disambiguated by path or stable-id detail
- **AND** the switcher SHALL NOT offer Sign out; it stays on the Hub's own pages

#### Scenario: Current workspace navigation respects browser intent
- **WHEN** the switcher is open
- **THEN** the current running workspace is named in its status card and is not a navigation target, so the page, its document URL and its terminals stay as they are
- **WHEN** explicit browser gestures open another checkout's row in another tab or window
- **THEN** normal link behavior SHALL remain

#### Scenario: A stopped current workspace retains recovery navigation
- **WHEN** the current workspace is stopped
- **THEN** the status card SHALL offer Start and in-place recovery

#### Scenario: A page has no Hub serving context
- **WHEN** the page is outside a hub, including a source-run child at the default path or bare `--base-path`, and its session serves no GitHub data
- **THEN** the switcher MUST NOT be offered: neither the chip nor the touch button shows
- **AND** when its session does serve GitHub data, the switcher is offered for pull requests, with no Checkouts, dashboard or Settings links

#### Scenario: Switching workspaces from inside a session
- **WHEN** a user inside a hub-served session opens the switcher
- **THEN** they see the dashboard and Settings links and the other workspaces with running or stopped state
- **AND** activating another running workspace navigates to its stable session URL, while a stopped workspace is started first

#### Scenario: Selecting the current running workspace
- **WHEN** the user opens the switcher on the current running workspace
- **THEN** that workspace is the status card, not a row to activate, so the switcher closes on Escape or a tap outside with the current page and document URL unchanged
- **AND** open terminals retain their panes, connections, and shell processes without showing a takeover action

#### Scenario: Opening the current workspace in another tab
- **WHEN** the user explicitly opens a workspace's link in a new tab or window using browser link gestures (another checkout's row in the switcher, or the dashboard's row for this one)
- **THEN** the browser opens the workspace there normally
- **AND** the original page and its terminal connections remain intact

#### Scenario: Starting the current stopped workspace
- **WHEN** the current workspace is stopped and the user activates Start in the switcher's status card
- **THEN** the Hub starts that workspace and the current page recovers in place without navigating

#### Scenario: Duplicate names are distinguishable
- **WHEN** two registered workspaces share one display name
- **THEN** the switcher provides path or stable-id detail that distinguishes them without requiring names to be unique

#### Scenario: No hub affordance outside a hub
- **WHEN** the SPA runs under a source-run session child or under a base path with no hub answering at the origin root
- **THEN** no Hub navigation is shown
