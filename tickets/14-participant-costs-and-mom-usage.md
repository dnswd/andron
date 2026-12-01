# 14 — Roster omits per-participant cost; Minutes writer usage is never counted

- **Severity:** Medium
- **Priority:** P2
- **Type:** Feature + data bug
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `660cd1e`, `fe48ad9`
- **Area:** `src/core/engine.ts`, `src/core/types.ts`, `src/ui/discussion/screen.ts`, `src/core/export.ts`
- **Source:** "participants list should also show costs (refer to oh-my-pi)"
- **Found:** 2026-11-30

## Summary

The roster shows per-participant tokens but not cost, while the header shows only the aggregate cost. More importantly, the aggregate excludes the Minutes writer entirely: notes, report drafts, and revisions consume tokens and cost, but their usage is discarded, and there is no runtime entry for `mom`. So both the visible cost and the underlying accounting are wrong, and the requested per-agent cost cannot be shown for the writer.

## Current behavior

- Roster row: model, effective thinking, tokens (`src/ui/discussion/screen.ts:477-480`). No `humanCost` usage, although the helper exists (`src/ui/components/chrome.ts:34-38`).
- Header: `humanTokens(usage.total)` + `humanCost(usage.cost)` (`src/ui/discussion/screen.ts:399-404`).
- Details overlay already shows per-participant cost (`src/ui/discussion/screen.ts:725-732`).
- `totalUsage` sums only `this.runtime` (`src/core/engine.ts:283-293`).
- `runtime` is initialized only for participants (`src/core/engine.ts:115-122`); there is no `mom` entry.
- `#accumulate` is called only in `#stepAgent` and `#stepReview`. The notes (`#stepNotes`), report draft (`#stepReport`), and revision (`#stepRevision`) outcomes never accumulate usage, and `#attempt`'s `runtime.get("mom")` is `undefined`.
- Export lists participants with model/thinking/flags but no usage (`src/core/export.ts:27-39`); MoM gets only a model line.

## Expected

- Each participant row shows turns/tokens/cost (or at least tokens + cost) alongside the model.
- The Minutes writer row shows its own tokens/cost.
- Header totals include participant + writer usage.
- Session snapshot persists writer usage so resume/read-only views are correct.
- Export includes the same numbers.

## Proposed approach

1. **Accounting:** add `momUsage: UsageTotals` (or a `mom` `ParticipantRuntime` entry with status/quorum/approved kept out of consensus) to the engine. Accumulate `outcome.usage` in `#stepNotes` (success only), `#stepReport`, and `#stepRevision`. On notes failure there is no usage to add.
2. **Totals:** include writer usage in `totalUsage`.
3. **Persistence:** add an optional `momUsage` to `PersistedSessionState` (or persist the `mom` runtime entry). Keep `version: 1` if the field is optional and sanitize defaults to `emptyUsage()`; otherwise bump the session version and migrate. Prefer optional + default for compatibility.
4. **UI:** add `humanCost(runtime.usage.cost)` to the roster second line (and compact body). Add a cost line under the MINUTES row. Details overlay already has cost.
5. **Export:** append usage (turns/tokens/cost) to participant bullets and the writer bullet, or a "Usage" section.
6. **Refer to oh-my-pi:** use the same display conventions (`humanCost` below $0.01 → 4 decimals, else 2).

## Acceptance criteria

- Scripted notes/report/revision usage (e.g. 15 total tokens / $0.001 each) appears in the writer's row and in the header total.
- Existing aggregate test is updated: the consensus-script test makes 6 model calls, not 4, so totals include writer turns.
- Roster shows a cost for every participant and for the writer; layout still fits the roster width.
- Snapshot → JSON → restore preserves writer usage and the totals.
- Read-only (completed/stopped) sessions show the same numbers.
- Export contains per-agent and writer usage.

## Test plan

- Extend `tests/core/engine.test.ts` "exposes elapsed time and aggregate usage": with two participants + notes + report + two reviews, expect 6 turns and the summed usage; assert a writer-usage getter.
- Add a snapshot round-trip assertion for writer usage.
- Extend `tests/core/export.test.ts` to check cost/tokens lines.
- Render smoke for the roster at the minimum wide width (96) and compact width.

## Dependencies / notes

- No dependency on tool tickets; this is independent and cheap.
- If the tool epic lands, tool-call tokens must be included in the owning turn's usage; keep `#accumulate` as the single accounting point.
- Ticket 16 adds one writer revision call per participant review, including approvals; those extra writer turns must be counted here.
- Ticket 17 (disk artifacts) should not duplicate usage; it is a derived artifact.

## Post-baseline notes (2026-11-30)

- Adding `momUsage` changes `PersistedSessionState`; per the snapshot-schema gate, extend `src/adapters/session-store.ts` sanitize/validation and its tests in the same change. `session-store.ts` is `src/adapters/**`, so the whole edited file must stay at 100.00% lines and functions.
- Land this **before ticket 16**: writer revision/verification calls introduced by 16 must be counted in `momUsage`.
- The UI roster/cost lines follow the UI changed-lines policy (behavior-test coverage for changed logic; whole-file 100% not required).
- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Engine accounts `momUsage` for notes/report/revision writer turns on success only, exposes `totalUsage`, and persists/restores the writer usage in the snapshot; the sanitizer fills a missing `momUsage` with `emptyUsage()` and rejects malformed values.
- The roster, compact roster, and MINUTES view always show tokens and cost for every agent, including zero (`0 tok · —`).
- Export always includes usage, using the same `humanCost` conventions as the UI (`—`, 4dp under $0.01, 2dp otherwise); follow-up `fe48ad9` aligned export formatting with the UI.
- Discussion/setup goldens were updated and a `roster-costs-96` golden added.
- Note: the export payload wiring at `src/ui/discussion/screen.ts:491-517` remains untested non-logic wiring, accepted under the composition-root exemption.

Verification: verifier PASS; `bun test` 212 pass / 0 fail; `bun run typecheck` clean; engine/export/session-store at 100.00% lines and functions; no `any`/new `as` in production changes.
