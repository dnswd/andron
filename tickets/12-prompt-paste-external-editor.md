# 12 — Prompt editors cannot paste; add pasting and external `$EDITOR`

- **Severity:** Medium
- **Priority:** P1
- **Type:** Bug / UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `8f9d34b`, `2765cdd`
- **Area:** `src/ui/components/text-input.ts`, `src/ui/setup/text-overlay.ts`, `src/ui/setup/agent-form.ts`
- **Source:** "can't copy paste the prompt window (maybe have 'open with default editor' option like oh-my-pi)"
- **Found:** 2026-11-30

## Summary

The setup editors use `TextAreaState`, which rejects every input chunk beginning with ESC. Terminals send bracketed paste as `ESC [ 200 ~ … ESC [ 201 ~`, so pasted text is dropped entirely. Multiline pastes therefore cannot enter the topic or prompt fields. The discussion composer uses pi-tui's `Editor`, which has bracketed-paste support, so the failure is specific to setup overlays.

Copying *from* the app is terminal-side, but once mouse tracking is enabled (ticket 13) ordinary drag-selection may be captured by the app; the fix should document/provide an escape hatch.

## Current behavior

- `TextAreaState.handle` ends with: `if (data.length === 0 || data.startsWith("\x1b") || /[\x00-\x1f\x7f]/.test(data)) return false;` (`src/ui/components/text-input.ts:190-198`). Bracketed paste starts with ESC and is ignored.
- No paste event, no clipboard read, no `$EDITOR` integration in `TextOverlay` or `AgentForm`.
- pi-tui provides bracketed-paste handling (`node_modules/@oh-my-pi/pi-tui/src/bracketed-paste.ts`) and OMP exposes external-editor helpers: `getEditorCommand` / `openInEditor` (`node_modules/@oh-my-pi/pi-coding-agent/src/utils/external-editor.ts:13-80`), used with `ui.stop()` / `ui.start()` (`node_modules/@oh-my-pi/pi-coding-agent/src/modes/controllers/input-controller.ts:3288-3312`).

## Expected

- Pasting one or more lines into the topic/prompt editor inserts the text at the caret, preserving newlines, with no ESC leakage.
- A key (e.g. `ctrl+o`) opens the current buffer in `$VISUAL`/`$EDITOR`; on save the buffer is replaced; on cancel/quitting without changes the buffer is unchanged; missing editor shows a clear warning.
- The TUI suspends and restores cleanly around the editor (alternate screen, mouse mode, cursor).
- Copy from the app remains possible: document terminal selection (Shift+drag when mouse tracking is on), and consider an explicit "copy buffer to clipboard" action only if the terminal supports it.

## Proposed approach

1. **Paste:** migrate `TextOverlay` to pi-tui `Editor` (ticket 10), which handles bracketed paste and large-paste behavior. If `TextAreaState` is kept, add bracketed-paste parsing: when a chunk starts with `\x1b[200~`, strip `\x1b[200~` / `\x1b[201~` and insert the payload (including `\r\n` → `\n` normalization). Remove the blanket ESC rejection for recognized paste sequences only.
2. **External editor:** add `ctrl+o` in `TextOverlay` (and the prompt field in `AgentForm`):
   - `const cmd = getEditorCommand()`; if absent, flash the OMP warning text.
   - `ui.stop()`; `await openInEditor(cmd, this.#area.text, { extension: ".md" })`; `ui.start(); ui.requestRender()` in `finally`.
   - Replace the buffer only when the result is non-null.
   - Import from `@oh-my-pi/pi-coding-agent/utils/external-editor` (the package exports `./*`); alternatively copy the small helper to keep the dependency surface explicit.
3. Update hint lines: `ctrl+o editor` and paste support; keep hints within width.

## Acceptance criteria

- Pasting a 3-line snippet inserts 3 lines at the caret, preserving order; the literal bracketed-paste markers never appear.
- Pasting at a non-zero cursor splits the line correctly.
- `ctrl+o` opens the configured editor with the current text; saving updates the buffer; exiting without saving leaves it unchanged.
- With no `$VISUAL`/`$EDITOR`, a visible warning is shown and text is untouched.
- TUI rendering/input is fully restored after the editor exits (including on error).
- Discussion composer paste behavior is unchanged.

## Test plan

- Unit: feed a bracketed paste byte string into `TextAreaState`/`Editor` and assert the buffer contains only the payload; cover `\r\n`, trailing marker, and an unterminated paste.
- Unit: paste with cursor mid-line.
- Manual smoke for external editor: run with `EDITOR=nano` (or a tiny script that writes a known string) and with `EDITOR` unset; verify restore and save/cancel.
- `bun test && bun run typecheck`.

## Dependencies / notes

- Ticket 10 (Editor migration) solves paste for free; do that rather than maintaining two editors.
- Ticket 13 (mouse tracking) may affect terminal selection; note the interaction in the final hints/docs.

## Post-baseline notes (2026-11-30)

- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Bracketed paste is handled by the pi-tui `Editor`; multi-line pastes render as logical lines.
- `ctrl+o` opens an external editor via `getEditorCommand`/`openInEditor`, with `ui.stop()`/`start()` in a `finally` so the TUI is restored on any outcome; missing-editor and spawn errors surface as warnings, and save/cancel semantics are preserved.
- An `ExternalEditor` seam allows tests to fake the spawn/TTY handoff.
- Limitation: real terminal `$EDITOR` spawn and TTY restore are faked in tests; a manual smoke was not possible.
- README documents paste and the external-editor shortcut.

Verification: verifier PASS; `bun test` 212 pass / 0 fail; `bun run typecheck` clean; no `any`/new `as` in production changes.
