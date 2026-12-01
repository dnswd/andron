# 31 — Approval requester attribution and per-agent cache

- **Severity:** Medium
- **Priority:** P2
- **Type:** Security / UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `bae5bd9`
- **Area:** `src/core/tools.ts`, `src/core/turn-runner.ts`, `src/core/engine.ts`, `src/adapters/pi-turn-runner.ts`, `src/adapters/tools/shell.ts`, `src/ui/discussion/approval.ts`
- **Source:** ticket 23 caveat (approval shared across participants; no speaker attribution)
- **Found:** 2026-11-30

## Required types

- Add `ToolActorRole = "participant" | "writer"`.
- Add `ToolActor { id, name, role }`.
- Add optional `ToolExecutionContext { actor }`; `ToolSpec.execute(input, signal, context?)`.
- Add optional `TurnRequest.participantName`/`actorRole`; the runner builds the actor from participant id/name and role.

## Behavior

- The engine always sets the writer identity for notes/report/revision turns and the participant identity otherwise. Existing tools ignore the context.
- Shell approval: `ShellApprovalRequest.requester: ToolActor`. If an approval hook exists but no actor context is supplied, fail closed (no prompt, no spawn).
- Cache key becomes `${role}\0${id}\0${cwd}\0${command}` (not the display name); session approvals are per requester and reset clears them.
- `ApprovalBroker` deep-copies the requester; the modal shows `requester Ada · participant` or `Minutes · writer`, sanitized. Key hints and warnings are unchanged.

## Acceptance criteria

- The runner passes the actor for participant and writer turns.
- Shell approval requests carry the requester, and session approval is cached per requester.
- The same requester is not re-prompted for the same command.
- A different participant or the writer triggers a new prompt.
- Direct approval without actor context fails closed.
- Once/deny behavior is unchanged.
- A UI golden covers the attribution line; shell/pi/approval files at 100.00%, engine changed lines covered.

## Rejected approaches

Model-supplied requester identity, globals/AsyncLocalStorage, and per-turn cloned tool wrappers.

## Resolution (2026-11-30)

- Actor context now flows through tool execution; the shell approval request carries the requester and fails closed when context is missing.
- Session approval cache is keyed by role/id/cwd/command, and the modal shows requester attribution.
- Accepted: the execution context is optional for source compatibility; custom runners without names fall back to defaults.

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; shell/pi/approval at 100.00% and engine changed lines covered; no `any`/new `as`.
