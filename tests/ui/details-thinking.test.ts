import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { initThemeSync, type TUI } from "@oh-my-pi/pi-tui";
import { DiscussionEngine } from "../../src/core/engine.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
import {
	DEFAULT_SETTINGS,
	THINKING_LEVELS,
	type SessionConfig,
	type ThinkingLevel,
} from "../../src/core/types.ts";
import { DiscussionScreen } from "../../src/ui/discussion/screen.ts";

/**
 * Golden render for the participant details overlay lives under
 * `tests/ui/golden/details/`.
 *
 * Normalization: strip ANSI escape sequences (SGR colors, cursor moves) and
 * trailing spaces; every rendered viewport row is serialized exactly, including
 * trailing empty rows. A final `<<<END>>>` line is serialization framing (so the
 * file does not end with blank lines), not part of the layout. Internal layout,
 * wrapping, and leading indentation stay exactly as rendered.
 *
 * Regenerate only after the behavior assertions pass:
 *   UPDATE_GOLDENS=1 bun test tests/ui/details-thinking.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "details");
const WIDTH = 100;
const ROWS = 24;
const T0 = Date.UTC(2026, 0, 1, 14, 2);
const ORIGINAL_TZ = process.env.TZ;

/** Fixed model ladder used by the scripted runner: the stored "high" clamps to "medium". */
const LADDER: readonly ThinkingLevel[] = ["off", "low", "medium"];

const runner: TurnRunner = {
	run: async () => ({ status: "error", error: "fixture runner is never invoked" }),
	effectiveThinking: (_provider, _modelId, requested) => {
		const requestedIndex = THINKING_LEVELS.indexOf(requested);
		const supported = LADDER.filter((level) => THINKING_LEVELS.indexOf(level) <= requestedIndex);
		return supported[supported.length - 1] ?? "off";
	},
};

class FakeTui {
	readonly terminal = { rows: ROWS };
	requestRender(): void {}
}

function makeConfig(): SessionConfig {
	return {
		topic: "Design a zero-downtime multi-region migration plan",
		participants: [
			{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-clamped", thinking: "high" },
			{ id: "bob", name: "Bob", provider: "fixture", modelId: "model-clamped", thinking: "medium" },
		],
		mom: { name: "Minutes", provider: "fixture", modelId: "model-clamped" },
		settings: { ...DEFAULT_SETTINGS },
	};
}

function makeEngine(config: SessionConfig): DiscussionEngine {
	const engine = new DiscussionEngine(config, runner, undefined, {
		sessionId: "ui-details",
		cwd: "/tmp/andron-ui-details",
	});
	engine.phase = "discussion";
	engine.round = 1;
	engine.startedAt = T0;
	engine.runtime.set("ada", {
		status: "speaking",
		quorum: true,
		approved: true,
		usage: { input: 1200, output: 800, total: 2000, cost: 0.0123, turns: 3 },
	});
	engine.runtime.set("bob", {
		status: "idle",
		quorum: true,
		approved: false,
		usage: { input: 900, output: 400, total: 1300, cost: 0.0071, turns: 2 },
	});
	engine.approved.add("ada");
	return engine;
}

function stripAnsi(value: string): string {
	return value
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[_^X][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function plain(lines: readonly string[]): string {
	const rows = lines.map((line) => stripAnsi(line).replace(/[ \t]+$/u, ""));
	return [...rows, "<<<END>>>"].join("\n").concat("\n");
}

async function checkGolden(name: string, lines: readonly string[]): Promise<void> {
	const actual = plain(lines);
	const path = join(GOLDEN_DIR, `${name}.txt`);
	if (process.env.UPDATE_GOLDENS === "1") {
		await mkdir(GOLDEN_DIR, { recursive: true });
		await Bun.write(path, actual);
		return;
	}
	const expected = await Bun.file(path).text();
	expect(actual, `golden ${name} (update with UPDATE_GOLDENS=1)`).toBe(expected);
}

const screens: DiscussionScreen[] = [];
const engines: DiscussionEngine[] = [];

function makeFixture(): { screen: DiscussionScreen; engine: DiscussionEngine } {
	const config = makeConfig();
	const engine = makeEngine(config);
	const screen = new DiscussionScreen(new FakeTui() as unknown as TUI, engine, config, {
		onReturnToSetup: () => {},
		onQuit: () => {},
	});
	screens.push(screen);
	engines.push(engine);
	return { screen, engine };
}

const CTRL_G = "\x07";

beforeAll(() => {
	process.env.TZ = "UTC";
	initThemeSync("unicode", false, "dark", "dark");
	setSystemTime(new Date(T0 + 3_723_000));
});

afterAll(() => {
	setSystemTime();
	if (ORIGINAL_TZ === undefined) delete process.env.TZ;
	else process.env.TZ = ORIGINAL_TZ;
});

afterEach(() => {
	for (const screen of screens.splice(0)) screen.dispose();
	engines.length = 0;
});

describe("participant details thinking", () => {
	test("shows the effective clamped level instead of the stored requested level", async () => {
		const { screen, engine } = makeFixture();
		const stored = engine.config.participants[0];
		expect(stored?.thinking).toBe("high");
		expect(engine.effectiveThinking(stored!)).toBe("medium");

		screen.handleInput(CTRL_G);
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);
		expect(text).toContain("ADA");
		expect(text).toContain("thinking  medium");
		expect(text).not.toMatch(/thinking\s+high/u);
		expect(text).toContain("status    speaking");

		await checkGolden("details-effective-thinking", rendered);
	});
});
