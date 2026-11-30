# 16 — Writer revises after every review; report versions appear as summary cards

- **Severity:** Medium
- **Priority:** P2
- **Type:** Protocol + UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `ded0f83`, `01a6542`
- **Area:** `src/core/engine.ts`, `src/core/prompts.ts`, `src/core/types.ts`, `src/ui/discussion/screen.ts`
- **Source:** "reporting order should have MoM agent weaving through agent list"
- **Found:** 2026-11-30

## Clarified decisions

User selected:

1. **Protocol:** the Minutes writer gets a revision turn after **every** participant review, including approvals — not only after rejections.
2. **Display:** writer draft/revision appears in the transcript as a **summary card with a pane link**, not the full report text.

Everything below implements those two choices. Defaults chosen for the remaining details are in the failure-semantics and display sections.

## Summary

Today the writer drafts v1, then reviewers run in creation order; the writer revises only when a reviewer rejects, and the draft is invisible in the transcript. The clarified behavior makes the writer an explicit step in the review order:

```text
draft v1
  → Ada review → Minutes revise (v2)
  → Bob review → Minutes revise (v3)
  → … (new pass if approvals were invalidated)
```

To keep consensus meaningful, a revision that **changes the draft** clears all approvals (the draft is different). A revision that returns the draft unchanged preserves approvals, so a pass where every reviewer approves and the writer makes no changes completes normally. The approval-triggered revision prompt must therefore prefer returning the draft verbatim.

## Current behavior (facts)

- `#stepReview` approves and advances immediately; if all participants approved, it calls `#finish()` (`src/core/engine.ts:579-590`).
- A rejection sets `#pendingRevision` with the feedback; `#stepRevision` runs immediately after and clears approvals (`:594-604`, `:611-658`).
- `#stepRevision` increments `#reviewIndex` itself (`:647`); the review step also increments it (`:579`), so the new flow must move advancement into one place.
- The v1 draft produces no transcript message (`#stepReport`, `:515-536`); revisions produce only a one-line notice (`:655-661`).
- The writer is rendered in a separate `MINUTES` roster block, not in the participant order (`src/ui/discussion/screen.ts:456-509`).
- `revisionPrompt` assumes reviewer corrections and says "address the reviewer's feedback" (`src/core/prompts.ts:164-199`); it has no approval/no-op variant.

## New protocol

For each reporting pass:

1. **Draft v1** (first pass only): writer produces the report.
2. For reviewer `i = 0..n-1`:
   1. Reviewer reviews the current draft.
      - Approve: mark `runtime.approved = true`, add to `approved`, push the approval message.
      - Reject: mark not approved, record corrections, push the feedback message.
   2. Set `#pendingRevision = { reviewerId, reviewerName, reviewerIndex: i, feedback, approved }`.
      - Do **not** advance `#reviewIndex` and do **not** finish in this step.
   3. Writer revision turn:
      - If approved: verify-only prompt ("make only strictly necessary corrections; return the draft verbatim if none").
      - If rejected: existing correction prompt.
   4. Compare the revised text to the current report using normalized equality (line-ending normalization + trailing-whitespace trim):
      - **Changed:** `report = text`, `reportVersion++`, push `reportHistory` with `after`, clear all approvals, emit `report`/`approvals`, push a transcript summary card.
      - **Unchanged:** do not bump the version, do not clear approvals, push a dim "no changes" summary card.
   5. Advance `#reviewIndex = i + 1`.
   6. If unchanged and `approved.size === participants.length`, finish immediately (all approved the same draft; the post-approval writer step confirmed no change).
   7. If `#reviewIndex >= participants.length`, run `#stepNewPass` (pass++, pass-cap check, reset review index).
3. Pass cap unchanged: if revisions keep changing the draft, approvals never accumulate and the existing cap finalizes the latest draft with a warning. This is the documented escape hatch.

### Order and cursor notes

- Advance `#reviewIndex` only in `#stepRevision`, after the writer step. `#stepReview` must no longer increment it or call `#finish()`.
- Review failure is the exception: it keeps today's behavior (advance the cursor, no writer step, count toward the three-consecutive-failure stop).
- Set `#pendingRevision` **before** emitting the review message/approvals, so the save-triggered snapshot contains it. Otherwise a crash between the review save and the pending write resumes at the next reviewer and silently skips the writer step.
- `#pendingRevision` is persisted (`snapshot()` / constructor restore). Extend it with `reviewerIndex` and `approved` (optional for backward compatibility; default `approved: false`, `reviewerIndex: current reviewIndex`).
- `#stepNewPass` behavior is unchanged, except that a completed full pass now includes `n` revision steps.

## Failure semantics (design defaults)

- **Revision after approval fails** (transport error, empty output): non-fatal. Emit a warning notice, treat as unchanged, keep the approval, and advance. If all approvals are present, finish. An approval needs no correction, so failing to verify should not stop a fully approved session.
- **Revision after rejection fails:** keep current behavior — stop the session with a visible error (the feedback cannot be incorporated).
- **Writer returns empty text:** the runner already treats empty as error; apply the branch above based on the triggering review.
- **Rejected review + writer returns unchanged draft:** keep the rejection (participant not approved), advance, and let the next reviewer/pass proceed. Do not clear earlier approvals when the draft did not change.

## Display: summary cards

Add a transcript message for every draft/revision turn:

- Role `mom`, kind `report` for v1 and `revision` for post-review revisions (existing kinds/labels).
- Content is a short deterministic summary, not the report:
  - changed: `Draft v2 after Ada — +12/−3 lines.`
  - unchanged: `Reviewed after Ada's approval — no changes.`
  - v1: `Draft v1 ready — N lines.`
