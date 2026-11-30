# 02 — Round snapshot is saved before the last speaker's message commits

- **Severity:** Low–Medium
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `e875ff3`
- **Area:** `src/core/engine.ts`, crash-safe cursors
- **Found:** 2026-11-30
- **Evidence:** reproduced by capturing `engine.snapshot()` on the `round` event

## Summary

`#stepAgent` increments the participant cursor, increments the round, and emits `round` **before** pushing the message that the turn produced. Every non-delta event triggers `onStateChange`, which `App` wires to `sessions.save(engine.snapshot())`. A crash in that window persists a snapshot where the pass cursor is past the last speaker and the runtime remembers their vote, but the transcript lacks their reply.

The session then resumes at `notes`, silently losing that turn's content — including for the notes and report prompts — while still counting the vote.

## Expected

A save-triggering event reflects a committed step. Either the cursor and the message are saved atomically, or the cursor is not advanced in a persisted snapshot until the message is present. The documented invariants are "committed messages are kept, no committed message is duplicated" and "a crash leaves a consistent previous or new snapshot" (`README.md`, `docs/ARCHITECTURE.md`).

## Actual

Probe: two participants, both reply `TRUE`. Capture the snapshot synchronously on `round`:

```text
round: 1 currentIndex: 2
bob quorum in snapshot: true
bob message present in snapshot: false
```

Restoring that snapshot and resuming:

```text
resumed first request kind: notes
resumed notes prompt includes BOB_ANSWER: false
resumed final phase: completed
```

So the final report is produced from a transcript missing Bob's completed response, while Bob's quorum vote counts. The window is one `#emit` → `#pushMessage` gap (synchronous JS, but a process kill/power loss can land there), and a real writer existed: `onStateChange` enqueues `JSON.stringify` immediately.

## Root cause

`src/core/engine.ts:439-442`:

```ts
this.#currentIndex++;
if (this.#currentIndex >= this.config.participants.length) {
    this.round++;
    this.#emit({ type: "round", round: this.round });   // persists cursor/round/vote
}
// ... failure handling ...
this.#pushMessage({ ... });                              // persists the message
```

`#emit` calls `onStateChange` for all non-delta events (`src/core/engine.ts:297-299`), and `App.#attach` saves a snapshot on each call (`src/ui/app.ts:196`).

## Proposed fix

Emit `round` **after** `#pushMessage`, so the only save that can precede the message is the previous step's final save. The `round` event is consumed by the UI only for notification; no ordering dependency requires it before the message.

If the round event must precede the message for UI reasons, make the snapshot for `round` carry the pending message first (e.g. push the message with `emit: false`, then emit both), but the simple reorder is preferred.

Also audit the other early emits: `#stepNotes` emits `notes` before the phase transition (re-running notes on crash is wasteful but not lossy); report/revision/approval paths save after their message/state pair.

## Acceptance criteria

- A snapshot captured on the `round` event contains the just-finished speaker's message.
- Kill/resume immediately after a `round` save either re-runs the turn (no loss) or keeps it; it never skips the turn while counting its vote.
- No duplicate message is produced on resume.
- Existing resume tests still pass.

## Test plan

Add to `tests/core/engine.test.ts`:

1. Subscribe, capture `engine.snapshot()` on the first `round` event, assert the last participant's message is in `snapshot.messages` and `runtime` matches.
2. Resume from that snapshot with a scripted runner; assert the first request is not `notes` for a transcript missing the reply (i.e. the turn is not skipped). With the fix, the snapshot already has the message, so the first request is `notes` and the notes prompt contains the reply.

## Notes

- This ticket is about **loss**, not duplication. Duplication is already prevented by advancing the cursor before the message save. Reordering preserves that guarantee while removing the loss window.

## Resolution (2026-11-30)

- `#stepAgent` now computes the round-complete flag, emits `round` only after the speaker's message (or failure system message) has been pushed, restoring the "snapshot reflects a committed step" invariant.
- The three-consecutive-failure throw was moved after the message emit so a failed turn's system message is also persisted before the run stops.
- The `warning` notice for a failed participant was moved into the failure branch alongside its message.
- Cursor advancement still happens before the message save, so resume cannot duplicate a message.

Verification: verifier PASS; `bun test` 161 pass / 0 fail; `bun run typecheck` clean; `src/core/engine.ts` at 100.00% lines and functions; no `any`/new `as` in production changes.

