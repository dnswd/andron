import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { initThemeSync, type TUI } from "@oh-my-pi/pi-tui";
import { DiscussionEngine } from "../../src/core/engine.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
import { DEFAULT_SETTINGS, type SessionConfig } from "../../src/core/types.ts";
import type { AskRequest } from "../../src/adapters/tools/ask.ts";
import { createAskTool } from "../../src/adapters/tools/ask.ts";
import { AskBroker } from "../../src/ui/discussion/ask.ts";
import { DiscussionScreen } from "../../src/ui/discussion/screen.ts";

const GOLDEN_DIR = join(import.meta.dir, "golden", "ask");
const WIDTH = 100;
const ROWS = 30;

const runner: TurnRunner = {
	run: async () => ({ status: "error", error: "fixture runner is never invoked" }),
	effectiveThinking: (_provider, _modelId, requested) => requested,
};

class FakeTui {
	readonly terminal = { rows: ROWS, columns: WIDTH };
	renders = 0;
	requestRender(): void {
		this.renders++;
	}
}

function config(): SessionConfig {
	return {
		topic: "Ask fixture",
		participants: [{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-1", thinking: "low" }],
		mom: null,
		settings: { ...DEFAULT_SETTINGS },
	};
}

const REQUEST: AskRequest = {
	requester: { id: "ada", name: "Ada", role: "participant" },
	html: `<form>
<p>Sessions live in memory and are lost on restart.</p>
<label>Session lifetime (days) <input type="number" name="ttl_days" min="1" required></label>
</form>`,
};

function plain(lines: readonly string[]): string {
	return lines
		.map((line) =>
			line
				.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
				.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
				.replace(/\x1b_[^\x07]*(?:\x07|\x1b\\)/g, "")
				.replace(/[\u2800-\u28ff]/gu, "⠿")
				.replace(/[ \t]+$/u, ""),
		)
		.join("\n");
}

async function checkGolden(name: string, lines: readonly string[]): Promise<void> {
	const actual = plain(lines).concat("\n<<<END>>>\n");
	const path = join(GOLDEN_DIR, `${name}.txt`);
	if (process.env.UPDATE_GOLDENS === "1") {
		await Bun.write(path, actual);
		return;
	}
	expect(actual, `golden ${name} (update with UPDATE_GOLDENS=1)`).toBe(await Bun.file(path).text());
}

interface Fixture {
	screen: DiscussionScreen;
	engine: DiscussionEngine;
	broker: AskBroker;
	tui: FakeTui;
}

const fixtures: Fixture[] = [];

function makeFixture(): Fixture {
	const tui = new FakeTui();
	const broker = new AskBroker();
	const engine = new DiscussionEngine(config(), runner, undefined, {
		sessionId: "ui-ask",
		cwd: "/tmp/andron-ui-ask",
	});
	engine.phase = "discussion";
	const screen = new DiscussionScreen(
		tui as unknown as TUI,
		engine,
		config(),
		{ onReturnToSetup: () => {}, onQuit: () => {} },
		undefined,
		undefined,
		broker,
	);
	const fixture = { screen, engine, broker, tui };
	fixtures.push(fixture);
	return fixture;
}

beforeAll(() => {
	initThemeSync("unicode", false, "dark", "dark");
});

afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.screen.dispose();
});

describe("ask overlay", () => {
	test("renders the native form with OMP key hints", async () => {
		const fixture = makeFixture();
		const pending = fixture.broker.request(REQUEST, new AbortController().signal);
		const rendered = fixture.screen.render(WIDTH);
		const text = plain(rendered);

		expect(text).toContain("Sessions live in memory and are lost on restart.");
		expect(text).toContain("Session lifetime (days)");
		expect(text).toContain("Submit");
		expect(text).toContain("enter");
		await checkGolden("form", rendered);

		fixture.broker.resolve(null);
		await expect(pending).resolves.toBeNull();
		expect(plain(fixture.screen.render(WIDTH))).not.toContain("Session lifetime (days)");
	});

	test("submits typed form values through the broker", async () => {
		const fixture = makeFixture();
		const pending = fixture.broker.request(REQUEST, new AbortController().signal);
		fixture.screen.render(WIDTH);
		for (const char of "45") fixture.screen.handleInput(char);
		fixture.screen.handleInput("\t");
		fixture.screen.handleInput("\r");

		await expect(pending).resolves.toMatchObject({ data: { ttl_days: 45 } });
		expect(fixture.broker.pending()).toBeNull();
		expect(plain(fixture.screen.render(WIDTH))).not.toContain("Session lifetime (days)");
	});

	test("a submitted form reaches the tool result and the shared transcript", async () => {
		const fixture = makeFixture();
		const tool = createAskTool({
			present: (request, next) => fixture.broker.request(request, next),
			onAnswered: (_request, _result, content) => fixture.engine.publishUserAnswer(content),
		});
		const running = tool.execute(
			{ html: REQUEST.html },
			new AbortController().signal,
			{ actor: { id: "ada", name: "Ada", role: "participant" } },
		);
		fixture.screen.render(WIDTH);
		for (const char of "45") fixture.screen.handleInput(char);
		fixture.screen.handleInput("\t");
		fixture.screen.handleInput("\r");

		const result = await running;
		expect(result.isError).toBeUndefined();
		expect(result.content).toContain('"ttl_days": 45');
		const answer = fixture.engine.messages.at(-1);
		expect(answer).toMatchObject({ role: "user", kind: "answer" });
		expect(answer?.content).toContain("Question from Ada");
		expect(answer?.content).toContain("Session lifetime (days): 45");
	});

	test("escape hands keys to the composer, a second escape cancels", async () => {
		const fixture = makeFixture();
		const pending = fixture.broker.request(REQUEST, new AbortController().signal);
		fixture.screen.render(WIDTH);
		fixture.screen.handleInput("\x1b");
		expect(fixture.broker.pending()).not.toBeNull();
		fixture.screen.handleInput("\x1b");
		await expect(pending).resolves.toBeNull();
	});

	test("subscribes to broker changes and unsubscribes on dispose", async () => {
		const fixture = makeFixture();
		const before = fixture.tui.renders;
		const pending = fixture.broker.request(REQUEST, new AbortController().signal);
		expect(fixture.tui.renders).toBe(before + 1);
		fixture.broker.resolve(null);
		await pending;
		expect(fixture.tui.renders).toBe(before + 2);
		fixture.screen.dispose();
		fixture.broker.request(REQUEST, new AbortController().signal);
		expect(fixture.tui.renders).toBe(before + 2);
	});
});
