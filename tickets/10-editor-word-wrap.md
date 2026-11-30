# 10 — Setup editors truncate long lines instead of word-wrapping

- **Severity:** Medium
- **Priority:** P1
- **Type:** Bug / UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `8f9d34b`, `2765cdd`
- **Area:** `src/ui/components/text-input.ts`, `src/ui/setup/text-overlay.ts`, `src/ui/components/chrome.ts`
- **Source:** "wrap words automatically instead of truncating the editor window"
- **Found:** 2026-11-30

## Summary

The multi-line setup editors (topic, participant/writer prompt) use a custom `TextAreaState` that renders one terminal row per logical line with no soft wrap. Long lines are clipped by the modal's `fit()` call, so text past the panel edge is invisible and the caret can move off-screen. The discussion composer does not have this problem because it uses pi-tui's `Editor`, which word-wraps.

## Current behavior

- `TextAreaState.render` (`src/ui/components/text-input.ts:181-199`) pushes each raw logical line as one output row; it neither wraps nor tracks visual rows. The caret is placed by raw `col`, so it can land outside the visible box.
- `TextOverlay` renders the area inside `modalFrame` (`src/ui/setup/text-overlay.ts:88-112`).
- `boxed` runs every line through `fit()` → `truncateToWidth` (`src/ui/components/chrome.ts:65-77`), so overflow is silently cut.
- pi-tui's `Editor` already implements word wrap (`node_modules/@oh-my-pi/pi-tui/src/components/editor.ts:171` `wordWrapLine`, applied at `:3216`), which is why the discussion composer behaves correctly.

Affected surfaces: topic editor (`TextOverlay` with `mentions = true`), participant prompt editor and writer prompt editor (`AgentForm.#openPromptEditor` → `TextOverlay`), and the one-off prompt edit from the prompt library.

## Expected

Soft-wrap at word boundaries; the caret stays visible at the end of a long line; up/down move through visual rows or at least keep the caret on screen; scrolling is in visual rows. No logical content is lost, and saving returns the exact text (wrapping is presentation only).

## Proposed approach

Preferred: replace `TextAreaState` in `TextOverlay` with pi-tui's `Editor`:

- `Editor` provides word wrap, bracketed paste, autocomplete, and cursor handling.
- Wire `getText()` / `setText()` for the overlay value and save/cancel.
- This also unblocks tickets 11 (inline completion) and 12 (paste).

If migrating is deferred, implement wrapping inside `TextAreaState`:

- Wrap each logical line to `width` with the existing `wrapTextWithAnsi`/word-wrap helper (or pi-tui's `wordWrapLine` if exported) and maintain a logical→visual row map for the caret.
- Return visual rows from `render`; adjust scroll math to visual rows; stop relying on `boxed` truncation for overflow.
- Handle long unbroken tokens by hard-splitting, matching the editor behavior.

## Acceptance criteria

- A 300-character line in the topic/prompt editor at 80 columns is fully readable across wrapped rows; nothing is clipped.
- The caret is visible at the end of a wrapped line and while editing mid-line.
- `ctrl+s` saves the unwrapped logical text unchanged (no inserted newlines).
- Page up/down scrolls visual rows and does not skip content.
- The discussion composer behavior is unchanged.

## Test plan

- Unit: render `TextOverlay`/`TextAreaState` at a narrow width with a long single line; assert every rendered row fits the width, and joining rows (minus padding) reconstructs the original text.
- Unit: caret at `col = line.length` produces a rendered row containing the caret / last characters, not an empty clipped row.
- Manual TUI smoke: paste a long paragraph into the topic editor, edit the tail, save, reopen.
- `bun test && bun run typecheck`.

## Dependencies / notes

- Blocks/overlaps 11 and 12; one migration to `Editor` resolves all three.
- No persistence change.

## Post-baseline notes (2026-11-30)

- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- `TextOverlay` now uses the pi-tui `Editor`: soft word wrap, visible caret, and logical-line save; `TextAreaState` was deleted rather than kept in parallel.
- Setup-editor goldens cover the full viewport (not a cropped window) plus behavior tests for wrapping, caret movement, and saving.
- Shared Editor migration also delivers tickets 11 and 12.

Verification: verifier PASS; `bun test` 212 pass / 0 fail; `bun run typecheck` clean; `src/ui/setup/text-overlay.ts` at 100.00% lines; no `any`/new `as` in production changes.
