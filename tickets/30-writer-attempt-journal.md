# 30 — Writer attempt journal for no-op and failed revisions

- **Severity:** Medium
- **Priority:** P2
- **Type:** Feature / data integrity
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `013bad2`, `0269d32`
- **Area:** `src/core/types.ts`, `src/core/engine.ts`, `src/adapters/session-store.ts`, `src/core/export.ts`, `src/ui/discussion/agent-log.ts`
- **Source:** ticket 28 caveat (no-op/failed revisions create no history entry, so tool calls are not logged)
- **Found:** 2026-11-30

## Context

`notesHistory`/`reportHistory` record only successful writer outputs. No-op revisions and approval/rejection revision failures append no entry, so their tool calls are lost, while the README promises writer tool logging. The journal must be authoritative and legacy fields optional.

## Required schema

- Add `WriterAttemptTask = "notes" | "report" | "revision"`.
- Add `WriterAttemptStatus = "ok" | "no-change" | "error"`.
- Add `WriterAttempt { task, round, version, resultVersion?, status, startedAt, endedAt, toolCalls?, error? }`.
- Add `MAX_WRITER_ATTEMPTS = 200` and `PersistedSessionState.writerAttempts` (version 1).

## Behavior

- The engine records every committed writer unit, including failures and no-ops: notes ok/error; report draft ok/error; revision ok (changed), no-change, or error (verification or rejection failure). Aborted turns are recorded nowhere.
- Capture tool calls from failed turns: extend the internal `TurnOutcome` error path with `toolCalls`; dedupe by id across `onToolEnd` and the final result. Writer attempts append after `runTurn` and before the existing failure branch.
- Successful report/revision still only writes `reportHistory`; no synthetic versions. New turns stop populating legacy `notesHistory[].toolCalls`/`ReportVersion.toolCalls`; the journal is authoritative and legacy fields stay optional.
- Sanitizer is strict when present (enums, finite times, optional `resultVersion`/`error`, reused tool-call sanitizer), caps the newest 200, and rejects malformed data.
- Missing `writerAttempts`: synthesize from `notesHistory`/`reportHistory` (notes round/version 0; report v1 resultVersion 1; revision vN resultVersion N; round approximation). The engine constructor applies the same fallback.
- UI `momLogLines` is attempt-driven: status headings (`revision v2 → v3 · ok`, `revision v2 · no-change`, `revision v2 · error`), text only for ok/error, tool calls under each. Fall back to the current renderer only when there are no attempts. Include attempts in the writer-log cache key.
- Export a `## Writer attempts` section with status/error/tool calls; writer policy and final report are unchanged.

## Acceptance criteria

- A failed turn retains its pre-failure tool calls.
- Notes/report failures preserve text/history.
- Approval verification failures and rejection failures produce attempts.
- A no-op attempt creates no report version.
- Success records old/new versions.
- Snapshot round-trip, synthesis, malformed rejection, and the 200 cap are covered.
- UI and export goldens added; `session-store` at 100.00% lines and functions.
- Snapshot-schema gate observed; no `any`/new `as`.

## Dependencies / notes

- Ticket 16 (reporting sequence) and ticket 28 (writer tools) define the turns being journaled.
- Changing `PersistedSessionState` requires `session-store` sanitize/validation and tests in the same change.

## Resolution (2026-11-30)

- Added the `writerAttempts` journal with ok/no-change/error statuses, failed-turn tool calls, and attempt-driven UI/export rendering.
- Follow-up `0269d32` fixed the failed-report label (no fake v1), added dedupe/thrown/aborted/cache coverage, and made the sanitizer semantic.
- Accepted: aborted turns are unjournaled; the journal caps at 200 attempts; legacy note/report round reconstruction is approximate.

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; session-store at 100.00% lines and functions; no `any`/new `as`.
