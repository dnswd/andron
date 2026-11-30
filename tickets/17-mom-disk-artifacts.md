# 17 — Write Minutes notes and report versions to disk as artifacts

- **Severity:** Medium
- **Priority:** P2
- **Type:** Feature
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `48b0683`, `609d235`
- **Area:** `src/adapters/`, `src/core/engine.ts` (events), `src/ui/app.ts`, `src/ui/discussion/screen.ts`
- **Source:** "minute agent should've write notes and report directly to disk as artifact"
- **Found:** 2026-11-30

## Summary

Notes and report versions live only in memory and in the session JSON snapshot. The only way to get them as files is the manual `ctrl+s` export, which writes one Markdown file at the end. Users want the Minutes writer's work materialized on disk as it is produced: one file per notes update and one per report draft/revision, without pressing anything.

## Current behavior

- `DiscussionEngine` holds `notes`, `notesHistory`, `report`, `reportVersion`, `reportHistory` (`src/core/engine.ts:76-84`) and persists them in the session snapshot (`:180-215`).
- `SessionStore.save` writes a single `<session-id>.json` per folder; it does not split out artifacts (`src/adapters/session-store.ts:50-110`).
- Export is manual: `ctrl+s` → `buildSessionMarkdown` → `./andron-<slug>-<timestamp>.md` (`src/ui/discussion/screen.ts:345-367`).
- No automatic files are written for rounds or report versions.

## Expected

- After each successful notes update, a notes artifact exists on disk containing exactly that text.
- After the v1 draft and after every revision, a report artifact exists for that version.
- Artifacts are discoverable (print path in a notice/status; link from the session browser/report pane).
- Writes are crash-safe (tmp + rename) and idempotent for a given version.
- Writer failures do not crash the session; a write failure produces a visible warning but the in-memory session continues.
- The snapshot remains the source of truth for resume; artifacts are derived.

## Proposed approach

1. New adapter `createSessionArtifactStore(homeDir)`:
   - Root: `~/.andron/sessions/<project-slug>-<hash>/<session-id>/` (share `projectKey` with `session-store.ts`, currently private — export it).
   - Layout:
     - `notes/round-01.md`, `round-02.md`, …
     - `report/v1.md`, `v2-after-Ada.md`, … (sanitize reviewer names; use the `after` field from `ReportVersion`)
     - `final.md` when the session completes (copy of the approved version)
     - optional `manifest.json` with timestamps/versions for listing.
   - Atomic write (`.tmp` + `rename`), mode `0600`, serialized queue per session (or reuse the store's chain).
2. Wire in `App.#attach`:
   - Subscribe to engine events (`notes`, `report`) in addition to `onStateChange` (or extend `onStateChange` payload), and write artifacts.
   - Notes: use `events: { type: "notes", text }`; need the round number — include it in the event or derive from `notesHistory.length`. Prefer extending the event with `round`.
   - Report: `{ type: "report", text, version }` already exists; write on each emit. Revision emits `report` with the new version (`engine.ts:652-655`).
   - Finalize: on `completed`, copy `report` to `final.md`; on `stopped`, leave versions and optionally write `final.md` with a stopped marker.
   - Commit order (ticket 27): await `sessions.flush()` for the corresponding snapshot save before writing the artifact, and update the manifest after the file rename. Never expose a path before both complete.
3. Deletion: extend `SessionStore.delete` (or the artifact store) to remove the session directory so notes/report files do not outlive the session.
4. Export: `ctrl+s` can either remain the portable single-file view or become a wrapper that references the artifact directory; do not remove the existing export contract.
5. Core stays I/O-free (ticket 05): the engine only emits events; `App` writes.

Path decision: keep artifacts under `$ANDRON_HOME` (consistent with sessions, no workspace pollution). If users expect files next to the project, make the root configurable (`ANDRON_ARTIFACTS`/config setting) rather than changing the default silently.

## Acceptance criteria

- A two-participant session with one notes update and one revision produces:
  - `notes/round-01.md` equal to the notes text;
  - `report/v1.md` and `report/v2-after-<reviewer>.md` equal to the respective report texts;
  - `final.md` on completion.
- `manifest.json` (if implemented) lists versions and timestamps and survives a restart.
- Artifacts are written before the process exits; a crash mid-write leaves the previous file intact.
- Resuming does not create duplicate files for the same round/version (overwrite by version is acceptable).
- Deleting a session removes its artifact directory.
- A write failure shows a warning and does not stop the discussion.
- `bun test` uses a temp home; no writes to the real `~/.andron`.

## Test plan

- Adapter tests with `mkdtemp`: write notes/report versions, assert content, atomicity (no `.tmp` left), idempotent overwrite, delete.
- App/engine integration test: drive a scripted session with a fake artifact store injected into `App` (or subscribe directly), assert calls for every notes/report event.
- Crash simulation: pre-create a stale `.tmp`; ensure it is ignored/cleaned and the target stays consistent.
- `bun test && bun run typecheck`.

## Dependencies / notes

- Ticket 02 (snapshot ordering) for consistency between in-memory events and saved state.
- Ticket 14 (writer usage) is independent but both touch writer accounting.
- Ticket 16 (clarified): the writer revises after every review; only revisions that change the draft bump `reportVersion` and emit `report`. No-op revisions must not create or overwrite an artifact.
- Ticket 27 specifies commit ordering and the read contract (manifest, reconciliation, typed errors); implement together.

## Post-baseline notes (2026-11-30)

- Pair with ticket 27: 17 owns the write path/layout/manifest; 27 adds the read contract and reconciliation.
- The session snapshot must be durable before the artifact write (use the resolved ticket 02 ordering); the artifact is derived, never the source of truth.
- No-op revisions (ticket 16) create no version artifact.
- UI path announcement follows the UI changed-lines policy; adapter/artifact code is `src/adapters/**` and must remain at 100.00% lines and functions for the edited file.
- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Artifacts are laid out under `$ANDRON_HOME/sessions/<projectKey>/<sessionId>/`: `notes/round-<n>`, `report/vN[-after]`, a `final` copy only for completed sessions, and a manifest. `projectKey` is exported for reuse.
- Persistence is snapshot-first (save → flush → sync) with `App`/`index` wiring; writes use atomic tmp + fsync + rename, and the report pane shows the artifact directory.
- Empty/no-op/duplicate events create no artifact; orphaned files are quarantined, and deletion plus flush are supported.
- The security/lifecycle fix `609d235` confines symlinks for sessions/project/session/subdirectories and resets persistence state.

Verification: adapter files are `src/adapters/**` and reach 100.00% lines and functions; tests cover layout, atomicity, orphan quarantine, and deletion. Verifier PASS; `bun test` and `bun run typecheck` clean.
