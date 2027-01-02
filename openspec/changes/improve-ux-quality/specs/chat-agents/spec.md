## MODIFIED Requirements

### Requirement: Startup and availability messages name their agent
A message that reports an agent's startup failure, restart, or incompatible version SHALL name the agent it belongs to. One agent's failure MUST NOT be reported under another agent's name. Copy that describes one agent's state or choices SHALL use that agent's declared name.

#### Scenario: A failed Claude Code start is not reported as OpenCode
- **WHEN** a Claude Code conversation cannot be served because its provider failed to start
- **THEN** the unavailable message names Claude Code
- **AND** it does not name OpenCode

#### Scenario: OpenCode's messages are unchanged
- **WHEN** OpenCode is restarting or its installed version is not compatible with chat
- **THEN** the messages read "OpenCode is restarting; chat will retry." and "The installed OpenCode version is not compatible with chat." as before

#### Scenario: The default-model label names the conversation's agent
- **WHEN** a conversation's agent declares models and no model is chosen or declared as default
- **THEN** the configuration summary reads "Auto", and the picker's entry reads "Let" followed by that agent's name and "choose"

### Requirement: The conversation chooser groups conversations by the day of their last activity
The chooser SHALL group all agents' conversations alike by the reader's local day of agent-reported last activity, newest days and entries first; conversations waiting for the user's answer SHALL stand in a group of their own ahead of the days. It SHALL use consistent day/time labels, handle future and undated activity, and relabel at local day rollover without changing selection.

#### Scenario: Dated chooser entries use local days and locale-independent numeric formats
- **WHEN** dated conversations are listed
- **THEN** headings SHALL be "Today", "Yesterday", or short weekday plus ISO `YYYY-MM-DD`, e.g. "Sun 2026-09-20", matching timeline day separators
- **AND** days/times SHALL use the reader's time zone; only weekday names MAY follow locale, never dates/times
- **AND** each entry SHALL show last-activity zero-padded 24-hour `HH:MM`, never AM/PM, after title and, in multi-agent workspaces, agent
- **AND** future last activity SHALL be read as now

#### Scenario: Undated activity and midnight rollover preserve chooser selection
- **WHEN** an agent supplies no usable time, including none or a placeholder before 2001
- **THEN** the conversation SHALL show no time and follow dated days under "Undated" if any are dated, otherwise without a heading
- **WHEN** the reader's local day changes with the chooser open
- **THEN** headings SHALL relabel without waiting for inventory changes
- **AND** grouping SHALL NOT change selection

#### Scenario: Conversations from different days are grouped
- **WHEN** a workspace holds conversations last active today, yesterday, and three days ago
- **THEN** the chooser shows the headings "Today", "Yesterday", and the short weekday and ISO date of three days ago, such as "Tue 2026-09-22", in that order
- **AND** each conversation is listed under the heading for the day of its last activity

#### Scenario: Both agents' conversations share the days
- **WHEN** an OpenCode conversation and a Claude Code conversation were both last active yesterday
- **THEN** both are listed under the one "Yesterday" heading, newest first
- **AND** each entry still names its agent

#### Scenario: Each entry shows its last-activity time
- **WHEN** a conversation was last active at 09:30 yesterday
- **THEN** its entry shows its title followed by 09:30, such as "Tick · OpenCode · 09:30"

#### Scenario: Entry times are 24-hour in every locale
- **WHEN** the reader's browser locale uses a 12-hour clock and a conversation was last active at 7:43 in the evening
- **THEN** its entry shows 19:43, never "7:43 PM"

#### Scenario: Activity moves a conversation to today
- **WHEN** a conversation listed under "Yesterday" gains new activity
- **THEN** once the inventory reflects it, the conversation is listed first under "Today"
- **AND** a day heading left with no conversations is removed

#### Scenario: A conversation with no usable time is undated
- **WHEN** an agent reports no last-activity time for a conversation while other conversations are dated
- **THEN** that conversation is listed after the dated days under "Undated" with no time shown

#### Scenario: Headings roll over at midnight
- **WHEN** the reader's local day changes while the chooser is shown
- **THEN** the heading that read "Today" reads "Yesterday" without any conversation changing

#### Scenario: The touch layout groups alike
- **WHEN** the chooser is opened in the touch layout
- **THEN** it shows the same day headings and entries as on desktop

#### Scenario: A waiting conversation leaves its day
- **WHEN** a permission request or question waits in a conversation last active yesterday
- **THEN** the conversation is listed under "Needs your answer", ahead of "Today", and not under "Yesterday"
- **AND** it returns to its day once nothing waits in it, without a change of selection
