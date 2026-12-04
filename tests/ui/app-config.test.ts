import { beforeAll, describe, expect, test, vi } from "bun:test";
import { initThemeSync, type TUI } from "@oh-my-pi/pi-tui";
import type { Catalog } from "../../src/adapters/catalog.ts";
import type { ConfigStore, StoredConfig } from "../../src/adapters/config-store.ts";
import type { PromptLibrary } from "../../src/adapters/prompt-library.ts";
import type { SessionArtifacts } from "../../src/adapters/session-artifacts.ts";
import type { SessionStore } from "../../src/adapters/session-store.ts";
import { DEFAULT_SETTINGS, emptyUsage, type PersistedSessionState, type SessionConfig } from "../../src/core/types.ts";
import { App, configFromStored, type AppStores } from "../../src/ui/app.ts";

const CATALOG = {
	registry: { find: () => undefined, getAll: () => [] },
	options: [],
} as unknown as Catalog;

function stripAnsi(value: string): string {
	return value
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[_^X][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function plain(lines: readonly string[]): string {
	return lines.map((line) => stripAnsi(line).replace(/[ \t]+$/u, "")).join("\n");
}

function stored(tools: string[]): StoredConfig {
	return {
		participants: [{ id: "ada", name: "Ada", provider: "p", modelId: "m", thinking: "low", tools }],
		mom: null,
		settings: { ...DEFAULT_SETTINGS },
		lastTopic: "TOPIC",
	};
}

const PROMPTS: PromptLibrary = {
	dir: "~/.andron/prompts",
	list: async () => [],
	read: async () => "",
	resolve: async (config) => config,
};

function makeStores(saved: StoredConfig[] = []): AppStores {
	const configStore: ConfigStore = {
		path: "config.json",
		load: async () => null,
		save: async (value) => {
			saved.push(value);
		},
	};
	const sessionStore: SessionStore = {
		save: () => {},
		fork: (state) => ({ ...state, id: "forked" }),
		flush: async () => {},
		list: async () => [],
		delete: () => {},
		migrateLegacy: async () => {},
	};
	const artifacts: SessionArtifacts = {
		sync: async () => {},
		read: async () => ({ text: "", path: "", savedAt: 0 }),
		remove: async () => {},
		flush: async () => {},
		dirFor: () => "",
	};
	return { config: configStore, sessions: sessionStore, prompts: PROMPTS, artifacts };
}

function makeUi(): TUI {
	return {
		terminal: { rows: 24 },
		requestRender: () => {},
		setFocus: () => {},
		stop: () => {},
		start: () => {},
	} as unknown as TUI;
}

function completedSession(config: SessionConfig): PersistedSessionState {
	return {
		version: 1,
		id: "session-a",
		cwd: "/tmp/project",
		savedAt: 1,
		config,
		phase: "completed",
		round: 1,
		messages: [],
		notes: "",
		notesHistory: [],
		report: "",
		reportVersion: 0,
		reportHistory: [],
		writerAttempts: [],
		currentIndex: 0,
		reviewIndex: 0,
		pass: 0,
		approved: [],
		pendingRevision: null,
		pendingReportDraft: false,
		quorumReached: false,
		fileMutations: [],
		momUsage: emptyUsage(),
		runtime: {},
		startedAt: 1,
		endedAt: 2,
	};
}

beforeAll(() => {
	initThemeSync("unicode", false, "dark", "dark");
});

describe("config load tool filtering", () => {
	test("keeps read/edit/write/grep/glob while dropping unknown names", () => {
		const config = configFromStored(
			stored(["read", "grep", "glob", "edit", "write", "bash", "ghost"]),
			CATALOG,
			["read", "edit", "write", "grep", "glob"],
		);
		expect(config.participants[0]?.tools).toEqual(["read", "grep", "glob", "edit", "write"]);
	});

	test.each(["shell", "browser"])("keeps %s only when the build exposes it", (name) => {
		const allowed = ["read", name];
		const disabled = configFromStored(stored(["read", name]), CATALOG, ["read"]);
		const enabled = configFromStored(stored(["read", name]), CATALOG, allowed);

		expect(disabled.participants[0]?.tools).toEqual(["read"]);
		expect(enabled.participants[0]?.tools).toEqual(allowed);
	});

	test("omits the tools field when no configured name survives", () => {
		const config = configFromStored(stored(["bash", "removed"]), CATALOG, ["read"]);
		expect(config.participants[0]).not.toHaveProperty("tools");
	});

	test("leaves seed configurations tool-less", () => {
		const config = configFromStored(null, CATALOG, ["read"]);
		expect(config.participants).toEqual([]);
		expect(config.mom).toBeNull();
	});

	test("restored sessions keep their historical tool policy for display", async () => {
		vi.useFakeTimers();
		try {
			const config: SessionConfig = {
				topic: "T",
				participants: [
					{
						id: "ada",
						name: "Ada",
						provider: "p",
						modelId: "m",
						thinking: "low",
						tools: ["read", "bash"],
					},
				],
				mom: { name: "Minutes", provider: "p", modelId: "m" },
				settings: { ...DEFAULT_SETTINGS },
			};
			const app = new App(makeUi(), CATALOG, makeStores(), null, [completedSession(config)]);
			app.handleInput("\r");
			for (let index = 0; index < 8; index += 1) await Promise.resolve();
			app.handleInput("\x07");
			const rendered = plain(app.render(100));
			expect(rendered).toContain("tools");
			expect(rendered).toContain("read, bash");
			app.handleInput("\x1b");
			app.handleInput("\x11");
			app.handleInput("r");
			for (let index = 0; index < 8; index += 1) await Promise.resolve();
			expect(plain(app.render(100))).toContain("setup");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("App setup wiring", () => {
	test("passes the build tool catalog into the participant form and persists the selection", async () => {
		const catalog = {
			registry: { find: () => undefined, getAll: () => [] },
			options: [
				{
					key: "fixture/model-1",
					provider: "fixture",
					id: "model-1",
					name: "Model",
					contextWindow: null,
					maxTokens: null,
				},
			],
		} as unknown as Catalog;
		const saved: StoredConfig[] = [];
		const app = new App(makeUi(), catalog, makeStores(saved), null, []);
		app.handleInput("e");
		const form = plain(app.render(100));
		expect(form).toContain("PARTICIPANT");
		expect(form).toContain("Tools");
		for (let index = 0; index < 3; index += 1) app.handleInput("\t");
		app.handleInput("\r");
		const picker = plain(app.render(100));
		expect(picker).toContain("of 9 enabled");
		expect(picker).toContain("[ ] edit-report");
		expect(picker).toContain("[ ] reopen-discussion");
		expect(picker).toContain("[ ] read");
		expect(picker).toContain("[ ] edit");
		expect(picker).toContain("[ ] write");
		expect(picker).toContain("[ ] grep");
		expect(picker).toContain("[ ] glob");
		expect(picker).toContain("[ ] shell");
		expect(picker).toContain("[ ] ask");
		expect(picker).toMatch(/read · read-only/u);
		expect(picker).toMatch(/grep · read-only/u);
		expect(picker).toMatch(/glob · read-only/u);
		expect(picker).toMatch(/edit · mutating/u);
		expect(picker).toMatch(/write · mutating/u);
		expect(picker).toMatch(/shell · host/u);
		expect(picker).toMatch(/ask · interactive/u);
		expect(picker).not.toContain("browser");
		app.handleInput(" ");
		app.handleInput("\r");
		app.handleInput("\x13");
		await Promise.resolve();
		expect(saved.at(-1)?.participants[0]?.tools).toEqual(["read"]);
		await app.flush();
	});

	test("registers browser only when a CDP URL is configured", async () => {
		const catalog = {
			registry: { find: () => undefined, getAll: () => [] },
			options: [
				{
					key: "fixture/model-1",
					provider: "fixture",
					id: "model-1",
					name: "Model",
					contextWindow: null,
					maxTokens: null,
				},
			],
		} as unknown as Catalog;
		const app = new App(makeUi(), catalog, makeStores(), null, [], "http://127.0.0.1:9222");
		app.handleInput("e");
		for (let index = 0; index < 3; index += 1) app.handleInput("\t");
		app.handleInput("\r");
		const picker = plain(app.render(100));
		expect(picker).toContain("of 10 enabled");
		expect(picker).toContain("[ ] ask");
		expect(picker).toContain("[ ] browser");
		expect(picker).toMatch(/browser · network/u);
		await app.flush();
	});
});
