# Architecture

Andron is a terminal application with four layers and one dependency direction.

```
src/index.ts                  composition root: home dir, stores, catalog, runner, TUI
        │
        ├── adapters/         filesystem, pi-ai, OMP model catalog
        │        │ implements
        │        ▼
        └── ui/ ──────────── core/   pure discussion state machine + prompts + seams
```

**Dependency rule:** `core` imports only `core`. `adapters` import `core` and implement its seams. `ui` may import both. Nothing imports `ui`, and `core` imports no `node:*`, `@oh-my-pi/*`, or adapter modules and reads no `process` globals. Host-owned session identity (`sessionId`, `cwd`) is supplied by the composition root or restored from a snapshot; fresh engine construction without it fails. `bun run check:core` enforces this rule with a TypeScript AST scan of `src/core/**/*.ts`.

## Modules

### `src/core/` — domain, no I/O

| File | Responsibility |
| --- | --- |
| `types.ts` | Session config, transcript, runtime, persisted snapshot, labels |
| `prompts.ts` | System/user prompt construction, `<QUORUM>` / `<APPROVED>` parsing |
| `engine.ts` | Discussion → notes → report → interleaved review state machine, streaming turn lifecycle, snapshot/restore |
| `mentions.ts` | `@path` parsing and attachment rendering for prompts |
| `export.ts` | User-facing Markdown export |
| `turn-runner.ts` | Provider seam: `TurnRunner.run(TurnRequest)` plus capability lookup |

`DiscussionEngine` is the deep module: callers get the entire consensus protocol from a small interface:

```ts
start(): Promise<void>
resume(): Promise<void>
steer(text: string): void
stop(): void
subscribe(listener): () => void
snapshot(): PersistedSessionState
// observable state: phase, messages, notes, report, runtime, current turn
```

It owns ordering, quorum, approvals, report history, steering, crash-safe cursors, and prompt isolation. Provider details are not its concern.

`TurnRunner` owns credentials, model resolution, thinking clamping, streaming callbacks, usage normalization, and transport retries. The engine owns who speaks next and whether consensus is reached. Tests replace the runner with scripted fakes; no network or clock is involved.

### `src/adapters/` — concrete implementations

| File | Implements / provides |
| --- | --- |
| `pi-turn-runner.ts` | `TurnRunner` over `@oh-my-pi/pi-ai` + `ModelRegistry` |
| `catalog.ts` | authenticated chat models, thinking ladders |
| `config-store.ts` | `createConfigStore(homeDir)` |
| `session-store.ts` | `createSessionStore(homeDir)` — per-folder snapshots |
| `prompt-library.ts` | `createPromptLibrary(homeDir)` |
| `topic-files.ts` | workspace `@mention` resolution and file walking |

Stores take their base directory as a parameter; tests use temp directories and never mutate `process.env` or user state.

### `src/ui/` — TUI and orchestration

| Path | Responsibility |
| --- | --- |
| `app.ts` | Screen transitions, session lifecycle, store wiring, runner injection |
| `components/` | Reusable primitives: chrome, modal frame, text buffers, file picker |
| `setup/` | Setup screen + participant form, model picker, prompt file picker, text and settings overlays |
| `discussion/` | Live discussion screen, header/roster/transcript, per-speaker agent log |
| `sessions/` | Folder session browser |

### `src/index.ts`

Composition root only: resolve the home directory, construct stores/catalog/runner, load the folder's sessions, mount the TUI.

## Seams and tests

Tests cross the same interfaces callers use.

| Seam | Tests |
| --- | --- |
| Prompt builders + tag parsing | `tests/core/prompts.test.ts` |
| `DiscussionEngine` lifecycle, revision interleave, steering, resume | `tests/core/engine.test.ts` |
| Mention parsing/rendering | `tests/adapters/topic-files.test.ts` |
| Session/config/prompt stores | `tests/adapters/stores.test.ts` |
| Markdown export | `tests/core/export.test.ts` |

Run:

```sh
bun test
bun run check:core # AST layering guard for src/core
bun run check      # tests + typecheck + core purity
```

## Invariants worth preserving

- **Prompt isolation:** `TranscriptMessage.thinking` is user-only. `core/prompts.ts` serializes `content` only; never include reasoning in a prompt.
- **Step cursor before commit:** in the engine, advance the participant/review cursor before emitting the message event that persists a snapshot. A crash must not save a message with a stale cursor (which would duplicate the turn on resume).
- **Atomic persistence:** session writes are serialized, fsynced, and renamed into place. A crash leaves a consistent previous or new snapshot.
- **Per-folder history:** session files live under a hash of the absolute working directory. Changing the workspace path starts a distinct history.
- **Canonical protocol:** custom participant/writer instructions are prepended; quorum and approval rules stay appended.

## Recipes

- **New provider/model behavior:** implement or extend `PiTurnRunner`; keep `core/engine.ts` untouched.
- **New persistence target:** satisfy the factory shape in `adapters/*` and inject it from `index.ts`.
- **New screen/overlay:** put it under `ui/<area>/`; screens receive dependencies (stores, catalog) from `App`.
- **New discussion rule/state:** add a test at `DiscussionEngine` first, then the step in `core/engine.ts`.
- **New prompt section:** add to `core/prompts.ts` and a prompt test asserting isolation and protocol tags.
