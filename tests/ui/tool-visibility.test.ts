import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	DEFAULT_SPINNER_INTERVAL_MS,
	initThemeSync,
	setSpinnerInterval,
	type TUI,
} from "@oh-my-pi/pi-tui";
import { DiscussionEngine } from "../../src/core/engine.ts";
import type { ToolCallRecord } from "../../src/core/tools.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
import { DEFAULT_SETTINGS, type SessionConfig, type TranscriptMessage } from "../../src/core/types.ts";
import { DiscussionScreen } from "../../src/ui/discussion/screen.ts";

/**
 * Golden renders live under `tests/ui/golden/tools/`.
 *
 * Normalization: strip ANSI escapes, trailing spaces, then append `<<<END>>>`.
 * Raw layout/wrapping/indentation are preserved. Regenerate with:
 *   UPDATE_GOLDENS=1 bun test tests/ui/tool-visibility.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "tools");
const WIDTH = 100;
const ROWS = 24;
const T0 = Date.UTC(2026, 0, 1, 14, 2);
const originalTz = process.env.TZ;

class FakeTui {
	readonly terminal = { rows: ROWS };
	requestRender(): void {}
}

const runner: TurnRunner = {
	run: async () => ({ status: "error", error: "fixture runner is never invoked" }),
	effectiveThinking: (_provider, _modelId, requested) => requested,
};

function config(): SessionConfig {
	return {
		topic: "Tool visibility fixture",
		participants: [
			{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-1", thinking: "low", tools: ["read"] },
			{ id: "bob", name: "Bob", provider: "fixture", modelId: "model-2", thinking: "off" },
		],
		mom: { name: "Minutes", provider: "fixture", modelId: "model-mom" },
		settings: { ...DEFAULT_SETTINGS },
	};
}

const records: ToolCallRecord[] = [
	{
		id: "tool-1",
		name: "read",
		input: { path: "src/core/engine.ts", apiKey: "SECRET_KEY" },
		output: "line one\nline two\nline three\nline four",
		startedAt: 1,
		endedAt: 13,
	},
	{
		id: "tool-2",
		name: "read",
		input: { path: "missing.txt" },
		error: "ENOENT: missing.txt",
		startedAt: 14,
		endedAt: 15,
	},
];

function message(overrides: Partial<TranscriptMessage> & Pick<TranscriptMessage, "id" | "content">): TranscriptMessage {
	return {
		role: "agent",
		authorId: "ada",
		authorName: "Ada",
		kind: "discussion",
		timestamp: T0,
		...overrides,
	};
}

function makeEngine(): DiscussionEngine {
	const engine = new DiscussionEngine(config(), runner, undefined, {
		sessionId: "ui-tool-visibility",
		cwd: "/tmp/andron-ui-tool-visibility",
	});
	engine.phase = "discussion";
	engine.round = 2;
	engine.startedAt = T0;
	engine.messages = [
		message({ id: 1, role: "user", authorId: null, authorName: "You", content: "TOPIC" }),
		message({
			id: 2,
			content: "ANSWER_AFTER_TOOLS",
			thinking: "PRIVATE_THINKING",
			toolCalls: records,
		}),
		message({ id: 3, authorId: "bob", authorName: "Bob", content: "Bob response" }),
	];
	engine.runtime.set("ada", {
		status: "idle",
		quorum: true,
		approved: false,
		usage: { input: 100, output: 50, total: 150, cost: 0.001, turns: 1 },
	});
	return engine;
}

function plain(lines: readonly string[]): string {
	return lines
		.map((line) =>
			line
				.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
				.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
				.replace(/[ \t]+$/u, ""),
		)
		.join("\n")
		.concat("\n<<<END>>>\n");
}

interface Fixture {
	screen: DiscussionScreen;
	engine: DiscussionEngine;
}

const fixtures: Fixture[] = [];

function makeFixture(engine = makeEngine()): Fixture {
	const screen = new DiscussionScreen(new FakeTui() as unknown as TUI, engine, config(), {
		onReturnToSetup: () => {},
		onQuit: () => {},
	});
	const fixture = { screen, engine };
	fixtures.push(fixture);
	return fixture;
}

async function checkGolden(name: string, lines: readonly string[]): Promise<void> {
	const actual = plain(lines);
	const path = join(GOLDEN_DIR, `${name}.txt`);
	if (process.env.UPDATE_GOLDENS === "1") {
		await mkdir(GOLDEN_DIR, { recursive: true });
		await Bun.write(path, actual);
		return;
	}
	expect(actual, `golden ${name} (update with UPDATE_GOLDENS=1)`).toBe(await Bun.file(path).text());
}

beforeAll(() => {
	process.env.TZ = "UTC";
	initThemeSync("unicode", false, "dark", "dark");
	setSpinnerInterval(0);
	setSystemTime(new Date(T0 + 3_723_000));
});

afterAll(() => {
	setSystemTime();
	setSpinnerInterval(DEFAULT_SPINNER_INTERVAL_MS);
	if (originalTz === undefined) delete process.env.TZ;
	else process.env.TZ = originalTz;
});

afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.screen.dispose();
});

describe("tool visibility", () => {
	test("transcript shows committed tool calls", async () => {
		const { screen } = makeFixture();
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("2 tools");
		expect(text).toContain("⚙ read");
		expect(text).toContain("ok · 12ms");
		expect(text).toContain("error · 1ms");
		// Collapsed like OMP: no output preview in the transcript.
		expect(text).not.toContain("line one");
		expect(text).not.toContain("ENOENT: missing.txt");
		expect(text).not.toContain("SECRET_KEY");
		expect(text).toContain("[redacte");
		await checkGolden("transcript-tools", rendered);
	});

	test("agent log shows detailed tool blocks", async () => {
		const { screen } = makeFixture();
		screen.handleInput("\x14");
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("args");
		expect(text).toContain("src/core/engine.ts");
		expect(text).toContain("[redacted]");
		expect(text).toContain("line four");
		expect(text).toContain("ENOENT: missing.txt");
		await checkGolden("agent-log-tools", rendered);
	});

	test("live tail shows the running tool", async () => {
		const engine = makeEngine();
		engine.current = { participantId: "ada", kind: "discussion" };
		engine.partial = "Streaming answer";
		engine.liveToolCalls = [
			{ id: "live-1", name: "read", input: { path: "huge.txt" }, startedAt: 1 },
		];
		const { screen } = makeFixture(engine);
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("running…");
		expect(text).not.toContain("waiting for result…");
		expect(text).toContain("Streaming answer");
		await checkGolden("live-tools", rendered);
	});

	test("live tail renders thinking, tools, and text in event order", async () => {
		const engine = makeEngine();
		engine.messages = [];
		engine.current = { participantId: "ada", kind: "discussion" };
		engine.partial = "STREAMED_TEXT";
		engine.liveBlocks = [
			{ kind: "thinking", text: "FIRST_THINKING" },
			{
				kind: "tool",
				call: { id: "t1", name: "read", input: { path: "FIRST_TOOL.txt" }, startedAt: 1, endedAt: 2, output: "x" },
			},
			{ kind: "thinking", text: "SECOND_THINKING" },
			{ kind: "text", text: "STREAMED_TEXT" },
		];
		const { screen } = makeFixture(engine);
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		const firstThinking = text.indexOf("FIRST_THINKING");
		const firstTool = text.indexOf("FIRST_TOOL.txt");
		const secondThinking = text.indexOf("SECOND_THINKING");
		const streamed = text.indexOf("STREAMED_TEXT");
		expect(firstThinking).toBeGreaterThan(-1);
		expect(firstThinking).toBeLessThan(firstTool);
		expect(firstTool).toBeLessThan(secondThinking);
		expect(secondThinking).toBeLessThan(streamed);
		await checkGolden("live-interleaved", rendered);
	});

	test("live agent log tail shows the running tool", () => {
		const engine = makeEngine();
		engine.current = { participantId: "ada", kind: "discussion" };
		engine.partial = "Streaming answer";
		engine.liveToolCalls = [
			{ id: "live-log", name: "read", input: { path: "live.txt" }, startedAt: 1 },
		];
		const { screen } = makeFixture(engine);
		screen.handleInput("\x14");
		const text = plain(screen.render(WIDTH));

		expect(text).toContain("⚙ read · running…");
		expect(text).toContain("waiting for result…");
	});

	test("writer log renders attempt statuses and tool calls", async () => {
		const engine = makeEngine();
		const noteCall = {
			id: "note-tool",
			name: "read",
			input: { path: "notes.md" },
			output: "NOTE_TOOL_OUTPUT",
			startedAt: T0 + 900,
			endedAt: T0 + 1_000,
		};
		const reportCall = {
			id: "report-tool",
			name: "read",
			input: { path: "report.md" },
			output: "REPORT_TOOL_OUTPUT",
			startedAt: T0 + 1_900,
			endedAt: T0 + 2_000,
		};
		engine.notesHistory.push({ round: 1, text: "NOTES_WITH_TOOL", timestamp: T0 + 1_000 });
		engine.reportHistory.push({ version: 1, text: "REPORT_WITH_TOOL", timestamp: T0 + 2_000 });
		engine.reportVersion = 1;
		engine.writerAttempts.push(
			{
				task: "notes",
				round: 1,
				version: 0,
				status: "ok",
				startedAt: T0 + 900,
				endedAt: T0 + 1_000,
				toolCalls: [noteCall],
			},
			{
				task: "report",
				round: 1,
				version: 0,
				resultVersion: 1,
				status: "ok",
				startedAt: T0 + 1_900,
				endedAt: T0 + 2_000,
				toolCalls: [reportCall],
			},
			{
				task: "revision",
				round: 1,
				version: 1,
				status: "no-change",
				startedAt: T0 + 3_000,
				endedAt: T0 + 3_100,
			},
			{
				task: "revision",
				round: 1,
				version: 1,
				status: "error",
				startedAt: T0 + 4_000,
				endedAt: T0 + 4_100,
				error: "VERIFY_DOWN",
			},
			{
				task: "report",
				round: 1,
				version: 0,
				status: "error",
				startedAt: T0 + 5_000,
				endedAt: T0 + 5_100,
				error: "DRAFT_DOWN",
			},
		);
		engine.current = { participantId: "mom", kind: "notes" };
		const { screen } = makeFixture(engine);
		screen.handleInput("\x14");
		engine.current = null;
		engine.phase = "stopped";
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("notes · round 1 · ok");
		expect(text).toContain("report v1 · ok");
		expect(text).toContain("revision v1 · no-change");
		expect(text).toContain("revision v1 · error");
		expect(text).toContain("report · error");
		expect(text).not.toContain("report v1 · error");
		expect(text).toContain("VERIFY_DOWN");
		expect(text).toContain("DRAFT_DOWN");
		expect(text).toContain("NOTE_TOOL_OUTPUT");
		expect(text).toContain("REPORT_TOOL_OUTPUT");
		expect(text).toContain("notes.md");
		expect(text).toContain("report.md");
		await checkGolden("writer-log-tools", rendered);
	});

	test("writer log falls back to legacy history until attempts arrive", () => {
		const engine = makeEngine();
		engine.notesHistory.push({
			round: 1,
			text: "LEGACY_NOTES",
			timestamp: T0 + 1_000,
			toolCalls: [
				{
					id: "legacy-note-tool",
					name: "read",
					input: { path: "legacy.md" },
					output: "LEGACY_TOOL_OUTPUT",
					startedAt: T0 + 900,
					endedAt: T0 + 1_000,
				},
			],
		});
		engine.reportHistory.push({ version: 1, text: "LEGACY_REPORT", timestamp: T0 + 1_500 });
		engine.current = { participantId: "mom", kind: "notes" };
		const { screen } = makeFixture(engine);
		screen.handleInput("\x14");
		engine.current = null;
		expect(plain(screen.render(WIDTH))).toContain("LEGACY_TOOL_OUTPUT");
		expect(plain(screen.render(WIDTH))).toContain("LEGACY_REPORT");

		engine.writerAttempts.push({
			task: "revision",
			round: 1,
			version: 1,
			status: "no-change",
			startedAt: T0 + 2_000,
			endedAt: T0 + 2_100,
		});
		const refreshed = plain(screen.render(WIDTH));
		expect(refreshed).toContain("revision v1 · no-change");
		expect(refreshed).not.toContain("notes · round 1 · ok");

		engine.writerAttempts.push({
			task: "revision",
			round: 1,
			version: 1,
			status: "error",
			startedAt: T0 + 3_000,
			endedAt: T0 + 3_100,
			error: "CACHE_DOWN",
		});
		const afterError = plain(screen.render(WIDTH));
		expect(afterError).toContain("revision v1 · error");
		expect(afterError).toContain("CACHE_DOWN");
	});

	test("legacy writer log falls back to latest notes and report text", () => {
		const engine = makeEngine();
		engine.notes = "LATEST_LEGACY_NOTES";
		engine.report = "LATEST_LEGACY_REPORT";
		engine.reportVersion = 1;
		engine.endedAt = T0 + 5_000;
		engine.current = { participantId: "mom", kind: "report" };
		const { screen } = makeFixture(engine);
		screen.handleInput("\x14");
		engine.current = null;
		const text = plain(screen.render(WIDTH));

		expect(text).toContain("LATEST_LEGACY_NOTES");
		expect(text).toContain("LATEST_LEGACY_REPORT");
		expect(text).toContain("report v1");
	});

	test("ctrl+s export includes writer tools and history", async () => {
		const topic = `Writer export ${randomUUID()}`;
		const base = config();
		const sessionConfig: SessionConfig = {
			...base,
			topic,
			mom: base.mom ? { ...base.mom, tools: ["read"] } : null,
		};
		const engine = new DiscussionEngine(sessionConfig, runner, undefined, {
			sessionId: "ui-writer-export",
			cwd: "/tmp/andron-ui-writer-export",
		});
		engine.phase = "stopped";
		engine.round = 2;
		engine.startedAt = T0;
		engine.endedAt = T0 + 1_000;
		engine.notes = "NOTES";
		engine.report = "REPORT";
		engine.reportVersion = 1;
		const toolCall = {
			id: "export-writer-tool",
			name: "read",
			input: { path: "writer.md" },
			output: "WRITER_EXPORT_OUTPUT",
			startedAt: 1,
			endedAt: 2,
		};
		engine.notesHistory.push({ round: 1, text: "NOTES", timestamp: T0 + 1 });
		engine.reportHistory.push({ version: 1, text: "REPORT", timestamp: T0 + 2 });
		engine.writerAttempts.push(
			{
				task: "notes",
				round: 1,
				version: 0,
				status: "ok",
				startedAt: T0 + 1,
				endedAt: T0 + 2,
				toolCalls: [toolCall],
			},
			{
				task: "report",
				round: 1,
				version: 0,
				resultVersion: 1,
				status: "ok",
				startedAt: T0 + 3,
				endedAt: T0 + 4,
			},
			{
				task: "revision",
				round: 1,
				version: 1,
				status: "no-change",
				startedAt: T0 + 5,
				endedAt: T0 + 6,
			},
			{
				task: "revision",
				round: 1,
				version: 1,
				status: "error",
				startedAt: T0 + 7,
				endedAt: T0 + 8,
				error: "EXPORT_VERIFY_DOWN",
			},
		);
		const screen = new DiscussionScreen(new FakeTui() as unknown as TUI, engine, sessionConfig, {
			onReturnToSetup: () => {},
			onQuit: () => {},
		});
		const slug = topic
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);
		const prefix = `andron-${slug}-`;
		let path: string | undefined;
		try {
			screen.handleInput("\x13");
			const deadline = Date.now() + 2_000;
			while (Date.now() < deadline) {
				const files = await readdir(process.cwd());
				const found = files.find((file) => file.startsWith(prefix) && file.endsWith(".md"));
				if (found) {
					path = join(process.cwd(), found);
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			if (!path) throw new Error("export file was not written");
			const markdown = await readFile(path, "utf8");
			expect(markdown).toContain("## Writer attempts");
			expect(markdown).toContain("### Notes · round 1 · ok");
			expect(markdown).toContain("### Revision v1 · no-change");
			expect(markdown).toContain("### Revision v1 · error");
			expect(markdown).toContain("- error: EXPORT_VERIFY_DOWN");
			expect(markdown).toContain("tools: read");
			expect(markdown).toContain("WRITER_EXPORT_OUTPUT");
		} finally {
			screen.dispose();
			if (path) await rm(path, { force: true });
		}
	});

	test("details overlay shows enabled tools", async () => {
		const { screen } = makeFixture();
		screen.handleInput("\x07");
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("tools     read");
		await checkGolden("details-tools", rendered);
	});
});
