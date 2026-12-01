import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { buildSessionMarkdown } from "../../src/core/export.ts";
import { DEFAULT_SETTINGS, type TranscriptMessage } from "../../src/core/types.ts";

/**
 * Export goldens live under `tests/core/golden/`.
 * Regenerate with: UPDATE_GOLDENS=1 bun test tests/core/export.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden");

async function checkGolden(name: string, actual: string): Promise<void> {
	const path = join(GOLDEN_DIR, name);
	if (process.env.UPDATE_GOLDENS === "1") {
		await mkdir(GOLDEN_DIR, { recursive: true });
		await Bun.write(path, actual);
		return;
	}
	expect(actual, `golden ${name} (update with UPDATE_GOLDENS=1)`).toBe(await Bun.file(path).text());
}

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

	test("includes tool policies and redacted tool calls", () => {
		const participant = {
			id: "ada",
			name: "Ada",
			provider: "p",
			modelId: "m",
			thinking: "high" as const,
			tools: ["read", "bash"],
		};
		const markdown = buildSessionMarkdown({
			...input,
			config: {
				...input.config,
				participants: [participant],
			},
			messages: [
				...messages,
				{
					id: 3,
					role: "agent",
					authorId: "ada",
					authorName: "Ada",
					kind: "review",
					content: "TOOL_TURN",
					timestamp: 3,
					toolCalls: [
						{
							id: "tool-1",
							name: "read",
							input: { path: "a.txt", apiKey: "API_SECRET_VALUE", nested: { token: "TOKEN_VALUE" } },
							output: `${"line\n".repeat(200)}TAIL`,
							startedAt: 1,
							endedAt: 12,
							mutations: [{ path: "a.txt", tool: "edit", at: 12, additions: 2, deletions: 1 }],
						},
						{
							id: "tool-2",
							name: "read",
							input: { path: "missing.txt" },
							error: "TOOL_FAILED",
							startedAt: 13,
							endedAt: 15,
						},
					],
				},
			],
		});

		expect(markdown).toContain("— tools: read, bash");
		expect(markdown).toContain("(Minutes writer)");
		expect(markdown).toContain("— tools: none");
		expect(markdown).toContain("**Tool calls**");
		expect(markdown).toContain("`read` · ok · 11ms");
		expect(markdown).toContain("`read` · error · 2ms");
		expect(markdown).toContain("file: a.txt (+2/−1)");
		expect(markdown).toContain("[redacted]");
		expect(markdown).not.toContain("API_SECRET_VALUE");
		expect(markdown).not.toContain("TOKEN_VALUE");
		expect(markdown).toContain("output:");
		expect(markdown).toContain("error:");
		expect(markdown).toContain("TOOL_FAILED");
		expect(markdown).toContain("…");
	});

	test("includes the writer multi-tool policy", () => {
		const markdown = buildSessionMarkdown({
			...input,
			config: {
				...input.config,
				mom: {
					name: "Minutes",
					provider: "p",
					modelId: "m",
					tools: ["read", "grep"],
				},
			},
		});

		expect(markdown).toContain("(Minutes writer)");
		expect(markdown).toContain("— tools: read, grep");
	});

	test("matches the writer attempts export golden", async () => {
		const noteCall = {
			id: "writer-note",
			name: "read",
			input: { path: "notes.md" },
			output: "NOTE_OUTPUT",
			startedAt: 1,
			endedAt: 2,
		};
		const reportCall = {
			id: "writer-report",
			name: "grep",
			input: { pattern: "TODO" },
			output: "REPORT_OUTPUT",
			startedAt: 3,
			endedAt: 4,
		};
		const revisionCall = {
			id: "writer-revision",
			name: "read",
			input: { path: "revision.md" },
			output: "REVISION_OUTPUT",
			startedAt: 9,
			endedAt: 10,
		};
		const markdown = buildSessionMarkdown({
			...input,
			config: {
				...input.config,
				mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["read", "grep"] },
			},
			writerAttempts: [
				{ task: "notes", round: 1, version: 0, status: "ok", startedAt: 1, endedAt: 2, toolCalls: [noteCall] },
				{
					task: "report",
					round: 1,
					version: 0,
					resultVersion: 1,
					status: "ok",
					startedAt: 3,
					endedAt: 4,
					toolCalls: [reportCall],
				},
				{ task: "revision", round: 1, version: 1, status: "no-change", startedAt: 5, endedAt: 6 },
				{
					task: "revision",
					round: 1,
					version: 1,
					status: "error",
					startedAt: 7,
					endedAt: 8,
					error: "VERIFY_DOWN",
				},
				{
					task: "revision",
					round: 1,
					version: 1,
					resultVersion: 2,
					status: "ok",
					startedAt: 9,
					endedAt: 10,
					toolCalls: [revisionCall],
				},
				{
					task: "report",
					round: 1,
					version: 0,
					status: "error",
					startedAt: 11,
					endedAt: 12,
					error: "DRAFT_DOWN",
				},
			],
		});

		expect(markdown).toContain("## Writer attempts");
		expect(markdown).toContain("### Notes · round 1 · ok");
		expect(markdown).toContain("### Report v1 · ok");
		expect(markdown).toContain("### Revision v1 · no-change");
		expect(markdown).toContain("### Revision v1 · error");
		expect(markdown).toContain("- error: VERIFY_DOWN");
		expect(markdown).toContain("### Revision v1 → v2 · ok");
		expect(markdown).not.toContain("### Revision v1 → v1");
		expect(markdown).toContain("### Report · error");
		expect(markdown).not.toContain("### Report v1 · error");
		expect(markdown).toContain("- error: DRAFT_DOWN");
		await checkGolden("writer-tools-export.md", markdown);
	});

	test("synthesizes writer attempts for legacy export histories", () => {
		const markdown = buildSessionMarkdown({
			...input,
			notesHistory: [
				{
					round: 1,
					text: "LEGACY_NOTES",
					timestamp: 10,
					toolCalls: [
						{ id: "legacy-note", name: "read", input: { path: "n.md" }, output: "N", startedAt: 9, endedAt: 10 },
					],
				},
			],
			reportHistory: [
				{
					version: 1,
					text: "LEGACY_REPORT",
					timestamp: 20,
					toolCalls: [
						{ id: "legacy-report", name: "read", input: { path: "r.md" }, output: "R", startedAt: 19, endedAt: 20 },
					],
				},
			],
		});

		expect(markdown).toContain("## Writer attempts");
		expect(markdown).toContain("### Notes · round 1 · ok");
		expect(markdown).toContain("### Report v1 · ok");
		expect(markdown).toContain("n.md");
		expect(markdown).toContain("r.md");
	});

	test("includes grouped file history with agents and last change", () => {
		const markdown = buildSessionMarkdown({
			...input,
			config: {
				...input.config,
				participants: [
					{ id: "ada", name: "Ada", provider: "p", modelId: "m", thinking: "high" as const },
					{ id: "bob", name: "Bob", provider: "p", modelId: "m", thinking: "off" as const },
				],
			},
			fileMutations: [
				{ path: "src/a.ts", tool: "edit", agentId: "ada", at: Date.UTC(2026, 0, 1, 14, 2), additions: 2, deletions: 1 },
				{ path: "docs/b.md", tool: "write", agentId: "bob", at: Date.UTC(2026, 0, 1, 15, 10), additions: 4, deletions: 0 },
				{ path: "src/a.ts", tool: "edit", agentId: "bob", at: Date.UTC(2026, 0, 1, 15, 30), additions: 1, deletions: 1 },
			],
		});
		const files = markdown.indexOf("## Files");
		const transcript = markdown.indexOf("## Transcript");

		expect(files).toBeGreaterThan(0);
		expect(files).toBeLessThan(transcript);
		expect(markdown).toContain(
			"- `src/a.ts` — 2 changes · +3/−2 · last 15:30 · agents: Ada ×1, Bob ×1",
		);
		expect(markdown).toContain("- `docs/b.md` — 1 change · +4/−0 · last 15:10 · agents: Bob ×1");
		expect(markdown.indexOf("`src/a.ts`")).toBeLessThan(markdown.indexOf("`docs/b.md`"));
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
