# 18 — Epic: agent tool runtime (tool-call loop, event model, execution policy)

- **Severity:** High
- **Priority:** P1
- **Type:** Epic / Feature
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `0cde611`, `2cda445`, `b1c269a`, `5a9fe29`, `7d18530`, `8d2cafd`, `213f00d`, `e371721`, `bb8fe15`; fix commits `fbcb27d`, `bb627f0`, `4c2ac17`, `57ebd69`, `28b8760` are listed under milestones
- **Area:** `src/core/turn-runner.ts`, `src/core/engine.ts`, `src/adapters/pi-turn-runner.ts`, new `src/adapters/tools/`, UI
- **Source:** "see tool calls, currently we can't see each tool call"; "enable disable tool per agent"; "read/edit/shell/search/browser tool"
- **Found:** 2026-11-30

## Summary

Andron has no tool support at all. Each participant turn is a single model request that returns text. There is no tool definition, tool-call stream, execution loop, tool result, permission model, or UI/persistence for tool activity. The tool complaints are therefore not independent bugs; they require one runtime epic plus the tool-specific tickets (19–25). This ticket defines the shared contract so those tickets do not invent incompatible shapes.

## Current behavior (facts)

- `TurnRequest` carries `system`, `prompt`, `maxTokens`, `signal`, streaming callbacks; no tools (`src/core/turn-runner.ts:3-21`).
- `TurnResult` is `ok(text, thinking, usage) | aborted | error`; no tool calls (`:23-25`).
- `PiTurnRunner.#attempt` makes exactly one `streamSimple` call with one user message and returns the final text (`src/adapters/pi-turn-runner.ts:111-162`). No agent loop.
- `DiscussionEngine` treats a turn as one request; `TranscriptMessage` has no tool fields (`src/core/types.ts:88-113`).
- pi-ai supports tools at the provider layer: `Context.tools?: Tool[]` (`node_modules/@oh-my-pi/pi-ai/src/types.ts:1795`), `Tool` definition (`:1754`), `toolcall_end` stream event (`:1814`), `ToolCall` content (`:1087`).
- pi-coding-agent ships tool implementations: `ReadTool` (`src/tools/read.ts:1251`), `EditTool` (`src/edit/index.ts:383`), `BashTool` (`src/tools/bash.ts:796`), `GrepTool` (`src/tools/grep.ts:561`), plus browser subsystems. They implement `AgentTool` and depend on `AgentToolContext` (`pi-agent-core`) and `ToolSession` (coding-agent SDK), which are transitive dependencies; reusing them needs an evaluation, not a blind import.

## Scope

1. **Seam change:** extend `TurnRunner`/`TurnRequest` with:
   - a tool list filtered per participant (ticket 20);
   - callbacks for tool activity: `onToolStart(call)`, `onToolResult(call, result)`, optionally `onToolDelta`;
   - abort propagation into a running tool;
   - usage aggregation across all model round-trips.
2. **Agent loop:** the runner (or a new `AgentTurnRunner`) loops: request → stream text/tool calls → execute tools → append results → repeat until no tool calls or a step/turn cap. Keep the loop inside the provider seam so `DiscussionEngine` ordering/quorum stays unchanged.
3. **Tool registry:** an adapter that builds the available tools from the configured set, scoped to the session `cwd`, with timeouts, output caps, binary detection, and error-to-result conversion (tool errors are returned to the model, not thrown).
4. **Execution policy:** per-agent allowlist (ticket 20); safe default (read-only or no tools); explicit opt-in for write/shell/browser; no host credential exposure; path confinement to the workspace for file tools; approval hook if interactive confirmation is desired.
5. **Event/data model:** define `ToolCallRecord` (id, name, args summary/full, status, timings, truncated output, error) attached to the owning turn/message; persist in the snapshot; render in transcript/agent log (ticket 19); include in Markdown export with clear truncation.
6. **Resume semantics:** tool side effects are not transactional. On resume mid-turn, an in-flight tool call may re-run (at-least-once). Document this; optionally mark completed tool calls in the snapshot and skip re-running them if the effect is idempotent/read-only.
7. **Limits:** max tool steps per turn, max output bytes per result, global turn timeout, abort support. Exceeding limits yields a tool error or stops the turn with a notice.

## Non-goals

