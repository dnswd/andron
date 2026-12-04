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
import type { TurnRequest, TurnResult, TurnRunner } from "../../src/core/turn-runner.ts";
import { DEFAULT_SETTINGS, type SessionConfig, type ThinkingLevel } from "../../src/core/types.ts";
import { DiscussionScreen } from "../../src/ui/discussion/screen.ts";

/**
 * Golden renders live under `tests/ui/golden/pause/`.
 * Regenerate with: UPDATE_GOLDENS=1 bun test tests/ui/pause-resume.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "pause");
const WIDTH = 100;
const ROWS = 24;
const T0 = Date.UTC(2026, 0, 1, 14, 2);
const originalTz = process.env.TZ;

class FakeTui {
	readonly terminal = { rows: ROWS };
	requestRender(): void {}
}

function config(): SessionConfig {
	return {
		topic: "Pause fixture",
		participants: [
			{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-1", thinking: "low" as ThinkingLevel },
			{ id: "bob", name: "Bob", provider: "fixture", modelId: "model-2", thinking: "off" as ThinkingLevel },
		],
		mom: { name: "Minutes", provider: "fixture", modelId: "model-mom" },
		settings: { ...DEFAULT_SETTINGS },
	};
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
	requests: TurnRequest[];
	returns: () => number;
}

const fixtures: Fixture[] = [];

function makeFixture(): Fixture {
	const requests: TurnRequest[] = [];
	let calls = 0;
	let returns = 0;
	const runner: TurnRunner = {
		async run(request): Promise<TurnResult> {
			calls++;
			requests.push(request);
			if (calls === 1) {
				await new Promise<void>((resolve) => {
					if (request.signal.aborted) return resolve();
					request.signal.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "aborted" };
			}
			return {
				status: "ok",
				text: "ADA\n<QUORUM>TRUE</QUORUM>",
				thinking: "",
				usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
			};
		},
		effectiveThinking: (_provider, _modelId, requested) => requested,
	};
	const engine = new DiscussionEngine(config(), runner, undefined, {
		sessionId: "ui-pause",
		cwd: "/tmp/andron-ui-pause",
	});
	const screen = new DiscussionScreen(
		new FakeTui() as unknown as TUI,
		engine,
		config(),
		{
			onReturnToSetup: () => {
				returns++;
			},
			onQuit: () => {},
		},
	);
	const fixture = { screen, engine, requests, returns: () => returns };
	fixtures.push(fixture);
	return fixture;
}

/** Starts the engine and pauses on the first in-flight turn. */
async function startAndPause(fixture: Fixture): Promise<void> {
	const started = fixture.engine.start();
	expect(fixture.requests).toHaveLength(1);
	fixture.screen.handleInput("\x1bp");
	await started;
}

beforeAll(() => {
	process.env.TZ = "UTC";
	initThemeSync("unicode", false, "dark", "dark");
	setSpinnerInterval(0);
	setSystemTime(new Date(T0));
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

describe("pause and resume", () => {
	test("alt+p pauses and resumes the interrupted agent without skipping it", async () => {
		const fixture = makeFixture();
		await startAndPause(fixture);

		expect(fixture.engine.paused).toBe(true);
		const rendered = fixture.screen.render(WIDTH);
		const text = plain(rendered);
		expect(text).toContain("⏸ paused");
		expect(text).toContain("alt+p resume");
		expect(text).toContain("Session paused");
		await checkGolden("paused", rendered);

		fixture.screen.handleInput("\x1bp");
		await new Promise<void>((resolve) => {
			const unsubscribe = fixture.engine.subscribe((event) => {
				if (event.type === "message" && event.message.authorId === "ada") {
					unsubscribe();
					fixture.engine.stop();
					resolve();
				}
			});
		});

		expect(fixture.requests.map((request) => request.participantId)).toEqual(["ada", "ada"]);
		expect(fixture.engine.messages.find((message) => message.authorId === "ada")?.content).toContain("ADA");
	});

	test("leaving a paused session keeps it resumable", async () => {
		const fixture = makeFixture();
		await startAndPause(fixture);

		fixture.screen.handleInput("\x11");
		const confirm = plain(fixture.screen.render(WIDTH));
		expect(confirm).toContain("PAUSED SESSION");
		expect(confirm).toContain("keep it resumable");

		fixture.screen.handleInput("r");
		expect(fixture.engine.phase).toBe("discussion");
		expect(fixture.engine.paused).toBe(true);
		expect(fixture.returns()).toBe(1);
	});

	test("ctrl+c on a paused session quits without stopping (keeps it resumable)", async () => {
		const fixture = makeFixture();
		await startAndPause(fixture);
		expect(fixture.engine.paused).toBe(true);

		// A paused session has no in-flight turn to abort, so the stop shortcut
		// must not destroy its resumability.
		fixture.screen.handleInput("\x03");
		expect(fixture.engine.phase).toBe("discussion");
		expect(fixture.engine.paused).toBe(true);
	});
});
