# 20 — Enable/disable tools per participant

- **Severity:** Medium
- **Priority:** P1
- **Type:** Feature
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `b1c269a`
- **Area:** `src/core/types.ts`, `src/adapters/config-store.ts`, `src/ui/setup/agent-form.ts`, `src/core/engine.ts`
- **Source:** "enable disable tool per agent"
- **Found:** 2026-11-30

## Summary

Participants have no tool configuration. Once the runtime exists (ticket 18), each participant needs an explicit tool allowlist so a read-only reviewer does not get shell access, and the Minutes writer can be restricted independently. The policy must persist in config and the session snapshot and be enforced at request construction, not just hidden in the UI.

## Current behavior (facts)

- `ParticipantConfig` fields: `id`, `name`, `provider`, `modelId`, `thinking`, `systemPrompt`, `systemPromptFile` (`src/core/types.ts:26-38`). No tools.
- `MomConfig` similarly has no tools (`:40-50`).
- `AgentForm` fields are name/model/thinking/prompt; no tool section (`src/ui/setup/agent-form.ts:13-22`, `:60-67`).
- `config-store.sanitize` whitelists known fields and would drop unknown ones (`src/adapters/config-store.ts:65-105`).
- The engine builds a `TurnSpec` with system/prompt/maxTokens and no tool set (`src/core/engine.ts:395-410`, `:701-740`).

## Expected

- Each participant and the writer can enable a subset of available tools via the setup form.
- Defaults are safe: no tools, or read-only tools; write/shell/browser are opt-in.
- The enabled set is visible in the participant details view.
- Config persistence round-trips and sanitizes (unknown names rejected/defaulted, duplicates removed, bounded).
- The engine passes only the enabled subset to the runner; disabled tools are absent from the model's tool definitions (not just refused at execution).
- Policy is captured in the session snapshot so a resumed/completed session shows what was allowed.
- Changing tools mid-session is not possible; the snapshot/config at start wins. (Optionally allow config edits for the next session only.)

## Proposed approach

1. Data model: add `tools?: string[]` to `ParticipantConfig` and `MomConfig` (canonical tool names). An empty/undefined array means "default policy".
2. Define the tool catalog once (ticket 18): names (`read`, `edit`, `write`, `bash`, `grep`, `glob`, `browser`) plus descriptions and risk tiers (`read-only`, `mutating`, `host`).
3. UI: in `AgentForm`, add a "Tools" field (multi-select checklist or comma-separated enable toggles using a small modal):
   - display name + risk tier;
   - space/enter toggles;
   - disabled tools shown with the reason (not available in this build);
   - hints for the Minutes writer ("notes/report only; tools optional").
4. Sanitization: on config load, keep only catalog names, dedupe, cap count; default to `[]` (or `["read"]`) for participants and `[]` for the writer. Persist as names, not indices.
5. Engine: resolve `selected = toolsFor(participant.tools ?? defaults)` and pass to `TurnRequest.tools`; log a notice if a configured tool is unavailable rather than failing the turn.
6. Details/login views: show enabled tools; export includes them per participant.

## Acceptance criteria

- A participant with `tools: ["read"]` receives only the `read` definition; a scripted attempt to call `bash` is not possible (no definition) and, if forced, is rejected by the executor.
- The writer defaults to no tools and cannot be granted shell/edit without an explicit action.
- Enabling a tool in the form persists to `~/.andron/config.json`, survives reload, and appears in the session snapshot.
- Unknown/removed tool names are dropped on load with no crash; duplicates collapse.
- The session browser/completed view shows the tool policy that was used.
- `bun test && bun run typecheck`.

## Test plan

- Config store: round-trip `tools`, sanitize unknown/duplicate/non-array values, cap length.
- Engine: fake runner captures `TurnRequest.tools`; assert filtering per participant and writer.
- UI: form state test for toggling and saving (if the component is testable), otherwise a render smoke.
- Snapshot test: restore preserves the policy and request filtering.

## Dependencies / notes

- Blocked by 18 and the tool catalog (21–25). The UI can land before the tools exist if unavailable entries are clearly disabled.
- Security: per-agent permissions are not a sandbox; shell/browser still run on the host. Do not imply isolation.

## Resolution (2026-11-30)

- Participant `tools` allowlists are built from the runner's `ToolSpec`s (read-only catalog), with a Tools field and multi-select picker in the setup form.
- Editing preserves the existing allowlist, filters unknown/duplicate entries against the catalog, and omits an empty selection; config is filtered on load.
- Restored/completed sessions keep their historical policy. At `b1c269a` the writer form was tool-less by runtime design; ticket 28 (`bb8fe15`) later added writer tools, so the old “writer form tool-less” statement is historical, not current.
- Writer tool permissions are deferred to ticket 28; unavailable configured tools are silently dropped at request time (the engine resolves only known specs), and historical config may carry into a new setup until load filtering runs.

Verification: verifier PASS; `bun test` 332 pass / 0 fail; `bun run typecheck` clean; core/tools/tool-picker at 100.00% lines and functions; no `any`/new `as` in production changes.
