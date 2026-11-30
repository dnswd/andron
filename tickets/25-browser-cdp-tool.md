# 25 — Add a browser/CDP tool

- **Severity:** Medium
- **Priority:** P3
- **Type:** Feature (large, network)
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `213f00d`, `57ebd69`, `28b8760`
- **Area:** new `src/adapters/tools/browser.ts`, config for CDP endpoint
- **Source:** "browser tool missing (cdp)"
- **Found:** 2026-11-30

## Summary

Participants cannot browse. OMP exposes a full browser subsystem (CDP/relay/WebKit, tabs, ARIA snapshots, screenshots, eval prelude). Andron has none of it. The complaint specifically names CDP, so the expected capability is driving a Chrome/Chromium instance via the DevTools Protocol rather than only fetching URLs.

## Current behavior (facts)

- No tool runtime (ticket 18); no network/browser code under `src/`.
- `package.json` dependencies are `pi-ai`, `pi-coding-agent`, `pi-tui`; `devtools-protocol` is not a direct dependency.
- OMP's browser code lives under `node_modules/@oh-my-pi/pi-coding-agent/src/tools/browser*`:
  - CDP attach helpers and `waitForCdp` in `src/tools/browser/attach.ts:165`;
  - `createBrowserPrelude` for eval-based helpers at `src/tools/browser.ts:328`;
  - tab supervisor, recordings, ARIA snapshots, screenshots, and relay modes.
- There is no `browser` entry in `BUILTIN_TOOL_NAMES`; OMP surfaces browser helpers through `eval` (`builtin-names.ts:61`). So "browser tool" may mean either a dedicated tool or an eval prelude. Confirm the desired surface.

## Expected (v1)

- A dedicated `browser` tool (or a documented eval helper) that can:
  - connect to a configured CDP endpoint (`browser.cdpUrl`, e.g. `http://127.0.0.1:9222`) or launch a headless Chromium if available;
  - open a page, navigate, wait for load, read a compact accessibility/DOM snapshot;
  - click/type by selector or snapshot ref;
  - evaluate JS in the page (bounded result size);
  - optionally capture a screenshot to a session artifact.
- Results are text-first and bounded; screenshots are artifacts (ticket 17), not base64 in the transcript.
- Per-agent opt-in only; no browser by default. The writer cannot enable it.
- Timeouts, abort, and tab cleanup; no credential storage; document network egress.

## Open design questions

- Attach-only (user provides a browser) vs launch-headless? Launching adds a Chromium dependency and process management.
- Reuse OMP's tab supervisor/relay (heavy, tightly coupled to its SDK) vs a minimal CDP client (navigate/snapshot/click/type/eval) over the DevTools WebSocket?
- Is a dedicated `browser` tool required, or would an `eval` tool with a browser prelude (OMP-style) satisfy the complaint?
- Which CDP features are in scope: console capture, network interception, downloads, frames, dialogs? Recommend none in v1.

## Proposed approach

1. Start minimal: attach to `browser.cdpUrl`, one tab per session, a small command set (`navigate`, `snapshot`, `click`, `type`, `eval`, `screenshot`).
2. Use the `devtools-protocol` types (add the dependency explicitly) and a WebSocket client; wrap commands with timeouts and a serialized queue.
3. Reuse OMP's ARIA snapshot script if it can be imported standalone (`buildAriaSnapshotScript` in `browser.ts:78`) rather than porting the whole supervisor.
4. Store screenshots/downloads under the session artifact directory; return references in tool results.
5. Policy: risk tier `network`; disabled unless the agent allowlist includes it; optional approval before navigation to non-local URLs.

## Acceptance criteria

- With a CDP endpoint configured, `navigate("http://localhost:PORT/fixture")` loads the page and returns a snapshot containing known text.
- `click`/`type`/`eval` work against the fixture; errors are tool results, not crashes.
- Timeouts and abort close in-flight commands; the browser connection is cleaned up at session end or tool disable.
- No browser tool is present without the allowlist; no launch/attach occurs when disabled.
- Screenshots are written as artifacts and referenced (not inlined) when that feature is included.
- README documents setup (`cdpUrl`), security implications, and that pages are untrusted input.

## Test plan

- Integration test against a local fixture page served by `Bun.serve`, with a headless Chromium if CI allows; otherwise a mock CDP WebSocket that records commands and returns canned responses.
- Unit tests for message framing, timeout, abort, snapshot trimming.
- Manual smoke with a real browser; verify cleanup and no leaked tabs/processes.

## Dependencies / notes

- Blocked by 18 (runtime) and 20 (permissions); artifact output depends on 17.
- Priority P3 because it is large and security-sensitive; read/edit/shell/search deliver more value first.
- Browser content is untrusted and can contain prompt-injection text; keep snapshots as tool results with clear delimiters, and do not let the page instruct other tools implicitly.

## Resolution (2026-11-30)

- Added a CDP browser tool with attach-only operation, page navigation, and framed/untrusted page text. `57ebd69` bounded attach and framed page content; `28b8760` waits for a new document on navigate.
- Verifier initially failed and passed after these fixes.
- Accepted limits: attach-only (no Chromium launch); no real-browser smoke test; per-phase connect timeout (worst case 2x); identity-unavailable paths error rather than returning stale snapshots; same-document/hash navigation times out; no screenshots; page text is framed as untrusted.

Verification: verifier PASS after fixes; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
