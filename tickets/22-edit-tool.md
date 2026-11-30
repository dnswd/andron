# 22 — Add `edit` (and companion `write`) tools

- **Severity:** High
- **Priority:** P1
- **Type:** Feature (mutating)
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `5a9fe29`
- **Area:** new `src/adapters/tools/edit.ts`, `src/adapters/tools/write.ts`, policy in 18/20
- **Source:** "edit tool (ala oh-my-pi)"
- **Found:** 2026-11-30

## Summary

Participants cannot modify files. The requested `edit` tool is the first mutating capability and carries the most risk: it must be off by default, confined to the workspace, precise rather than blind, and recorded for the sidebar history (ticket 26) and export. A `write` companion is needed to create new files; without it, edits to new paths fail.

## Current behavior (facts)

- No tool runtime (ticket 18); no file writes anywhere in `src/` outside `~/.andron` stores.
- The app writes only config/sessions/export (`src/adapters/config-store.ts`, `src/adapters/session-store.ts`, `src/ui/discussion/screen.ts:345-367`).
- OMP provides `EditTool` (`node_modules/@oh-my-pi/pi-coding-agent/src/edit/index.ts:383`) and `WriteTool` (`src/tools/write.ts:540`), both `AgentTool`s with their own edit store/hashline machinery.

## Expected

- `edit` applies a precise replacement (`old_string` → `new_string`) to an existing text file:
  - requires the old text to match exactly once (or with an explicit `replace_all`);
  - preserves line endings/encoding for the edited region;
  - rejects binary/oversized files;
  - returns a compact diff (lines added/removed, hunks) as the tool result;
  - writes atomically (tmp + rename) or via a mutation queue to avoid concurrent clobbering.
- `write` creates/overwrites a file with explicit content, with the same path/size/binary guards.
- Paths are workspace-relative by default; absolute/traversal/symlink escapes are rejected (resolve realpath and re-check).
- The tool is only present when the agent's allowlist includes it (tickets 18/20); the Minutes writer is denied by default.
- Every successful mutation is recorded (path, agent, tool, time, +/− lines, diff summary) for ticket 26 and the session export.
- Failed edits return a clear error to the model (no match, multiple matches, stale hash, path outside workspace) and change nothing.

## Proposed approach

1. Evaluate reusing OMP `EditTool`/`WriteTool`:
   - Pros: hashline/auto-repair, file recorder, conflict detection, remote mirrors.
   - Cons: requires `AgentToolContext`/`ToolSession`/edit-store scaffolding; likely more machinery than a standalone harness needs.
2. If reusing is too heavy, implement a minimal tool on pi-ai's `Tool` interface:
   - schema: `{ path, old_string, new_string, replace_all? }` for edit; `{ path, content }` for write;
   - read → count matches → replace → atomic write;
   - compute a line diff for the result and the journal;
   - serialize mutations per path with an in-process queue (`file-mutation-queue` pattern).
3. Security: default deny; no path outside cwd; reject symlinks that resolve outside; cap file size (e.g. 2 MiB edit, 512 KiB write); refuse `.git/` internals and `~/.andron` unless explicitly allowed.
4. Approval (optional): an interactive confirm before the first write per session/agent, with an "allow for this session" grant. Do not block the agent loop silently.
5. Journal: emit a `FileMutation` record to the engine/tool event stream; ticket 26 renders it.

## Acceptance criteria

- Editing a unique string inside a temp workspace succeeds; the model receives a diff summary; the file content is exactly changed.
- A non-matching or multi-matching `old_string` fails without writing and explains how to disambiguate.
- `write` creates a new file and overwrites an existing one only when requested; content is byte-exact.
- Traversal, absolute paths, symlink escapes, binary files, and oversized files are rejected.
- Concurrent edits to the same path in one turn do not lose writes (serialized).
- Mutation records appear in the sidebar history (26) and export; a failed edit records nothing.
- The tool is absent from a non-allowlisted agent's definitions.
- `bun test && bun run typecheck`.

## Test plan

- Tool unit tests with `mkdtemp`: unique replace, replace_all, no match, multiple matches, CRLF preservation, unicode, empty new_string (delete), write new/overwrite, traversal/symlink/binary/size limits, concurrent queue.
- Runtime integration: scripted model calls edit then reads the file back via the read tool.
- Persistence: tool records after snapshot/restore.
- Manual smoke in a scratch repo; verify `git diff` matches the tool result.

## Dependencies / notes

- Blocked by 18 (loop) and 20 (permissions). Read tool (21) is useful for verifying.
- Ticket 26 consumes the mutation journal; ticket 19 displays the call blocks.
- Do not enable mutating tools by default. Prompt injection via topic/mentions is a real threat once writes are possible.

## Resolution (2026-11-30)

- Added confined, atomic `edit` and `write` specs: absolute/traversal/`.git`/symlink/realpath escapes are rejected, with size caps, UTF-8/binary handling, exact-match uniqueness and `replace_all`, tmp+fsync+rename at mode 0600, and a per-path queue.
- Diffs are bounded (LCS only up to 4M cells); `FileMutation` records are agent-stamped, persisted, sanitized, and exported.
- `App` registers `read`/`edit`/`write`, classifying the mutating tools with mutating risk.
- Accepted low limits: a failed write can leave a `.tmp`; abort mid-write still commits; writes require an existing parent; no explicit `~/.andron` refusal; the sanitizer does not enforce non-negative integer counts or path confinement (display-only); 0600 replaces the original file mode.

Verification: verifier PASS; `bun test` 369 pass / 0 fail; `bun run typecheck` clean; edit/core/pi-runner/session-store/export at 100.00% lines and functions; no `any`/new `as` in production changes.
