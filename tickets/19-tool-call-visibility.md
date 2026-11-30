# 19 — Show tool calls in the transcript and agent log

- **Severity:** Medium
- **Priority:** P1
- **Type:** Feature / UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `2cda445`
- **Area:** `src/core/types.ts`, `src/core/engine.ts`, `src/ui/discussion/screen.ts`, `src/ui/discussion/agent-log.ts`, `src/core/export.ts`
- **Source:** "see tool calls, currently we can't see each tool call"
- **Found:** 2026-11-30

## Summary

There is nothing to show today because the engine never runs tools (ticket 18). Once tools exist, their calls and results must be first-class in the transcript and per-speaker agent log; otherwise tool-using turns look like text appearing from nowhere, and debugging failed calls is impossible from the session.

## Current behavior (facts)

- `TranscriptMessage` has only `content`, `thinking`, quorum, timestamp (`src/core/types.ts:88-113`).
- Engine events are phase/round/participant/turn/delta/message/notes/report/approvals/notice/completed/stopped (`src/core/engine.ts:20-35`). No tool event.
- The transcript renders message markdown and a thinking block (`src/ui/discussion/screen.ts:595-617`); the agent log renders messages, reasoning, and minutes history (`src/ui/discussion/agent-log.ts`).
- Export writes transcript headers/content/reasoning but no tool data (`src/core/export.ts:44-63`).

## Expected

- A tool call appears inline at the point in the turn where it happened: tool name, compact argument summary, status (`running`/`ok`/`error`), duration, and a truncated result preview.
- Full arguments/output are viewable in the per-speaker agent log (and/or an expandable view); the public transcript stays readable.
- Failed calls show the error text.
- Live tool activity shows while the turn streams (spinner + current tool).
- Tool calls survive snapshot/restore and appear in Markdown export.
- Reasoning remains private; tool calls/results are part of the model-visible context and may be shown to the user. Do not leak reasoning into prompts.

## Proposed approach

1. Extend the data model (ticket 18) with `ToolCallRecord` and attach an ordered `toolCalls` array to the turn. Options:
   - add `toolCalls?: ToolCallRecord[]` to `TranscriptMessage` (message is the committed turn); or
   - introduce a message kind/turn record for tool activity. Prefer attaching to the owning message so ordering/quorum stays simple.
2. Live state: engine keeps `currentToolCalls` for the active turn, cleared on turn end, exposed for rendering (similar to `partial`/`partialThinking`).
3. UI:
   - Transcript: one block per call, e.g. `⚙ read · src/core/engine.ts · ok · 12ms` plus 1–3 output lines; collapse long output.
   - Agent log: full call list with arguments and output previews, ordered within the turn.
   - Turn header shows `N tool calls` when collapsed.
4. Export: a fenced details section per call (name, args, status, truncated output) under the turn; keep a byte cap.
5. Cap output persisted for display (e.g. 4 KiB per call) while the model result can be larger; store previews, not full blobs, to keep session files bounded.

## Acceptance criteria

- A scripted turn with two tool calls renders two ordered blocks between the message header and text (or grouped under the turn) and in the agent log.
- Live: while a tool runs, the transcript/agent log shows the running tool; on completion it updates to ok/error with duration.
- Failed tool calls show the error and do not hide the rest of the turn.
- Tool records survive `snapshot()` → JSON → restore; a completed session shows them read-only.
- Export contains tool names/args/status/truncated output and remains readable.
- No reasoning/tool internal data leaks into another agent's prompt (prompt builders serialize only `content`, as today).

## Test plan

- Engine test: fake runner emits tool events; assert `message.toolCalls` order/content and snapshot round-trip.
- Agent-log unit test: `participantLogLines` includes tool blocks; live variant includes the running call.
- Export test: tool section present and truncated.
- Manual TUI smoke with a synthetic long output.

## Dependencies / notes

- Blocked by 18 (runtime and data model).
- Ticket 26 (file history) can reuse `toolCalls` to drive the sidebar; keep the edit journal derived from the same records.
- Ticket 16 (writer sequence) should use the same inline block conventions for notes/report events.

## Resolution (2026-11-30)

- Engine tracks `liveToolCalls` and emits `tool_start`/`tool_end`; live events are excluded from snapshot saves.
- Committed `toolCalls` render inline in the transcript and agent log with running/ok/error states, redacted arguments, and capped previews; the details pane gains a tools line.
- Export includes tool sections plus participant/writer policy, and prompts never leak tool records.
- Four tool goldens plus an updated details golden and behavior tests.
- Accepted limits: agent-log args/output are bounded previews (persisted output capped at 4 KiB); inputs remain raw in snapshots with redaction applied only on display/export; inline-backtick argument edge in export.

Verification: verifier PASS; `bun test` 332 pass / 0 fail; `bun run typecheck` clean; engine, export, tool-preview, and tool-call at 100.00% lines and functions; no `any`/new `as` in production changes.
