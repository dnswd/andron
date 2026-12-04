import { describe, expect, test } from "bun:test";
import type { TUI } from "@oh-my-pi/pi-tui";
import { DEFAULT_SETTINGS, emptyUsage, type PersistedSessionState } from "../../src/core/types.ts";
import { SessionsScreen } from "../../src/ui/sessions/screen.ts";

function session(id: string): PersistedSessionState {
	return {
		version: 1,
		id,
		cwd: "/tmp/project",
		savedAt: 1,
		config: { topic: "T", participants: [], mom: null, settings: { ...DEFAULT_SETTINGS } },
		phase: "stopped",
		round: 0,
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
		endedAt: 1,
	};
}

function makeUi(): TUI {
	return { terminal: { rows: 24 }, requestRender: () => {} } as unknown as TUI;
}

describe("session browser fork", () => {
	test("f forks the selected session", () => {
		const forked: string[] = [];
		const screen = new SessionsScreen(makeUi(), "/tmp/project", [session("a"), session("b")], {
			onOpen: () => {},
			onNew: () => {},
			onFork: (state) => forked.push(state.id),
			onDelete: () => {},
			onQuit: () => {},
		});

		screen.handleInput("f");
		expect(forked).toEqual(["a"]);

		screen.handleInput("j");
		screen.handleInput("f");
		expect(forked).toEqual(["a", "b"]);
	});
});
