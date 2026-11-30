# 27 — Writer artifacts: reads must never return stale, empty, or wrong notes/report versions

- **Severity:** Medium
- **Priority:** P2
- **Type:** Data integrity / read contract
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `48b0683`, `609d235`
- **Area:** new artifact adapter (`src/adapters/session-artifacts.ts`), `src/ui/app.ts`, `src/core/engine.ts` restore path, future read tool
- **Source:** "read artifact sometimes doesn't work"
- **Found:** 2026-11-30

## Clarified decisions

User selected:

1. **Where:** andron session.
2. **Artifact:** Minutes notes / report files (the writer artifacts defined in ticket 17).
3. **Symptom:** wrong, empty, or stale content.

The write path does not exist yet, so this ticket defines the read contract and the ordering/reconciliation rules that prevent those failures when ticket 17 lands. It is not an upstream/OMP bug.

## Summary

A writer artifact is only useful if reading it returns exactly the committed notes or report version — never an empty file from a torn write, a previous version after a revision, another session's file, or a phantom version that the snapshot never committed. Ticket 17 specifies *what* is written; this ticket specifies *when* it becomes readable, how it is located, and how reads self-heal or fail loudly.

## Source of truth and commit order

The session snapshot is authoritative (`PersistedSessionState`); artifacts are a materialized view.

Order for every committed writer update:

1. Engine state changes (`notes`/`report` version) and emits the event.
2. The snapshot write is queued and **awaited to durability** (`SessionStore.flush()` or an explicit save-and-flush).
3. Only then materialize the artifact (atomic tmp + rename) and update the manifest.
4. Announce/expose the path only after step 3 completes.

Consequences:

- Crash after step 2, before step 3 → artifact missing. Resume reconciles it from the snapshot; a read before reconciliation heals on demand.
- Crash before step 2 → neither snapshot nor artifact reflects the change; no phantom version.
- A torn artifact file can only come from an external process or filesystem damage, not from the app; reads still validate and heal from the snapshot.

Do not reverse this order (artifact first) without changing the source of truth. If artifacts become authoritative, resume must compare and prefer them, which reintroduces uncommitted-write ambiguity.

## Artifact layout and manifest

Ticket 17 layout, plus a manifest as the only locator:

```text
<project-dir>/<session-id>/
  manifest.json
  notes/round-01.md
  report/v1.md
  report/v2-after-<reviewer-id>.md
  final.md
```

Manifest (atomic write, validated on load):

```json
{
  "version": 1,
  "sessionId": "…",
  "cwd": "/abs/workspace",
  "updatedAt": 0,
  "notes": [
    { "round": 1, "path": "notes/round-01.md", "savedAt": 0, "bytes": 123, "sha256": "…" }
  ],
  "reports": [
    { "version": 2, "after": "Ada", "afterId": "ada", "path": "report/v2-after-ada.md", "savedAt": 0, "bytes": 456, "sha256": "…" }
  ],
  "final": { "version": 2, "path": "final.md", "savedAt": 0, "sha256": "…" }
}
```

Rules:

- Readers resolve by `{ kind, round|version }` through the manifest, never by scanning filenames or `mtime`.
- Reviewer display names may collide; paths include the reviewer id (and a numeric suffix if still colliding) so two revisions cannot overwrite each other.
- `final.md` exists only for a completed session (or a stopped session if explicitly chosen); absence is not an error.
- A corrupt/missing manifest is rebuilt from the snapshot (same records: `notesHistory`, `reportHistory`).

## Read API

Add to the artifact adapter:

```ts
export type ArtifactRef =
    | { kind: "notes"; round: number }
    | { kind: "report"; version: number }
    | { kind: "final" };

export interface SessionArtifacts {
    read(sessionId: string, ref: ArtifactRef): Promise<{ text: string; path: string; savedAt: number }>;
    reconcile(state: PersistedSessionState): Promise<void>;
    remove(sessionId: string): Promise<void>;
}
```

`read` algorithm:

1. Validate `sessionId` (`[A-Za-z0-9-]+`), resolve the session directory, reject traversal/symlink escape.
2. Load and validate the manifest; if missing/corrupt, `reconcile(state)` and retry once.
3. Verify `manifest.sessionId === sessionId` and that the requested ref exists in the snapshot-derived records. Refuse to read an entry the snapshot does not contain (orphan/phantom).
4. Read the file; verify non-empty, byte count, and SHA-256 against the manifest.
5. On missing/empty/mismatch: re-materialize that single entry from the snapshot, re-verify, retry once.
6. If the snapshot has no such round/version or the heal fails: return a typed error (`not_found`, `stale`, `unreadable`, `empty`, `ambiguous`) with the expected path. Never return the corrupt text and never silently fall back to another version.
7. No long-lived cache; every read resolves the manifest. UI panes read in-memory engine state, not files, so they cannot go stale.

Reconciliation (`reconcile`):

- Write every notes/report entry present in the snapshot that is missing or mismatched (atomic).
- Move files/entries not present in the snapshot to `orphaned/` (prefer quarantine over deletion) and remove them from the manifest; never expose them to reads.
- Rebuild the manifest atomically after the files.
- Called on session open/resume before listing artifacts and before exposing paths, and on manifest corruption.