- The `ctrl+r` / `ctrl+t` hint is rendered by the UI for `mom` report/revision messages, not stored in `content`. `content` is included in later prompts via `renderTranscript`, so keep it free of key hints and panel chrome.
- Use simple line-diff stats against the previous text. Do not call another model to summarize.
- Full versions remain in `engine.report`/`reportHistory` and render in the report pane/agent log (`momLogLines` already lists every version).
- Roster/flow: render the writer as an active sequence step during reporting (and for notes). At minimum, show the reporting order (`Minutes → Ada → Minutes → Bob → …`) and highlight the current actor; keep the existing `MINUTES` block for notes/report access.
- Export: the transcript section includes the summary cards; the final full report stays at the end as today. Agent log contains the history.
- If an approval-triggered revision changes the draft, emit a notice: `Writer changed the draft after an approval; approvals reset.` This makes the reset visible.

## Cost

Each review now has a paired writer call: up to `n` extra writer turns per pass compared to an all-approval pass today. These calls must be included in writer usage (ticket 14) and are visible in the header/roster cost. The verify-only prompt should keep approval-triggered revisions cheap.

## Acceptance criteria

- Reviewer approves, writer returns the same text → approval preserved, next reviewer runs, no version bump.
- After the last reviewer approves and the writer makes no change → session completes; `reportVersion` remains that draft's version.
- Reviewer rejects, writer changes text → version bumps, all approvals clear, next reviewer sees the new version.
- Reviewer approves, writer changes text → version bumps, approvals clear, notice emitted, next reviewer runs; no early completion.
- Review failure behavior is unchanged (advance, three consecutive failures stop).
- Approval-triggered revision failure is non-fatal; rejection-triggered revision failure stops the session.
- Pass cap still finalizes with the existing warning.
- Snapshot captured between review and revision restores and runs the revision on resume exactly once; no duplicate messages or versions.
- Transcript shows one summary card per draft/revision, with version/author/change stats and the pane hint; full text is not inlined.
- `bun test && bun run typecheck`.

## Test plan

Update `tests/core/engine.test.ts`:

1. **Happy path (rewritten):** participants approve; each writer verification returns the same report text. Request kinds: `discussion, discussion, notes, report, review, revision, review, revision`; phase `completed`; `reportVersion === 1`; both approved.
2. **Rejection interleave:** Ada rejects → writer returns v2 → approvals clear → Bob reviews v2 → writer returns v2 → Bob approves → new pass → Ada reviews v2 → writer no-op → Ada approves → writer no-op → completed. Assert versions `[1,2]`, review order, and no duplicate version on no-ops.
3. **Approval then change:** Ada approves, writer changes to v2 → approvals clear, notice emitted, Bob reviews v2; assert no finish despite Ada's approval.
4. **Deferred finish:** both approve, last writer step no-op → completion happens after the writer step, not in `#stepReview`.
5. **Failure branches:** approval-triggered writer error keeps approvals and completes (when all approved); rejection-triggered writer error stops.
6. **Resume mid-revision:** snapshot with `pendingRevision` (approved true) → resume runs one revision, unchanged → completes; no duplicated review.
7. **Pass cap:** writer always changes → pass cap finalizes the latest draft with the warning.
8. **Prompt tests** (`tests/core/prompts.test.ts`): approval revision prompt demands verbatim/no-change behavior and does not read as correction feedback; feedback revision prompt still includes the corrections.
9. **Snapshot round-trip** for the extended `pendingRevision` fields.

## Dependencies / notes

- Ticket 02 for cursor/message save ordering; ticket 03 for approval parsing; ticket 14 for writer usage; ticket 17 for report artifacts (no-op revisions produce no new version file); ticket 19 for consistent inline block conventions.
- The pass cap is no longer an exceptional path: with always-revise, it is the expected terminator when the writer keeps changing the draft. Consider surfacing "consensus not reached; finalized at cap" more prominently in the UI/report.
- Do not clear approvals on cosmetic/no-op revisions; that is what makes completion reachable without lowering the approval bar.

## Post-baseline notes (2026-11-30)

- Tickets `02`, `03`, and `15` are now resolved; rebase this work on the ordered round-snapshot emit, anchored protocol parsing, and early-quorum exit. Keep ticket 01's stale-approval semantics: an approval produced before a steer must not count.
- The extended `pendingRevision` fields (`reviewerIndex`, `approved`) must be added to `PersistedSessionState` and to the strict `session-store` sanitizer/tests in the same change (snapshot-schema gate).
- Transcript summary cards are UI changed-lines work (behavior-test coverage for changed logic; whole-file 100% not required).
- Coordinate writer-call accounting with ticket 14, and no-op artifact behavior with ticket 17 (a no-op revision creates no version artifact).
- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- The writer revises after every review; approvals use a verify-only prompt. A normalized no-op preserves approvals and creates no new version, while a changed draft bumps the version, clears approvals, and emits a notice.
- Finish is deferred into the revision step (not performed inside `#stepReview`). An approval-triggered writer failure is non-fatal and surfaces a dim failure card; a rejection-triggered writer failure is fatal.
- `pendingRevision` is extended with `approved` and `reviewerIndex`; the sanitizer supplies defaults for legacy snapshots and rejects malformed values.
- Summary cards cover v1/changed/no-op/failed verification, with a hint pointing to the report pane; the reporting order line works at wide and compact widths, and the full report stays in the panes/log.
- Tests and goldens added; engine/prompts/types/session-store/export at 100.00% lines and functions.
- Accepted limitations: the crash window (extra pass with no duplicate version/report) and ANSI styling are not asserted.

Verification: verifier PASS; `bun test` 230 pass / 0 fail; `bun run typecheck` clean; no `any`/new `as` in production changes.
