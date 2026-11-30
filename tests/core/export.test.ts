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

	test("includes zero usage when no turns are recorded", () => {
		const markdown = buildSessionMarkdown(input);
		expect(markdown).toContain("usage: 0 turns · 0 tokens · —");
	});

	test("keeps reporting summary cards in the transcript", () => {
		const markdown = buildSessionMarkdown({
			...input,
			messages: [
				...messages,
				{
					id: 3,
					role: "mom",
					authorId: "mom",
					authorName: "Minutes",
					kind: "revision",
					content: "Reviewed after Ada's approval — no changes.",
					timestamp: 3,
				},
			],
		});
		expect(markdown).toContain("Minutes — revision");
		expect(markdown).toContain("Reviewed after Ada's approval — no changes.");
		expect(markdown).toContain("## Final Report");
	});

	test("includes participant and writer usage", () => {
		const markdown = buildSessionMarkdown({
			...input,
			runtime: new Map([
				[
					"ada",
					{
						quorum: true,
						approved: true,
						usage: { input: 1200, output: 800, total: 2000, cost: 0.0042, turns: 3 },
					},
				],
			]),
			momUsage: { input: 100, output: 50, total: 150, cost: 0.02, turns: 2 },
		});
		expect(markdown).toContain("usage: 3 turns · 2000 tokens · $0.0042");
		expect(markdown).toContain("usage: 2 turns · 150 tokens · $0.02");
	});
});
