import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SPINNER_INTERVAL_MS, initThemeSync, setSpinnerInterval, type TUI } from "@oh-my-pi/pi-tui";
import { DiscussionEngine } from "../../src/core/engine.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
import { DEFAULT_SETTINGS, type SessionConfig } from "../../src/core/types.ts";
import type { ShellApprovalRequest } from "../../src/adapters/tools/shell.ts";
import { ApprovalBroker } from "../../src/ui/discussion/approval.ts";
import { DiscussionScreen } from "../../src/ui/discussion/screen.ts";
/**
 * Golden render for the host-command approval modal lives under
 * `tests/ui/golden/approval/`.
 *
 * Normalization: strip ANSI escapes and trailing spaces, then append `<<<END>>>`;
 * layout, wrapping, and indentation are preserved. The modal contains no clock
 * or other volatile data. Regenerate with:
 *   UPDATE_GOLDENS=1 bun test tests/ui/approval-overlay.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "approval");
const WIDTH = 100;
const ROWS = 24;

const runner: TurnRunner = {
	run: async () => ({ status: "error", error: "fixture runner is never invoked" }),
	effectiveThinking: (_provider, _modelId, requested) => requested,
};

class FakeTui {
	readonly terminal = { rows: ROWS };
	renders = 0;
	requestRender(): void {
		this.renders++;
	}
}

function config(): SessionConfig {
	return {
		topic: "Approval fixture",
		participants: [{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-1", thinking: "low" }],
		mom: null,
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
	broker: ApprovalBroker;
	tui: FakeTui;
	quits: () => number;
}

const fixtures: Fixture[] = [];

function makeFixture(): Fixture {
	const tui = new FakeTui();
	const broker = new ApprovalBroker();
	const engine = new DiscussionEngine(config(), runner, undefined, {
		sessionId: "ui-approval",
		cwd: "/tmp/andron-ui-approval",
	});
	engine.phase = "discussion";
	let quits = 0;
	const screen = new DiscussionScreen(
		tui as unknown as TUI,
		engine,
		config(),
		{
			onReturnToSetup: () => {},
			onQuit: () => {
				quits++;
			},
		},
		undefined,
		broker,
	);
	const fixture = { screen, engine, broker, tui, quits: () => quits };
	fixtures.push(fixture);
	return fixture;
}

const APPROVAL: ShellApprovalRequest = {
	command: "bun test tests/core/engine.test.ts",
	cwd: "src",
	timeoutMs: 30_000,
	requester: { id: "ada", name: "Ada", role: "participant" },
};

async function requestApproval(fixture: Fixture) {
	const controller = new AbortController();
	return { controller, pending: fixture.broker.request(APPROVAL, controller.signal) };
}

beforeAll(() => {
	initThemeSync("unicode", false, "dark", "dark");
	setSpinnerInterval(0);
});

afterAll(() => {
	setSpinnerInterval(DEFAULT_SPINNER_INTERVAL_MS);
});

afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.screen.dispose();
});

describe("approval overlay", () => {
	test("renders the exact host command, cwd, timeout, and safe actions", async () => {
		const fixture = makeFixture();
		const { pending } = await requestApproval(fixture);
		const rendered = fixture.screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("SHELL APPROVAL");
		expect(text).toContain("requester");
		expect(text).toContain("Ada · participant");
		expect(text).toContain("bun test tests/core/engine.test.ts");
		expect(text).toContain("src");
		expect(text).toContain("30000ms");
		expect(text).toContain("not sandboxed");
		expect(text).toContain("allow once");
		expect(text).toContain("deny");
		await checkGolden("shell-approval", rendered);
		expect(fixture.broker.pending()).not.toBeNull();
		fixture.screen.handleInput("a");
		expect(await pending).toBe("once");
		expect(fixture.broker.pending()).toBeNull();
		expect(plain(fixture.screen.render(WIDTH))).not.toContain("SHELL APPROVAL");
	});

	test("shows writer requester attribution", async () => {
		const fixture = makeFixture();
		const controller = new AbortController();
		const pending = fixture.broker.request(
			{ ...APPROVAL, requester: { id: "mom", name: "Minutes", role: "writer" } },
			controller.signal,
		);
		const text = plain(fixture.screen.render(WIDTH));

		expect(text).toContain("Minutes · writer");
		fixture.broker.resolve("deny");
		expect(await pending).toBe("deny");
	});

	test("allows for the session and denies with d or escape", async () => {
		const sessionFixture = makeFixture();
		const session = await requestApproval(sessionFixture);
		sessionFixture.screen.handleInput("s");
		expect(await session.pending).toBe("session");

		const denyFixture = makeFixture();
		const denied = await requestApproval(denyFixture);
		denyFixture.screen.handleInput("d");
		expect(await denied.pending).toBe("deny");

		const escapeFixture = makeFixture();
		const escaped = await requestApproval(escapeFixture);
		escapeFixture.screen.handleInput("\x1b");
		expect(await escaped.pending).toBe("deny");
	});

	test("ignores unrelated keys while approval is pending", async () => {
		const fixture = makeFixture();
		const { pending } = await requestApproval(fixture);
		fixture.screen.handleInput("x");

		expect(fixture.broker.pending()).not.toBeNull();
		expect(plain(fixture.screen.render(WIDTH))).toContain("SHELL APPROVAL");
		fixture.screen.handleInput("a");
		expect(await pending).toBe("once");
	});

	test("escapes terminal control characters in the command", async () => {
		const fixture = makeFixture();
		const controller = new AbortController();
		const pending = fixture.broker.request(
			{ command: "echo \x1b[31mred\x07\r\t", cwd: "src", timeoutMs: 30_000, requester: APPROVAL.requester },
			controller.signal,
		);
		const text = plain(fixture.screen.render(WIDTH));

		expect(text).toContain("\\x1b[31mred\\x07\\x0d\\x09");
		expect(text).not.toContain("\x1b[31mred");
		fixture.broker.resolve("deny");
		expect(await pending).toBe("deny");
	});

	test("ctrl+c denies, stops the engine, and quits", async () => {
		const fixture = makeFixture();
		const { pending } = await requestApproval(fixture);
		fixture.screen.handleInput("\x03");

		expect(await pending).toBe("deny");
		expect(fixture.broker.pending()).toBeNull();
		expect(fixture.engine.phase).toBe("stopped");
		expect(fixture.quits()).toBe(1);
	});

	test("subscribes to broker changes and unsubscribes on dispose", async () => {
		const fixture = makeFixture();
		const before = fixture.tui.renders;
		const { pending } = await requestApproval(fixture);
		expect(fixture.tui.renders).toBe(before + 1);
		fixture.broker.resolve("deny");
		expect(await pending).toBe("deny");
		expect(fixture.tui.renders).toBe(before + 2);
		fixture.screen.dispose();
		fixture.broker.request(APPROVAL, new AbortController().signal);
		expect(fixture.tui.renders).toBe(before + 2);
	});

	test("toggles the shell guard with alt+g and shows it in the header", async () => {
		const fixture = makeFixture();
		fixture.screen.handleInput("\x1bg");
		const rendered = fixture.screen.render(WIDTH);
		const text = plain(rendered);

		expect(fixture.broker.guardEnabled()).toBe(false);
		expect(text).toContain("shell guard OFF");
		expect(text).toContain("Shell guard disabled");
		await checkGolden("guard-off", rendered);

		fixture.screen.handleInput("\x1bg");
		const back = plain(fixture.screen.render(WIDTH));
		expect(fixture.broker.guardEnabled()).toBe(true);
		expect(back).not.toContain("shell guard OFF");
		expect(back).toContain("Shell guard enabled");
	});
});
