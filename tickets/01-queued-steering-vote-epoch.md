# 01 — Queued steering lets the pre-steer turn vote/approve after the reset

- **Severity:** Medium
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `225bb65`
- **Area:** `src/core/engine.ts`, steering + consensus
- **Found:** 2026-11-30
- **Evidence:** reproduced with a scripted `TurnRunner` probe

## Summary

With `steerBehavior: "queue"`, `steer()` resets every participant's quorum vote and clears report approvals. The in-flight turn is then allowed to finish and writes `runtime.quorum` (discussion) or `approved` (review) from a prompt that was built **before** the steer existed. The documented invariant — "Either way, quorum votes and report approvals reset, because every participant must re-evaluate the new direction" (`README.md:106`) — is false for whichever turn was in flight.

With `steerBehavior: "interrupt"` (default) this is masked: the turn is aborted and re-run with the steer visible.

## Expected

A steer invalidates all consensus state, including outcomes produced by the in-flight turn. A participant whose reply was generated without the steer must not count toward quorum, and a reviewer must not approve a draft they reviewed before the steer.

## Actual

Probe: two participants, `steerBehavior: "queue"`, gate Ada's first discussion turn; call `engine.steer("NEW_DIRECTION")` while Ada's request is pending; release the gate; Ada replies `<QUORUM>TRUE</QUORUM>`.

```text
ada request saw steer (prompt): false
ada quorum recorded with the pre-steer reply: true
transcript order: You:discussion | You:steer | Ada:discussion
```

Because the reset happens first and the vote lands after it, the vote survives. If every other participant votes `TRUE` after seeing the steer, quorum is reached while one participant never re-evaluated the new direction.

The same applies during `reporting`: an in-flight review can register an approval for a draft it evaluated before the steer, and the report is not re-drafted, so steering has no effect on report content.

## Root cause

- `steer()` clears state and emits `approvals: []` (`src/core/engine.ts:235-249`).
- In queue mode it does not abort; no epoch/generation marker is recorded.
- The in-flight `#stepAgent` later assigns `runtime.quorum = parsed.vote` (`src/core/engine.ts:427-436`).
- The in-flight `#stepReview` later assigns `runtime.approved = true` and `approved.add(...)` (`src/core/engine.ts:570-580`).
- Nothing checks whether a steer happened since the turn started.

## Proposed fix

Introduce a steering epoch:

1. Add `#steerEpoch = 0`, incremented in `steer()`.
2. Capture the epoch when a turn starts (in `TurnSpec` or `#attempt`) and carry it to the outcome application.
3. When applying a discussion vote or review approval, if the captured epoch is stale:
   - do **not** set `runtime.quorum` / `approved`;
   - keep the text message (it is still part of the transcript) but mark the vote as null (`—`), or omit it from consensus;
   - advance as today (the participant gets another turn next round/pass and will see the steer).
4. Do not re-run queued turns by default; re-running makes `queue` behave like `interrupt` and costs tokens. If product wants re-run, do it explicitly and document the cost.

Alternative (simpler but coarser): snapshot `messages.length`/steer count at turn start and discard consensus writes when it changed.

## Acceptance criteria

- A queued steer during an in-flight discussion turn leaves that speaker's `runtime.quorum` `null` when the turn commits.
- No quorum can be declared unless every participant spoke after the latest steer.
- A queued steer during a review never adds an approval for the pre-steer prompt.
- Transcript content from the in-flight turn is still visible (not silently dropped).
- Existing interrupt-steering behavior is unchanged.

## Test plan

Add to `tests/core/engine.test.ts`:

1. Extend the queue-mode steering test: gate the first discussion turn, steer, release, assert `engine.runtime.get("ada")?.quorum === null` at commit and that the transcript contains the steer before the reply.
2. Reporting-phase variant: gate a review, steer, release with `<APPROVED>`, assert `engine.approved` does not contain the reviewer and the session does not complete on that approval alone.
3. Keep the interrupt test as-is.

## Notes

- The transcript ordering already places the steer before the in-flight reply (`You:discussion | You:steer | Ada:discussion`), so the UI suggests a re-evaluation that the prompt never performed.
- This is a protocol-semantics issue, not a rendering issue.

## Resolution (2026-11-30)

- Added a `#steerEpoch` counter in `DiscussionEngine`, incremented by every accepted `steer()`; `#stepAgent` and `#stepReview` capture the epoch before running their turn.
- Discussion turns whose epoch is stale keep their transcript text but commit `runtime.quorum = null` (including the error path), so no pre-steer vote can reach consensus.
- Review turns whose epoch is stale discard an `approved` verdict: the approval is not recorded and the reviewer is asked again on the next pass.
- Queued turns are not re-run, so `queue` keeps its token-saving semantics.

Verification: verifier PASS; `bun test` 161 pass / 0 fail; `bun run typecheck` clean; `src/core/engine.ts` at 100.00% lines and functions; no `any`/new `as` in production changes. Shared commit `225bb65` also resolves ticket 03.

