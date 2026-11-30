# 23 — Add a shell execution tool

- **Severity:** High (security-sensitive)
- **Priority:** P2
- **Type:** Feature (host execution)
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `8d2cafd`
- **Area:** new `src/adapters/tools/shell.ts`, policy in 18/20
- **Source:** "run shell tool (ala oh-my-pi)"
- **Found:** 2026-11-30

## Summary

Participants cannot run commands. A shell tool would let them run tests, builds, git queries, and CLIs, but it is the highest-risk capability in this app: commands run on the host, with the user's environment, and can be induced by prompt injection from the topic, attached files, or another agent's text. It must be opt-in per agent, bounded, abortable, and clearly documented as non-sandboxed.

## Current behavior (facts)

- No tool runtime (ticket 18); no `child_process`/`Bun.spawn` use under `src/`.
- The app's own subprocess usage is limited to the launcher/dev shell; the TUI is in-process.
- OMP's `BashTool` (`node_modules/@oh-my-pi/pi-coding-agent/src/tools/bash.ts:796`) supports interactive PTY selection, background jobs, approval, and host URL rewriting — far more than a v1 needs.

## Expected (v1)

- Tool schema: `{ command: string, timeout_ms?: number }` (optionally `cwd` within the workspace, `description`).
- Runs via a shell in the session `cwd` (the folder the session is scoped to), non-interactive, no TTY.
- Returns exit code, stdout, stderr, duration; output is capped and truncated with a clear marker. Large output is not silently dropped.
- Per-command timeout (e.g. 30 s default, 5 min max), overall turn budget, abort signal kills the process group.
- Non-zero exit is a normal tool result (not a session error); spawn failures/timeouts are descriptive errors.
- Disabled by default; only present for allowlisted agents (ticket 20); the Minutes writer cannot enable it.
- Optional approval gate: first command prompts the user with the exact command, allow-once/allow-session/deny; deny returns a tool error. A denylist alone is not sufficient.
- Environment: inherit `PATH`, but do not expose app credentials unless documented; scrub obvious secrets (`ANDRON_*`? no secrets today; provider keys live in OMP storage, not env). Document that the child inherits the user's environment.

## Explicit non-goals (v1)

- Interactive commands / shells needing a TTY.
- Background/daemon processes and streaming output.
- Network sandboxing, containers, seccomp, or OS-level isolation.
- Windows PowerShell/cmd parity beyond a best-effort shell selection (document support).

## Proposed approach

1. Evaluate OMP `BashTool`; if it can be constructed with a minimal session context, reuse it. Otherwise implement with `Bun.spawn`/`node:child_process`:
   - `detached: true` (POSIX) to kill the process group on abort/timeout;
   - collect stdout/stderr with byte caps, then truncate at a line boundary;
   - `AbortSignal` → `kill(-pid, SIGKILL)` escalation after SIGTERM;
   - enforce `cwd` realpath under the workspace.
2. Approval UI: a modal listing the command, cwd, and timeout; integrate with the discussion screen's overlay system. Do not block the whole TUI without an escape path.
3. Journal: record commands in the turn's tool records (ticket 19) and optionally in the export.
4. Policy: risk tier `host`; unavailable unless explicitly enabled per participant; config warning text in the setup form.

## Acceptance criteria

- `echo hello` returns exit 0 and `hello`.
- A failing command returns the exit code and stderr without stopping the session.
- `sleep 60` with a 100 ms timeout returns a timeout error and leaves no child process.
- Aborting the turn kills a running command (process group).
- Output over the cap is truncated with an explicit marker.
- `cwd` outside the workspace is rejected.
- Shell tool is absent for a non-allowlisted agent; the writer cannot enable it.
- Approval deny returns a tool error and does not execute.
- `bun test && bun run typecheck`.

## Test plan

- Unit/integration with temp dirs: success, non-zero exit, stderr, timeout, abort, output cap, cwd escape, spawn failure (missing shell/binary).
- Queue/process tests: ensure no orphan process after timeout/abort (check `kill(pid, 0)`).
- Approval flow test with a fake UI callback.
- Security review of the approval copy and env inheritance.

## Dependencies / notes

- Blocked by 18 and 20; approval UI can be part of 18's policy.
- Prompt-injection risk must be stated in the README when this ships. Recommend default off and a first-run warning.
- Ticket 26 can optionally include shell commands in the history; scope it to file mutations only to keep the sidebar focused.

## Resolution (2026-11-30)

- Added a shell execution tool with host-side approval prompting, registered with the other tools in `App` and exposed through the tool policy.
- Tests cover execution, approval, and rejection paths.
- Accepted low limits: approval is shared across participants for an identical cwd+command; the approval display does not escape Unicode bidi; output truncation may split a UTF-8 sequence.

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
