# 06 — Session `sanitize` is shallow; a valid-JSON damaged snapshot crashes opening

- **Severity:** Low
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `bf7b213`, `ed28313`
- **Area:** `src/adapters/session-store.ts`, `DiscussionEngine` restore path
- **Found:** 2026-11-30
- **Evidence:** code inspection; existing corruption test covers only unparseable JSON

## Summary

`session-store.sanitize` validates only `version`, `phase`, `config` (+ `participants`), `messages`, and `startedAt`, then spreads the raw object as `PersistedSessionState` (`src/adapters/session-store.ts:27-39`). The engine constructor trusts the rest: `state.runtime[participant.id]`, iterating `state.approved`, spreading `state.notesHistory`/`reportHistory`, and reading `config.settings.*`. A file that is valid JSON but missing or mistyping those fields either throws during `App.#openSession` or silently misbehaves.

The test suite's "survives corrupt files" case only writes `"{not json"` (`tests/adapters/stores.test.ts:71-90`), so this path is unverified.

## Expected

`list()` ignores corrupt snapshots, or normalizes them into a complete state before the engine sees them. Opening any listed session must not throw from the engine constructor. "Ignore corrupt snapshots" should mean structurally corrupt too, not only unparseable.

## Actual

Failure modes when a listed snapshot is missing fields:

| Missing/invalid field | Failure |
| --- | --- |
| `runtime` | `state.runtime[participant.id]` throws `TypeError: Cannot read properties of undefined` (`engine.ts:142`). |
| `approved` | `for (const id of state.approved)` throws (not iterable). |
| `notesHistory` / `reportHistory` | Spread throws (not iterable). |
| `messages` elements malformed | UI/`#nextMessageId` reduce may throw or produce NaN. |
| `config.settings` | Engine reads `maxRounds`/`maxReportPasses`/`maxOutputTokens`; missing values silently disable caps or make `Math.max(undefined, 8192)` → `NaN` for report tokens. |
| `savedAt` non-number | `list()` sort comparator yields `NaN`; ordering undefined. |
| `runtime` missing an entry | Engine tolerates it (runtime has no participant), but roster/export lose usage. |

The engine constructor call inside `App.#openSession` is synchronous from a key handler (`SessionsScreen` callback → `onOpen`), so the throw is not caught by the `run().catch` in `#attach` (that wraps the async run only). It escapes into the TUI input loop.

## Root cause

`sanitize` is a minimal gate, not a normalizer; the comment "ignore corrupt snapshots" in `list` refers only to the `try/catch` around `JSON.parse` and `sanitize`. The persisted schema is trusted after five checks.

## Proposed fix

Choose one policy:

1. **Reject:** validate the full shape in `sanitize` (arrays are arrays, `runtime` is an object keyed by config participant ids with quorum/approved/usage, `settings` numbers, etc.). Return `null` on any violation; `list()` already skips null. Result: a damaged session disappears from the browser instead of crashing.
2. **Normalize:** fill defaults (`approved: []`, empty histories, `runtime` per participant with `emptyUsage()`, `settings: DEFAULT_SETTINGS` per field, `savedAt: 0`). Result: the session opens with partial data.

Prefer (1) plus a user-visible "N corrupt session files skipped" notice (optional). Do not let the engine remain the validator.

Also tighten `config.settings` validation by reusing the same rules as `config-store.sanitize` (bounds: rounds 1–50, passes 1–20, tokens 256–64000, steer enum).

## Acceptance criteria

- Writing valid JSON snapshots that omit `runtime`, `approved`, `notesHistory`, `reportHistory`, or `settings` causes `list()` to exclude them (or return a fully normalized state that the engine can open).
- No input accepted by `list()` can throw from `new DiscussionEngine(...)` restore.
- `App.#openSession` has no uncaught throw path for a listed session.
- Existing migration/id tests still pass.

## Test plan

Extend `tests/adapters/stores.test.ts:91-112`:

- for each missing field above, write a valid-JSON file and assert `list()` excludes it (reject policy);
- one test that takes a listed/normalized state and constructs/restores an engine without throwing;
- keep the existing broken-JSON test.

## Notes

- Atomic rename prevents torn files from the app itself, so this is about hand-edited, copied, or future-schema files. The fix is cheap and protects the TUI from a hard crash.

## Resolution (2026-11-30)

- Adopted the reject policy: `sanitize` now validates the full persisted schema — config (participants, mom, settings with the config-store bounds, attachments), messages, notes/report histories, runtime entries and usage, `approved`, revisions/feedback, counters, flags, and timestamps — and returns `null` on any violation, which `list()` already skips.
- Validated data is rebuilt into a complete `PersistedSessionState` rather than spreading the raw object, so nothing returned from `list()` can throw in the engine restore path.
- Added the canonical `isRecord` guard in `src/core/guards.ts`, reused by the session store; settings validation mirrors `config-store` bounds.
- The follow-up commit `ed28313` adds tests for omitted `runtime`, `approved`, `notesHistory`, and `reportHistory` fields alongside the damaged-field cases from `bf7b213`.

Verification: verifier PASS; `bun test` 161 pass / 0 fail; `bun run typecheck` clean; `src/adapters/session-store.ts` and `src/core/guards.ts` at 100.00% lines and functions; no `any`/new `as` in production changes. Resolved by `bf7b213` plus follow-up tests in `ed28313`.

