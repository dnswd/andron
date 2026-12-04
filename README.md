# andron

Standalone multi-agent discussion harness. Participants speak in a fixed order over a shared public transcript; a dedicated Minutes writer keeps private per-round notes; the session ends when every participant reaches quorum; the report is then reviewed interleaved with revisions until every participant approves the same draft.

The UI is built directly on `@oh-my-pi/pi-tui` — the same renderer and component library as OMP's Agent Hub — so the roster, live speaker highlight, spinners, modals, and transcript scrolling share OMP's terminal behavior.

## Requirements

- [Nix](https://nixos.org) with flakes enabled (dev shell provides Bun).
- OMP credentials for at least one provider. Models come from OMP's model registry (`~/.omp/agent`), so an existing `omp /login` is enough.

## Run

```sh
nix run          # build and launch the app in one step
```

For development:

```sh
nix develop
bun install
bun start
```

With direnv, `direnv allow` in this directory activates the dev shell automatically.

## Experience

### Setup screen

```
◈ ANDRON setup · multi-agent discussion harness
──────────────────────────────────────────────
TOPIC
  Design a zero-downtime multi-region migration plan
PARTICIPANTS
▸ Architect anthropic/claude-sonnet-4-5 · high
  Pragmatist openai/gpt-5 · medium
MINUTES WRITER
  Minutes anthropic/claude-haiku-4-5 · no thinking
SETTINGS
  rounds 6 · report passes 4 · steering interrupt · 4096 tokens/turn
──────────────────────────────────────────────
↑↓ select · enter/e edit · a add · d delete · m minutes · t topic · s settings · r run · q quit
```

`a` / `e` open a participant form (name, model picker with fuzzy filter, thinking level, tools, system prompt). The thinking selector exposes only the model's supported ladder; the effective level is clamped for display and before every request, and saving the participant form normalizes the stored level. `m` assigns the Minutes writer (thinking is forced off; its form exposes the same tools picker, defaulting to none). `t` opens a multi-line topic editor. `s` edits round caps, report-pass caps, steering behavior, and per-turn output cap.

In the topic editor, typing `@` opens an inline completion popup anchored in the editor; keep typing to filter the workspace file list in place (it ignores `node_modules`, `.git`, build dirs, and hidden files). `↑↓` / `tab` / `enter` accept and insert `@path` (quoted when the path contains spaces), and `esc` dismisses the popup without changing the buffer. The editor soft-wraps long lines, keeps the caret visible, and accepts bracketed paste with line breaks preserved. `ctrl+o` opens the current buffer in `$VISUAL` / `$EDITOR` (a missing editor shows a warning; cancelling leaves the buffer unchanged), `ctrl+s` saves, and `esc` cancels. Mentions are resolved when a **new** session starts: file contents are appended to every prompt as `<file path="…">` blocks under `REFERENCED FILES`, while the topic itself stays clean. Limits: 64 KiB per file, 256 KiB total, text only, workspace-relative; absolute paths, traversal, binaries, or a missing path-looking mention block the start with a setup error. Mentioned files are captured in the session snapshot, so a resumed session does not re-read them.

The `Prompt` field opens the same multi-line editor for that speaker's extra system instructions (paste, soft wrap, and `ctrl+o` work there too). They are prepended to the canonical system prompt for participants, reviewers, and the Minutes writer; the protocol rules (quorum tags, approval format, writer constraints) remain appended, so custom instructions cannot remove the state machine's contract.

Instead of retyping instructions, press `f` on the `Prompt` field to open a floating prompt-library picker over the participant form:

- directory: `~/.andron/prompts/` (or `$ANDRON_HOME/prompts`);
- accepted files: `.md` and `.txt`, max 16 KiB, referenced by basename only;
- the file is re-read at every **new** session start, so external edits apply without touching the harness (a resumed session keeps its snapshot);
- `x` unlinks the file; `enter` on a linked prompt opens the file content for one-off inline editing — saving detaches the link;
- a missing file blocks the start with a visible setup error.

A `⎘` marks file-linked prompts and `✎` marks inline prompts in the setup roster. Links persist in `~/.andron/config.json`; resolved text is captured in the session snapshot.

### Discussion screen

Wide terminals show the participant roster beside the transcript. The current speaker is called out with a spinner and a highlighted row; quorum votes, report approvals, token usage, elapsed time, and cost update live. During reporting the roster also shows the turn order (`Minutes → Ada → Minutes → Bob`) with the current actor highlighted, and the header adds a `pass N/M` review-pass counter alongside the discussion round.

```
◈ ANDRON ⠹ discussion · round 2 · quorum 1/3 · report v1      03:12 · 42.1k tok · $0.0812
  Design a zero-downtime multi-region migration plan
──────────────────────────────┬────────────────────────────────────────────
PARTICIPANTS                  │ Architect · discussion · 14:02
1/3 quorum · 42.1k tok        │   The migration should start with logical replication…
▸⠹ Architect  Q ✓ report      │
    anthropic/claude-… · high │ Pragmatist · discussion · 14:03
› ○ Pragmatist —              │   Logical replication is a good start, but…
    openai/gpt-5 · medium     │
○ ◉ Scribe —                  │ ⠹ Minutes · thinking…
    anthropic/haiku… · notes  │
                              │
MINUTES                       │
● Scribe                      │
    report v1                 │
──────────────────────────────┴────────────────────────────────────────────
  > steer the discussion…  enter sends · ctrl+j newline
tab roster · pgup/pgdn scroll · ctrl+n minutes · ctrl+r report · ctrl+s export · ctrl+q quit
```

Keys:

| Key | Action |
| --- | --- |
| `tab` / `esc` | Toggle roster focus (roster: `↑↓`/`j k`, `enter` details, `n`/`r` panes) |
| `pgup` / `pgdn` | Scroll the transcript; `shift+↑` / `shift+↓` scroll 5 rows |
| Wheel | Scroll the transcript (or the open notes/report/agent-log pane); wheel-up stops tail-follow, scrolling back to the bottom resumes it |
| `home` / `end` (roster focused) | Jump transcript to top / tail |
| `ctrl+n` | Private Minutes pane |
| `ctrl+t` | Per-speaker agent log (reasoning + full output, including MoM history) |
| `ctrl+r` | Report pane (opens automatically on completion) |
| `ctrl+g` | Selected participant details |
| `alt+g` | Toggle the shell approval guard for this session (host commands run without approval while off) |
| `alt+p` | Pause/resume the session; the interrupted step re-runs on resume |
| `ctrl+s` | Export the session to `./andron-<topic>-<timestamp>.md` |
| `ctrl+q` | Stop/quit confirmation |
| `ctrl+c` | Stop a running session and quit; a paused session quits and stays resumable |

Mouse capture is enabled so the wheel can scroll during a streaming turn. That claims the terminal's pointer events; hold **Shift while dragging** to select and copy text with the terminal's native selection.

### Tools

Tools are opt-in per speaker in the setup tool picker; participants and the Minutes writer start with **no tools**, and each can be granted a subset explicitly. Unavailable configured tool names are dropped when a request is built. The build exposes `read`, `grep`, and `glob` (read-only), `edit` and `write` (mutating, workspace-confined), `shell` (`host` risk, disabled unless explicitly enabled), `ask` (`interactive`), `reopen-discussion` (`mutating`: during report review, returns the session to discussion and stales every quorum vote so an undiscussed point can be covered), and — only when a CDP endpoint is configured — `browser` (`network` risk). Separately, the Minutes writer always has a built-in `edit-report` tool (the same `old_string`/`new_string`/`replace_all` semantics as `edit`) while revising the report, so it edits the draft in place instead of re-emitting it; it is not part of the per-speaker picker.

Within one turn, tool calls execute in a loop until the model stops calling them; there is no per-turn tool-step cap and no wall-clock turn timeout by default. A per-tool timeout returns a tool error to the model and the turn continues; Stop/steer is the only way to end a turn that cannot make progress.

`ask` presents a model-written HTML form in the discussion screen using the same native form component as OMP: context blocks, fieldsets, radios, checkboxes, selects, text inputs, textareas, option notes, an automatic "Other" answer, validation, and the same key hints. A form cannot run scripts or draw its own buttons; the UI owns Submit and Cancel. The form stays open for up to 30 minutes before the ask times out. The user's submitted values return to the asking agent as JSON. After a submit, the **complete question** — context, every field question, and every option, selected and unselected, with selections marked `[x]` — is published to the public transcript exactly once as a `[USER ANSWER]` message, followed by option notes. Every other participant and the Minutes writer sees it on their next turn; cancelling publishes nothing. The form is model-authored and therefore untrusted input, like any other agent output.

`shell` runs commands with `/bin/sh -c` on the host, in the session workspace, non-interactively and without a TTY. It inherits the user's environment and is **not sandboxed**: commands can read or modify anything the user can, and prompt injection from the topic, attachments, another agent, or a command's own output can induce execution. Enable it only for agents you trust with host access.

The working directory is workspace-relative and confined; absolute paths, traversal, and symlink escapes are rejected. Commands default to a 30 s timeout (100 ms minimum, 5 min maximum), each output stream is capped at 64 KiB with an explicit truncation marker, and a non-zero exit is a normal result. Timeout or abort terminates the whole process group (SIGTERM, then SIGKILL), so no child process is left running. Only POSIX shells are supported.

Before running an unapproved command, the discussion screen shows the exact command, cwd, and timeout and asks for approval: `a` allows once, `s` allows that exact command in that cwd for this session, and `d`/`esc` denies it; `ctrl+c` stops and quits. Denial returns a tool error and never spawns a process. `alt+g` toggles the guard for the current session: while it is off, unapproved host commands run without prompting and the header shows `shell guard OFF`; each new or resumed session starts with the guard on.

Set `ANDRON_CDP_URL` (for example `http://127.0.0.1:9222`) to expose the `browser` tool in the setup picker. Attach-only: andron does not launch Chromium; start Chrome/Chromium yourself with `--remote-debugging-port=9222` or point at another DevTools endpoint. Each agent (every participant and the Minutes writer) gets its own tab per session, created lazily on that agent's first browser call and reused on later turns; one agent navigating, clicking, or evaluating cannot change another agent's tab. The tool supports `navigate` (waits for `document.readyState`, then returns a compact URL/title/innerText snapshot), `snapshot`, `click`, `type`, and `eval`. Screenshots and downloads are not supported in this build. Results are text-only and size-capped.

Page content is **untrusted input** and can contain prompt-injection text; snapshots and eval output are wrapped in explicit untrusted-content delimiters. `browser` also has network egress: navigating fetches whatever URL the agent selects, and the CDP endpoint itself must be trusted (it can control the browser). Every agent's tab is closed on session return, session end, and app quit; tool permissions are not a sandbox. Tabs share the attached browser profile, so cookies and origin storage are common to all agents even though page state is per tab.

### Steering

Typing in the composer appends a `USER STEERING` message to the public transcript. With `steering interrupt` (default) the in-flight turn is aborted and re-run with the steer visible; the speaking order continues from the same participant. With `steering queue` the in-flight turn finishes first. Either way, quorum votes and report approvals reset, because every participant must re-evaluate the new direction; no early round exit can occur until every participant has voted again.

### Agent log

`ctrl+t` (or `t` while the roster is focused) opens a per-speaker log instead of mixing everyone into the main thread:

- a participant's log shows every turn that speaker produced, with the reasoning summary and the complete public reply/review, in order;
- `←→` switches speakers, including the Minutes writer;
- the Minutes writer's log shows every notes update per round and every report draft/revision (`v1`, `v2 · after Pragmatist`, …), not just the latest report; each writer attempt is journaled with its status (`ok`, `no-change`, or `error`) and tool calls, including no-op and failed revisions;
- tool calls render as one compact status line in the transcript and live tail, like OMP's collapsed tool card; this log carries their full arguments and output instead of piling previews into the transcript;
- the live turn interleaves reasoning, tool calls, and streamed text in the order they occurred; the committed message groups the turn's reasoning, calls, and final text;
- if the selected speaker is currently generating, the live reasoning/text stream appears at the tail of their log.

The log is user-facing only. Reasoning is stored on the message for the UI and Markdown export; prompt builders serialize `content` only, so no participant, the Minutes writer, or report reviewer ever receives another agent's reasoning. A message's `thinking` is never included in `renderTranscript()`.

### Sessions and crash recovery

Sessions are scoped to the folder they ran in: `~/.andron/sessions/<folder-slug>-<hash>/<session-id>.json` (or `$ANDRON_HOME/sessions/...`). A folder's list is unaffected by sessions in other folders.

On startup, if the current folder has saved sessions, a session browser lists them newest first:

- `enter` opens the selected session. `discussion`/`reporting` sessions resume at the saved step; a turn that was in flight is re-run, committed messages are kept, and no committed message is duplicated. `completed`/`stopped` sessions open read-only with transcript, agent logs, minutes, report, export, and crash-safe history intact.
- `f` forks the selected session into a new one with the same history and a fresh id, then continues it from the saved step — even a `stopped`/`completed` session that would otherwise open read-only. The original is left intact, so you branch instead of overwriting.
- `n` starts a new session (saved sessions are kept); `d` twice deletes the selected one; `q` quits.

State is written durably after every committed change: messages, notes, report versions, quorum votes, approvals, and the exact step cursor. Writes are serialized, fsynced, and atomically renamed, so a crash or power loss leaves either the previous consistent step or the new one — never a torn file. The pre-folder single-session file is migrated into the current folder once.

### Writer artifacts

The Minutes writer's committed output is also materialized under `$ANDRON_HOME/sessions/<folder-slug>-<hash>/<session-id>/` (same folder/root as the JSON snapshot):

```text
manifest.json
notes/round-01.md
report/v1.md
report/v2-after-<reviewer>.md
final.md            # completed sessions only
orphaned/           # files the snapshot no longer contains
```

The session snapshot is authoritative. Every save is durable before artifacts are written, and a missing/corrupt/mismatched artifact is re-materialized from the snapshot on open or read. Reads resolve through the validated manifest (never filename scanning or mtime), verify size/SHA-256 and non-empty content, and return typed errors instead of stale, empty, or cross-session text. Orphan files are quarantined rather than exposed. No-op revisions from the write-after-every-review protocol create no report version and no new artifact. Deleting a session removes its JSON snapshot and artifact directory; the report pane shows the artifact path for the open session. `ctrl+s` remains the portable single-file Markdown export.

Returning to the session list from a run (`ctrl+q` → `r`) preserves the session; a cleanly stopped or completed session is still listed and viewable.

### Debug artifacts

For diagnosis, the app also writes:

- `<session artifact dir>/debug/journal.jsonl` — the full per-session journal: the engine event stream (except per-token text deltas), every model turn's system/prompt/response/reasoning/usage/tool calls/errors, and session open/close markers. Rotated to `journal.1.jsonl` at 16 MiB.
- `$ANDRON_HOME/logs/concurrency.jsonl` — a global operation timeline for concurrency diagnosis: `start`/`end` entries for the engine loop and turns, session persistence, snapshot writes, artifact syncs, and runner turns, plus `violation` entries when a scope is entered while still active (with both call stacks), on double release, and for uncaught exceptions/unhandled rejections. Rotated to `concurrency.1.jsonl` at 8 MiB.

Both files are local and may contain prompts, attachments, reasoning, and tool output; treat them as sensitive. Rotation keeps the current file plus one backup.

## Protocol

1. `discussion` — participants answer in creation order over the public transcript, each ending with `<QUORUM>TRUE</QUORUM>` or `<QUORUM>FALSE</QUORUM>`.
2. A round ends early as soon as every participant's latest vote is `TRUE`: remaining speakers are skipped and their votes from the previous round stand. Otherwise the round runs through every participant. The Minutes writer then updates private notes for the completed (possibly partial) round, never shown to participants.
3. A round where every participant's latest vote is `TRUE` moves to `reporting`; a round cap forces the report with a warning. Quorum means every participant's latest declared view is positive — a speaker skipped by an early exit may not have seen the newest turns. The UI notice reports how many speakers completed the partial round.
4. `reporting` — the Minutes writer drafts v1, then each participant reviews the current draft in creation order and the Minutes writer takes a verification/revision turn immediately after every review:
   - approve with `<APPROVED>` → the Minutes writer verifies and normally returns the draft verbatim; the approval stands.
   - reject → the Minutes writer revises the draft from the feedback.
   - **reopen** (`reopen-discussion` tool) → the session returns to discussion: every quorum vote is marked stale, approvals are cleared, and the draft is kept and re-drafted as the next version once quorum is reached again. Use it when the draft depends on something the participants never discussed.
   A revision that changes the draft increments the version and clears all approvals (with a visible notice when the triggering review had approved). A no-op revision preserves approvals and creates no version.
   Draft v1 and each revision appear in the transcript as summary cards with a `ctrl+r` report / `ctrl+t` agent-log hint; the full text stays in the report pane and writer log.
5. The session completes when every participant approved the same unchanged draft; the final post-approval writer verification is what closes the pass. A pass cap finalizes the latest draft with a warning.

Turn failure handling: every model request also retries once at the transport layer; beyond that, the engine re-runs a failed turn up to three attempts with a short backoff. If every attempt fails — a vendor error, a network outage, a writer turn, or a review — the session **pauses at that step** instead of stopping or sampling the speaker out. A transcript system message records the failure, and resuming re-runs the same speaker, reviewer, or writer turn. Nothing is lost and the session never stops merely because a model was briefly unreachable.

Reasoning-stall guard: when a turn's streamed reasoning exceeds an estimated ~8k thinking tokens without any output or tool call, the runner does not interrupt the request. It queues a hidden `<system-interrupt>` reminder for the model's next request in the same turn — appended after the committed assistant turn and any tool results — telling it to act on the next concrete step (call a tool if one is genuinely needed, otherwise emit the response with its protocol tag). The guard nudges the model out of a degenerate thinking run rather than hard-capping its output or aborting its work; up to two reminders are queued per turn. Output and tool calls reset the thinking-run counter, so productive long turns are unaffected.

Stale agreement: a participant's `<QUORUM>TRUE</QUORUM>` stops counting when the shared state changes after the vote — a steer, a user answer, or a successful workspace mutation by any turn. The roster marks it stale and the participant's next prompt states that its earlier agreement is stale and why, so it decides again. During reporting, any reviewer correction invalidates earlier approvals even when the writer leaves the draft unchanged, and a changed draft invalidates approvals given before it; the affected approver is told why on its next review. Stale votes and approvals never count toward quorum or completion.

Pause/resume: `alt+p` suspends the session, aborting the in-flight turn without advancing the step cursor, so `alt+p` again re-runs the same speaker (or writer/reviewer) rather than skipping it. A turn whose retries are exhausted pauses the same way automatically. A paused session left with `ctrl+q` stays resumable and reopens at the interrupted step; `ctrl+c` on a paused session also keeps it resumable, while it stops a session that is still running.

## Development

```sh
bun test        # core + adapter specs
bun run check:core # AST layering guard for src/core
bun run check   # tests + typecheck + core purity
```

UI golden renders live under `tests/ui/golden/`. Refresh them with `UPDATE_GOLDENS=1 bun test tests/ui/mouse-scroll.test.ts` only after the behavior assertions pass; a normal run fails on any mismatch and prints the diff.

Real-browser CDP end-to-end tests are opt-in and skipped by plain `bun test`. Run `bun run test:e2e:cdp` (sets `ANDRON_CDP_E2E=1`) to drive the `browser` tool against a real headless Chromium using an offline `data:` fixture. Set `ANDRON_CDP_URL` to use an already-running browser instead of discovering `chromium`, `chromium-browser`, `google-chrome-stable`, or `google-chrome`; an external browser is never killed. The local launch disables Chromium background networking with `--disable-background-networking`, `--disable-sync`, `--disable-component-update`, `--disable-default-apps`, `--no-pings`, `--metrics-recording-only`, and `--disable-breakpad`; this is browser-level configuration, not a process-level network sandbox. When the test runs as root (uid 0), `--no-sandbox` is added automatically. The test launches a local browser on an ephemeral port with a temporary profile, then always kills its process group and removes the profile. POSIX only.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for layering rules, seams, and the change recipes.

## Code map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Composition root: stores, catalog, runner, TUI |
| `src/core/engine.ts` | Discussion → notes → report → review state machine |
| `src/core/prompts.ts` | Prompt construction and `<QUORUM>` / `<APPROVED>` parsing |
| `src/core/mentions.ts` | `@path` parsing and prompt attachment rendering |
| `src/core/export.ts` | Markdown session export |
| `src/core/types.ts` | Domain types and persisted snapshot |
| `src/core/turn-runner.ts` | Provider seam used by the engine |
| `src/adapters/pi-turn-runner.ts` | pi-ai streaming, credentials, retries, usage |
| `src/adapters/catalog.ts` | OMP auth + authenticated chat models |
| `src/adapters/session-store.ts` | Per-folder session snapshots, listing, deletion, migration |
| `src/adapters/config-store.ts` | `~/.andron/config.json` (or `$ANDRON_HOME`) |
| `src/adapters/prompt-library.ts` | Linked prompt files and per-session resolution |
| `src/adapters/topic-files.ts` | Workspace file walk and mention resolution |
| `src/ui/app.ts` | Screen transitions and session lifecycle |
| `src/ui/setup/` | Setup screen, participant form, pickers, overlays |
| `src/ui/discussion/` | Discussion screen and per-speaker agent log |
| `src/ui/sessions/` | Folder session browser |
| `src/ui/components/` | Shared TUI primitives |
| `tests/` | Core and adapter specs at public seams |

## Configuration

Defaults live at `~/.andron/config.json` and are rewritten on every setup change:

- participants (name, provider/model, thinking level, creation order);
- Minutes writer (name, provider/model; thinking always off; optional tool allowlist, default none);
- topic;
- round cap, report-pass cap, steering behavior, per-turn output cap.

Override the directory with `ANDRON_HOME=/path`.
