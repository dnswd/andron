import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir } from "node:fs/promises";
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
	const engine = new DiscussionEngine(config(), runner);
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
		expect(text).toContain("line one");
		expect(text).toContain("ENOENT: missing.txt");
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
		expect(text).toContain("waiting for result…");
		expect(text).toContain("Streaming answer");
		await checkGolden("live-tools", rendered);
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

	test("details overlay shows enabled tools", async () => {
		const { screen } = makeFixture();
		screen.handleInput("\x07");
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("tools     read");
		await checkGolden("details-tools", rendered);
	});
});
