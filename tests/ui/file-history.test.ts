import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	DEFAULT_SPINNER_INTERVAL_MS,
	initThemeSync,
	setSpinnerInterval,
	visibleWidth,
	type TUI,
} from "@oh-my-pi/pi-tui";
import { DiscussionEngine } from "../../src/core/engine.ts";
import type { FileMutation } from "../../src/core/tools.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
import { DEFAULT_SETTINGS, type SessionConfig } from "../../src/core/types.ts";
import { DiscussionScreen } from "../../src/ui/discussion/screen.ts";

/**
 * File-history golden renders live under `tests/ui/golden/files/`.
 *
 * Normalization: strip ANSI escapes and trailing spaces, then append `<<<END>>>`.
 * Layout, wrapping, and indentation are preserved; the clock is fixed.
 * Regenerate with:
 *   UPDATE_GOLDENS=1 bun test tests/ui/file-history.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "files");
const WIDTH = 100;
const ROWS = 32;
const COMPACT_WIDTH = 80;
const DENSE_WIDTH = 96;
const DENSE_ROWS = 24;
const T0 = Date.UTC(2026, 0, 1, 14, 2);
const ORIGINAL_TZ = process.env.TZ;

const runner: TurnRunner = {
	run: async () => ({ status: "error", error: "fixture runner is never invoked" }),
	effectiveThinking: (_provider, _modelId, requested) => requested,
};

class FakeTui {
	readonly terminal: { rows: number };
	requestRender(): void {}
	constructor(rows: number) {
		this.terminal = { rows };
	}
}

function config(): SessionConfig {
	return {
		topic: "File history fixture",
		participants: [
			{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-1", thinking: "low" },
			{ id: "bob", name: "Bob", provider: "fixture", modelId: "model-2", thinking: "off" },
		],
		mom: { name: "Minutes", provider: "fixture", modelId: "model-mom" },
		settings: { ...DEFAULT_SETTINGS },
	};
}

const MUTATIONS: FileMutation[] = [
	{ path: "src/core/engine.ts", tool: "edit", agentId: "ada", at: T0 + 1_000, additions: 2, deletions: 1 },
	{
		path: "docs/very/long/directory/path/changelog.md",
		tool: "write",
		agentId: "bob",
		at: T0 + 10_000,
		additions: 9,
		deletions: 0,
	},
	{ path: "src/core/engine.ts", tool: "edit", agentId: "bob", at: T0 + 11_000, additions: 3, deletions: 2 },
	{ path: "src/ui/discussion/screen.ts", tool: "edit", agentId: "ada", at: T0 + 5_500, additions: 1, deletions: 1 },
	{ path: "README.md", tool: "edit", agentId: "ada", at: T0 + 6_000, additions: 4, deletions: 2 },
	{ path: "tests/core/engine.test.ts", tool: "edit", agentId: "bob", at: T0 + 6_500, additions: 10, deletions: 5 },
	{ path: "src/adapters/tools/edit.ts", tool: "edit", agentId: "ada", at: T0 + 7_000, additions: 6, deletions: 6 },
	{ path: "src/adapters/tools/shell.ts", tool: "edit", agentId: "bob", at: T0 + 7_500, additions: 2, deletions: 0 },
	{ path: "package.json", tool: "edit", agentId: "ada", at: T0 + 8_000, additions: 1, deletions: 1 },
	{ path: "tsconfig.json", tool: "edit", agentId: "bob", at: T0 + 8_500, additions: 1, deletions: 0 },
	{ path: "docs/notes.md", tool: "write", agentId: "ada", at: T0 + 9_000, additions: 3, deletions: 1 },
];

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

interface Fixture {
	screen: DiscussionScreen;
	engine: DiscussionEngine;
}

const fixtures: Fixture[] = [];

function makeFixture(widthRows = ROWS): Fixture {
	const engine = new DiscussionEngine(config(), runner, undefined, {
		sessionId: "ui-file-history",
		cwd: "/tmp/andron-ui-file-history",
	});
	engine.phase = "stopped";
	engine.round = 2;
	engine.startedAt = T0;
	engine.endedAt = T0 + 3_723_000;
	engine.fileMutations.push(...MUTATIONS);
	const screen = new DiscussionScreen(
		new FakeTui(widthRows) as unknown as TUI,
		engine,
		config(),
		{ onReturnToSetup: () => {}, onQuit: () => {} },
	);
	const fixture = { screen, engine };
	fixtures.push(fixture);
	return fixture;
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
	if (ORIGINAL_TZ === undefined) delete process.env.TZ;
	else process.env.TZ = ORIGINAL_TZ;
});

afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.screen.dispose();
});

describe("file history sidebar", () => {
	test("renders newest-first file groups with counts and hidden entries", async () => {
		const { screen } = makeFixture();
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("FILES · 11");
		expect(text).toContain("notes.md");
		expect(text).toContain("engine.ts ×2 +5/−3");
		expect(text).toContain("changelog.md");
		expect(text).not.toContain("docs/very/long/directory/path/changelog.md");
		expect(text).toContain("+2 more files");
		expect(text.indexOf("engine.ts")).toBeLessThan(text.indexOf("notes.md"));
		await checkGolden("wide", rendered);
	});

	test("fits the minimum wide roster without overflowing", async () => {
		const { screen } = makeFixture(DENSE_ROWS);
		const rendered = screen.render(DENSE_WIDTH);
		const text = plain(rendered);

		expect(text).toContain("FILES · 11");
		expect(text).toContain("changelog.md");
		for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(DENSE_WIDTH);
		await checkGolden("dense", rendered);
	});

	test("shows file history in completed sessions", () => {
		const fixture = makeFixture();
		fixture.engine.phase = "completed";
		const text = plain(fixture.screen.render(WIDTH));

		expect(text).toContain("FILES · 11");
		expect(text).toContain("engine.ts");
	});

	test("shows a compact count instead of the roster section", async () => {
		const { screen } = makeFixture(DENSE_ROWS);
		const rendered = screen.render(COMPACT_WIDTH);
		const text = plain(rendered);

		expect(text).toContain("files 10 · 11 changes");
		expect(text).not.toContain("FILES ·");
		for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(COMPACT_WIDTH);
		await checkGolden("compact", rendered);
	});
});
