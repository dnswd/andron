import { isRecord } from "../../core/guards.ts";
import type { ToolExecutionResult, ToolSpec } from "../../core/tools.ts";

const DESCRIPTION = `Reopen the session from report review back to discussion.

Call this during report review when the draft depends on something the participants never discussed. The session returns to the discussion phase, every participant's quorum vote is marked stale so they must re-evaluate, prior approvals are cleared, and the report draft is kept and revised after the new round.

Do NOT call it for a point that was already discussed but handled poorly — reject the draft with feedback instead.

<instruction>
- \`reason\`: the undiscussed point(s) the reopened discussion must cover. One or two sentences.
</instruction>`;

/**
 * Engine-control tool: the model calls it during `reporting`; the discussion
 * engine applies the phase reversal after the turn (see `#maybeReopen`). The
 * tool itself only validates the request so the model gets a consistent result.
 */
export function createReopenDiscussionTool(): ToolSpec {
	return {
		name: "reopen-discussion",
		description: DESCRIPTION,
		risk: "mutating",
		parameters: {
			type: "object",
			properties: {
				reason: {
					type: "string",
					description: "The undiscussed point(s) the reopened discussion must cover.",
				},
			},
			required: ["reason"],
			additionalProperties: true,
		},
		async execute(input): Promise<ToolExecutionResult> {
			const reason = isRecord(input) && typeof input.reason === "string" ? input.reason.trim() : "";
			if (!reason) return { content: "Error: reopen-discussion requires a non-empty `reason`.", isError: true };
			return { content: `Discussion reopened for: ${reason}` };
		},
	};
}
