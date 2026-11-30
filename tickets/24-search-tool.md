# 24 — Add search tools (`grep` content search + `glob` file search)

- **Severity:** Medium
- **Priority:** P2
- **Type:** Feature
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `7d18530`, `4c2ac17`
- **Area:** new `src/adapters/tools/search.ts`, `src/adapters/topic-files.ts` (reuse walk/skip rules)
- **Source:** "search tool (ala oh-my-pi)"
- **Found:** 2026-11-30

## Summary

Agents cannot search the workspace. The only file discovery today is the mention picker's walker (cap 5,000 files, depth 12, skips dependency/build/hidden dirs) and the user's manual `@` selection. A search tool should expose two primitives: content search by regex (grep) and file search by glob, both workspace-scoped with the same ignore rules.

## Current behavior (facts)

- `walk`/`listMentionFiles` in `src/adapters/topic-files.ts:22-46` walks for the picker only; it has no content matching and is not exposed to agents.
- Skip set: `.git`, `.hg`, `.svn`, `node_modules`, `.direnv`, `dist`, `build`, `.next`, `.nuxt`, `target`, `venv`, `.venv`, `__pycache__`; hidden entries skipped except `.env.example`.
- No tool runtime (ticket 18).
- OMP provides `GrepTool` (`node_modules/@oh-my-pi/pi-coding-agent/src/tools/grep.ts:561`) and a glob tool (`src/tools/glob.ts`), with result limits and formatting.

## Expected

- `grep { pattern, path?, glob?, case_sensitive?, limit? }`:
  - regex (or literal option) content search;
  - returns `path:line: text` matches, grouped by file, capped globally and per file;
  - skips binary files, ignored dirs, and optionally honors `.gitignore`;
  - reports the number of files scanned and whether results were truncated.
- `glob { pattern, path? }`: returns workspace-relative paths, capped, sorted, with the same ignore rules.
- Both run under the session `cwd`; absolute/parent paths rejected.
- Time and result caps; abortable; errors (invalid regex) returned as tool results.
- Read-only tools, safe to enable by default (still subject to ticket 20 policy).

## Proposed approach

1. Prefer `rg` (ripgrep) when available:
   - `rg --json` or `--vimgrep` for content search; `--files`/`--glob` for file search;
   - pass `--glob '!node_modules/**'` etc. or rely on `.gitignore` plus explicit excludes;
   - enforce `--max-count`, `--max-filesize`, timeout, and a hard output cap;
   - fall back to a JS walker when `rg` is absent (Bun `Glob` + `readFile` with caps).
2. If reusing OMP `GrepTool`, provide the required context; otherwise implement the adapter on pi-ai's `Tool` interface using the existing walker/skip rules and `Bun.Glob`.
3. Output format: keep it model-friendly and compact; include a truncation footer with the suggested next query (e.g. narrower glob) rather than dumping 10k lines.
4. Reuse `listMentionFiles` skip rules to keep picker/search behavior consistent; document any divergence (gitignore handling).

## Acceptance criteria

- `grep { pattern: "TODO", glob: "src/**/*.ts" }` returns capped `path:line: text` matches and a truncation indicator when capped.
- `glob { pattern: "**/*.test.ts" }` returns relative paths only, no ignored dirs.
- Binary files and huge files are skipped; invalid regex yields a descriptive error result.
- Traversal/absolute paths are rejected; symlink escapes are not followed outside the workspace.
- Search completes within the timeout or returns a partial-with-warning result; abort cancels it.
- Results feed back into the model and are visible in the transcript/agent log (ticket 19).

## Test plan

- Fixture workspace with nested dirs, ignored dirs, binary file, CRLF, unicode: grep/glob expected outputs, caps, truncation, invalid regex, symlink escape.
- No-`rg` fallback parity test (if implementing both paths).
- Timeout/abort test on a large fixture.
- Integration: scripted model searches, reads the matched file, answers.

## Dependencies / notes

- Blocked by 18. Read-only; can ship alongside the read tool.
- Performance: do not walk the entire repo in JS on every call when `rg` is present; cache nothing between turns to avoid stale results.
- The user said "search tool"; this ticket intentionally covers both content and filename search because OMP exposes `grep` and `glob` separately.

## Resolution (2026-11-30)

- Added read-only `grep`/`glob` tools with workspace realpath confinement and a hidden/SKIP_DIRS-aware walker; explicit ignored roots are rejected (`4c2ac17`).
- Caps: 200 global matches, 20 per file, 1 MB file size, 5k files, depth 12. Supports CRLF, literal, case, and glob filters; binary/invalid-UTF-8/large/unreadable files are skipped; abort and a 5s timeout are honoured.
- `App` registers both tools.
- Accepted low limits: an explicit direct file named like a SKIP_DIRS entry (e.g. `build`, `dist`) is over-rejected; `.env.example` directory-exception edge; glob filters match workspace-relative paths even with `path`; `.gitignore` is not honored (optional); JS regex backtracking can block (timeout only between lines/files).

Verification: verifier PASS; `bun test` 369 pass / 0 fail; `bun run typecheck` clean; search at 100.00% lines and functions; no `any`/new `as` in production changes.
