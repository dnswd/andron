import { describe, expect, test } from "bun:test";
import {
	buildToolCatalog,
	filterToolNames,
	MAX_TOOL_NAMES,
	normalizeToolNames,
	type ToolRisk,
	type ToolSpec,
} from "../../src/core/tools.ts";

function spec(name: string, risk?: ToolRisk): ToolSpec {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		...(risk ? { risk } : {}),
		execute: async () => ({ content: "" }),
	};
}

describe("normalizeToolNames", () => {
	test("treats undefined as no tools", () => {
		expect(normalizeToolNames(undefined)).toEqual([]);
	});

	test("rejects non-arrays and non-string entries", () => {
		expect(normalizeToolNames("read")).toBeNull();
		expect(normalizeToolNames(["read", 7])).toBeNull();
	});

	test("trims, drops empties, and collapses duplicates in order", () => {
		expect(normalizeToolNames([" read ", "", "read", "read", "bash"])).toEqual(["read", "bash"]);
	});

	test("preserves the allowlist cap", () => {
		const names = Array.from({ length: MAX_TOOL_NAMES + 4 }, (_, index) => `t${index}`);
		expect(normalizeToolNames(names)).toEqual(names.slice(0, MAX_TOOL_NAMES));
	});
});

describe("buildToolCatalog", () => {
	test("maps risk tiers and read-only flags", () => {
		expect(buildToolCatalog([spec("read", "read-only"), spec("edit", "mutating"), spec("bash")])).toEqual([
			{ name: "read", description: "read tool", risk: "read-only", readOnly: true },
			{ name: "edit", description: "edit tool", risk: "mutating", readOnly: false },
			{ name: "bash", description: "bash tool", risk: "host", readOnly: false },
		]);
	});
});

describe("filterToolNames", () => {
	test("returns no tools for an absent or empty allowlist", () => {
		expect(filterToolNames(undefined, ["read"])).toEqual([]);
		expect(filterToolNames([], ["read"])).toEqual([]);
	});

	test("keeps known names in configured order and drops unknowns/duplicates", () => {
		expect(filterToolNames([" edit ", "ghost", "read", "edit", "bash"], ["read", "edit"])).toEqual([
			"edit",
			"read",
		]);
	});

	test("preserves the cap after filtering", () => {
		const available = Array.from({ length: MAX_TOOL_NAMES + 4 }, (_, index) => `t${index}`);
		expect(filterToolNames(available, available)).toEqual(available.slice(0, MAX_TOOL_NAMES));
	});
});