## Preventing the three symptoms

| Symptom | Cause addressed |
| --- | --- |
| **Empty** | Writer empty/whitespace output is already a runner error; never materialize it. Reads reject zero-byte/hash-mismatched files and heal from the snapshot. |
| **Stale** | Snapshot-first commit order; reconciliation on resume; manifest version selection; no `mtime`/directory scanning; no file-backed UI cache. |
| **Wrong** | Manifest + snapshot cross-check; session-scoped directory and `sessionId`; reviewer-id filenames; orphan quarantine; path confinement. |

Additional UI rules:

- The report pane shows `engine.report`/`reportHistory` (memory). After a revision, the next render shows the new version; do not cache by file path or length alone.
- When a file path is surfaced (notice, "open artifact" affordance), it is surfaced only after the artifact write and manifest update complete; if healing fails, show the in-memory text and a warning instead of a dead path.
- The future read tool (ticket 21) uses this adapter and returns typed errors as tool results; it must not expose `$ANDRON_HOME` paths outside the session or read across sessions.

## Failure reporting

- Typed `ArtifactReadError` with code, session id, ref, and expected path; no raw filesystem errors leaking absolute paths to agents.
- UI: warning + fallback to the in-memory pane.
- Tool: error result telling the model the artifact is unavailable (do not fabricate content).
- Log the heal/orphan actions for debugging (no content).

## Acceptance criteria

- Reading `{ notes, round: 1 }` after round 1 returns text byte-identical to `engine.notes` at commit time.
- Reading `{ report, version: 2 }` returns v2 after a revision; v1 still returns v1; `{ report, version: 3 }` before it exists returns `not_found`.
- `final` is absent until completion; after completion it matches the approved version.
- Simulated crash after snapshot durability but before artifact write: on resume, reconcile materializes the file; read succeeds and is byte-identical.
- Simulated torn/zero-byte artifact with a valid snapshot: read heals and returns the snapshot text; if healing fails, a typed error is returned (never empty text).
- Artifact present but not in the snapshot: read returns `not_found`; reconcile quarantines it.
- Two reviewers with the same display name produce two distinct report files and manifest entries; neither overwrites the other.
- A read during a concurrent write returns either the complete previous version or the complete new version (atomic rename), never a partial.
- Cross-session reads and path traversal are rejected.
- Notes writer failure leaves the previous artifact readable and unchanged.
- Corrupt manifest is rebuilt; reads still work.
- `bun test && bun run typecheck`.

## Test plan

- Adapter tests with `mkdtemp`: write/read exactness for all refs; empty refusal; hash mismatch; corrupt manifest; duplicate reviewer names; traversal; cross-session; quarantine; remove.
- Crash simulations: (a) file missing + snapshot present → heal; (b) orphan file + snapshot absent → not readable/quarantined; (c) stale tmp file ignored.
- Concurrency: write new version while reading old; parallel reads.
- Integration: engine events → snapshot-flush → artifact write → read; resume reconciliation.
- UI: render report pane after a revision (in-memory), and path announcement only after write.
- When ticket 21 lands: read tool returns typed errors and never reads outside `$ANDRON_HOME/sessions/<project>/<id>/`.
- `bun test && bun run typecheck`.

## Dependencies / notes

- **Blocked by 17** (write path, layout, manifest). This ticket adds ordering, reconciliation, and read reliability.
- Ticket 02 (cursor/message save ordering) for the analogous snapshot invariant.
- Ticket 21 (read tool) for agent-facing reads; define refs through the adapter, not by exposing `$ANDRON_HOME` paths.
- No `artifact://`/`local://` scheme is introduced. If an agent-facing URI is desired, define a session-scoped scheme (e.g. `andron://report/v2`) in ticket 21 with this adapter as the resolver.
- Ticket 14 (writer usage) is independent; ticket 17 must not write empty usage or empty artifacts.

## Post-baseline notes (2026-11-30)

- `17` is the write prerequisite (layout, manifest, commit ordering); implement the pair together.
- The read adapter is `src/adapters/**`: the whole edited file must reach 100.00% lines and functions.
- UI fallback/announcement behavior follows the UI changed-lines policy (behavior-test coverage for changed logic; whole-file 100% not required).

## Resolution (2026-11-30)

- `read(state, ref)` cross-checks the snapshot, validates manifest/hash/size/non-emptiness, performs a one-shot heal, and returns typed errors; orphan, cross-session, and traversal requests are rejected.
- `609d235` adds symlink confinement for sessions/project/session/subdirectories; delete rejection is swallowed, and dedupe keys are namespaced by session id.
- An expected report path is exposed; because `ReportVersion` carries no reviewer id, version prefixes keep paths unique (accepted deviation).
- Accepted low-severity notes: length-based dedupe markers, TOCTOU, manifest symlink hardening, and no direct tests for report-path/subdir symlinks.

Verification: the read adapter is `src/adapters/**` and reaches 100.00% lines and functions. Verifier PASS; `bun test` and `bun run typecheck` clean.
