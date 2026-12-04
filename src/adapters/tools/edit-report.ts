import { isRecord } from "../../core/guards.ts";
import type { ToolExecutionResult, ToolSpec } from "../../core/tools.ts";

const MAX_SUMMARY_CHARS = 200;
const DESCRIPTION =
	"Replace one exact string in the current report draft. Fails on zero or multiple matches unless replace_all. Use this to revise the report in place instead of re-emitting the whole document.";

function errorResult(content: string): ToolExecutionResult {
	return { content, isError: true };
}

/** Writer-only, in-memory counterpart to the workspace `edit` tool. */
export function createEditReportTool(): ToolSpec {
	return {
		name: "edit-report",
		description: DESCRIPTION,
		risk: "mutating",
		parameters: {
			type: "object",
			properties: {
				old_string: { type: "string", description: "Exact text in the report to replace" },
				new_string: { type: "string", description: "Replacement text" },
				replace_all: { type: "boolean", description: "Replace every exact occurrence" },
			},
			required: ["old_string", "new_string"],
			additionalProperties: false,
		},
		async execute(input, _signal, context) {
			const report = context?.report;
			if (!report) return errorResult("edit-report is only available to the Minutes writer while editing the report");
			if (!isRecord(input)) return errorResult("edit-report requires old_string and new_string");
			const { old_string, new_string, replace_all } = input;
			if (typeof old_string !== "string" || typeof new_string !== "string") {
				return errorResult("edit-report requires string old_string and new_string");
			}
			if (replace_all !== undefined && typeof replace_all !== "boolean") {
				return errorResult("replace_all must be a boolean");
			}
			if (!old_string) return errorResult("old_string must not be empty");
			const result = report.edit(old_string, new_string, replace_all === true);
			if (!result.ok) return errorResult(result.error);
			const oldLine = old_string.replace(/\s+/g, " ").trim();
			const newLine = new_string.replace(/\s+/g, " ").trim();
			const shownOld = oldLine.length > MAX_SUMMARY_CHARS ? `${oldLine.slice(0, MAX_SUMMARY_CHARS)}…` : oldLine;
			const shownNew = newLine.length > MAX_SUMMARY_CHARS ? `${newLine.slice(0, MAX_SUMMARY_CHARS)}…` : newLine;
			return {
				content: `Edited the report (+${result.additions}/−${result.deletions} lines)\n- ${shownOld}\n+ ${shownNew}`,
			};
		},
	};
}
