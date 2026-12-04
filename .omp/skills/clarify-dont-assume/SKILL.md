---
name: clarify-dont-assume
description: Clarify ambiguous intent before acting. Use when a request has more than one defensible reading — map it as a design tree and ask the frontier in numbered rounds, each with a recommended answer, then wait.
---

# Clarify, don't assume

When a request has more than one defensible reading, **clarify before acting** — turn each unspoken decision into a question instead of silently picking a reading.

Work clarification as a **grill**, mapped as a **design tree**:

- Every decision branches into the decisions that hang off it.
- The **frontier** is every decision whose prerequisites are settled — the questions askable *now* without guessing at answers you haven't heard.
- Ask the **whole frontier in one round**, numbered, each with a **recommended answer**. Wait for the user's answers before the next round.
- Each answer pushes the frontier outward; recompute and ask the next round until it's empty.

Keep the grill cheap:

- **Facts are yours to find.** Anything the repo, config, history, or docs can answer, look it up — never ask the user for a lookup.
- **Only decisions are the user's.** Ask about choices, not facts.
- **Skip the trivial.** One clearly-intended reading needs no grill; clarify only where readings genuinely diverge.

Act only after the frontier is empty and the shared understanding is explicit.
