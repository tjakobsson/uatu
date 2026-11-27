## MODIFIED Requirements

### Requirement: Media bytes have an independent authenticated HTTP path

Media GET/HEAD SHALL use revision-bound routes under the workspace base path, enforcing authentication, indexed membership, current exposure policy, and realpath containment. Each method SHALL have explicit machine-checkable non-public exclusions. Bytes MUST NOT enter document JSON, personal state, or pushed events. Documented, HTTP-contract-tested delivery SHALL be internal and child-proxied; child operations MUST NOT enter public OpenAPI or expand the Hub API.

#### Scenario: Resolve a permitted revision without visibility-based denial
- **WHEN** a media request identifies a watched root, root-relative path, and file revision within its session epoch
- **THEN** those identifiers select the authenticated, indexed, exposed, realpath-contained representation
- **AND** hiding Gitignored files SHALL NOT by itself deny an otherwise permitted authenticated request

#### Scenario: Maintain internal route and public payload contracts
- **WHEN** public personal-state or forwarded live-payload changes are made
- **THEN** existing publication and revision rules SHALL govern those changes, without publishing child media operations

#### Scenario: Media route coverage preserves the internal boundary
- **WHEN** route coverage classifies GET/HEAD media delivery
- **THEN** both methods are covered by explicit internal exclusions and no public OpenAPI media operation is introduced

#### Scenario: The approved media transport adaptation preserves the application listener contract
- **WHEN** the child or Hub writes a media response through the shared narrow node:http boundary on Bun 1.4.4
- **THEN** the same actual product route, browser URL/origin, base path, authentication, and child-token brokering remain authoritative
- **AND** existing normal HTTP, early-flushed SSE, accepted terminal/WebSocket upgrades, TLS, client-IP/rate-limit context, readiness, and graceful/forced shutdown retain their behavior without an additional browser-facing port
- **AND** child and internal listeners stay loopback-isolated and untrusted forwarding headers cannot forge client context
- **AND** source, E2E, and compiled delivery exercise that same product boundary with bounded writes and cancellation

#### Scenario: A refused upgrade ends its connection
- **WHEN** the application gives an upgrade request through the boundary, for WebSocket or any other protocol, a final answer other than `101 Switching Protocols`
- **THEN** the client receives any informational (1xx) answers before it unchanged, then that complete final answer marked `Connection: close`, and the connection then closes, even if the client keeps its side open
- **AND** a request the client sends next on that connection SHALL NOT be answered as, or correlated with, the refused upgrade
- **AND** graceful shutdown does not wait on that connection

#### Scenario: Bytes after a refused handshake are not forwarded
- **WHEN** a client sends bytes after its upgrade request's headers, in the same write or later, and the upgrade is refused
- **THEN** those bytes SHALL NOT reach the application listener

#### Scenario: An upgrade request's own body is not forwarded
- **WHEN** an upgrade request carries a body
- **THEN** the application receives the request line and headers without that body, whether or not the upgrade is accepted

#### Scenario: The client's end of input reaches the application at once
- **WHEN** the client ends its side of an upgrade's connection, before or after the answer began
- **THEN** the application sees that end of input at once, as it would without the boundary, so a refused answer that streams is ended

#### Scenario: An accepted upgrade is unchanged
- **WHEN** the application accepts an upgrade request with `101 Switching Protocols`, after any informational answers
- **THEN** the connection carries the upgraded protocol in both directions, including bytes the client sent after its handshake, with the same handlers, public context and close behavior as before

#### Scenario: An ignored audio file is requested
- **WHEN** an authenticated client requests an indexed, permitted ignored audio file
- **THEN** its bytes are delivered independently of document rendering and live events
- **AND** selecting a different visibility setting in another client does not change the request's authorization

#### Scenario: Two roots have the same relative path
- **WHEN** two watched roots contain `renders/test.wav`
- **THEN** the requested root identity selects exactly one file
- **AND** delivery does not fall back to the other root

#### Scenario: A file is not permitted
- **WHEN** a request targets an excluded, out-of-root, symlink-escaping, or unindexed file
- **THEN** the system refuses delivery without streaming its contents

#### Scenario: Authentication has expired
- **WHEN** a new media or range request arrives without valid workspace access
- **THEN** the request is refused through the normal Hub authentication boundary
- **AND** no child credential is exposed to the browser

#### Scenario: A render captured from a live write is delivered
- **WHEN** an authenticated client requests `build/renders/take-5.wav`, which was indexed from a live write inside an unlisted ignored folder
- **THEN** its bytes are delivered
- **AND** the file stays indexed for the rest of the session even if later writes fill the live-write window
