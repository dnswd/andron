# 28 — Writer tool permissions and writer tool-call history

- **Severity:** Low
- **Priority:** P3
- **Type:** Feature
- **Status:** Open — blocked on writer tool-call storage
- **Area:** `src/core/types.ts`, `src/adapters/config-store.ts`, `src/adapters/session-store.ts`, `src/core/engine.ts`, `src/ui/setup/agent-form.ts`, `src/ui/discussion/agent-log.ts`, `src/core/export.ts`
- **Source:** ticket 20 follow-up (writer tool-less by runtime design)
- **Found:** 2026-11-30

## Context

The Minutes writer is hard tool-less today: `MomConfig` has no `tools`, the engine never passes tools for notes/report/revision turns, and the writer agent log has no tool records. Ticket 20's safety acceptance is met (the writer cannot be granted tools), but its Expected behavior — "each participant and the writer can enable a subset" — is not.

## Required

- Add `MomConfig.tools`, a Tools row in the writer `AgentForm`, config/session sanitizers, and engine plumbing that passes writer tools through definition filtering.
- Show writer tool policy in per-agent policy display/export.
- Persist writer tool calls (extend `notesHistory`/`reportHistory` or add a `writerToolCalls` history) and render them in the writer agent log and export.
- Default to none; keep writer failure/step caps intact.
- Tests and goldens for the writer Tools field, picker, persistence, and rendering.

## Dependencies / notes

- Depends on the tool runtime (`18`), visibility (`19`), and permissions (`20`).
- Snapshot-schema gate applies if the history shape changes: update `session-store` sanitize/validation and tests in the same change.
- Inherit ticket 20's rule: unavailable configured tools are silently dropped at request time.