- Provider-hosted/server tools (`native` tools) in the first pass.
- Subagents, MCP, DAP/LSP, memory tools.
- A general plugin system.
- Sandboxing beyond process/path limits (document that shell/browser run on the host).

## Proposed interfaces (draft)

```ts
export interface ToolCallRecord {
    id: string;
    name: string;
    input: unknown;          // redact/summarize in UI
    output?: string;         // truncated for display/persistence
    error?: string;
    startedAt: number;
    endedAt?: number;
}

export type ToolEvent =
    | { type: "tool_start"; call: ToolCallRecord }
    | { type: "tool_end"; call: ToolCallRecord };

// TurnRequest additions
tools?: ToolSpec[];
onToolEvent?(event: ToolEvent): void;

// TurnResult additions
toolCalls?: ToolCallRecord[];
```

## Acceptance criteria

- A scripted provider emits a tool call (`toolcall_end`), the runner executes the registered tool, feeds the result back, and the next model response becomes the turn text; usage for both requests is aggregated.
- With no tools enabled, behavior and request shape are unchanged.
- Abort during a tool execution stops the tool (signal) and resolves the turn as `aborted`.
- Tool errors are surfaced to the model as results and to the UI as failed calls; they do not crash the session.
- Tool records survive snapshot/restore and appear in export; resume does not duplicate committed tool results into the transcript.
- A maximum-step cap prevents infinite tool loops and produces a visible warning.
- `bun test && bun run typecheck`.

## Test plan

- New fake `TurnRunner`/transport script: text → tool call → tool result → final text; assert call order, prompt/context contents, usage.
- Failure cases: tool throws; tool times out; model keeps calling tools beyond the cap; abort mid-tool.
- Persistence: snapshot includes records; restore + resume.
- Integration: engine test with a fake tool runner, asserting consensus still works and tool events are emitted.

## Dependencies / sub-tickets

- 19 — tool-call visibility in transcript/agent log.
- 20 — per-agent tool enable/disable and persistence.
- 21 — read tool.
- 22 — edit tool.
- 23 — shell tool.
- 24 — search tools (grep/glob).
- 25 — browser/CDP tool.
- 26 — sidebar file-edit history (consumes edit records).
- 27 — writer artifact read contract (paired with 17); it is not part of the tool runtime/read-tool scope.

Implement 18 first with one read-only tool, then add tools behind permissions. Do not ship shell/browser enabled by default.

## Post-baseline notes (2026-11-30)

Milestone split:

1. `18` + `21` — runtime plus the read tool.
2. `19` + `20` — tool-call visibility and per-agent permissions.
3. `22` + `24` — edit tool and search tools (grep/glob).
4. `23` + `25` — shell and browser/CDP tools.
5. `26` — sidebar file-edit history.

Snapshot-schema gate: adding `toolCalls`/`fileMutations` to `PersistedSessionState` requires corresponding `src/adapters/session-store.ts` sanitize/validation updates and tests in the same change, with the edited adapter file at 100.00% lines and functions.

## Milestone progress (2026-11-30)

Milestone 1 (`18` + `21`) is complete in `0cde611`/`fbcb27d`/`bb627f0`: the core `ToolSpec`/`ToolCallRecord` seam, the multi-step pi-ai tool loop, persisted `toolCalls`, per-participant `tools` allowlists, the read tool, and config/snapshot sanitizers. No UI surface yet.

Remaining: none.

Milestone 2 is complete for participant visibility and permissions (`2cda445`, `b1c269a`); the writer was tool-less at this point and its permissions landed later in ticket 28.

Milestone 3 (`22` + `24`) is complete in `5a9fe29`/`7d18530`/`4c2ac17`.

Milestone 4 (shell `23` + browser `25`) is complete in `8d2cafd` and `213f00d`/`57ebd69`/`28b8760`.

Milestone 5 (file history `26`) is complete in `e371721`.

Ticket 28 (writer tool permissions) is complete in `bb8fe15`; the epic is fully delivered.

Note: tool inputs are persisted raw/unredacted; ticket 19 added display/export redaction only.

## Resolution (2026-11-30)

All milestones are delivered: the tool loop and read tool, participant visibility and permissions, edit/search, shell/browser, file-edit history, and writer tool permissions. Every ticket in the split is resolved and the epic has no open children.

Verification: verifier PASS for each milestone; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
