import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	DEFAULT_SPINNER_INTERVAL_MS,
	initThemeSync,
	ScrollView,
	setSpinnerInterval,
	type TUI,
} from "@oh-my-pi/pi-tui";
import { DiscussionEngine } from "../../src/core/engine.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
import {
	DEFAULT_SETTINGS,
	type SessionConfig,
	type ThinkingLevel,
	type TranscriptMessage,
} from "../../src/core/types.ts";
import { DiscussionScreen, scrollViewByWheel, WHEEL_SCROLL_LINES } from "../../src/ui/discussion/screen.ts";

/**
 * Golden renders live under `tests/ui/golden/mouse-scroll/` and
 * `tests/ui/golden/reporting/`.
 *
 * Normalization: strip ANSI escape sequences (SGR colors, cursor moves) and
 * trailing spaces, then append one newline. Raw text, layout, wrapping, and
 * leading indentation stay exactly as rendered.
 *
 * Regenerate only after the behavior assertions pass:
 *   UPDATE_GOLDENS=1 bun test tests/ui/mouse-scroll.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "mouse-scroll");
const REPORTING_GOLDEN_DIR = join(import.meta.dir, "golden", "reporting");
const WIDTH = 100;
const ROWS = 24;
const T0 = Date.UTC(2026, 0, 1, 14, 2);
const TAG = "FIXTURE-TAIL-MARKER";
const LATE = "FIXTURE-LATE-DELTA";
const FOLLOWED = "FIXTURE-AFTER-FOLLOW";

const originalTz = process.env.TZ;

class FakeTui {
	readonly terminal = { rows: ROWS };
	renders = 0;
	requestRender(): void {
		this.renders += 1;
	}
}

const runner: TurnRunner = {
	run: async () => ({ status: "error", error: "fixture runner is never invoked" }),
	effectiveThinking: (_provider, _modelId, requested) => requested,
};

function makeConfig(): SessionConfig {
	const participant = (id: string, name: string, colorIndex: number) => ({
		id,
		name,
		provider: "fixture",
		modelId: `model-${colorIndex}`,
		thinking: "low" as ThinkingLevel,
	});
	return {
		topic: "Design a zero-downtime multi-region migration plan",
		participants: [participant("ada", "Ada", 1), participant("bob", "Bob", 2)],
		mom: { name: "Minutes", provider: "fixture", modelId: "model-mom" },
		settings: { ...DEFAULT_SETTINGS },
	};
}

function makeMessage(
	overrides: Partial<TranscriptMessage> & Pick<TranscriptMessage, "id" | "authorName" | "content">,
): TranscriptMessage {
	return {
		role: "agent",
		authorId: "ada",
		kind: "discussion",
		timestamp: T0,
		...overrides,
	};
}

const LONG_A =
	"Logical replication is the first seam: publish the tables that survive the cutover, then let each region replay from a regional slot. We should rehearse the failover twice and measure replication lag before we promise anything to the customer.";
const LONG_B =
	"A dual-write window sounds safer than it is without idempotency keys. I would rather freeze one write path, verify the lag, and only then flip reads and retire the old writer in a second step.";
const LONG_C =
	"One correction to the rollback story: backups alone do not restore a region that is still accepting writes. The plan needs a documented drain and a fence token so the old primary cannot come back.";
const LONG_D =
	"We can rehearse the whole cutover in staging with production-shaped data and an injected provider outage. That turns the unknown into a checklist instead of an argument on the day of the migration.";

function notesFixture(): string {
	const rounds: string[] = [];
	for (let index = 1; index <= 14; index += 1) {
		rounds.push(
			`- Round ${index}: the group converged on a staged cutover with a measured lag gate, an idempotent dual-write window, and a fenced rollback path.`,
		);
		rounds.push("");
	}
	return rounds.join("\n");
}

const REPORT = [
	"# Zero-downtime migration",
	"",
	"1. Publish the schema and backfill before any writer changes.",
	"2. Rehearse the cutover twice, then freeze one write path.",
	"3. Verify lag, flip reads, and retire the old writer.",
	"4. Keep a fence token so the retired primary cannot accept writes.",
].join("\n");

function makeEngine(): DiscussionEngine {
	const engine = new DiscussionEngine(makeConfig(), runner, undefined, {
		sessionId: "ui-mouse-scroll",
		cwd: "/tmp/andron-ui-mouse-scroll",
	});
	engine.phase = "discussion";
	engine.round = 2;
	engine.startedAt = T0;
	engine.messages = [
		makeMessage({ id: 1, authorName: "Ada", content: LONG_A, quorum: true }),
		makeMessage({ id: 2, authorId: "bob", authorName: "Bob", content: LONG_B, quorum: false }),
		makeMessage({ id: 3, authorName: "Ada", content: LONG_C, quorum: true }),
		makeMessage({ id: 4, authorId: "bob", authorName: "Bob", content: LONG_D, quorum: true }),
		makeMessage({ id: 5, authorName: "Ada", content: LONG_A, quorum: true }),
		makeMessage({ id: 6, authorId: "bob", authorName: "Bob", content: LONG_B, quorum: true }),
		makeMessage({ id: 7, authorName: "Ada", content: `${LONG_C} ${TAG}`, quorum: true }),
	];
	engine.notes = notesFixture();
	engine.notesHistory.push({ round: 1, text: notesFixture(), timestamp: T0 });
	engine.report = REPORT;
	engine.reportVersion = 1;
	engine.reportHistory.push({ version: 1, text: REPORT, timestamp: T0, after: "Bob" });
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
	engine.momUsage = { input: 300, output: 200, total: 500, cost: 0.0042, turns: 2 };
	engine.current = { participantId: "ada", kind: "discussion" };
	engine.partial = "The rehearsal should include a provider outage so the fence path is exercised under load.";
	return engine;
}

function stripAnsi(value: string): string {
	return value
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[_^X][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function plain(lines: readonly string[]): string {
	return lines
		.map((line) => stripAnsi(line).replace(/[ \t]+$/u, ""))
		.join("\n")
		.concat("\n");
}

interface Fixture {
	screen: DiscussionScreen;
	engine: DiscussionEngine;
	fake: FakeTui;
}

const fixtures: Fixture[] = [];

function makeFixture(): Fixture {
	const fake = new FakeTui();
	const engine = makeEngine();
	const screen = new DiscussionScreen(fake as unknown as TUI, engine, makeConfig(), {
		onReturnToSetup: () => {},
		onQuit: () => {},
	});
	const fixture = { screen, engine, fake };
	fixtures.push(fixture);
	return fixture;
}

function makeReportingFixture(
	artifactsDir = "/tmp/andron-artifacts/session-a",
	warning?: () => string | null,
): Fixture {
	const fake = new FakeTui();
	const engine = new DiscussionEngine(makeConfig(), runner, undefined, {
		sessionId: "ui-mouse-reporting",
		cwd: "/tmp/andron-ui-mouse-reporting",
	});
	engine.phase = "reporting";
	engine.round = 2;
	engine.startedAt = T0;
	const messages: TranscriptMessage[] = [
		makeMessage({ id: 1, role: "user", authorId: null, authorName: "You", content: "TOPIC" }),
		makeMessage({ id: 2, authorName: "Ada", content: LONG_A }),
		makeMessage({ id: 3, authorId: "bob", authorName: "Bob", content: LONG_B }),
		{
			id: 4,
			role: "mom",
			authorId: "mom",
			authorName: "Minutes",
			kind: "report",
			content: "Draft v1 ready — 6 lines.",
			timestamp: T0,
		},
		makeMessage({ id: 5, authorId: "ada", authorName: "Ada", kind: "review", content: "Approved report v1." }),
		{
			id: 6,
			role: "mom",
			authorId: "mom",
			authorName: "Minutes",
			kind: "revision",
			content: "Reviewed after Ada's approval — no changes.",
			timestamp: T0,
		},
	];
	engine.messages = messages;
	engine.notes = notesFixture();
	engine.notesHistory.push({ round: 1, text: notesFixture(), timestamp: T0 });
	engine.report = REPORT;
	engine.reportVersion = 1;
	engine.reportHistory.push({ version: 1, text: REPORT, timestamp: T0 });
	engine.approved.add("ada");
	engine.runtime.set("ada", {
		status: "idle",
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
	engine.momUsage = { input: 300, output: 200, total: 500, cost: 0.0042, turns: 2 };
	engine.current = { participantId: "bob", kind: "review" };
	const screen = new DiscussionScreen(
		fake as unknown as TUI,
		engine,
		makeConfig(),
		{
			onReturnToSetup: () => {},
			onQuit: () => {},
		},
		{ dir: artifactsDir, ...(warning ? { warning } : {}) },
	);
	const fixture = { screen, engine, fake };
	fixtures.push(fixture);
	return fixture;
}

async function checkGolden(name: string, lines: readonly string[], dir: string = GOLDEN_DIR): Promise<void> {
	const actual = plain(lines);
	const path = join(dir, `${name}.txt`);
	if (process.env.UPDATE_GOLDENS === "1") {
		await mkdir(dir, { recursive: true });
		await Bun.write(path, actual);
		return;
	}
	const expected = await Bun.file(path).text();
	expect(actual, `golden ${name} (update with UPDATE_GOLDENS=1)`).toBe(expected);
}

const WHEEL_UP = "\x1b[<64;10;10M";
const WHEEL_DOWN = "\x1b[<65;10;10M";
const CLICK = "\x1b[<0;10;10M";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const CTRL_N = "\x0e";
const CTRL_R = "\x12";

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

describe("scrollViewByWheel", () => {
	test("moves three rows and restores tail-follow only at the bottom", () => {
		const view = new ScrollView([], { height: 5, followTail: true, scrollbar: "never" });
		const rows = Array.from({ length: 20 }, (_, index) => `row ${index}`);
		view.setLines(rows);
		expect(view.getMaxScrollOffset()).toBe(15);
		expect(view.getScrollOffset()).toBe(15);

		scrollViewByWheel(view, -1, true);
		expect(view.getScrollOffset()).toBe(15 - WHEEL_SCROLL_LINES);

		view.setLines([...rows, "appended while detached"]);
		expect(view.getScrollOffset()).toBe(15 - WHEEL_SCROLL_LINES);

		for (let index = 0; index < 8; index += 1) scrollViewByWheel(view, 1, true);
		expect(view.getScrollOffset()).toBe(view.getMaxScrollOffset());

		view.setLines([...rows, "appended while attached", "tail"]);
		expect(view.getScrollOffset()).toBe(view.getMaxScrollOffset());
	});
});

describe("DiscussionScreen mouse scrolling", () => {
	test("roster and minutes show per-agent costs", () => {
		const { screen } = makeFixture();
		const wide = plain(screen.render(96));
		expect(wide).toContain("$0.01");
		expect(wide).toContain("$0.0071");
		expect(wide).toContain("$0.0042");
		expect(wide).toContain("500 tok");

		const compact = plain(screen.render(80));
		expect(compact).toContain("$0.01");
		expect(compact).toContain("$0.0071");
	});

	test("participant rows show zero usage before any turn", () => {
		const { screen, engine } = makeFixture();
		for (const id of ["ada", "bob"]) {
			const runtime = engine.runtime.get(id);
			if (runtime) runtime.usage = { input: 0, output: 0, total: 0, cost: 0, turns: 0 };
		}
		const wide = plain(screen.render(96));
		expect(wide).toContain("0 tok · —");
		expect(wide).toContain("$0.0042");

		const compact = plain(screen.render(80));
		expect(compact).toContain("0 tok · —");
	});

	test("wheel-up detaches the transcript and a streaming delta cannot yank it", () => {
		const { screen, engine } = makeFixture();
		const atTail = plain(screen.render(WIDTH));
		expect(atTail.split("\n")[0]).not.toContain("↑");
		expect(atTail).toContain(TAG);

		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		expect(plain(screen.render(WIDTH)).split("\n")[0]).toContain(`↑ ${3 * WHEEL_SCROLL_LINES} rows`);

		const detached = plain(screen.render(WIDTH));
		expect(detached).not.toContain(TAG);

		engine.messages = [
			...engine.messages,
			makeMessage({ id: 8, authorId: "bob", authorName: "Bob", content: `${LONG_B} ${LATE}`, quorum: true }),
		];
		const afterDelta = plain(screen.render(WIDTH));
		expect(afterDelta).toBe(detached);
		expect(afterDelta).not.toContain(LATE);
	});

	test("wheel-down back at the bottom re-enables tail-follow", () => {
		const { screen, engine } = makeFixture();
		plain(screen.render(WIDTH));
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		engine.messages = [
			...engine.messages,
			makeMessage({ id: 8, authorId: "bob", authorName: "Bob", content: `${LONG_B} ${LATE}`, quorum: true }),
		];
		expect(plain(screen.render(WIDTH))).not.toContain(LATE);

		for (let index = 0; index < 20; index += 1) screen.handleInput(WHEEL_DOWN);
		const backAtTail = plain(screen.render(WIDTH));
		expect(backAtTail.split("\n")[0]).not.toContain("↑");
		expect(backAtTail).toContain(LATE);

		engine.messages = [
			...engine.messages,
			makeMessage({ id: 9, authorName: "Ada", content: `${LONG_C} ${FOLLOWED}`, quorum: true }),
		];
		const followed = plain(screen.render(WIDTH));
		expect(followed.split("\n")[0]).not.toContain("↑");
		expect(followed).toContain(FOLLOWED);
	});

	test("wheel and click reports never reach the editor buffer", () => {
		const { screen, fake } = makeFixture();
		screen.handleInput("draft");
		const rendersBefore = fake.renders;

		screen.handleInput(WHEEL_UP);
		screen.handleInput(CLICK);
		screen.handleInput(WHEEL_DOWN);
		screen.handleInput("x");

		const rendered = plain(screen.render(WIDTH));
		expect(rendered).toContain("draftx");
		expect(rendered).not.toContain("[<");
		expect(fake.renders).toBeGreaterThan(rendersBefore);
	});

	test("keyboard scrolling is unchanged", () => {
		const { screen } = makeFixture();
		expect(plain(screen.render(WIDTH)).split("\n")[0]).not.toContain("↑");

		screen.handleInput(PAGE_UP);
		expect(plain(screen.render(WIDTH)).split("\n")[0]).toContain("↑ ");

		screen.handleInput(PAGE_DOWN);
		expect(plain(screen.render(WIDTH)).split("\n")[0]).not.toContain("↑");
	});

	test("wheel-down scrolls an open overlay pane", () => {
		const { screen } = makeFixture();
		screen.handleInput(CTRL_N);
		const top = plain(screen.render(WIDTH));
		expect(top).toContain("PRIVATE MINUTES");
		expect(top).toContain("Round 1:");

		screen.handleInput(WHEEL_DOWN);
		const scrolled = plain(screen.render(WIDTH));
		expect(scrolled).not.toBe(top);
		expect(scrolled).not.toContain("Round 1:");

		screen.handleInput(WHEEL_UP);
		expect(plain(screen.render(WIDTH))).toBe(top);
	});
});

describe("reporting display", () => {
	test("shows summary cards and the reporting order without inlining the report", () => {
		const { screen } = makeReportingFixture();
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("Draft v1 ready — 6 lines.");
		expect(text).toContain("Reviewed after Ada's approval — no changes.");
		expect(text).toContain("ctrl+r report · ctrl+t agent log");
		expect(text).toContain("Minutes → Ada → Minutes → Bob");
		expect(text).not.toContain("Rehearse the cutover twice, then freeze one write path.");
	});

	test("compact reporting shows the order line and summary cards", () => {
		const { screen } = makeReportingFixture();
		const text = plain(screen.render(80));

		expect(text).toContain("Minutes → Ada → Minutes → Bob");
		expect(text).toContain("Draft v1 ready — 6 lines.");
		expect(text).toContain("ctrl+r report · ctrl+t agent log");
	});

	test("reporting summary and order golden", async () => {
		const { screen } = makeReportingFixture();
		const rendered = screen.render(WIDTH);
		await checkGolden("reporting-order", rendered, REPORTING_GOLDEN_DIR);
	});

	test("compact reporting golden", async () => {
		const { screen } = makeReportingFixture();
		const rendered = screen.render(80);
		await checkGolden("reporting-compact", rendered, REPORTING_GOLDEN_DIR);
	});

	test("report overlay shows the artifact directory", async () => {
		const { screen } = makeReportingFixture("/tmp/andron-artifacts/session-42");
		screen.handleInput(CTRL_R);
		const rendered = screen.render(WIDTH);
		const text = plain(rendered);
		expect(text).toContain("REPORT v1");
		expect(text).toContain("artifacts: /tmp/andron-artifacts/session-42");
		await checkGolden("report-overlay-artifacts", rendered, REPORTING_GOLDEN_DIR);
	});

	test("report overlay shows an artifact warning", () => {
		const { screen } = makeReportingFixture("/tmp/andron-artifacts/session-42", () => "disk full\nretry");
		screen.handleInput(CTRL_R);
		const text = plain(screen.render(WIDTH));
		expect(text).toContain("artifact warning: disk full retry");
	});
});

describe("golden screens", () => {
	test("transcript at tail", async () => {
		const { screen } = makeFixture();
		const rendered = screen.render(WIDTH);
		expect(plain(rendered)).toContain(TAG);
		await checkGolden("transcript-tail", rendered);
	});

	test("transcript after wheel-up", async () => {
		const { screen } = makeFixture();
		expect(plain(screen.render(WIDTH))).toContain(TAG);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		const rendered = screen.render(WIDTH);
		expect(plain(rendered).split("\n")[0]).toContain(`↑ ${3 * WHEEL_SCROLL_LINES} rows`);
		expect(plain(rendered)).not.toContain(TAG);
		await checkGolden("transcript-wheel-up", rendered);
	});

	test("transcript after wheel-down back at tail", async () => {
		const { screen } = makeFixture();
		expect(plain(screen.render(WIDTH))).toContain(TAG);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_UP);
		screen.handleInput(WHEEL_DOWN);
		screen.handleInput(WHEEL_DOWN);
		screen.handleInput(WHEEL_DOWN);
		const rendered = screen.render(WIDTH);
		expect(plain(rendered).split("\n")[0]).not.toContain("↑");
		expect(plain(rendered)).toContain(TAG);
		await checkGolden("transcript-wheel-down-tail", rendered);
	});

	test("roster costs at minimum wide width", async () => {
		const { screen } = makeFixture();
		const rendered = screen.render(96);
		const text = plain(rendered);
		expect(text).toContain("$0.01");
		expect(text).toContain("$0.0042");
		await checkGolden("roster-costs-96", rendered);
	});

	test("overlay notes pane after wheel-down", async () => {
		const { screen } = makeFixture();
		screen.handleInput(CTRL_N);
		expect(plain(screen.render(WIDTH))).toContain("Round 1:");
		screen.handleInput(WHEEL_DOWN);
		const rendered = screen.render(WIDTH);
		expect(plain(rendered)).toContain("PRIVATE MINUTES");
		expect(plain(rendered)).not.toContain("Round 1:");
		await checkGolden("overlay-notes-wheel-down", rendered);
	});
});
