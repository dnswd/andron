# 03 — Approval parser false-positives on negated `<APPROVED>` mentions

- **Severity:** Medium
- **Status:** Resolved — 2026-11-30
- **Resolution commits:** `225bb65`
- **Area:** `src/core/prompts.ts`, report consensus
- **Found:** 2026-11-30
- **Evidence:** reproduced with a direct `parseApproval` call

## Summary

`parseApproval` treats the presence of `<APPROVED>` anywhere in the review text as approval. The review prompt explicitly instructs a rejecting reviewer to use that token in a refusal: `"Otherwise, list the precise corrections required. Do not write <APPROVED> in that case."` (`src/core/prompts.ts:147`). A model that follows that instruction can therefore approve a report it rejects.

## Expected

Approval only when the reviewer's response is an approval signal — ideally the entire trimmed response is `<APPROVED>` (case-insensitive, trailing punctuation/whitespace allowed), or the tag is the sole final line and no correction text accompanies it.

## Actual

```ts
parseApproval("The report is wrong; I cannot write <APPROVED> here.")
// => { text: "The report is wrong; I cannot write  here.", approved: true }
```

Probe output: `PROBE3 parseApproval on 'I cannot write <APPROVED> here.': true`.

Consequences in `#stepReview` (`src/core/engine.ts:570-580`): the reviewer is marked approved, `approved.add` runs, the corrections text loses the token, and if the other participants already approved, `#finish()` completes the session with a report this reviewer explicitly rejected.

The quorum parser has the same shape: any `<QUORUM>TRUE/FALSE</QUORUM>` occurrence counts (last wins), plus a plain `QUORUM: TRUE` line match anywhere (`src/core/prompts.ts:202-216`). A model echoing the instruction can vote accidentally.

## Root cause

`src/core/prompts.ts:218-223`:

```ts
const APPROVAL_TAG = /<APPROVED>/gi;

export function parseApproval(raw: string): { text: string; approved: boolean } {
    const approved = APPROVAL_TAG.test(raw);
    APPROVAL_TAG.lastIndex = 0;
    return { text: raw.replace(APPROVAL_TAG, "").trim(), approved };
}
```

No anchoring, no negative-context handling, no requirement that the tag be the whole response.

## Proposed fix

1. Approval: `approved = /^\s*<APPROVED>\s*[.!]?\s*$/i.test(raw)` (optionally allow a final line that is exactly the tag, if the prompt is changed to allow a lead-in). Reject inline/backticked mentions.
2. Quorum: accept only a tag on the final non-empty line (`/<QUORUM>\s*(TRUE|FALSE)\s*<\/QUORUM>\s*$/i` against `trimEnd()`), or the plain `QUORUM: …` final line. Do not scan the whole response.
3. Update the review prompt to say "reply with only `<APPROVED>`" and the rejection branch to avoid printing the literal token in examples, or escape it in prompt text (e.g. `<APPROVED >` is not enough; use prose "the approval token").
4. Add parser tests for negated, quoted/backticked, explanatory, and exact forms.

Tradeoff: stricter parsing can turn a careless but genuine approval into a revision request. That is the safe failure direction for consensus: a false rejection causes another revision; a false approval locks a wrong report.

## Acceptance criteria

- `parseApproval("… I cannot write <APPROVED> …")` → `approved: false`.
- `parseApproval("Report is accurate.\n<APPROVED>")` follows the chosen rule and is covered by a test.
- Exact `<APPROVED>`, whitespace, and case variants are tested.
- Quorum votes are only taken from the response's final protocol line; inline examples do not vote.
- Existing engine revision/consensus tests pass.

## Test plan

Extend `tests/core/prompts.test.ts:51-70`:

- negated mention → false;
- inline code/backtick mention → false;
- corrections plus a tag → false (or final-line policy, documented);
- exact token with surrounding whitespace/newlines → true;
- quorum: tag in prose followed by a final tag → final tag wins; tag only in prose → `vote: null`.

Add one engine test: reviewer replies with corrections containing the literal `<APPROVED>`; session must revise, not complete.

## Notes

- The transcript can contain user/model text with the same tokens. Only the current turn's output is parsed, but a model can quote the transcript in its review, so anchoring is the robust fix.

## Resolution (2026-11-30)

- `parseApproval` now approves only when the entire trimmed response is `<APPROVED>` (case-insensitive, optional trailing `.!`); inline, quoted, negated, or accompanied mentions are rejections and the token is still stripped from the correction text.
- `parseQuorum` reads only the final non-empty line, accepting an anchored `<QUORUM>TRUE|FALSE</QUORUM>` tag or a plain `QUORUM: TRUE|FALSE` line; earlier protocol-looking prose never votes.
- Review prompts were reworded to request "only the approval token" as the entire response and to avoid instructing rejection text containing the literal token.
- Parser tests cover negated, quoted/backticked, explanatory, exact, multi-line, and last-line-wins forms, plus an engine test where corrections containing the token trigger revision instead of completion.

Verification: verifier PASS; `bun test` 161 pass / 0 fail; `bun run typecheck` clean; no `any`/new `as` in production changes. Shared commit `225bb65` also resolves ticket 01.

