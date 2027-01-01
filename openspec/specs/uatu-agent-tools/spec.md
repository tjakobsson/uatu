# uatu-agent-tools Specification

## Purpose

Gives chat agents Uatu-provided tools through MCP, bound to the conversation
that calls them, so Uatu features can be used by agents the same way across
agents.

## Requirements

### Requirement: Uatu tools are offered in named groups per conversation
Uatu SHALL offer its agent tools in named groups, each reaching the agent as an MCP server named `uatu-<group>`. Every tool call SHALL be attributed to exactly one agent-qualified conversation, and a tool MUST act only for that conversation's workspace.

#### Scenario: A tool call knows its conversation
- **WHEN** an agent calls a Uatu tool from conversation `claude:abc`
- **THEN** the tool runs for `claude:abc` in that conversation's workspace session

#### Scenario: A call whose conversation cannot be determined is refused
- **WHEN** a Uatu tool call arrives that cannot be attributed to a conversation of the workspace
- **THEN** the call returns a tool error and performs no work

### Requirement: Claude Code and OpenCode 2.x receive Uatu tools
Claude Code conversations and OpenCode 2.x conversations SHALL receive every Uatu tool group. OpenCode 1.x and Antigravity conversations SHALL NOT receive them in this release, and the agent's declared capabilities SHALL say whether it has Uatu tools.

#### Scenario: A Claude Code conversation lists Uatu tools
- **WHEN** a Claude Code conversation starts or resumes
- **THEN** its session reports the `uatu-render` server among its MCP servers

#### Scenario: An OpenCode 2.x conversation lists Uatu tools
- **WHEN** an OpenCode 2.x conversation runs on a server where the Uatu tool connection is established
- **THEN** the agent can call `uatu-render` tools

#### Scenario: An agent without Uatu tools declares it
- **WHEN** the workspace offers OpenCode 1.x or Antigravity
- **THEN** that agent's capabilities do not include Uatu tools

#### Scenario: A failed tool connection degrades without breaking chat
- **WHEN** OpenCode 2.x refuses or drops the Uatu tool connection
- **THEN** chat keeps working, the tools are unavailable, and a diagnostic names the failure

### Requirement: Uatu tools do not widen other permissions
Calls to Uatu tool groups marked safe SHALL run without a permission prompt. That pre-approval MUST name only `uatu-*` servers and MUST NOT change how any other tool's permission is decided.

#### Scenario: A render tool runs without a prompt
- **WHEN** a Claude Code agent calls a `uatu-render` tool
- **THEN** no permission card is shown for it

#### Scenario: Other tools still prompt
- **WHEN** the same conversation's agent then runs a shell command that its permission mode would prompt for
- **THEN** the permission card is shown as before

### Requirement: Agents are told about their Uatu tools
A conversation that receives Uatu tools SHALL get short guidance naming each group and what it is for, through the agent's existing session guidance channel, without changing user prompts or user configuration.

#### Scenario: Guidance accompanies the tools
- **WHEN** a Claude Code or OpenCode 2.x conversation receives the `uatu-render` group
- **THEN** its session guidance names the render tools and their purpose
