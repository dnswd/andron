# 13 — Transcript is not mouse-scrollable, especially while an agent is writing

- **Severity:** Medium
- **Priority:** P1
- **Type:** Bug / UX
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `e5569aa`
- **Area:** `src/index.ts`, `src/ui/discussion/screen.ts`
- **Source:** "screen not scrollable with mouse during agent writing"
- **Found:** 2026-11-30

## Summary

Mouse reporting is explicitly disabled for the fullscreen overlay, and nothing in the discussion screen decodes wheel events. Scrolling is keyboard-only (`pgup`/`pgdn`/`shift+↑↓`). During streaming, the transcript auto-follows the tail, so a user who wants to read earlier output has no mouse path and can be yanked to the bottom by new deltas.

## Current behavior

- `src/index.ts:41`: `ui.showOverlay(app, { ..., mouseTracking: false, ... })`. pi-tui only enables mouse reporting when the overlay allows it (default on for fullscreen overlays).
- No import or use of `routeSgrMouseInput` / `SgrMouseEvent` anywhere under `src/` (`grep` confirms).
- `DiscussionScreen` creates `ScrollView` with `followTail: true` (`src/ui/discussion/screen.ts:108`) and only calls `handleScrollKey` (`:166-190`).
- `#transcriptView` calls `setLines` on every content change (`:535-544`); `ScrollView` follows newly appended rows only while the viewport was at the tail (`scroll-view.ts:557`), so keyboard scroll-up already stops follow. Mouse has no equivalent.

## Expected

- Mouse wheel over the transcript/overlay scrolls vertically while a turn streams.
- Scrolling up disables follow-tail; new deltas do not reset the viewport.
- Scrolling back to the bottom re-enables follow (or an explicit `end`/tail key does).
- Overlay panes (minutes/report/agent log) also scroll with the wheel.
- Enabling mouse capture does not leak escape sequences into the composer.

## Proposed approach

1. Set `mouseTracking: true` on the fullscreen overlay in `src/index.ts`.
2. In `DiscussionScreen.handleInput`, route SGR mouse input before key handling:

```ts
import { routeSgrMouseInput } from "@oh-my-pi/pi-tui";

if (routeSgrMouseInput(data, (event) => {
    if (event.wheel === null) return false;
    const target = this.#overlay ? this.#overlayScroll : this.#scroll;
    const offset = target.getScrollOffset() + event.wheel * 3;
    target.setScrollOffset(offset);
    if (!this.#overlay) {
        target.setFollowTail(offset >= target.getMaxScrollOffset());
    }
    this.#ui.requestRender();
    return true;
})) return;
```

   `ScrollView` exposes `setScrollOffset` (`node_modules/@oh-my-pi/pi-tui/src/components/scroll-view.ts:263`), `setFollowTail` (`:225`), and `getMaxScrollOffset`.
3. Optionally implement `MouseRoutable` on `DiscussionScreen` to route by frame-local coordinates (scrolling the roster vs transcript), and click-to-focus roster rows. Keep this ticket scoped to scrolling; clicks can be a follow-up.
4. Because mouse capture interferes with terminal text selection, document `shift+drag` for native selection. If that is unacceptable, enable mouse tracking only when the user opts in via a setting; default on matches the complaint.

## Acceptance criteria

- While a turn is generating, wheel-up moves the transcript up and keeps it there as new deltas arrive.
- Wheel-down to the bottom restores tail-follow; new output stays visible.
- `pgup`/`pgdn`/`shift+↑↓` behavior is unchanged.
- Wheel works in the minutes/report/agent-log overlays.
- No raw `\x1b[<…` sequences appear in the editor buffer.
- Mouse mode is restored on quit (pi-tui handles this; verify in the TUI smoke test).

## Test plan

- Component test: construct `DiscussionScreen` with a fake `TUI`, feed synthetic wheel sequences (`\x1b[<64;10;10M` up / `\x1b[<65;10;10M` down), assert `getScrollOffset()` changes and follow-tail flips at the tail.
- Test that wheel input does not reach the `Editor` (buffer unchanged).
- Manual smoke in a real terminal during a streaming turn; check selection/copy with and without Shift.
- `bun test && bun run typecheck`.

## Dependencies / notes

- Ticket 12: enabling mouse capture affects text selection; cross-reference the external-editor fallback.
- `ScrollView` follow semantics are already correct for keyboard; reuse them for wheel instead of inventing a separate flag.

## Post-baseline notes (2026-11-30)

- UI changes require golden-file render tests under the policy in `tickets/README.md`; interaction logic still needs behavior assertions.

## Resolution (2026-11-30)

- Enabled `mouseTracking: true` and routed SGR mouse reports before key/editor handling; wheel events scroll the transcript or the open overlay.
- Tail-follow detaches on wheel-up and reattaches when scrolled back to the bottom; all SGR reports are consumed so stray bytes cannot reach the editor.
- README documents wheel scrolling, Shift+drag selection, and the golden-update workflow.
- Four deterministic golden renders under `tests/ui/golden/mouse-scroll/` plus behavior tests for routing, follow/detach, and overlay scrolling; changed logic lines are covered and composition-root wiring is exempt.
- Mouse-mode restore and Shift-drag selection were not smoke-tested on a real TTY.

Verification: verifier PASS; `bun test` 179 pass / 0 fail; `bun run typecheck` clean.
