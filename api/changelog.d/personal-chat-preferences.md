## Hub 11 / Workspace 26 (personal chat preferences)

Compatibility: additive

### Changes

- `hubGetPersonalChatPreferences` and `hubUpdatePersonalChatPreferences` read/save the authenticated account's chat preference across its Hub devices and workspaces, independently of operator/workspace/device state. The closed version-1 contract uses compare-revision writes; stale saves return 409 with only that account's current state. Responses are no-store.
- Missing records default ON; corrupt/unreadable/unsupported persisted state is unavailable and never silently resets saved OFF. Cookie mutations require same origin; caller-selected identity is not supported.

### Migration

None. These are new operations; existing wire contracts and revision identities are unchanged. Automatic dispatch integration is separate from preference persistence.
