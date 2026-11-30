import { describe, expect, test } from "bun:test";
import {
	redactToolValue,
	toolDurationLabel,
	toolInputDetail,
	toolInputSummary,
	toolOutputPreview,
	toolStatus,
} from "../../src/core/tool-preview.ts";
import type { ToolCallRecord } from "../../src/core/tools.ts";

function record(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
	return {
		id: "tool-1",
		name: "read",
		input: {},
		startedAt: 1000,
		...overrides,
	};
}

describe("tool preview helpers", () => {
	test("redacts sensitive keys recursively and bounds values", () => {
		const redacted = redactToolValue({
			path: "a.txt",
			apiKey: "SECRET",
			nested: { authorization: "Bearer X", token: "Y", ok: 1 },
			list: [{ password: "P" }, "value"],
			long: "x".repeat(1200),
			deep: { a: { b: { c: { d: { e: { f: { g: "gone" } } } } } } },
		});

		const serialized = JSON.stringify(redacted);
		expect(serialized).toContain("[redacted]");
		expect(serialized).toContain("[truncated]");
		expect(serialized).not.toContain("SECRET");
		expect(serialized).not.toContain("Bearer X");
		expect(serialized).not.toContain("gone");
		expect(redactToolValue(42)).toBe(42);
	});

	test("bounds summaries, details, and unserializable values", () => {
		const summary = toolInputSummary({ path: "a", key: "SECRET" }, 60);
		expect(summary.length).toBeLessThanOrEqual(61);
		expect(summary).toContain("[redacted]");
		expect(toolInputDetail({ value: "x".repeat(3000) }, 50).length).toBeLessThanOrEqual(51);
		expect(toolInputSummary(1n)).toBe("[unserializable]");
	});

	test("bounds output previews by line and character", () => {
		expect(toolOutputPreview("one\ntwo")).toBe("one\ntwo");
		expect(toolOutputPreview("one\ntwo\nthree\nfour", 2, 100)).toBe("one\ntwo\n…");
		expect(toolOutputPreview("x".repeat(500), 5, 10)).toBe(`${"x".repeat(10)}…`);
	});

	test("formats status and duration", () => {
		expect(toolStatus(record())).toBe("running");
		expect(toolStatus(record({ endedAt: 1100 }))).toBe("ok");
		expect(toolStatus(record({ endedAt: 1100, error: "boom" }))).toBe("error");
		expect(toolDurationLabel(record())).toBeNull();
		expect(toolDurationLabel(record({ endedAt: 1123 }))).toBe("123ms");
		expect(toolDurationLabel(record({ startedAt: 0, endedAt: 1500 }))).toBe("1.5s");
	});
});
