# 08 — "Clamped at load" is not implemented; details pane shows the requested level

- **Severity:** Low
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `c851611`
- **Area:** `README.md`, `src/adapters/config-store.ts`, `src/ui/setup/screen.ts`, `src/ui/discussion/screen.ts`
- **Found:** 2026-11-30
- **Evidence:** code inspection

## Summary

`README.md:48` claims: "levels from older configs are clamped to the nearest supported tier at load and before every request." Only the second half is true. Configuration loading does not clamp; the setup roster clamps for display only, and the participant form clamps when opened. The participant details overlay shows the raw `participant.thinking`.

Requests are correctly clamped in `PiTurnRunner` (`src/adapters/pi-turn-runner.ts:115`), so behavior is safe; the stored config can keep a level the model cannot accept indefinitely, and the UI can disagree with itself.

## Expected

Either the docs describe the actual behavior, or stale levels are normalized when the config is loaded (and persisted), so the in-memory config, the roster, the details pane, and the request all agree.

## Actual

- `config-store.sanitize` accepts any value in `THINKING_LEVELS` for participants; no model-knowledge clamp (`src/adapters/config-store.ts:65-105`).
- `App.configFromStored` uses stored participants as-is (`src/ui/app.ts:40-47`).
- Setup roster computes `effective` with `clampThinkingLevel` only for the rendered line (`src/ui/setup/screen.ts:292`); `participant.thinking` is unchanged.
- Opening the participant form clamps the draft (`src/ui/setup/screen.ts:171`), so saving normalizes it.
- Details overlay prints `participant.thinking`, not `engine.effectiveThinking(participant)` (`src/ui/discussion/screen.ts:725`).
- Requests clamp again (`pi-turn-runner.ts:115`).

So a config with `thinking: "high"` on a model that supports only `medium` displays `· medium` in the roster but `thinking high` in details, and persists `high` until the form is saved.

## Root cause

Clamping is applied at three presentation/request boundaries but not at the model-loading boundary the README names; the details pane predates `effectiveThinking`.

## Proposed fix

Option A (align code with docs):

1. In `App` (which has the catalog), after `configFromStored`, clamp every participant's `thinking` with `clampThinkingLevel(registry, provider, modelId, thinking)`, and call `#persist()` if anything changed. The Minutes writer is always `off`.
2. Change `#renderDetails` to show `engine.effectiveThinking(participant)` (or both requested/effective).
3. Keep the pre-request clamp as defense in depth.

Option B (align docs with code): reword README to "the selector exposes only supported tiers; the effective level is clamped for display and before every request; saved configs are normalized when edited." Also fix the details pane. Cheaper, leaves stale stored values.

Prefer A: a config file is the user's durable state; normalizing it once avoids every consumer needing to clamp.

Tradeoff: clamping at load requires the catalog and credentials to be available; `App` already loads the catalog before constructing the screen. If a configured model is unavailable in the catalog, `supportedThinkingLevels` returns `["off"]`; decide whether to clamp to off or leave untouched (recommend leave untouched and surface the unavailable model separately, or clamp only when the model is found).

## Acceptance criteria

- A stored participant with an unsupported level renders the same effective level in the setup roster, participant details, and the actual request.
- Reloading config produces a normalized value if Option A is chosen.
- README matches the implemented behavior.
- Existing catalog/clamp tests pass; no change to request-time clamping.

## Test plan

- Unit: `configFromStored`/load path with a fake registry: stored `high`, ladder `["off","low","medium"]` → participant becomes `medium` and persist is invoked (Option A).
- UI-level not required; assert the details data source is `effectiveThinking` by code review or a small render test if the harness exists.
- Existing `tests/adapters/catalog.test.ts` clamp cases remain the canonical ladder tests.

## Notes

`effectiveThinking` for a model missing from the registry falls back to `off` via `supportedThinkingLevels`, while `findModel` has a provider/id fallback. Consider aligning those two lookups in the same change (see ticket 09, item 2).

## Post-baseline notes (2026-11-30)

- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- The details pane now displays `engine.effectiveThinking` (the clamped value) rather than the requested level.
- README uses the Option B wording for the load-time clamp.
- Added a deterministic details golden (24 model rows plus a sentinel) and behavior assertions for the rendered level.

Verification: verifier PASS; `bun test` 294 pass / 0 fail; `bun run typecheck` clean; changed line covered; no `any`/new `as` in production changes.
