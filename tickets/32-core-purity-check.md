# 32 — Core-purity check script

- **Severity:** Low
- **Priority:** P3
- **Type:** Tooling
- **Status:** Open
- **Area:** `scripts/check-core-purity.ts`, `package.json`, `docs/ARCHITECTURE.md`, `README.md`
- **Source:** ticket 05 follow-up (purity guard test deleted in `48e4912`)
- **Found:** 2026-11-30

## Context

The purity guard was a source-text scan inside `tests/core/core-purity.test.ts`, which the test policy forbids; it was deleted in `48e4912`. The invariant (core imports no `node:*`, `@oh-my-pi/*`, or adapter modules and uses no `process` globals) currently holds only by inspection.

## Required

- Add a non-test script `scripts/check-core-purity.ts`, runnable via `bun run check:core`.
- Inspect `src/core/**` for forbidden `node:*`, `@oh-my-pi/*`, and `adapters/*` imports plus `process` usage using the TypeScript AST or another robust parser — not naïve grep. Comments and strings must not false-positive.
- Exit non-zero with `file:line` on violations.
- Wire into the existing `bun run check` if sensible; document the script in ARCHITECTURE and README.
- No production behavior change and no new dependencies unless already present.

## Acceptance criteria

- Passes on the current tree.
- A temporary violating fixture fails with `file:line`.
- No source-text test is reintroduced.
- The script path and package script are documented.
