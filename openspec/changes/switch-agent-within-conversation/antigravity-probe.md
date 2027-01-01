# Antigravity MCP transport, 2026-12-30

The installed `agy` 1.6.5 advertised ACP v1 `mcpCapabilities.http` and `loadSession`. A synthetic `uatu-thread` fixture used an authenticated, process-specific loopback HTTP endpoint and a fresh random fact for each process. No user MCP settings were changed.

| ACP path | Discovery | Authorized `thread_read` calls | Result |
|---|---|---:|---|
| `session/new` | initialize, tools/list | 1 | end_turn; fact observed in an output chunk |
| `session/load`, same session, new process and endpoint | initialize, tools/list | 1 | end_turn; fixture served the new fact, not confirmed in a single output chunk |

Both processes settled and both listeners stopped. Two earlier attempts denied the permission and recorded zero calls: the ACP permission title was `MCP Tool thread_read`, without the server name. The successful fixture allowed that single request once in the isolated test. Production must not auto-approve by that title. Four synthetic prompts used. This is transport evidence, not the end-to-end product test.
