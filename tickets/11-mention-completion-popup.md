# 11 — `@` file picker is a full-screen modal; make it an inline completion popup

- **Severity:** Medium
- **Priority:** P2
- **Type:** UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `8f9d34b`, `2765cdd`
- **Area:** `src/ui/setup/text-overlay.ts`, `src/ui/components/file-mention-picker.ts`, `src/ui/setup/prompt-file-picker.ts`, `src/ui/setup/agent-form.ts`
- **Source:** "file picker should be a popup not a new window, instead it should pop a completion window ala nvim's blink-cmp"
- **Found:** 2026-11-30

## Summary

Typing `@` in the topic editor replaces the entire overlay with a centered file-picker modal. The picker has its own query buffer, and the `@` is not inserted into the text until a file is chosen. This is a separate window, not an anchored completion list. The prompt-library picker is also a full modal.

## Current behavior

- `TextOverlay.handleInput`: `@` starts `listMentionFiles(process.cwd())` and swaps in `FileMentionPicker` (`src/ui/setup/text-overlay.ts:57-84`). The `@` keystroke is consumed, not inserted.
- `TextOverlay.render`: `if (this.#filePicker) return this.#filePicker.render(width);` — the editor disappears entirely (`src/ui/setup/text-overlay.ts:87`).
- `FileMentionPicker.render` builds a centered `modalFrame` (`src/ui/components/file-mention-picker.ts:88-109`), with filtering typed into an internal `LineEditorState`, not the main buffer.
- `PromptFilePicker.render` is likewise a full `modalFrame` (`src/ui/setup/prompt-file-picker.ts:49-73`), opened as an overlay from the agent form.

pi-tui already ships the requested pattern: `Editor.setAutocompleteProvider` (`node_modules/@oh-my-pi/pi-tui/src/components/editor.ts:1039`), the `AutocompleteProvider` contract (`node_modules/@oh-my-pi/pi-tui/src/autocomplete.ts:269`), and `@`-file helpers (`extractAtFilePrefix` `:117`, `atCompletionMatches` `:184`, fuzzy discovery, `CombinedAutocompleteProvider` `:658`). The old picker duplicates this with worse UX.

## Expected

Blink-cmp-style completion:

- The editor remains visible; an anchored list appears below/above the caret.
- Typing `@src/co` filters incrementally as part of the real buffer.
- `↑↓` / `tab` / `enter` select and accept, replacing only the token with `@path` (quoted when the path has spaces).
- `esc` dismisses the popup and leaves the typed text untouched.
- No full-screen frame or mode switch.
- Prompt-library selection is a floating panel over the participant form, not a new window.

## Proposed approach

1. Migrate `TextOverlay` to pi-tui `Editor` (ticket 10), then register a custom `AutocompleteProvider`:
   - `getSuggestions`: locate the `@` token at the cursor (reuse `extractAtFilePrefix`), list `listMentionFiles(cwd)` (cache per session; ignore `node_modules`, `.git`, build dirs, hidden files as today), rank with the existing fuzzy/scoring helpers, cap results.
   - `applyCompletion`: replace the token with `@path` / `@"path with spaces"` and return the new lines/cursor.
   - Keep the 64 KiB / 256 KiB / text-only enforcement at session start in `resolveTopicMentions` (unchanged); the picker stays a name source.
2. For the prompt library, render a small floating panel anchored in `AgentForm` (or use a `SelectList` inside a bounded overlay), not `modalFrame`.
3. Remove `FileMentionPicker`/`PromptFilePicker` full-frame rendering once the provider is in place; or keep `PromptFilePicker` internals but render it as an inset panel.

## Acceptance criteria

- Typing `@` shows an anchored popup while the editor text and caret remain visible.
- Continuing to type filters without opening another screen.
- Accepting inserts the path at the caret and closes the popup.
- Escape returns to plain editing with the `@query` text preserved.
- Paths with spaces are inserted quoted; existing mention resolution still works.
- Prompt-library picker floats over the form and does not replace it.
- No separate full-viewport render path remains for these pickers.

## Test plan

- Unit-test the provider directly: `getSuggestions`/`applyCompletion` for bare `@`, `@src/`, quoted paths with spaces, no matches, and cursor mid-line.
- Unit-test that filtered results respect ignored directories and hidden files (reuse `listMentionFiles` fixtures from `tests/adapters/topic-files.test.ts`).
- Manual TUI smoke at narrow and wide widths; confirm the popup stays within the screen.
- `bun test && bun run typecheck`.

## Dependencies / notes

- Ticket 10 (Editor migration) makes this straightforward; pi-tui's built-in `@` provider may cover most of it if its file walker is acceptable.
- No protocol or persistence change.

## Post-baseline notes (2026-11-30)

- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Added `MentionAutocompleteProvider` (`extractAtFilePrefix`, cached `listMentionFiles`, subsequence ranking) with quoted-path insertion, mid-line apply, and abort/retry handling; the full-screen `FileMentionPicker` was deleted.
- Mentions render as an inline completion popup over the editor, and the prompt-library picker floats over the form instead of replacing it.
- Deviation: pi-tui anchors the autocomplete list to the editor bottom rather than the caret (ticket wording said caret-anchored). Accepted as non-blocking because `setAutocompleteProvider` was the ticket's prescribed approach.
- Goldens and behavior tests cover open/filtered popups, mid-line mentions, quoting, and prompt-library selection.

Verification: verifier PASS; `bun test` 212 pass / 0 fail; `bun run typecheck` clean; no `any`/new `as` in production changes.
