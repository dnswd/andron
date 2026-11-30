# 09 — Maintenance nits: dead wrapper, unknown-effort clamp, consecutive-error reset

- **Severity:** Info / Low
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `9d81b39`, `0c2ce2e`
- **Area:** `src/core/engine.ts`, `src/adapters/catalog.ts`, `src/adapters/pi-turn-runner.ts`
- **Found:** 2026-11-30
- **Evidence:** code inspection

Three independent, small cleanups. Split into separate changes if preferred.

## Item 1 — `#runTurn` is a dead one-line wrapper

`src/core/engine.ts:698`:

```ts
async #runTurn(spec: TurnSpec): Promise<TurnOutcome> {
    return this.#attempt(spec);
}
```

All call sites go through `#runTurn`; `#attempt` is the real implementation. Inline it: rename `#attempt` to `#runTurn` (or call `#attempt` directly) and delete one of the two. No behavioral change.

**Acceptance:** one method remains; no diff in behavior; tests pass.

## Item 2 — `clampThinkingLevel` can return an unknown effort

`src/adapters/catalog.ts:52-79`:

- `supportedThinkingLevels` casts `model.thinking?.efforts` to `ThinkingLevel[]` without filtering.
- `clampThinkingLevel` initializes `best = levels[1]` and compares `THINKING_LEVELS.indexOf(level) <= requestedIndex`.
- An effort string outside `THINKING_LEVELS` (future provider value, typo in registry data) has index `-1`, so `-1 <= requestedIndex` is true and `best` can become that unknown string.
- `REASONING_EFFORT` is indexed by clamped level (`src/adapters/pi-turn-runner.ts:134`); an unknown key yields `undefined`, so `{ reasoning: undefined }` is sent — likely silently disables reasoning instead of failing fast.

Also note the lookup mismatch: `findModel` falls back to matching by `id` across providers (`src/adapters/catalog.ts:40-42`), while `supportedThinkingLevels` uses `registry.find(provider, id)` only, returning `["off"]` on a mismatch. A resolvable model can therefore be silently clamped to `off`.

**Proposed fix:**

1. Filter efforts: `efforts.filter((e): e is Exclude<ThinkingLevel,"off"> => THINKING_LEVELS.includes(e) && e !== "off")`; build the ladder from the canonical `THINKING_LEVELS` order.
2. Reuse the same model lookup as `findModel` in `supportedThinkingLevels` (or centralize both).
3. In `PiTurnRunner`, if `REASONING_EFFORT[clamped]` is undefined for a non-`off` level, return a clear error or fall back to `medium`; do not pass `undefined` silently.

**Acceptance:**

- Ladder containing `"turbo"` never yields `"turbo"` from `clampThinkingLevel`.
- A provider/id mismatch that `findModel` resolves also resolves its ladder.
- Add catalog tests for unknown efforts and the id-only fallback.
- No change for valid ladders.

## Item 3 — `#consecutiveErrors` is not reset by a successful notes turn

`src/core/engine.ts`:

- incremented on discussion failure (`:429`) and review failure (`:559`);
- reset only on successful discussion (`:436`) and review (`:572`);
- notes success (`:473-491`), report, and revision do not reset it.

So: two discussion failures, a successful notes call, then one review failure → count reaches 3 and the session stops with "Three consecutive model failures", even though the successful notes call broke the streak. Notes failures do not increment either, so "consecutive" means "consecutive agent/review failures", not "consecutive model failures".

**Proposed fix:** reset `#consecutiveErrors = 0` on any successful model turn, including notes (in the success branch). Report/revision failures throw immediately, so only notes matters. If the intended semantic is "consecutive participant failures", rename the counter/message and document it; either way, make the behavior explicit.

**Acceptance:**

- Scenario above does not stop at the review failure (counter was reset by notes).
- Three consecutive participant failures still stop.
- The error message matches the implemented semantics.
- Add an engine test: fail, fail, notes-success, fail → still running; fail again → stops at the third consecutive failure after the reset.

## Verification

For all items: `bun test && bun run typecheck`; no persisted-schema change; tickets 01–08 tests remain independent.

## Resolution (2026-11-30)

- Collapsed the two divergent turn paths into a single `#runTurn` implementation.
- Thinking levels are derived canonically: `findModel` bounds the catalog ladder, `THINKING_LEVELS` filters it, and an unknown effort falls back to `Effort.Medium`.
- A successful `notes` turn now resets `#consecutiveErrors`, and the stop message accurately states the three-consecutive-failure semantic.
- Catalog test teardown follow-up: `mock.restore()` alone was insufficient under Bun 1.4.4 (it also tore down the module's own namespace mock), so the real module namespace is re-registered after the catalog tests.

Verification: verifier PASS; `bun test` 179 pass / 0 fail; `bun run typecheck` clean; engine, catalog, and pi-turn-runner at 100.00% lines and functions; no `any`/new `as` in production changes.
