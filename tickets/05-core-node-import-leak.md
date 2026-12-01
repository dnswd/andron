# 05 — `core` imports `node:crypto` and reads `process.cwd()`

- **Severity:** Low
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `d13eb85`
- **Area:** `src/core/engine.ts`, layering / testability
- **Found:** 2026-11-30
- **Evidence:** code inspection

## Summary

`docs/ARCHITECTURE.md` states: "`core` imports no `node:*`, `@oh-my-pi/*`, or adapter modules." `DiscussionEngine` violates this:

- `src/core/engine.ts:1` — `import { randomUUID } from "node:crypto";`
- `src/core/engine.ts:113` — `this.cwd = state?.cwd ?? process.cwd();`

`Date.now()` is also used throughout for timestamps (not a `node:*` import, but the same hermeticity concern).

## Expected

Core is pure with respect to the host: IDs, working directory, and (optionally) the clock are supplied by the composition root or by a restored snapshot. Tests and embedders can construct an engine without process/global state, and the documented dependency rule holds.

## Actual

A new session ID and `cwd` are generated inside the engine. The engine's `cwd` is persisted (`snapshot().cwd`) and scopes session storage (`App.#startSession` → `onStateChange` → `sessions.save` → `filePath` uses `state.cwd`). Tests that want deterministic IDs must stub globals or post-process; cwd-sensitive behavior is implicit.

## Root cause

Convenience in the constructor; no injected environment seam. `SessionStore` and the other adapters already take their base directory as a parameter, so the pattern exists but was not applied to the engine.

## Proposed fix

1. Add constructor options, e.g.:

```ts
export interface EngineEnvironment {
    sessionId?: string;
    cwd?: string;
    now?: () => number;
}
constructor(config, turnRunner, state?, environment: EngineEnvironment = {}) {
    this.sessionId = state?.id ?? environment.sessionId ?? randomUUID-from-caller?;
    this.cwd = state?.cwd ?? environment.cwd ?? "";
}
```

   Prefer requiring `sessionId`/`cwd` when there is no state:

```ts
constructor(config, turnRunner, state?: PersistedSessionState, environment?: { sessionId: string; cwd: string; now?: () => number })
```

2. `src/ui/app.ts` supplies `process.cwd()` and `randomUUID()` (or `crypto.randomUUID()`); `src/index.ts` already owns process-level concerns.
3. Optionally inject `now` for deterministic `timestamp`/`startedAt`/`endedAt`/`savedAt` in tests. Keep `Date.now` as the default in the caller, not in core.
4. Update the ARCHITECTURE invariant to match exactly what is enforced.

Tradeoff: a small constructor API change touching every `new DiscussionEngine` call (App, tests). Alternatively, relax the doc to permit `node:crypto` — cheaper but leaves the core non-hermetic and contradicts the stated layering goal.

## Acceptance criteria

- `grep -r "node:" src/core` and `grep -r "process\." src/core` return nothing.
- `new DiscussionEngine(...)` for a fresh session receives `sessionId` and `cwd` from the caller.
- Existing tests pass with explicit values; new tests do not depend on the process working directory.
- `docs/ARCHITECTURE.md` matches the enforced rule.

## Test plan

- Construct two fresh engines with different explicit `cwd`/`sessionId`; assert `snapshot().cwd/id` and that `SessionStore` writes under the respective folders.
- Keep the resume test: a snapshot still overrides injected values.
- Add a source-level guard (optional) or a lint rule: core imports only `./*`.

## Notes

`Date.now` is not a hard violation of the current wording; include clock injection only if deterministic time matters. The mandatory part is removing the `node:crypto` import and `process.cwd()` from core.

## Resolution (2026-11-30)

- Introduced `EngineEnvironment` with `sessionId`/`cwd`; `App` supplies `randomUUID()`/`process.cwd()` at the boundary, and resume state overrides them.
- Removed the `node:crypto` import and direct `process.cwd()` access from core.
- Updated `docs/ARCHITECTURE.md` with the dependency rule. `tests/core/core-purity.test.ts` was added in `d13eb85` but deleted in `48e4912` because source-text scans are forbidden by the test policy; the invariant remains documented in ARCHITECTURE and currently holds by inspection, so no automated purity guard remains.
- Accepted low item: empty `sessionId`/`cwd` are not validated (caller responsibility).

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
