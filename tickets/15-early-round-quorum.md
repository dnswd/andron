# 15 — End the discussion round as soon as every participant is at quorum

- **Severity:** Medium
- **Priority:** P2
- **Type:** Protocol enhancement
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `f381a20`
- **Area:** `src/core/engine.ts`, `README.md` protocol section
- **Source:** "end round early when all agent reached quorum"
- **Found:** 2026-11-30

## Summary

The engine always runs a full speaking pass before checking quorum. Quorum is only evaluated in `#stepNotes` after every participant has spoken and the Minutes writer has updated notes. If all participants' latest votes become `TRUE` partway through a round, the remaining speakers still run, wasting turns and delaying the report.

## Current behavior

- `#nextStep` returns `{ type: "agent", index }` until `#currentIndex === participants.length` (`src/core/engine.ts:373-379`).
- `#stepAgent` increments the cursor and only increments `round` when the pass completes (`:439-442`).
- `#stepNotes` performs `participants.every(p => runtime.get(p.id)?.quorum === true)` after notes and transitions to `reporting` (`:493-509`).
- There is no per-speaker quorum check.

## Expected

When the latest vote of every participant is `TRUE`, stop the round immediately, skip any remaining speakers, update notes for the completed portion, and enter reporting.

## Semantics decision (must be documented)

Votes persist across rounds. A round only starts when not all votes are `TRUE` (otherwise the previous notes step would have entered reporting). Therefore, early exit can only trigger after a speaker flips the last `FALSE` to `TRUE`, and it necessarily counts votes from the previous round for participants who have not spoken yet. Those participants have not seen the newest messages.

Options:

1. **Accept stale votes (requested behavior).** Cheapest, saves turns. Document that quorum means "every participant's latest declared view is positive", not "every participant has seen the latest turn".
2. **Require current-round votes for everyone.** Then early exit is impossible before the last speaker; the feature is a no-op.
3. **Rewind the skipped speakers.** After the early exit, re-run only the skipped participants with the new context before notes. This captures the benefit only when they would also vote `TRUE`; costs the turns anyway.

Recommendation: implement option 1, with a visible notice such as `Quorum reached after 2/3 speakers; remaining votes from the previous round.` and a README protocol note. Do not add a setting initially; if users dislike stale votes, add `endRoundOnQuorum: boolean` later.

## Proposed approach

After a successful `#stepAgent` has set `runtime.quorum` and committed its message (respect ticket 02's ordering), evaluate:

```ts
if (this.config.participants.every(p => this.runtime.get(p.id)?.quorum === true)) {
    this.#currentIndex = this.config.participants.length;
    this.round++;
    this.#emit({ type: "round", round: this.round });
    // loop continues to #stepNotes
}
```

Keep the existing round cap check in `#stepNotes` (`round >= maxRounds`) working; the partial round counts as a round. Make sure the cursor/message save is atomic (see ticket 02) so a crash cannot duplicate or lose the triggering message.

Edge cases:

- A failed turn sets `quorum = false`; no early exit.
- A steer resets all votes to `null`; no early exit until every participant votes again (under interrupt, the in-flight turn re-runs; under queue, ticket 01 applies).
- The last speaker is skipped only if their prior vote is `TRUE`.
- Notes still run, because the report draft needs them.

## Acceptance criteria

- Three participants, votes after round 1 = `[true, false, true]`. Round 2: participant 1 votes `TRUE`, participant 2 votes `TRUE` → participant 3 is skipped, notes run, phase becomes `reporting`, round increments by exactly one.
- If participant 2 votes `FALSE`, participant 3 still speaks.
- The transcript contains the triggering message and no reply from skipped speakers.
- No duplicate message after a simulated crash at the round save.
- A notice explains that remaining votes are inherited.
- Round-cap behavior is unchanged when quorum is not reached.

## Test plan

Add to `tests/core/engine.test.ts`:

- Script a 3-participant runner with votes `[true,false,true]` in round 1; in round 2 supply `[true,true]`; assert no third request, `phase === "reporting"`, and `round === 2`.
- Negative case: second round `[true,false]` → third speaker is requested.
- Resume snapshot captured at the early-exit round event contains the triggering message (after ticket 02).
- Steer-then-early-exit case: steer resets votes, so the round completes normally.

## Dependencies / notes

- Ticket 02 (snapshot ordering) for the early-exit save.
- Ticket 01 (queued steer epoch) for correct vote invalidation.
- README protocol section and the steering section must describe the stale-vote semantics.

## Resolution (2026-11-30)

- Implemented option 1: after each successful speaker commits, `#stepAgent` checks whether every participant's latest vote is `TRUE`; if so it skips the remaining speakers, advances the round exactly once, and proceeds to notes/reporting.
- Emits an info notice (`Quorum reached after N/M speakers; remaining votes from the previous round.`) and emits `round` after the triggering message, preserving ticket 02's ordering for crash-safe resume.
- Failed turns (`quorum = false`) and steered/reset votes (`null`) never trigger early exit, so quorum still requires every participant to re-vote after a steer.
- README protocol and steering sections document that quorum means every participant's latest declared view is positive, with skipped speakers' votes inherited from the previous round.

Verification: verifier PASS; `bun test` 161 pass / 0 fail; `bun run typecheck` clean; `src/core/engine.ts` at 100.00% lines and functions; no `any`/new `as` in production changes.

