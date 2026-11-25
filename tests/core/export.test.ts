import { describe, expect, test } from "bun:test";
import { buildSessionMarkdown } from "../../src/core/export.ts";
import { DEFAULT_SETTINGS, type TranscriptMessage } from "../../src/core/types.ts";

const messages: TranscriptMessage[] = [
	{
		id: 1,
		role: "user",
		authorId: null,
		authorName: "You",
		kind: "discussion",
		content: "TOPIC",
		timestamp: 1,
	},
	{
		id: 2,
		role: "agent",
		authorId: "ada",
		authorName: "Ada",
		kind: "discussion",
		content: "PUBLIC_ANSWER",
		thinking: "SECRET_REASONING",
		quorum: true,
		timestamp: 2,
	},
];

const input = {
	config: {
		topic: "TOPIC",
		participants: [{ id: "ada", name: "Ada", provider: "p", modelId: "m", thinking: "high" as const }],
		mom: { name: "Minutes", provider: "p", modelId: "m" },
		settings: { ...DEFAULT_SETTINGS },
	},
	phase: "completed" as const,
	round: 2,
	reportVersion: 3,
	elapsedMs: 65_000,
	messages,
	notes: "MINUTES",
	report: "FINAL_REPORT",
};

describe("session export", () => {
	test("includes metadata, transcript, reasoning, minutes, and report", () => {
		const markdown = buildSessionMarkdown(input);
		expect(markdown).toContain("# TOPIC");
		expect(markdown).toContain("- Rounds: 2");
		expect(markdown).toContain("## Participants");
		expect(markdown).toContain("PUBLIC_ANSWER");
		expect(markdown).toContain("Private reasoning");
		expect(markdown).toContain("SECRET_REASONING");
		expect(markdown).toContain("## Private Minutes");
		expect(markdown).toContain("MINUTES");
		expect(markdown).toContain("## Final Report (v3)");
		expect(markdown).toContain("FINAL_REPORT");
	});

	test("omits empty optional sections", () => {
		const markdown = buildSessionMarkdown({ ...input, phase: "stopped", notes: "", report: "", reportVersion: 0 });
		expect(markdown).not.toContain("## Private Minutes");
		expect(markdown).not.toContain("## Final Report");
	});

	test("includes consensus flags from runtime state", () => {
		const markdown = buildSessionMarkdown({
			...input,
			runtime: new Map([["ada", { quorum: true, approved: true }]]),
		});
		expect(markdown).toContain("[quorum, approved]");
	});
});
