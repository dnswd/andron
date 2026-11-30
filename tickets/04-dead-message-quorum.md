# 04 — `TranscriptMessage.quorum` is never set; its UI branches are dead

- **Severity:** Low
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `bad362f`
- **Area:** `src/core/engine.ts`, `src/core/types.ts`, discussion UI
- **Found:** 2026-11-30
- **Evidence:** code inspection (`grep "quorum:" src/core/engine.ts`)

## Summary

`TranscriptMessage` carries an optional `quorum?: boolean` field (`src/core/types.ts:112`), and `#pushMessage` accepts a `quorum` input (`src/core/engine.ts:319`). No call site passes it — discussion and review messages are pushed with content/thinking only. The UI renders per-message quorum badges from this field:

- transcript header (`src/ui/discussion/screen.ts:608`);
- agent log (`src/ui/discussion/agent-log.ts:24`).

Both branches can never render. Quorum is available on `runtime.quorum` and is rendered in the roster, so the per-message badge silently never appears.

## Expected

Either the per-message badge works (a discussion message shows the vote it carried), or the field and all branches are removed so the type and UI reflect reality.

## Actual

- `runtime.quorum` is set from `parseQuorum` in `#stepAgent` (`src/core/engine.ts:430-436`).
- `#pushMessage` for that turn is called without `quorum` (`src/core/engine.ts:455-462`).
- Review approval messages also lack `quorum` (they use runtime `approved`).
- Export does not serialize `message.quorum` either (`src/core/export.ts`).

No test asserts the field is present on messages.

## Root cause

The field was added to the persisted schema and UI, but the engine only writes quorum to `ParticipantRuntime`. The two representations were never joined.

## Proposed fix

Preferred: set it at commit time, since the value is already parsed:

```ts
this.#pushMessage({
    role: "agent",
    authorId: participant.id,
    authorName: participant.name,
    kind: "discussion",
    content: text,
    thinking: outcome.thinking || undefined,
    quorum: parsed.vote ?? undefined,   // parsed is in scope
});
```

Then the transcript/agent-log badges show `· Q` / `· no Q` as designed, and the field survives JSON snapshots.

Alternative: delete `quorum` from `TranscriptMessage`, from `#pushMessage`'s input, and remove the badge branches in `screen.ts` and `agent-log.ts`. This is the smaller surface if the transcript badge is not wanted.

Do not keep the field half-wired.

## Acceptance criteria

Chosen option is applied consistently:

- **Wire it:** every discussion message carrying a parsed vote has `quorum` set to that boolean; a test asserts message.quorum matches the parsed vote; transcript and agent log render the badge; snapshots round-trip the field.
- **Delete it:** `TranscriptMessage` has no `quorum`; no UI reads it; tests/typecheck pass.

## Test plan

Wire-it test in `tests/core/engine.test.ts`: scripted `TRUE`/`FALSE` replies, assert `engine.messages.filter(m => m.kind === "discussion").map(m => m.quorum)` equals `[true, false]` and survives a snapshot JSON round-trip.

Delete-it verification: `rg "message\.quorum|quorum\?:" src` returns nothing.

## Notes

`ParticipantRuntime.quorum` remains the source of truth for the roster and for consensus; this ticket is only about the per-message copy.

## Post-baseline notes (2026-11-30)

- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Applied the wire-it option: discussion messages now carry the `quorum` parsed from their turn, activating the previously dead UI branches.
- Engine tests assert the per-message value; fixture goldens cover the badge rendering.
- Accepted low items: a steered/stale discussion reply still carries its parsed per-message vote while runtime quorum resets (display-only); no engine-to-screen test asserts the badge from an engine-populated message (fixture goldens cover rendering).

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
