# 26 — Sidebar: show written/edited files history

- **Severity:** Low
- **Priority:** P3
- **Type:** Feature
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `e371721`
- **Area:** `src/ui/discussion/screen.ts` (roster), `src/core/engine.ts` snapshot, `src/core/export.ts`
- **Source:** "sidebar should show written/edited files history"
- **Found:** 2026-11-30

## Summary

The roster sidebar shows participants, quorum, tokens, and the Minutes block; it has no file activity because agents cannot write files yet. Once mutating tools exist (tickets 18/22), users need a compact history of which files each agent wrote or edited, in order, without opening the agent log.

## Current behavior (facts)

- Sidebar sections: PARTICIPANTS, MINUTES, hints (`src/ui/discussion/screen.ts:456-509`); no file section.
- The engine has no file-mutation record; `TranscriptMessage` carries only text/thinking (`src/core/types.ts:88-113`).
- No agent write path exists (tickets 18/22), so the history would be empty today.

## Expected

- A FILES (or CHANGES) section in the roster listing successful writes/edits:
  - workspace-relative path;
  - agent (color/glyph) and last time;
  - count of edits when a path repeats (`src/core/engine.ts ×3`);
  - `+N/−M` line counts if the tool provides them;
  - newest first, capped (e.g. 8 visible) with an indicator for hidden entries.
- Enter/click on a file opens a small detail/diff view (optional v1: path + per-agent counts + last tool).
- Failed edits are not listed (or listed dimmed with an error marker; choose one and document).
- History persists in the snapshot and appears in the completed read-only view.
- Export includes the file history summary.

## Proposed approach

1. Data model: `FileMutation { path, agentId, tool: "edit" | "write", at, additions?, deletions?, status: "ok" | "error" }`. The tool runtime (ticket 18) emits it; the engine appends to `fileMutations` (bounded, dedupe visually by path).
2. Snapshot: add `fileMutations` to `PersistedSessionState` with a default empty array (optional field, keep version 1) and sanitize.
3. UI: add a section below MINUTES (or replace part of the roster on short terminals):
   - header `FILES · N`;
   - rows `path · agent · counts`;
   - truncate paths from the left so the filename stays visible; keep within roster width;
   - keyboard focus integration optional; a `ctrl+f` overlay listing all mutations is a good fallback when the sidebar is compact.
4. Export: `## Files` section grouped by path with agent counts and the last change.

## Acceptance criteria

- A scripted turn that edits `src/a.ts` twice and writes `docs/b.md` shows two entries/counts in the sidebar, newest first, attributed to the correct agents.
- Failed mutations do not appear as successful changes.
- The history survives snapshot/restore and is visible in completed/stopped sessions.
- The roster still fits at the minimum wide width (96 cols) and compact mode shows a count or omits the section cleanly.
- Export includes the history.
- `bun test && bun run typecheck`.

## Test plan

- Engine test: fake tool runner emits two mutations; assert `fileMutations` order/content and snapshot round-trip.
- Render test/snapshot for the roster section at wide and compact widths.
- Export test.
- Manual TUI smoke with a long path list.

## Dependencies / notes

- Blocked by 18 and 22 (and optionally 23 if shell commands are counted; recommend file mutations only).
- Dedupe by path for display but keep the ordered journal for the detail view/export.
- The sidebar is already dense; consider a dedicated overlay if the section does not fit with MINUTES.

## Post-baseline notes (2026-11-30)

- Adding `fileMutations` changes `PersistedSessionState`: extend `src/adapters/session-store.ts` sanitize/validation and its tests in the same change (snapshot-schema gate); the edited adapter file must stay at 100.00% lines and functions.
- Blocked by `18` (tool runtime) and `22` (edit tool); it is the last milestone in the split listed in ticket 18.
- Sidebar render changes follow the UI changed-lines policy (behavior-test coverage for changed logic; whole-file 100% not required).
- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Sidebar file-edit history is derived from persisted `FileMutation` records; the engine, snapshot (`fileMutations`), sanitizer, and export were extended in the same change.
- Legacy snapshots without `fileMutations` restore with a top-level `[]` (transcript tool cards may still show mutations from their own records).
- Accepted limits: paths are rendered/exported raw; the hidden indicator is omitted when height allows fewer than 8 rows; no raw-ANSI attribution assertion.

Verification: verifier PASS; `bun test` and `bun run typecheck` clean; no `any`/new `as` in production changes.
