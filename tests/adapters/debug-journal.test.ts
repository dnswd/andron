import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DebugJournal, DebugTurnRunner } from "../../src/adapters/debug-journal.ts";
import { isRecord } from "../../src/core/guards.ts";
import type { TurnRequest, TurnResult, TurnRunner } from "../../src/core/turn-runner.ts";
import type { ThinkingLevel } from "../../src/core/types.ts";

async function tempDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "andron-debug-journal-"));
}

function eventKind(entry: Record<string, unknown>): string | undefined {
	const event = entry.event;
	return isRecord(event) && typeof event.type === "string" ? event.type : undefined;
}

async function readEntries(path: string): Promise<Array<Record<string, unknown>>> {
	const text = await readFile(path, "utf8");
	const entries: Array<Record<string, unknown>> = [];
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		const parsed: unknown = JSON.parse(line);
		if (isRecord(parsed)) entries.push(parsed);
	}
	return entries;
}

function request(overrides: Partial<TurnRequest> = {}): TurnRequest {
	return {
		participantId: "ada",
		kind: "discussion",
		provider: "p",
		modelId: "m",
		thinking: "high" as ThinkingLevel,
		system: "SYS",
		prompt: "PROMPT",
		maxTokens: 4096,
		signal: new AbortController().signal,
		onDelta: () => {},
		onThinking: () => {},
		...overrides,
	};
}

const OK_RESULT: TurnResult = {
	status: "ok",
	text: "ANSWER",
	thinking: "REASONING",
	usage: { input: 1, output: 2, totalTokens: 3, cost: 0.01 },
	toolCalls: [{ id: "t1", name: "read", input: { path: "a" }, startedAt: 1, endedAt: 2, output: "DATA" }],
};

describe("debug journal", () => {
	test("records the full turn, events without deltas, and errors", async () => {
		const dir = await tempDir();
		const journal = new DebugJournal(dir);
		journal.session("open", { sessionId: "s-1" });
		journal.event({ type: "delta", participantId: "ada", kind: "discussion", delta: "x" });
		journal.event({ type: "phase", phase: "discussion" });
		journal.turn(request(), OK_RESULT, 12);
		journal.error("boom", new Error("bad"));
		await journal.flush();
		journal.close();

		const entries = await readEntries(join(dir, "journal.jsonl"));
		expect(entries[0]).toMatchObject({ type: "session", kind: "open", sessionId: "s-1" });
		const turn = entries.find((entry) => entry.type === "turn");
		expect(turn).toMatchObject({
			participantId: "ada",
			kind: "discussion",
			system: "SYS",
			prompt: "PROMPT",
			text: "ANSWER",
			thinkingText: "REASONING",
			durationMs: 12,
		});
		const toolCalls = turn?.toolCalls;
		expect(Array.isArray(toolCalls) ? toolCalls.length : 0).toBe(1);
		const usage = turn?.usage;
		expect(isRecord(usage) ? usage.totalTokens : undefined).toBe(3);
		const events = entries.filter((entry) => entry.type === "event").map(eventKind);
		expect(events).toEqual(["phase"]);
		expect(entries.some((entry) => entry.type === "error" && entry.message === "bad")).toBe(true);
	});

	test("records a failed turn with its error", async () => {
		const dir = await tempDir();
		const journal = new DebugJournal(dir);
		journal.turn(request(), { status: "error", error: "BOOM" }, 5);
		await journal.flush();
		journal.close();

		const entries = await readEntries(join(dir, "journal.jsonl"));
		const turn = entries.find((entry) => entry.type === "turn");
		expect(turn).toMatchObject({ status: "error", error: "BOOM" });
		expect(entries.some((entry) => entry.type === "error" && entry.scope === "turn:discussion")).toBe(true);
	});

	test("wraps a turn runner and journals each request/result", async () => {
		const dir = await tempDir();
		const journal = new DebugJournal(dir);
		const inner: TurnRunner = {
			run: async () => OK_RESULT,
			effectiveThinking: (_provider, _modelId, requested) => requested,
		};
		const runner = new DebugTurnRunner(inner, () => journal);
		await runner.run(request());
		await journal.flush();
		journal.close();

		const entries = await readEntries(join(dir, "journal.jsonl"));
		const turn = entries.find((entry) => entry.type === "turn");
		expect(turn).toMatchObject({ type: "turn", text: "ANSWER", participantId: "ada" });
	});

	test("rotates the journal at the size cap", async () => {
		const dir = await tempDir();
		const journal = new DebugJournal(dir, { maxBytes: 4096 });
		journal.turn(request({ prompt: "p".repeat(3000), system: "s".repeat(3000) }), OK_RESULT, 1);
		journal.turn(request({ prompt: "q".repeat(3000) }), OK_RESULT, 1);
		await journal.flush();
		journal.close();

		const backup = await stat(join(dir, "journal.1.jsonl"));
		expect(backup.size).toBeGreaterThan(0);
		expect((await stat(join(dir, "journal.jsonl"))).size).toBeGreaterThan(0);
	});
});
