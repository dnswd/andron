# 07 — Transport retry duplicates live partial text

- **Severity:** Low
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `204e409`
- **Area:** `src/adapters/pi-turn-runner.ts`, live partial state in the engine
- **Found:** 2026-11-30
- **Evidence:** code inspection (not yet reproduced with a probe)

## Summary

`PiTurnRunner` retries a transport failure once. Each attempt resets its local `text`/`thinking` buffers but reuses the same `TurnRequest.onDelta` / `onThinking` callbacks (`src/adapters/pi-turn-runner.ts:98-110`). `DiscussionEngine.#attempt` appends every delta to `partial` / `partialThinking` (`src/core/engine.ts:718-740`). Deltas streamed by the failed attempt therefore remain in the live UI, and the successful attempt appends to them.

The committed message uses only the successful attempt's text (`result.text`), so persisted state is correct; the artifact is transient and display-only.

## Expected

The live partial reflects only the current (successful) attempt. On retry, previously streamed text is cleared, or the adapter buffers per attempt and emits only the successful attempt's deltas.

## Actual (inference from code)

- Attempt 1 streams `ABC`, then fails; `engine.partial === "ABC"`.
- Retry attempt 2 streams `ABC` again; `engine.partial === "ABCABC"`.
- UI (`#composeTranscript` → `partial`) and the agent log live tail show duplicated text until the turn ends; the final message is `ABC`.

`partialThinking` has the same issue.

No test covers a transport error after non-empty deltas; `tests/adapters/pi-turn-runner.test.ts:149-173` retries before any text is observed.

## Root cause

The retry loop hides attempt boundaries from `TurnRequest`. The engine has no signal to reset its accumulators, and the adapter assumes delta consumers are stateless.

## Proposed fix

Pick one, in order of preference:

1. **Attempt-start callback:** add `onAttempt?(attempt: number)` (or `onReset()`) to `TurnRequest`; `PiTurnRunner.run` invokes it before each `#attempt`; the engine clears `partial`/`partialThinking` and re-emits a turn-start/delta-reset event. Keeps live streaming on the first attempt.
2. **Buffer per attempt:** the adapter accumulates deltas locally and only forwards them (or the final text) for the successful attempt. Loses live output on the first attempt; simplest correctness fix.
3. **Engine-side:** on `status === "error"` the engine clears partial before the retry — but the engine cannot see retries; `run()` returns only once. Not viable without a seam.

Option 1 is the clean seam change; keep it optional so scripted test runners are unaffected.

## Acceptance criteria

- A retry after partial output leaves `engine.partial` containing only the successful attempt's text.
- Live UI shows the retry reset (no `ABCABC`).
- Committed message text is unchanged (last successful attempt).
- Abort during retry still returns `aborted` and clears partial as today.
- No behavior change for the no-retry path.

## Test plan

- `tests/adapters/pi-turn-runner.test.ts`: fake stream 1 emits `text_delta "ABC"` then `error`; fake stream 2 emits `text_delta "ABC"` then `done`; assert deltas received by the request total `"ABC"` (option 2) or that `onAttempt` fired twice and a reset callback fired between (option 1).
- Engine-level test: fake runner invokes `onDelta("ABC")`, then `onAttempt`, then `onDelta("ABC")`; assert `engine.partial === "ABC"` at completion and the message text is `"ABC"`.

## Notes

Impact is limited to the live transcript/agent-log while the turn runs. If option 2 is chosen, the spinner shows less text on retries but the code is smaller. Either way, document the retry behavior in `pi-turn-runner.ts`.

## Resolution (2026-11-30)

- Added an optional `onAttemptStart(attempt)` seam to the turn-runner contract; the pi adapter signals every retry attempt before it streams.
- The engine clears `partial` and `partialThinking` at each attempt boundary, so deltas from a failed attempt cannot survive into the retry.
- Final text/thinking are taken only from the successful attempt; no-retry and abort semantics are unchanged.
- Adapter and engine tests cover a failed-then-retried stream and assert the live partial contains exactly one copy of the text.

Verification: verifier PASS; `bun test` 179 pass / 0 fail; `bun run typecheck` clean; `src/adapters/pi-turn-runner.ts` and `src/core/engine.ts` at 100.00% lines and functions; no `any`/new `as` in production changes.
