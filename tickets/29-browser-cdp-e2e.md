# 29 — Real-browser opt-in CDP end-to-end test

- **Severity:** Medium
- **Priority:** P2
- **Type:** Testing / tooling
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `e3faf95`, `04098e1`
- **Area:** `tests/adapters/browser-cdp-e2e.test.ts`, `package.json`, `README.md`
- **Source:** ticket 25 follow-up (no real-browser smoke test)
- **Found:** 2026-11-30

## Context

Ticket 25 delivered the attach-only CDP browser tool with unit tests only; no test drives a real Chromium. Local feasibility was verified: Chromium 154 at `/run/current-system/sw/bin/chromium` launches headless and real `BrowserTool` navigate/snapshot/click/type/eval/reset worked against `file:`/`data:` fixtures. No `--no-sandbox` was needed. `Bun.spawn` with `detached` plus `DevToolsActivePort` and process-group cleanup works.

## Required

- Add `tests/adapters/browser-cdp-e2e.test.ts`, gated by `ANDRON_CDP_E2E=1`; default skip so plain `bun test` is unaffected.
- Endpoint: use `ANDRON_CDP_URL` when set (never kill an external browser); otherwise discover `chromium`, `chromium-browser`, `google-chrome-stable`, `google-chrome`. No binary → skip with a diagnostic. With `ANDRON_CDP_E2E=1`, a launch failure fails with the captured log.
- Fixture: `data:text/html` with a title, known text, `#go` setting `#out=CLICKED`, and a `#name` input. Actions: navigate plus framed snapshot text/title; click then eval; type then eval; snapshot; `resetSession` then reattach snapshot; dispose. No network.
- Harness: temp user-data-dir, `--headless=new --remote-debugging-port=0 --disable-gpu --no-first-run --no-default-browser-check --disable-extensions about:blank`; poll `DevToolsActivePort` for ≤15s; raise the test timeout to 60s and the connect/navigate timeouts; always kill the process group and remove the temp dir; POSIX only (skip win32).
- Add a `test:e2e:cdp` script and README opt-in instructions. No new dependencies.

## Acceptance criteria

- Plain `bun test` is unaffected (the E2E test skips).
- Opt-in passes against a local Chromium.
- No orphan process or temp directory remains.
- An external `ANDRON_CDP_URL` endpoint is never killed.
- The fixture is deterministic and offline.

## Test plan

- Default skip assertion without `ANDRON_CDP_E2E`.
- Local launch success path against the discovered binary.
- Missing-binary skip with diagnostic.
- Cleanup assertions for process and temp directory.

## Resolution (2026-11-30)

- Added an opt-in real-Chromium suite (`ANDRON_CDP_E2E=1`) that skips by default and covers local launch, external `ANDRON_CDP_URL`, and missing-binary modes.
- Hardened launch/flags, reset-target churn, dispose, input events, early-exit diagnostics, and the root sandbox flag; cleanup leaves no orphans.
- Accepted: POSIX-only (win32 skips); an external browser is left running and never killed.

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
