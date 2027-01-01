# Design

## Context

At upstream `4173710c0`, `ClaudeProvider.adoptUsageAnswer` treats every answer without a usable plan as proof that the session has none. It saves an empty plan and skips parsing later answers on that query. The no-conversation probe also saves empty plans. This is a concrete path to missing windows, not a confirmed explanation for every report in #521.

The client picks the newest plan from conversation reports and the workspace cache. It treats `{}` as “no plan limits” and an absent plan as “no update”. `normalizeAskUserQuestions` keeps only labels and descriptions. The SDK coverage dashboard (#480) lists the three warning subtypes as unhandled.

## Goals / Non-Goals

Keep the existing read controls, cost ledger, question form and notice rows. Fix the data each receives without introducing a second usage cache, altering Claude's permission policy, or writing to native transcripts. Do not promise to reconstruct costs or warnings Claude never recorded.

## Decisions

### 1. Classify every usage response, not the lifetime of the query

Use the same decision for turn-end, explicit, automatic and promptless probe reads. Remove the `planUnavailable` shortcut. Preserve the existing parser's support for a single valid window, reset-only windows and extra credits.

| Evidence | Plan update | UI |
| --- | --- | --- |
| Usable limits or credits | Replace the whole report and timestamp | Show the new rows; clear failure |
| Confirmed non-plan login and explicit lack of limits | Save an empty plan | Cost-only where applicable |
| Missing, malformed or inconclusive plan, timeout or rejection | No replacement and no timestamp change | Report failure; retain any same-login figures |

Use the SDK's explicit non-plan response and existing account-source evidence, not the absence of a particular window. A subscription with missing limits is inconclusive. Keep verifying later answers even after confirmed absence. Do not merge old rows into a valid smaller report: they would acquire a false read time.

Parse and accumulate valid session totals even when limits are unavailable. Keep them attached to the conversation that supplied them, not whichever conversation is open. Reuse the read failure result for direct reads. For streamed updates carry the unsuccessful attempt separately from the last successful plan; do not attach cached windows to a newer context timestamp. Keep the existing ten-minute stale threshold and rate-limit standing independent. Do not manufacture occupancy just to publish costs.

Guard adoption before mutating retained state, not just before painting context. Reuse account generations and read ordering to fence out superseded answers, including probes. Invalidate retained plan data on an account change, including client state and reports from before the change, without clearing conversation costs. Preserve normal same-login recovery across restarts. Do not store credentials or personal identifiers for this purpose.

### 2. Carry previews as optional display text

Preserve `preview` on each `QuestionOption` from Claude through pending interaction recovery and the published `StructuredQuestion` schema. Render it next to its option on focus or selection, with wrapping and preserved line breaks. Use escaped text rather than Markdown or embedded HTML: a draft can contain literal markup. Keep selection, focus, multi-step validation and answer serialization independent of preview rendering. Other providers need not supply the field.

### 3. Use the existing warning row

Map `system/session_writes_lost`, `system/permission_denied` and `system/model_refusal_no_fallback` to distinct, short notices. Check the pinned SDK declarations for each event's actual identity and payload before writing fixtures. Upsert by native identity within the owning conversation, not by wording. Use the same mapping where native history retains the event. Describe the outcome in Uatu's own words; never display raw payloads or tool arguments. Leave fallback attribution, interaction resolution, rate-limit presentation and turn completion on their existing paths.

## Risks / Trade-offs

- **A late response overwrites newer evidence.** Test overlapping reads, account changes and reselecting a conversation with old timeline reports.
- **A preview hides the answer controls on a phone.** Exercise long drafts, keyboard navigation and multiple selections at narrow and wide sizes.
- **SDK versions differ.** Test representative shapes and malformed inputs; keep unknown events countable without logging their content. Do not require a paid turn to test these paths.

## Migration Plan

Ship the provider, client and additive workspace contract changes together. Keep existing saved reports readable, treating an old empty report as non-authoritative for future reads. Do not change native session files. A rollback restores the old display and read behavior without converting history.
