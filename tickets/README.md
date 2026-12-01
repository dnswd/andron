# Ticket Registry

Backlog of findings, enhancements, and follow-ups for andron. Each ticket keeps its original analysis, acceptance criteria, and test plan; status and resolution metadata are additive.

## Status legend

- **Resolved** — implemented, committed, and independently verified; see the ticket's `## Resolution` section.
- **Open** — not yet implemented.
- **Open — clarified** — scoped/re-triaged but still unimplemented; see the ticket's `## Post-baseline notes` section.

## Counts (2026-11-30)

- **Total:** 32
- **Resolved:** 32 — `01`–`32`
- **Open:** 0
- **Open — clarified:** 0

## Resolved commit index

| Commit | Tickets |
| --- | --- |
| `225bb65` | 01, 03 |
| `e875ff3` | 02 |
| `bf7b213` | 06 |
| `ed28313` | 06 (follow-up tests) |
| `f381a20` | 15 |
| `204e409` | 07 |
| `e5569aa` | 13 |
| `9d81b39` | 09 |
| `0c2ce2e` | 09 (test follow-up) |
| `660cd1e` | 14 |
| `fe48ad9` | 14 (export formatting) |
| `8f9d34b` | 10, 11, 12 |
| `2765cdd` | 10, 11, 12 (goldens) |
| `ded0f83` | 16 |
| `01a6542` | 16 (follow-up) |
| `48b0683` | 17, 27 |
| `609d235` | 17, 27 (security/lifecycle fix) |
| `c851611` | 08 |
| `0cde611` | 18 milestone 1, 21 |
| `fbcb27d` | 21 (read/timeout fixes) |
| `bb627f0` | 21 (throw/abort fixes) |
| `2cda445` | 19 |
| `b1c269a` | 20 |
| `5a9fe29` | 22 |
| `7d18530` | 24 |
| `4c2ac17` | 24 (ignored-root fix) |
| `8d2cafd` | 23 |
| `213f00d` | 25 |
| `57ebd69` | 25 (attach/framing fixes) |
| `28b8760` | 25 (navigate fix) |
| `e371721` | 26 |
| `bb8fe15` | 28; completes 18 |
| `bad362f` | 04 |
| `d13eb85` | 05; final ticket |
| `e3faf95` | 29 |
| `04098e1` | 29 (hardening) |
| `013bad2` | 30 |
| `0269d32` | 30 (fixes) |
| `bae5bd9` | 31 |
| `f606a76` | 32 |
| `de262ed` | 32 (scanner fixes) |
| `ac53ffa` | Ticket documentation (initial backlog commit) |
| `2e10998` | Ticket testing policy and re-triage |
| `7809f3a` | Ticket 27 cross-reference correction |

## Coverage policy (approved 2026-11-30)

- **`src/core/**` and `src/adapters/**`:** the whole edited file must be at **100.00% lines and functions**. Partial-file coverage is not sufficient.
- **`src/ui/**`:** every UI behavior change must have deterministic **golden-file render tests** — exact rendered output compared against committed golden files stored under a documented directory (e.g. `tests/ui/golden/`) — plus behavior assertions for interaction logic. Changed logic lines must still be covered; whole-file 100% is not required. Document an explicit golden-update workflow (e.g. `UPDATE_GOLDENS=1`) and any volatile-data normalization (ANSI, theme, time), which must **not** normalize layout or wrapping.
- **Composition-root wiring** (e.g. a one-line option in `src/index.ts`) is exempt from coverage, but must be reported and smoke-verified.
- **Types:** no `any` and no new `as` in production code; prefer `satisfies`.
- **Snapshot-schema gate:** any change to `PersistedSessionState` must update `src/adapters/session-store.ts` sanitize/validation and its tests **in the same change**. Ticket 06 made this a hard gate: `list()` must never return a state that can throw during engine restore.

## Re-triage summary (2026-11-30)

- **Artifacts workstream:** resolved (`17` + `27`); write path and read contract landed.
- **Editor migration workstream:** resolved (`10` + `11` + `12`).
- **UI policy:** `13` is resolved; remaining UI work follows the golden-file policy.
- **Ordering:** `14` and `16` resolved; writer usage and reporting sequence landed.
- **Tool runtime:** epic `18` is fully resolved (milestones 1–5 plus writer tools `28`).
- **Follow-up hardening:** resolved (`29` browser e2e, `30` writer attempts, `31` approval attribution, `32` core-purity check).
- **Status:** the full backlog (`01`–`32`) is delivered; no open tickets remain.
