# 21 — Add a `read` tool for on-demand file access

- **Severity:** Medium
- **Priority:** P1
- **Type:** Feature
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `0cde611`, `fbcb27d`, `bb627f0`
- **Area:** new `src/adapters/tools/read.ts`, `src/core/turn-runner.ts`
- **Source:** "read tool (ala oh-my-pi)"
- **Found:** 2026-11-30

## Summary

Participants can only see files that the user pre-attached with `@mentions` at session start (64 KiB/file, 256 KiB total, max 5 files after dedupe, text only). They cannot inspect a file on demand, list directories, or follow a reference discovered in the discussion. A `read` tool is the minimum useful tool and should ship with the runtime epic.

## Current behavior (facts)

- `resolveTopicMentions` reads only mentioned files, once, at session start (`src/adapters/topic-files.ts:60-89`); the engine renders them as `<file>` blocks (`src/core/mentions.ts:22-26`).
- Mention limits: 64 KiB per file, 256 KiB total, text only, workspace-relative; absolute/traversal/binary/missing paths block the start.
- No tool plumbing (`TurnRequest` has no tools; ticket 18).
- OMP's `ReadTool` (`node_modules/@oh-my-pi/pi-coding-agent/src/tools/read.ts:1251`) supports files, directories, URLs, archives, PDFs, SQLite, images, and internal URLs; it implements `AgentTool` and needs a tool session/context.

## Expected

Agents can call `read` during a turn with a path (and optional offset/limit) and receive content, scoped like mentions:

- workspace-relative (and absolute only if explicitly allowed);
- reject traversal outside the workspace;
- text only in the first pass; binary detection;
- per-call byte/line caps with a truncation marker and the next offset;
- directory listing when given a directory;
- clear errors for missing/unreadable files (returned as tool results, not crashes);
- large results are summarized/truncated and the agent can request more.

## Proposed approach

Evaluate two paths:

1. **Reuse OMP `ReadTool`** from `@oh-my-pi/pi-coding-agent/src/tools/read.ts`:
   - Pros: mature format handling, truncation, internal URLs, image/PDF/archive support.
   - Cons: requires `AgentToolContext`/`ToolSession` scaffolding from transitive packages (`pi-agent-core`, coding-agent SDK), approval hooks, and possibly more host services than andron wants. Import is available via the package's `./*` export but is a deep API.
2. **Minimal adapter** implementing pi-ai's `Tool` interface (`node_modules/@oh-my-pi/pi-ai/src/types.ts:1754`) with:
   - `bun:fs` reads, `stat` for size/dir detection, NUL sniff for binary;
   - default caps (e.g. 64 KiB/2k lines, configurable) and `offset`/`limit`;
   - workspace root confinement using `resolve`/`relative` as in `topic-files.ts`;
   - directory listing (names, sizes, types), skipping `.git`/`node_modules` or honoring gitignore;
   - errors as `{ ok: false, error }` results.

Recommendation: start with the minimal adapter to keep the runtime epic moving; revisit `ReadTool` for PDFs/archives/URLs later. Do not expose absolute paths or internal URL schemes until the security model is defined.

## Acceptance criteria

- `read { path: "src/core/engine.ts", limit: 100 }` returns the first 100 lines plus a truncation note.
- A path outside the workspace, an absolute path (default policy), and a binary file return descriptive errors.
- A directory path returns a listing capped in entries.
- Missing file returns an error result; the session continues.
- Reads are bounded by time and bytes; aborting the turn cancels a read.
- Tool output is visible in the transcript/agent log (ticket 19).
- Unit tests use temp directories; no access outside them.

## Test plan

- Tool unit tests: text, empty, binary, huge (truncation/offset), directory, traversal, absolute, missing, permissions failure.
- Runtime integration: scripted model calls `read`, receives content, answers.
- Abort test: large read with an aborted signal.
- Security test: `../../etc/passwd`, symlink escape (resolve realpath and re-check), NUL bytes.

## Dependencies / notes

- Blocked by 18 (tool loop). Read-only, so it can be the first tool enabled by default for participants.
- Ticket 27 defines the writer-artifact read contract (manifest refs, snapshot-first ordering, typed errors). If the read tool exposes `andron://` artifact refs, implement them there rather than exposing `$ANDRON_HOME` paths.

## Resolution (2026-11-30)

- Added a workspace-confined `read` tool with streaming line paging for large files, offset/limit/truncation reporting, invalid-UTF-8 handling, and directory listings.
- NUL detection scans the full buffer window (caveat: NUL bytes beyond the window are not detected); per-tool timeouts are 30s and per-turn 600s, with a 256 KiB line guard.
- `fbcb27d` added paging and timeout bounds; `bb627f0` contained tool throws and stream aborts.
- Tests cover confinement, paging, truncation, encoding, directory listing, and timeout/abort paths.
- Accepted limitations: NUL beyond the scan window, O(offset) scanning, and line-based offsets that cannot resume inside a line.

Verification: verifier PASS; `bun test` 294 pass / 0 fail; `bun run typecheck` clean; read tool and turn-runner at 100.00% lines and functions; no `any`/new `as` in production changes.
