import { describe, expect, test } from "bun:test";
import { createEditReportTool } from "../../src/adapters/tools/edit-report.ts";
import type { ReportEditor, ToolActor } from "../../src/core/tools.ts";

const actor: ToolActor = { id: "mom", name: "Minutes", role: "writer" };

function signal(): AbortSignal {
	return new AbortController().signal;
}

describe("edit-report tool", () => {
	test("applies an edit through the engine editor and reports the change", async () => {
		const calls: Array<[string, string, boolean]> = [];
		const report: ReportEditor = {
			current: () => "CURRENT",
			edit: (oldString, newString, replaceAll) => {
				calls.push([oldString, newString, replaceAll]);
				return { ok: true, changed: true, additions: 2, deletions: 1 };
			},
		};
		const result = await createEditReportTool().execute(
			{ old_string: "old", new_string: "new", replace_all: true },
			signal(),
			{ actor, report },
		);
		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("Edited the report (+2/−1 lines)");
		expect(result.content).toContain("- old");
		expect(result.content).toContain("+ new");
		expect(calls).toEqual([["old", "new", true]]);
	});

	test("rejects use without the writer report context", async () => {
		const result = await createEditReportTool().execute({ old_string: "a", new_string: "b" }, signal(), { actor });
		expect(result.isError).toBe(true);
		expect(result.content).toContain("only available to the Minutes writer");
	});

	test("surfaces an editor error", async () => {
		const report: ReportEditor = {
			current: () => "CURRENT",
			edit: () => ({ ok: false, error: "old_string was not found in the report" }),
		};
		const result = await createEditReportTool().execute({ old_string: "missing", new_string: "x" }, signal(), {
			actor,
			report,
		});
		expect(result.isError).toBe(true);
		expect(result.content).toContain("not found");
	});

	test("requires a non-empty old_string", async () => {
		const report: ReportEditor = { current: () => "", edit: () => ({ ok: false, error: "unused" }) };
		const result = await createEditReportTool().execute({ old_string: "", new_string: "x" }, signal(), {
			actor,
			report,
		});
		expect(result.isError).toBe(true);
		expect(result.content).toContain("must not be empty");
	});
});
