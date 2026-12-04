import { describe, expect, setSystemTime, test } from "bun:test";
import { DiscussionEngine, type EngineEnvironment } from "../../src/core/engine.ts";
import { createEditReportTool } from "../../src/adapters/tools/edit-report.ts";
import { discussantPrompt } from "../../src/core/prompts.ts";
import type { TurnRequest, TurnResult, TurnRunner } from "../../src/core/turn-runner.ts";
import type { ToolCallRecord, ToolSpec } from "../../src/core/tools.ts";
import {
	DEFAULT_SETTINGS,
	emptyUsage,
	type PersistedSessionState,
	type SessionConfig,
	type ThinkingLevel,
	type TranscriptMessage,
} from "../../src/core/types.ts";

const ada = { id: "ada", name: "Ada", provider: "p", modelId: "m", thinking: "low" as ThinkingLevel };
const bob = { id: "bob", name: "Bob", provider: "p", modelId: "m", thinking: "off" as ThinkingLevel };
const cy = { id: "cy", name: "Cy", provider: "p", modelId: "m", thinking: "off" as ThinkingLevel };

function config(overrides: Partial<SessionConfig> = {}): SessionConfig {
	return {
		topic: "TOPIC",
		participants: [ada, bob],
		mom: { name: "Minutes", provider: "p", modelId: "m" },
		settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 3 },
		...overrides,
	};
}

const TEST_ENVIRONMENT: EngineEnvironment = { sessionId: "test-session", cwd: "/tmp/andron-engine" };

function createEngine(
	sessionConfig: SessionConfig,
	runner: TurnRunner,
	state?: PersistedSessionState,
	environment?: EngineEnvironment,
): DiscussionEngine {
	// Existing specs script one result per turn; exercise retries explicitly.
	return new DiscussionEngine(sessionConfig, runner, state, environment ?? TEST_ENVIRONMENT, undefined, {
		attempts: 1,
		delayMs: 0,
	});
}

class ScriptedRunner implements TurnRunner {
	requests: TurnRequest[] = [];
	thinkingRequests: Array<[string, string, ThinkingLevel]> = [];
	#results: TurnResult[];
	#gates = new Map<number, Promise<void>>();
	#firstRequest = Promise.withResolvers<void>();
	#requestWaiters: Array<{ count: number; resolve: () => void }> = [];
	private readonly resolveFirst: () => void;

	constructor(results: TurnResult[], gates: Record<number, Promise<void>> = {}) {
		this.#results = results.slice();
		this.resolveFirst = this.#firstRequest.resolve;
		for (const [index, gate] of Object.entries(gates)) this.#gates.set(Number(index), gate);
	}

	waitForFirstRequest(): Promise<void> {
		return this.#firstRequest.promise;
	}

	waitForRequest(count: number): Promise<void> {
		if (this.requests.length >= count) return Promise.resolve();
		const waiter = Promise.withResolvers<void>();
		this.#requestWaiters.push({ count, resolve: waiter.resolve });
		return waiter.promise;
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		const index = this.requests.length;
		this.requests.push(request);
		this.resolveFirst();
		this.#requestWaiters = this.#requestWaiters.filter((waiter) => {
			if (this.requests.length < waiter.count) return true;
			waiter.resolve();
			return false;
		});
		const gate = this.#gates.get(index);
		if (gate) await gate;
		const result = this.#results.shift();
		if (!result) return { status: "error", error: "no scripted result" };
		if (result.status === "ok") {
			request.onDelta(result.text);
			if (result.thinking) request.onThinking(result.thinking);
		}
		return result;
	}

	effectiveThinking(provider: string, modelId: string, requested: ThinkingLevel): ThinkingLevel {
		this.thinkingRequests.push([provider, modelId, requested]);
		return requested;
	}
}

class AbortAwareRunner implements TurnRunner {
	requests: TurnRequest[] = [];
	#results: TurnResult[];
	#firstRequest = Promise.withResolvers<void>();

	constructor(results: TurnResult[]) {
		this.#results = results.slice();
	}

	waitForFirstRequest(): Promise<void> {
		return this.#firstRequest.promise;
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		const index = this.requests.length;
		this.requests.push(request);
		this.#firstRequest.resolve();
		if (index === 0) {
			await new Promise<void>((resolve) => {
				if (request.signal.aborted) return resolve();
				request.signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "aborted" };
		}
		const result = this.#results.shift();
		if (!result) return { status: "error", error: "no scripted result" };
		if (result.status === "ok") request.onDelta(result.text);
		return result;
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

class ThrowingRunner implements TurnRunner {
	async run(): Promise<TurnResult> {
		throw new Error("RUNNER_THROW");
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

class RetryingTurnRunner implements TurnRunner {
	requests: TurnRequest[] = [];

	async run(request: TurnRequest): Promise<TurnResult> {
		this.requests.push(request);
		request.onDelta("FAILED_PARTIAL");
		request.onAttemptStart?.(2);
		request.onDelta("SUCCESS");
		return {
			status: "ok",
			text: "SUCCESS",
			thinking: "",
			usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
		};
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

class ToolAwareRunner implements TurnRunner {
	requests: TurnRequest[] = [];
	#results: TurnResult[];
	#tools: ToolSpec[];

	constructor(results: TurnResult[], tools: ToolSpec[]) {
		this.#results = results.slice();
		this.#tools = tools;
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		this.requests.push(request);
		const result = this.#results.shift();
		if (!result) return { status: "error", error: "no scripted result" };
		if (result.status === "ok") request.onDelta(result.text);
		return result;
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}

	getTools(names: readonly string[]): readonly ToolSpec[] {
		return this.#tools.filter((tool) => names.includes(tool.name));
	}
}

class CallsThenResultRunner implements TurnRunner {
	requests: TurnRequest[] = [];
	#script: Array<{ result?: TurnResult; calls?: ToolCallRecord[]; throwAfterCalls?: string }>;

	constructor(script: Array<{ result?: TurnResult; calls?: ToolCallRecord[]; throwAfterCalls?: string }>) {
		this.#script = script.slice();
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		this.requests.push(request);
		const entry = this.#script.shift();
		if (!entry) return { status: "error", error: "no scripted result" };
		for (const call of entry.calls ?? []) {
			request.onToolStart?.(call);
			request.onToolEnd?.(call);
		}
		if (entry.throwAfterCalls !== undefined) throw new Error(entry.throwAfterCalls);
		if (!entry.result) return { status: "error", error: "no scripted result" };
		if (entry.result.status === "ok") request.onDelta(entry.result.text);
		return entry.result;
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

class MutationRunner implements TurnRunner {
	requests: TurnRequest[] = [];
	#results: TurnResult[];

	constructor(results: TurnResult[]) {
		this.#results = results.slice();
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		this.requests.push(request);
		const result = this.#results.shift();
		if (!result) return { status: "error", error: "no scripted result" };
		if (result.status === "ok") {
			request.onDelta(result.text);
			for (const call of result.toolCalls ?? []) {
				request.onToolStart?.(call);
				request.onToolEnd?.(call);
			}
		}
		return result;
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

class LiveToolRunner implements TurnRunner {
	requests: TurnRequest[] = [];
	liveAtStart = -1;
	liveAfterRetry = -1;
	liveAtEnd = -1;
	#readEngine: () => DiscussionEngine | undefined;

	constructor(readEngine: () => DiscussionEngine | undefined) {
		this.#readEngine = readEngine;
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		this.requests.push(request);
		const record: ToolCallRecord = { id: "live", name: "read", input: { path: "a" }, startedAt: 1 };
		request.onToolStart?.(record);
		this.liveAtStart = this.#readEngine()?.liveToolCalls.length ?? -1;
		request.onAttemptStart?.(2);
		this.liveAfterRetry = this.#readEngine()?.liveToolCalls.length ?? -1;
		const done: ToolCallRecord = { ...record, output: "DATA", endedAt: 2 };
		request.onToolEnd?.(done);
		const second: ToolCallRecord = { id: "live-2", name: "read", input: { path: "b" }, startedAt: 3 };
		request.onToolStart?.(second);
		request.onToolEnd?.({ ...second, output: "MORE", endedAt: 4 });
		this.liveAtEnd = this.#readEngine()?.liveToolCalls.length ?? -1;
		return {
			status: "ok",
			text: "ADA\n<QUORUM>TRUE</QUORUM>",
			thinking: "",
			usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
			toolCalls: [done, { ...second, output: "MORE", endedAt: 4 }],
		};
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

class AbortDuringToolRunner implements TurnRunner {
	requests: TurnRequest[] = [];

	async run(request: TurnRequest): Promise<TurnResult> {
		this.requests.push(request);
		request.onToolStart?.({ id: "aborted-tool", name: "read", input: {}, startedAt: 1 });
		await new Promise<void>((resolve) => {
			if (request.signal.aborted) return resolve();
			request.signal.addEventListener("abort", () => resolve(), { once: true });
		});
		return { status: "aborted" };
	}

	effectiveThinking(_provider: string, _modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return requested;
	}
}

function ok(text: string, thinking = ""): TurnResult {
	return {
		status: "ok",
		text,
		thinking,
		usage: { input: 10, output: 5, totalTokens: 15, cost: 0.001 },
	};
}

function okCalls(text: string, toolCalls: ToolCallRecord[]): TurnResult {
	return {
		status: "ok",
		text,
		thinking: "",
		usage: { input: 10, output: 5, totalTokens: 15, cost: 0.001 },
		toolCalls,
	};
}

function message(partial: Partial<TranscriptMessage>): TranscriptMessage {
	return {
		id: 1,
		role: "agent",
		authorId: "ada",
		authorName: "Ada",
		kind: "discussion",
		content: "",
		timestamp: 1,
		...partial,
	};
}

describe("DiscussionEngine", () => {
	test("runs discussion, notes, report, and reviews to consensus", async () => {
		const runner = new ScriptedRunner([
			ok("ada answer\n<QUORUM>TRUE</QUORUM>", "ADA_SECRET"),
			ok("bob answer\n<QUORUM>TRUE</QUORUM>", "BOB_SECRET"),
			ok("NOTES_ONE"),
			ok("REPORT_ONE"),
			ok("<APPROVED>"),
			ok("REPORT_ONE"),
			ok("<APPROVED>"),
			ok("REPORT_ONE"),
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.messages.slice(0, 3).map((entry) => entry.authorName)).toEqual(["You", "Ada", "Bob"]);
		expect(engine.messages.filter((entry) => entry.kind === "review")).toHaveLength(2);
		expect(engine.notes).toBe("NOTES_ONE");
		expect(engine.report).toBe("REPORT_ONE");
		expect(engine.reportVersion).toBe(1);
		expect([...engine.approved].sort()).toEqual(["ada", "bob"]);
		expect(runner.requests.map((request) => request.kind)).toEqual([
			"discussion",
			"discussion",
			"notes",
			"report",
			"review",
			"revision",
			"review",
			"revision",
		]);
		expect(runner.requests.map((request) => request.participantId)).toEqual([
			"ada",
			"bob",
			"mom",
			"mom",
			"ada",
			"mom",
			"bob",
			"mom",
		]);
		expect(runner.requests[1]?.prompt).not.toContain("ADA_SECRET");
		expect(runner.requests[2]?.tools).toBeUndefined();
		expect(runner.requests[4]?.prompt).not.toContain("ADA_SECRET");
		expect(runner.requests[4]?.prompt).not.toContain("BOB_SECRET");
		expect(engine.messages.filter((entry) => entry.authorId === "mom").map((entry) => entry.content)).toEqual([
			"Draft v1 ready — 1 lines.",
			"Reviewed after Ada's approval — no changes.",
			"Reviewed after Bob's approval — no changes.",
		]);
		expect(runner.requests.at(-1)?.kind).toBe("revision");
	});

	test("attaches parsed votes to discussion messages and snapshots them", async () => {
		const runner = new ScriptedRunner([
			ok("ada answer\n<QUORUM>TRUE</QUORUM>", "ADA_SECRET"),
			ok("bob answer\n<QUORUM>FALSE</QUORUM>", "BOB_SECRET"),
			ok("cy answer with no vote"),
		]);
		const engine = createEngine(config({ participants: [ada, bob, cy] }), runner);
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.authorId === "cy") engine.stop();
		});

		await engine.start();

		const discussionVotes = engine.messages
			.filter((entry) => entry.role === "agent" && entry.kind === "discussion")
			.map((entry) => entry.quorum);
		expect(discussionVotes).toEqual([true, false, undefined]);
		const snapshot = JSON.parse(JSON.stringify(engine.snapshot())) as PersistedSessionState;
		const restored = createEngine(config({ participants: [ada, bob, cy] }), new ScriptedRunner([]), snapshot);
		expect(
			restored.messages
				.filter((entry) => entry.role === "agent" && entry.kind === "discussion")
				.map((entry) => entry.quorum),
		).toEqual([true, false, undefined]);
	});

	test("passes per-participant tools and attaches tool records", async () => {
		const tool: ToolSpec = {
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			execute: async () => ({ content: "DATA" }),
		};
		const record: ToolCallRecord = {
			id: "tool-1",
			name: "read",
			input: { path: "file.txt" },
			output: "DATA",
			startedAt: 1,
			endedAt: 2,
		};
		const runner = new ToolAwareRunner(
			[
				{
					status: "ok",
					text: "ADA_READ\n<QUORUM>TRUE</QUORUM>",
					thinking: "",
					usage: { input: 10, output: 5, totalTokens: 15, cost: 0.001 },
					toolCalls: [record],
				},
				ok("BOB_ANSWER\n<QUORUM>TRUE</QUORUM>"),
			],
			[tool],
		);
		const engine = createEngine(
			config({ participants: [{ ...ada, tools: ["read"] }, bob] }),
			runner,
		);
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.authorId === "bob") engine.stop();
		});

		await engine.start();

		expect(runner.requests[0]?.tools?.map((entry) => entry.name)).toEqual(["read"]);
		expect(runner.requests[1]?.tools).toBeUndefined();
		const adaMessage = engine.messages.find((entry) => entry.authorId === "ada" && entry.kind === "discussion");
		expect(adaMessage?.toolCalls).toEqual([record]);
		const bobMessage = engine.messages.find((entry) => entry.authorId === "bob" && entry.kind === "discussion");
		expect(bobMessage?.toolCalls).toBeUndefined();
	});

	test("tracks live tool calls without snapshot saves", async () => {
		const holder: { engine?: DiscussionEngine } = {};
		const runner = new LiveToolRunner(() => holder.engine);
		const engine = createEngine(
			config({ participants: [{ ...ada, tools: ["read"] }, bob] }),
			runner,
		);
		holder.engine = engine;
		const eventTypes: string[] = [];
		const toolEvents: string[] = [];
		let liveOutputs: string[] = [];
		engine.subscribe((event) => {
			eventTypes.push(event.type);
			if (event.type === "tool_start" || event.type === "tool_end") {
				toolEvents.push(`${event.call.name}:${event.type}`);
			}
			if (event.type === "tool_end") {
				liveOutputs.push(engine.liveToolCalls.find((call) => call.id === event.call.id)?.output ?? "");
			}
			if (event.type === "message" && event.message.authorId === "ada") engine.stop();
		});
		let saves = 0;
		engine.onStateChange = () => {
			saves++;
		};

		await engine.start();

		const expectedSaves = eventTypes.filter(
			(type) => type !== "delta" && type !== "tool_start" && type !== "tool_end",
		).length;
		expect(saves).toBe(expectedSaves);
		expect(toolEvents).toEqual(["read:tool_start", "read:tool_end", "read:tool_start", "read:tool_end"]);
		expect(runner.liveAtStart).toBe(1);
		expect(runner.liveAfterRetry).toBe(0);
		expect(runner.liveAtEnd).toBe(2);
		expect(liveOutputs).toEqual(["DATA", "MORE"]);
		expect(engine.liveToolCalls).toEqual([]);
		const adaMessage = engine.messages.find((entry) => entry.authorId === "ada" && entry.kind === "discussion");
		expect(adaMessage?.toolCalls?.[0]).toMatchObject({ id: "live", name: "read", output: "DATA" });
	});

	test("orders the live turn as thinking, tool, thinking, text", async () => {
		const holder: { engine?: DiscussionEngine } = {};
		const running: ToolCallRecord = { id: "live-ordered", name: "read", input: { path: "a" }, startedAt: 1 };
		const done: ToolCallRecord = { ...running, endedAt: 2, output: "DATA" };
		let seen: string[] = [];
		const runner: TurnRunner = {
			async run(request) {
				request.onThinking("T1");
				request.onToolStart?.({ ...running });
				request.onToolEnd?.({ ...done });
				request.onThinking("T2");
				request.onDelta("D1");
				seen =
					holder.engine?.liveBlocks.map((block) =>
						block.kind === "tool" ? `tool:${block.call.id}` : `${block.kind}:${block.text}`,
					) ?? [];
				holder.engine?.stop();
				return {
					status: "ok",
					text: "D1\n<QUORUM>TRUE</QUORUM>",
					thinking: "T1T2",
					usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
				};
			},
			effectiveThinking: (_provider, _modelId, requested) => requested,
		};
		const engine = createEngine(config(), runner);
		holder.engine = engine;

		await engine.start();

		expect(seen).toEqual(["thinking:T1", "tool:live-ordered", "thinking:T2", "text:D1"]);
		expect(engine.liveBlocks).toEqual([]);
	});

	test("reports loop and turn scopes through the diagnostics seam", async () => {
		const entered: string[] = [];
		const released: string[] = [];
		const diagnostics = {
			enter(scope: string, op: string) {
				entered.push(`${scope}:${op}`);
				return () => {
					released.push(`${scope}:${op}`);
				};
			},
			record() {},
		};
		const runner = new ScriptedRunner([
			ok("ada\n<QUORUM>TRUE</QUORUM>"),
			ok("bob\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = new DiscussionEngine(config(), runner, undefined, TEST_ENVIRONMENT, diagnostics);

		await engine.start();

		expect(entered).toContain("engine.loop:loop");
		expect(entered).toContain("engine.turn:discussion:ada");
		expect(entered).toContain("engine.turn:notes:mom");
		expect(released).toContain("engine.loop:loop");
		expect(released.filter((entry) => entry === "engine.turn:discussion:ada")).toHaveLength(1);
	});

	test("clears live tool state when the turn is aborted", async () => {
		const runner = new AbortDuringToolRunner();
		const engine = createEngine(
			config({ participants: [{ ...ada, tools: ["read"] }, bob] }),
			runner,
		);
		const events: string[] = [];
		const turnEnded = Promise.withResolvers<void>();
		engine.subscribe((event) => {
			events.push(event.type);
			if (event.type === "turn_end") turnEnded.resolve();
			if (event.type === "tool_start") engine.stop();
		});

		await engine.start();
		await turnEnded.promise;

		expect(events).toContain("tool_start");
		expect(engine.phase).toBe("stopped");
		expect(engine.liveToolCalls).toEqual([]);
		expect(runner.requests).toHaveLength(1);
	});

	test("attaches tool records to review messages", async () => {
		const tool: ToolSpec = {
			name: "read",
			description: "Read",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: "REVIEW_DATA" }),
		};
		const record: ToolCallRecord = {
			id: "tool-review",
			name: "read",
			input: { path: "report.md" },
			output: "REVIEW_DATA",
			startedAt: 1,
			endedAt: 2,
		};
		const review = {
			status: "ok" as const,
			text: "<APPROVED>",
			thinking: "",
			usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
			toolCalls: [record],
		};
		const runner = new ToolAwareRunner(
			[
				ok("ADA\n<QUORUM>TRUE</QUORUM>"),
				ok("BOB\n<QUORUM>TRUE</QUORUM>"),
				ok("NOTES"),
				ok("REPORT"),
				review,
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			[tool],
		);
		const engine = createEngine(
			config({ participants: [{ ...ada, tools: ["read"] }, { ...bob, tools: ["read"] }] }),
			runner,
		);

		await engine.start();

		const adaReview = engine.messages.find((entry) => entry.authorId === "ada" && entry.kind === "review");
		expect(adaReview?.toolCalls).toEqual([record]);
		expect(engine.phase).toBe("completed");
	});

	test("records successful participant file mutations and restores them", async () => {
		const adaEdits: ToolCallRecord = {
			id: "edit-ada",
			name: "edit",
			input: { path: "src/a.ts" },
			output: "edited",
			startedAt: 1,
			endedAt: 2,
			mutations: [
				{ path: "src/a.ts", tool: "edit", at: 10, additions: 2, deletions: 0 },
				{ path: "docs/b.md", tool: "write", agentId: "bob", at: 11, additions: 5, deletions: 0 },
			],
		};
		const failed: ToolCallRecord = {
			id: "edit-failed",
			name: "edit",
			input: { path: "src/failed.ts" },
			error: "disk full",
			startedAt: 3,
			endedAt: 4,
			mutations: [{ path: "src/failed.ts", tool: "edit", at: 12, additions: 1, deletions: 0 }],
		};
		const shell: ToolCallRecord = {
			id: "shell-write",
			name: "shell",
			input: { command: "touch shell.txt" },
			output: "exit_code: 0",
			startedAt: 5,
			endedAt: 6,
			mutations: [{ path: "shell.txt", tool: "write", at: 13, additions: 1, deletions: 0 }],
		};
		const bobEdit: ToolCallRecord = {
			id: "edit-bob",
			name: "edit",
			input: { path: "src/a.ts" },
			output: "edited",
			startedAt: 7,
			endedAt: 8,
			mutations: [{ path: "src/a.ts", tool: "edit", at: 14, additions: 1, deletions: 1 }],
		};
		const runner = new MutationRunner([
			{
				status: "ok",
				text: "ADA\n<QUORUM>TRUE</QUORUM>",
				thinking: "",
				usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
				toolCalls: [adaEdits, failed, shell],
			},
			{
				status: "ok",
				text: "BOB\n<QUORUM>TRUE</QUORUM>",
				thinking: "",
				usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
				toolCalls: [bobEdit],
			},
		]);
		const engine = createEngine(config(), runner);
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.authorId === "bob") engine.stop();
		});

		await engine.start();

		expect(engine.fileMutations).toEqual([
			{ path: "src/a.ts", tool: "edit", agentId: "ada", at: 10, additions: 2, deletions: 0 },
			{ path: "docs/b.md", tool: "write", agentId: "ada", at: 11, additions: 5, deletions: 0 },
			{ path: "src/a.ts", tool: "edit", agentId: "bob", at: 14, additions: 1, deletions: 1 },
		]);
		const snapshot = engine.snapshot();
		expect(snapshot.fileMutations).toEqual(engine.fileMutations);
		const restored = createEngine(config(), new ScriptedRunner([]), snapshot);
		expect(restored.fileMutations).toEqual(engine.fileMutations);
	});

	test("records mutations from returned tool records without callbacks", async () => {
		const record: ToolCallRecord = {
			id: "returned-edit",
			name: "edit",
			input: { path: "src/a.ts" },
			output: "edited",
			startedAt: 1,
			endedAt: 2,
			mutations: [{ path: "src/a.ts", tool: "edit", at: 9, additions: 2, deletions: 2 }],
		};
		const runner = new ToolAwareRunner(
			[
				{
					status: "ok",
					text: "ADA\n<QUORUM>TRUE</QUORUM>",
					thinking: "",
					usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
					toolCalls: [record],
				},
			],
			[],
		);
		const engine = createEngine(config(), runner);
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.authorId === "ada") engine.stop();
		});

		await engine.start();

		expect(engine.fileMutations).toEqual([
			{ path: "src/a.ts", tool: "edit", agentId: "ada", at: 9, additions: 2, deletions: 2 },
		]);
	});

	test("caps the file mutation journal to the newest entries", async () => {
		const mutations = Array.from({ length: 205 }, (_, index) => ({
			path: `src/file-${index}.ts`,
			tool: "edit",
			at: index,
			additions: 1,
			deletions: 0,
		}));
		const record: ToolCallRecord = {
			id: "bulk-edit",
			name: "edit",
			input: {},
			output: "edited",
			startedAt: 1,
			endedAt: 2,
			mutations,
		};
		const runner = new MutationRunner([
			{
				status: "ok",
				text: "ADA\n<QUORUM>TRUE</QUORUM>",
				thinking: "",
				usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
				toolCalls: [record],
			},
		]);
		const engine = createEngine(config(), runner);
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.authorId === "ada") engine.stop();
		});

		await engine.start();

		expect(engine.fileMutations).toHaveLength(200);
		expect(engine.fileMutations[0]?.path).toBe("src/file-5.ts");
		expect(engine.fileMutations.at(-1)?.path).toBe("src/file-204.ts");
	});

	test("passes writer tools and persists writer tool calls without file mutations", async () => {
		const readTool: ToolSpec = {
			name: "read",
			description: "Read",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			execute: async () => ({ content: "DATA" }),
		};
		const noteCall: ToolCallRecord = {
			id: "writer-note",
			name: "read",
			input: { path: "notes.md" },
			output: "NOTE_DATA",
			startedAt: 1,
			endedAt: 2,
			mutations: [{ path: "writer-note.txt", tool: "edit", at: 2, additions: 1, deletions: 0 }],
		};
		const reportCall: ToolCallRecord = {
			id: "writer-report",
			name: "read",
			input: { path: "report.md" },
			output: "REPORT_DATA",
			startedAt: 3,
			endedAt: 4,
		};
		const revisionCall: ToolCallRecord = {
			id: "writer-revision",
			name: "read",
			input: { path: "revision.md" },
			output: "REVISION_DATA",
			startedAt: 5,
			endedAt: 6,
		};
		const runner = new ToolAwareRunner(
			[
				ok("ADA\n<QUORUM>TRUE</QUORUM>"),
				ok("BOB\n<QUORUM>TRUE</QUORUM>"),
				{
					status: "ok",
					text: "NOTES",
					thinking: "",
					usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
					toolCalls: [noteCall],
				},
				{
					status: "ok",
					text: "REPORT",
					thinking: "",
					usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
					toolCalls: [reportCall],
				},
				ok("fix please"),
				{
					status: "ok",
					text: "REPORT V2",
					thinking: "",
					usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
					toolCalls: [revisionCall],
				},
			],
			[readTool],
		);
		const engine = createEngine(
			config({ mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["read", "ghost"] } }),
			runner,
		);
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.kind === "revision") engine.stop();
		});

		await engine.start();

		const writerRequests = runner.requests.filter(
			(request) => request.kind === "notes" || request.kind === "report" || request.kind === "revision",
		);
		expect(writerRequests.map((request) => request.kind)).toEqual(["notes", "report", "revision"]);
		for (const request of writerRequests) {
			expect(request.tools?.map((tool) => tool.name)).toEqual(["read"]);
			expect(request.participantName).toBe("Minutes");
			expect(request.actorRole).toBe("writer");
		}
		const discussionRequests = runner.requests.filter((request) => request.kind === "discussion");
		expect(discussionRequests.map((request) => `${request.participantName}:${request.actorRole}`)).toEqual([
			"Ada:participant",
			"Bob:participant",
		]);
		expect(engine.writerAttempts).toHaveLength(3);
		expect(engine.writerAttempts[0]).toMatchObject({
			task: "notes",
			round: 1,
			version: 0,
			status: "ok",
			toolCalls: [noteCall],
		});
		expect(engine.writerAttempts[1]).toMatchObject({
			task: "report",
			round: 1,
			version: 0,
			resultVersion: 1,
			status: "ok",
			toolCalls: [reportCall],
		});
		expect(engine.writerAttempts[2]).toMatchObject({
			task: "revision",
			round: 1,
			version: 1,
			resultVersion: 2,
			status: "ok",
			toolCalls: [revisionCall],
		});
		expect(engine.notesHistory[0]?.toolCalls).toBeUndefined();
		expect(engine.reportHistory[0]?.toolCalls).toBeUndefined();
		expect(engine.reportHistory[1]?.toolCalls).toBeUndefined();
		expect(engine.reportHistory[1]?.after).toBe("Ada");
		expect(engine.fileMutations).toEqual([]);
		expect(engine.messages.find((entry) => entry.authorId === "ada")?.toolCalls).toBeUndefined();
		expect(engine.messages.find((entry) => entry.authorId === "bob")?.toolCalls).toBeUndefined();

		const snapshot = engine.snapshot();
		expect(snapshot.writerAttempts).toEqual(engine.writerAttempts);
		const restored = createEngine(config(), new ScriptedRunner([]), snapshot);
		expect(restored.writerAttempts).toEqual(engine.writerAttempts);
	});

	test("dedupes a writer tool call reported through onToolEnd and the final result", async () => {
		const call: ToolCallRecord = {
			id: "dup-call",
			name: "read",
			input: { path: "notes.md" },
			output: "DATA",
			startedAt: 1,
			endedAt: 2,
		};
		const runner = new CallsThenResultRunner([
			{ result: ok("ADA\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("BOB\n<QUORUM>TRUE</QUORUM>") },
			{
				result: {
					status: "ok",
					text: "NOTES",
					thinking: "",
					usage: { input: 1, output: 1, totalTokens: 2, cost: 0 },
					toolCalls: [call],
				},
				calls: [call],
			},
		]);
		const engine = createEngine(config(), runner);
		engine.subscribe((event) => {
			if (event.type === "notes") engine.stop();
		});

		await engine.start();

		expect(engine.writerAttempts).toHaveLength(1);
		expect(engine.writerAttempts[0]).toMatchObject({
			task: "notes",
			status: "ok",
			toolCalls: [{ id: "dup-call", name: "read", output: "DATA" }],
		});
		expect(engine.writerAttempts[0]?.toolCalls).toHaveLength(1);
	});

	test("writer report failure preserves notes and records no report history", async () => {
		const reportCall: ToolCallRecord = {
			id: "report-failure-call",
			name: "read",
			input: { path: "report.md" },
			output: "READ_BEFORE_FAILURE",
			startedAt: 1,
			endedAt: 2,
		};
		const failedReportCall: ToolCallRecord = {
			id: "report-failure-tool-error",
			name: "read",
			input: { path: "missing.md" },
			error: "READ_FAILED",
			startedAt: 3,
			endedAt: 4,
		};
		const runner = new CallsThenResultRunner([
			{ result: ok("ADA\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("BOB\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("NOTES") },
			{
				result: { status: "error", error: "REPORT_DOWN" },
				calls: [reportCall, failedReportCall],
			},
		]);
		const engine = createEngine(
			config({ mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["read"] } }),
			runner,
		);

		await engine.start();

		expect(engine.phase).toBe("reporting");
		expect(engine.paused).toBe(true);
		expect(engine.notes).toBe("NOTES");
		expect(engine.notesHistory).toHaveLength(1);
		expect(engine.notesHistory[0]?.toolCalls).toBeUndefined();
		expect(engine.report).toBe("");
		expect(engine.reportHistory).toEqual([]);
		expect(engine.fileMutations).toEqual([]);
		expect(
			engine.messages.some(
				(entry) =>
					entry.authorName === "System" &&
					entry.content.includes("could not draft the report after 1 attempts: REPORT_DOWN"),
			),
		).toBe(true);
		expect(engine.writerAttempts).toHaveLength(2);
		expect(engine.writerAttempts[0]).toMatchObject({ task: "notes", status: "ok" });
		expect(engine.writerAttempts[1]).toMatchObject({
			task: "report",
			round: 1,
			version: 0,
			status: "error",
			toolCalls: [reportCall, failedReportCall],
			error: "REPORT_DOWN",
		});
		expect(engine.writerAttempts[1]?.resultVersion).toBeUndefined();
		const writerRequests = runner.requests.filter(
			(request) => request.kind === "notes" || request.kind === "report",
		);
		expect(writerRequests).toHaveLength(2);
	});

	test("writer notes failure pauses before reporting", async () => {
		const noteCall: ToolCallRecord = {
			id: "notes-failure-call",
			name: "read",
			input: { path: "notes.md" },
			output: "READ_BEFORE_FAILURE",
			startedAt: 1,
			endedAt: 2,
		};
		const runner = new CallsThenResultRunner([
			{ result: ok("ADA\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("BOB\n<QUORUM>TRUE</QUORUM>") },
			{ result: { status: "error", error: "NOTES_DOWN" }, calls: [noteCall] },
		]);
		const engine = createEngine(
			config({ mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["read"] } }),
			runner,
		);

		await engine.start();

		expect(engine.phase).toBe("discussion");
		expect(engine.paused).toBe(true);
		expect(engine.notes).toBe("");
		expect(engine.notesHistory).toEqual([]);
		expect(engine.writerAttempts).toHaveLength(1);
		expect(engine.writerAttempts[0]).toMatchObject({
			task: "notes",
			version: 0,
			status: "error",
			toolCalls: [noteCall],
			error: "NOTES_DOWN",
		});
		expect(engine.report).toBe("");
		expect(engine.reportHistory).toEqual([]);
	});

	test("retains notes tool calls when the writer turn throws", async () => {
		const call: ToolCallRecord = {
			id: "notes-throw-call",
			name: "read",
			input: { path: "notes.md" },
			output: "DATA",
			startedAt: 1,
			endedAt: 2,
		};
		const runner = new CallsThenResultRunner([
			{ result: ok("ADA\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("BOB\n<QUORUM>TRUE</QUORUM>") },
			{ throwAfterCalls: "NOTES_THROW", calls: [call] },
		]);
		const engine = createEngine(config(), runner);
		engine.subscribe((event) => {
			if (event.type === "notice" && engine.writerAttempts.length === 1) engine.stop();
		});

		await engine.start();

		expect(engine.writerAttempts).toHaveLength(1);
		expect(engine.writerAttempts[0]).toMatchObject({
			task: "notes",
			version: 0,
			status: "error",
			error: "NOTES_THROW",
			toolCalls: [{ id: "notes-throw-call", name: "read", output: "DATA" }],
		});
		expect(engine.notesHistory).toEqual([]);
	});

	test("retains report tool calls when the writer turn throws", async () => {
		const call: ToolCallRecord = {
			id: "report-throw-call",
			name: "read",
			input: { path: "report.md" },
			output: "DATA",
			startedAt: 1,
			endedAt: 2,
		};
		const runner = new CallsThenResultRunner([
			{ result: ok("ADA\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("BOB\n<QUORUM>TRUE</QUORUM>") },
			{ result: ok("NOTES") },
			{ throwAfterCalls: "REPORT_THROW", calls: [call] },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("reporting");
		expect(engine.paused).toBe(true);
		expect(engine.report).toBe("");
		expect(engine.reportVersion).toBe(0);
		expect(engine.reportHistory).toEqual([]);
		expect(engine.writerAttempts.at(-1)).toMatchObject({
			task: "report",
			version: 0,
			status: "error",
			error: "REPORT_THROW",
			toolCalls: [{ id: "report-throw-call", name: "read", output: "DATA" }],
		});
	});

	test("does not journal aborted writer turns", async () => {
		const runner = new ScriptedRunner([
			ok("ADA\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB\n<QUORUM>TRUE</QUORUM>"),
			{ status: "aborted" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.writerAttempts).toEqual([]);
		expect(engine.notesHistory).toEqual([]);
	});

	test("does not journal an aborted report draft", async () => {
		const runner = new ScriptedRunner([
			ok("ADA\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			{ status: "aborted" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.writerAttempts.map((attempt) => attempt.task)).toEqual(["notes"]);
		expect(engine.report).toBe("");
		expect(engine.reportVersion).toBe(0);
		expect(engine.reportHistory).toEqual([]);
	});

	test("does not journal an aborted revision", async () => {
		const runner = new ScriptedRunner([
			ok("ADA\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			{ status: "aborted" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.writerAttempts.map((attempt) => attempt.task)).toEqual(["notes", "report"]);
		expect(engine.report).toBe("REPORT");
		expect(engine.reportVersion).toBe(1);
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1]);
		expect(engine.messages.some((entry) => entry.kind === "review")).toBe(true);
	});

	test("writer tools default to none and unavailable names are dropped", async () => {
		const writers: Array<Partial<SessionConfig>> = [
			{},
			{ mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["ghost"] } },
		];
		for (const overrides of writers) {
			const runner = new ToolAwareRunner(
				[
					ok("ADA\n<QUORUM>TRUE</QUORUM>"),
					ok("BOB\n<QUORUM>TRUE</QUORUM>"),
					ok("NOTES"),
					ok("REPORT"),
				],
				[
					{
						name: "read",
						description: "Read",
						parameters: { type: "object", properties: {} },
						execute: async () => ({ content: "DATA" }),
					},
				],
			);
			const engine = createEngine(config(overrides), runner);
			engine.subscribe((event) => {
				if (event.type === "report") engine.stop();
			});

			await engine.start();

			const writerRequests = runner.requests.filter(
				(request) => request.kind === "notes" || request.kind === "report",
			);
			expect(writerRequests).toHaveLength(2);
			for (const request of writerRequests) expect(request.tools).toBeUndefined();
		}
	});

	test("synthesizes writer attempts from legacy histories on restore", () => {
		const raw: Record<string, unknown> = {
			...createEngine(config(), new ScriptedRunner([])).snapshot(),
			notesHistory: [{ round: 2, text: "NOTES", timestamp: 10 }],
			reportHistory: [
				{ version: 1, text: "R1", timestamp: 11 },
				{ version: 2, text: "R2", timestamp: 12, after: "Ada" },
			],
		};
		delete raw.writerAttempts;
		const legacyState: PersistedSessionState = JSON.parse(JSON.stringify(raw));
		const restored = createEngine(config(), new ScriptedRunner([]), legacyState);

		expect(restored.writerAttempts).toHaveLength(3);
		expect(restored.writerAttempts[0]).toMatchObject({
			task: "notes",
			round: 2,
			version: 0,
			status: "ok",
			startedAt: 10,
			endedAt: 10,
		});
		expect(restored.writerAttempts[1]).toMatchObject({
			task: "report",
			version: 0,
			resultVersion: 1,
			status: "ok",
		});
		expect(restored.writerAttempts[2]).toMatchObject({
			task: "revision",
			version: 1,
			resultVersion: 2,
			status: "ok",
		});
	});

	test("caps the writer attempt journal to the newest entries", async () => {
		const seeded: PersistedSessionState["writerAttempts"] = Array.from({ length: 200 }, (_, index) => ({
			task: "notes",
			round: index + 1,
			version: 0,
			status: "ok",
			startedAt: index + 1,
			endedAt: index + 1,
		}));
		const snapshot: PersistedSessionState = {
			version: 1,
			id: "writer-cap",
			cwd: "/tmp/writer-cap",
			savedAt: 1,
			config: config(),
			phase: "reporting",
			round: 1,
			messages: [message({ role: "user", authorId: null, authorName: "You", content: "TOPIC" })],
			notes: "",
			notesHistory: [],
			report: "",
			reportVersion: 0,
			reportHistory: [],
			writerAttempts: seeded,
			currentIndex: 2,
			reviewIndex: 0,
			pass: 0,
			approved: [],
			pendingRevision: null,
			pendingReportDraft: true,
			quorumReached: true,
			fileMutations: [],
			momUsage: emptyUsage(),
			runtime: {
				ada: { quorum: true, approved: false, usage: emptyUsage() },
				bob: { quorum: true, approved: false, usage: emptyUsage() },
			},
			startedAt: 1,
			endedAt: null,
		};
		const engine = createEngine(config(), new ScriptedRunner([ok("REPORT")]), snapshot);
		engine.subscribe((event) => {
			if (event.type === "report") engine.stop();
		});

		await engine.resume();

		expect(engine.writerAttempts).toHaveLength(200);
		expect(engine.writerAttempts[0]?.startedAt).toBe(2);
		expect(engine.writerAttempts.at(-1)).toMatchObject({
			task: "report",
			version: 0,
			resultVersion: 1,
			status: "ok",
		});
	});

	test("interleaves revisions and requires a clean approval pass", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT_V1"),
			ok("fix section two"),
			ok("REPORT_V2"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.report).toBe("REPORT_V2");
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
		expect(engine.reportHistory[1]?.after).toBe("Ada");
		expect(runner.requests.map((request) => request.kind)).toEqual([
			"discussion",
			"discussion",
			"notes",
			"report",
			"review",
			"revision",
			"review",
			"revision",
			"review",
			"revision",
		]);
		expect(engine.momUsage).toEqual({ input: 50, output: 25, total: 75, cost: 0.005, turns: 5 });
		expect(engine.totalUsage).toEqual({ input: 100, output: 50, total: 150, cost: 0.01, turns: 10 });
	});

	test("an approval then writer change clears approvals and needs another pass", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT_V1"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
		]);
		const engine = createEngine(config(), runner);
		const notices: string[] = [];
		engine.subscribe((event) => {
			if (event.type === "notice") notices.push(event.text);
		});

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.report).toBe("REPORT_V2");
		expect(engine.reportVersion).toBe(2);
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
		expect(notices).toHaveLength(3);
		expect(
			runner.requests.filter((request) => request.kind === "review").map((request) => request.participantId),
		).toEqual(["ada", "bob", "ada"]);
		expect(engine.messages.some((entry) => entry.content === "Draft v2 after Ada — +1/−1 lines.")).toBe(true);
	});

	test("an approval-triggered revision failure keeps the approval and pauses", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			{ status: "error", error: "VERIFY_DOWN" },
		]);
		const engine = createEngine(config(), runner);
		const warnings: string[] = [];
		engine.subscribe((event) => {
			if (event.type === "notice" && event.level === "warning") warnings.push(event.text);
		});

		await engine.start();

		expect(engine.phase).toBe("reporting");
		expect(engine.paused).toBe(true);
		expect(engine.reportVersion).toBe(1);
		expect(engine.reportHistory).toHaveLength(1);
		expect([...engine.approved].sort()).toEqual(["ada", "bob"]);
		expect(
			engine.messages.some((entry) => entry.content.includes("could not verify the report after 1 attempts")),
		).toBe(true);
		expect(warnings.some((text) => text.includes("could not verify the report after 1 attempts"))).toBe(true);
		expect(engine.writerAttempts.at(-1)).toMatchObject({
			task: "revision",
			round: 1,
			version: 1,
			status: "error",
			error: "VERIFY_DOWN",
		});
		expect(engine.writerAttempts.at(-1)?.resultVersion).toBeUndefined();
	});

	test("a rejection-triggered revision failure pauses the session", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("fix it"),
			{ status: "error", error: "REVISE_DOWN" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("reporting");
		expect(engine.paused).toBe(true);
		expect(
			engine.messages.some((entry) => entry.content.includes("could not revise the report after 1 attempts: REVISE_DOWN")),
		).toBe(true);
		expect(engine.writerAttempts.at(-1)).toMatchObject({
			task: "revision",
			version: 1,
			status: "error",
			error: "REVISE_DOWN",
		});
		expect(engine.reportVersion).toBe(1);
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1]);
	});

	test("resumes mid-revision without repeating the review", async () => {
		const snapshot: PersistedSessionState = {
			version: 1,
			id: "mid-revision",
			cwd: "/tmp/mid-revision-cwd",
			savedAt: Date.now(),
			config: config(),
			phase: "reporting",
			round: 1,
			messages: [
				message({ role: "user", authorId: null, authorName: "You", content: "TOPIC" }),
				message({ id: 2, authorId: "ada", authorName: "Ada", content: "ADA" }),
				message({ id: 3, authorId: "bob", authorName: "Bob", content: "BOB" }),
				message({ id: 4, authorId: "bob", authorName: "Bob", kind: "review", content: "Approved report v1." }),
			],
			notes: "NOTES",
			notesHistory: [{ round: 1, text: "NOTES" }],
			report: "REPORT",
			reportVersion: 1,
			reportHistory: [{ version: 1, text: "REPORT", timestamp: 1 }],
			writerAttempts: [],
			currentIndex: 2,
			reviewIndex: 1,
			pass: 0,
			approved: ["ada", "bob"],
			pendingRevision: {
				reviewerId: "bob",
				reviewerName: "Bob",
				feedback: "",
				approved: true,
				reviewerIndex: 1,
			},
			pendingReportDraft: false,
			quorumReached: true,
			fileMutations: [],
			momUsage: emptyUsage(),
			runtime: {
				ada: { quorum: true, approved: true, usage: emptyUsage() },
				bob: { quorum: true, approved: true, usage: emptyUsage() },
			},
			startedAt: 1,
			endedAt: null,
		};
		const runner = new ScriptedRunner([ok("REPORT")]);
		const engine = createEngine(config(), runner, snapshot);

		await engine.resume();

		expect(runner.requests.map((request) => request.kind)).toEqual(["revision"]);
		expect(engine.reportVersion).toBe(1);
		expect(engine.phase).toBe("completed");
		expect(engine.messages.filter((entry) => entry.kind === "review")).toHaveLength(1);
		expect(engine.messages.filter((entry) => entry.content.includes("no changes"))).toHaveLength(1);
	});

	test("counts shared lines and records no-op revisions after feedback", async () => {
		const warnings: string[] = [];
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("LINE1\nLINE2"),
			ok("fix it"),
			ok("LINE1\nLINE3"),
			ok("fix it again"),
			ok("LINE1\nLINE3"),
		]);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 1 } }),
			runner,
		);
		engine.subscribe((event) => {
			if (event.type === "notice" && event.level === "warning") warnings.push(event.text);
		});

		await engine.start();

		expect(engine.report).toBe("LINE1\nLINE3");
		expect(engine.reportVersion).toBe(2);
		expect(engine.messages.some((entry) => entry.content === "Draft v2 after Ada — +1/−1 lines.")).toBe(true);
		expect(engine.messages.some((entry) => entry.content === "Reviewed after Bob's feedback — no changes.")).toBe(
			true,
		);
		expect(warnings.some((text) => text.includes("Report pass cap"))).toBe(true);
		expect(engine.writerAttempts.at(-1)).toMatchObject({
			task: "revision",
			round: 1,
			version: 2,
			status: "no-change",
		});
		expect(engine.writerAttempts.at(-1)?.resultVersion).toBeUndefined();
		expect(engine.reportVersion).toBe(2);
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
	});

	test("treats CRLF and trailing whitespace differences as a no-op", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("LINE1\nLINE2"),
			ok("<APPROVED>"),
			ok("LINE1  \r\nLINE2\t\r\n"),
			ok("<APPROVED>"),
			ok("LINE1\r\nLINE2"),
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.reportVersion).toBe(1);
		expect(engine.reportHistory).toHaveLength(1);
		expect([...engine.approved].sort()).toEqual(["ada", "bob"]);
	});

	test("a rejection with an unchanged draft stales an earlier approval", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("fix it"),
			ok("REPORT"),
		]);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 1 } }),
			runner,
		);

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.reportVersion).toBe(1);
		expect(engine.reportHistory).toHaveLength(1);
		expect([...engine.approved]).toEqual([]);
		expect(engine.runtime.get("ada")?.approvalStale).toBe(true);
		expect(engine.runtime.get("ada")?.approvalStaleReason).toContain("Bob requested corrections");
		expect(engine.runtime.get("bob")?.approved).toBe(false);
	});

	test("a workspace mutation stales earlier quorum votes and re-asks with awareness", async () => {
		const mutation: ToolCallRecord = {
			id: "call-edit",
			name: "edit",
			input: { path: "spec.md" },
			startedAt: 1,
			endedAt: 2,
			output: "Edited spec.md",
			mutations: [{ path: "spec.md", tool: "edit", at: 1, additions: 1, deletions: 1 }],
		};
		const runner = new MutationRunner([
			ok("ada one\n<QUORUM>TRUE</QUORUM>"),
			okCalls("bob one\n<QUORUM>TRUE</QUORUM>", [mutation]),
			ok("cy one\n<QUORUM>FALSE</QUORUM>"),
			ok("NOTES_ONE"),
			ok("ada two\n<QUORUM>TRUE</QUORUM>"),
			ok("bob two\n<QUORUM>TRUE</QUORUM>"),
			ok("cy two\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_TWO"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(
			config({
				participants: [ada, bob, cy],
				settings: { ...DEFAULT_SETTINGS, maxRounds: 2, maxReportPasses: 2 },
			}),
			runner,
		);

		await engine.start();

		expect(engine.phase).toBe("completed");
		const staleTurn = runner.requests[4];
		expect(staleTurn?.participantId).toBe("ada");
		expect(staleTurn?.system).toContain("STALE AGREEMENT");
		expect(staleTurn?.system).toContain("the workspace changed (edit by Bob: spec.md) after your vote");
		expect(engine.runtime.get("ada")?.quorum).toBe(true);
		expect(engine.runtime.get("ada")?.quorumStale).toBe(false);
	});

	test("a user answer stales earlier quorum votes", async () => {
		const runner = new ScriptedRunner([
			ok("ada one\n<QUORUM>TRUE</QUORUM>"),
			ok("bob one\n<QUORUM>TRUE</QUORUM>"),
			ok("cy one\n<QUORUM>FALSE</QUORUM>"),
			ok("NOTES_ONE"),
			ok("ada two\n<QUORUM>TRUE</QUORUM>"),
			ok("bob two\n<QUORUM>TRUE</QUORUM>"),
			ok("cy two\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_TWO"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(
			config({
				participants: [ada, bob, cy],
				settings: { ...DEFAULT_SETTINGS, maxRounds: 2, maxReportPasses: 2 },
			}),
			runner,
		);
		let answered = false;
		engine.subscribe((event) => {
			if (!answered && event.type === "turn_start" && event.participantId === "bob" && event.kind === "discussion") {
				answered = true;
				engine.publishUserAnswer("New constraint: keep it under budget.");
			}
		});

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(runner.requests[4]?.participantId).toBe("ada");
		expect(runner.requests[4]?.system).toContain("STALE AGREEMENT");
		expect(runner.requests[4]?.system).toContain("a user answer was added after your vote");
	});

	test("a correction stales an earlier approval and re-asks it with a stale notice", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("fix it"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 2 } }),
			runner,
		);

		await engine.start();

		expect(engine.phase).toBe("completed");
		const reReview = runner.requests.find(
			(request) => request.kind === "review" && request.system.includes("STALE APPROVAL"),
		);
		expect(reReview?.participantId).toBe("ada");
		expect(reReview?.system).toContain("Bob requested corrections");
		expect([...engine.approved].sort()).toEqual(["ada", "bob"]);
	});

	test("treats a reviewer correction containing the literal approval token as a revision request", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT_V1"),
			ok("Section two is wrong; I cannot write <APPROVED> here."),
			ok("REPORT_V2"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
			ok("<APPROVED>"),
			ok("REPORT_V2"),
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.report).toBe("REPORT_V2");
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
		expect(runner.requests.map((request) => request.kind)).toEqual([
			"discussion",
			"discussion",
			"notes",
			"report",
			"review",
			"revision",
			"review",
			"revision",
			"review",
			"revision",
		]);
		expect(
			runner.requests.some((request) => request.kind === "revision" && request.prompt.includes("Section two is wrong")),
		).toBe(true);
	});

	test("steering resets consensus and reaches the next speaker", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = new ScriptedRunner(
			[
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_ROUND_ONE"),
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_ROUND_TWO"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			{ 0: gate.promise },
		);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 3, steerBehavior: "queue" } }),
			runner,
		);
		const done = engine.start();
		await runner.waitForFirstRequest();

		engine.steer("STEER_MARKER");
		gate.resolve();
		await done;

		expect(runner.requests[1]?.prompt).toContain("STEER_MARKER");
		expect(runner.requests[1]?.prompt).toContain("USER STEERING");
		expect(engine.messages.some((entry) => entry.kind === "steer" && entry.content === "STEER_MARKER")).toBe(true);
		expect(engine.phase).toBe("completed");
	});

	test("a queued steer invalidates the in-flight discussion vote", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = new ScriptedRunner(
			[
				ok("ada pre-steer answer\n<QUORUM>TRUE</QUORUM>"),
				ok("bob post-steer answer\n<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_ROUND_ONE"),
				ok("ada re-evaluated\n<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_ROUND_TWO"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			{ 0: gate.promise },
		);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 3, steerBehavior: "queue" } }),
			runner,
		);
		const adaVotes: Array<boolean | null | undefined> = [];
		engine.subscribe((event) => {
			if (event.type === "message" && event.message.authorId === "ada" && event.message.kind === "discussion") {
				adaVotes.push(engine.runtime.get("ada")?.quorum);
			}
		});
		const done = engine.start();
		await runner.waitForFirstRequest();

		engine.steer("NEW_DIRECTION");
		gate.resolve();
		await done;

		expect(adaVotes).toEqual([null, true]);
		expect(engine.phase).toBe("completed");
		expect(runner.requests.filter((request) => request.kind === "notes")).toHaveLength(2);
		expect(runner.requests[3]?.prompt).toContain("NEW_DIRECTION");
		const steerIndex = engine.messages.findIndex((entry) => entry.kind === "steer");
		const staleReplyIndex = engine.messages.findIndex((entry) => entry.content.includes("ada pre-steer answer"));
		expect(steerIndex).toBeGreaterThanOrEqual(0);
		expect(staleReplyIndex).toBeGreaterThan(steerIndex);
	});

	test("a queued steer during review discards the in-flight approval", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = new ScriptedRunner(
			[
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("NOTES"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			{ 4: gate.promise },
		);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 3, steerBehavior: "queue" } }),
			runner,
		);
		const approvalEvents: string[][] = [];
		engine.subscribe((event) => {
			if (event.type === "approvals") approvalEvents.push(event.ids);
		});
		const done = engine.start();
		await runner.waitForRequest(5);

		engine.steer("NEW_DIRECTION");
		gate.resolve();
		await done;

		expect(approvalEvents).toEqual([[], [], ["bob"], ["bob", "ada"]]);
		expect([...engine.approved].sort()).toEqual(["ada", "bob"]);
		expect(engine.phase).toBe("completed");
		expect(runner.requests.map((request) => request.kind)).toEqual([
			"discussion",
			"discussion",
			"notes",
			"report",
			"review",
			"review",
			"revision",
			"review",
			"revision",
		]);
		expect(runner.requests[5]?.prompt).toContain("NEW_DIRECTION");
		expect(runner.requests[6]?.participantId).toBe("mom");
		expect(runner.requests[6]?.prompt).toContain("NEW_DIRECTION");
		expect(runner.requests[7]?.participantId).toBe("ada");
		expect(runner.requests[7]?.prompt).toContain("NEW_DIRECTION");
	});

	test("interrupt steering aborts the in-flight turn and re-runs the same speaker", async () => {
		const runner = new AbortAwareRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 3, steerBehavior: "interrupt" } }),
			runner,
		);
		const done = engine.start();
		await runner.waitForFirstRequest();

		engine.steer("STEER_NOW");
		await done;

		expect(runner.requests[0]?.signal.aborted).toBe(true);
		expect(runner.requests[1]?.participantId).toBe("ada");
		expect(runner.requests[1]?.prompt).toContain("STEER_NOW");
		expect(engine.phase).toBe("completed");
	});

	test("a failed participant turn pauses the session", async () => {
		const runner = new ScriptedRunner([{ status: "error", error: "BOOM" }]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("discussion");
		expect(engine.paused).toBe(true);
		expect(runner.requests).toHaveLength(1);
		expect(
			engine.messages.some((entry) => entry.content.includes("Ada could not respond after 1 attempts: BOOM")),
		).toBe(true);
		expect(engine.runtime.get("ada")?.status).toBe("error");
		expect(engine.runtime.get("ada")?.error).toBe("BOOM");
	});

	test("round snapshots include the completed speaker's message", async () => {
		const runner = new ScriptedRunner([
			ok("ADA_ANSWER\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_ANSWER\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(config(), runner);
		const roundSnapshots: PersistedSessionState[] = [];
		engine.subscribe((event) => {
			if (event.type === "round") roundSnapshots.push(engine.snapshot());
		});

		await engine.start();

		const snapshot = roundSnapshots[0];
		expect(roundSnapshots).toHaveLength(1);
		expect(snapshot?.round).toBe(1);
		expect(snapshot?.currentIndex).toBe(2);
		expect(snapshot?.runtime.bob?.quorum).toBe(true);
		expect(snapshot?.messages.map((entry) => entry.authorName)).toEqual(["You", "Ada", "Bob"]);
	});

	test("resuming from a round snapshot keeps the final speaker's reply", async () => {
		const runner = new ScriptedRunner([
			ok("ADA_ANSWER\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_ANSWER\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_ROUND_ONE"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(config(), runner);
		const roundSnapshots: PersistedSessionState[] = [];
		engine.subscribe((event) => {
			if (event.type === "round") roundSnapshots.push(engine.snapshot());
		});

		await engine.start();

		const saved = roundSnapshots[0];
		if (!saved) throw new Error("expected a round snapshot");

		const resumeRunner = new ScriptedRunner([
			ok("NOTES_ROUND_TWO"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const resumed = createEngine(config(), resumeRunner, saved);
		await resumed.resume();

		expect(resumeRunner.requests[0]?.kind).toBe("notes");
		expect(resumeRunner.requests[0]?.prompt).toContain("BOB_ANSWER");
		expect(resumed.messages.filter((entry) => entry.content.includes("BOB_ANSWER"))).toHaveLength(1);
		expect(resumed.phase).toBe("completed");
	});

	test("a failed speaker pauses with a system message", async () => {
		const runner = new ScriptedRunner([
			ok("ADA\n<QUORUM>TRUE</QUORUM>"),
			{ status: "error", error: "BOOM" },
		]);
		const engine = createEngine(config(), runner);
		const roundSnapshots: PersistedSessionState[] = [];
		engine.subscribe((event) => {
			if (event.type === "round") roundSnapshots.push(engine.snapshot());
		});

		await engine.start();

		expect(roundSnapshots).toEqual([]);
		expect(engine.phase).toBe("discussion");
		expect(engine.paused).toBe(true);
		expect(engine.runtime.get("bob")?.error).toBe("BOOM");
		expect(
			engine.messages.some(
				(entry) => entry.authorName === "System" && entry.content.includes("Bob could not respond after 1 attempts"),
			),
		).toBe(true);
	});

	test("ends a round early when every participant is at quorum", async () => {
		const runner = new ScriptedRunner([
			ok("ADA_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_R1_FALSE\n<QUORUM>FALSE</QUORUM>"),
			ok("CY_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_R1"),
			ok("ADA_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_R2"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(config({ participants: [ada, bob, cy] }), runner);
		const notices: string[] = [];
		const phases: string[] = [];
		engine.subscribe((event) => {
			if (event.type === "notice") notices.push(event.text);
			if (event.type === "phase") phases.push(event.phase);
		});

		await engine.start();

		expect(
			runner.requests.filter((request) => request.kind === "discussion").map((request) => request.participantId),
		).toEqual(["ada", "bob", "cy", "ada", "bob"]);
		const notes = runner.requests.filter((request) => request.kind === "notes");
		expect(notes).toHaveLength(2);
		expect(notes[1]?.prompt).toContain("BOB_R2_TRUE");
		expect(engine.round).toBe(2);
		expect(phases).toContain("reporting");
		expect(engine.phase).toBe("completed");
		expect(engine.messages.some((entry) => entry.content.includes("BOB_R2_TRUE"))).toBe(true);
		expect(engine.messages.some((entry) => entry.content.includes("CY_R2"))).toBe(false);
		expect(notices.some((text) => text.includes("Quorum reached after 2/3 speakers"))).toBe(true);
	});

	test("keeps the round going when the second speaker does not reach quorum", async () => {
		const runner = new ScriptedRunner([
			ok("ADA_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_R1_FALSE\n<QUORUM>FALSE</QUORUM>"),
			ok("CY_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_R1"),
			ok("ADA_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_R2_FALSE\n<QUORUM>FALSE</QUORUM>"),
			ok("CY_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_R2"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(
			config({
				participants: [ada, bob, cy],
				settings: { ...DEFAULT_SETTINGS, maxRounds: 2, maxReportPasses: 3 },
			}),
			runner,
		);
		const notices: string[] = [];
		engine.subscribe((event) => {
			if (event.type === "notice") notices.push(event.text);
		});

		await engine.start();

		expect(
			runner.requests.filter((request) => request.kind === "discussion").map((request) => request.participantId),
		).toEqual(["ada", "bob", "cy", "ada", "bob", "cy"]);
		expect(engine.round).toBe(2);
		expect(engine.phase).toBe("completed");
		expect(notices.some((text) => text.includes("remaining votes from the previous round"))).toBe(false);
	});

	test("a steer prevents early quorum until every participant re-votes", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = new ScriptedRunner(
			[
				ok("ADA_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
				ok("BOB_R1_FALSE\n<QUORUM>FALSE</QUORUM>"),
				ok("CY_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_R1"),
				ok("ADA_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
				ok("BOB_R2_FALSE\n<QUORUM>FALSE</QUORUM>"),
				ok("CY_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_R2"),
				ok("ADA_R3_TRUE\n<QUORUM>TRUE</QUORUM>"),
				ok("BOB_R3_TRUE\n<QUORUM>TRUE</QUORUM>"),
				ok("NOTES_R3"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			{ 3: gate.promise },
		);
		const engine = createEngine(
			config({
				participants: [ada, bob, cy],
				settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 3, steerBehavior: "queue" },
			}),
			runner,
		);
		const notices: string[] = [];
		engine.subscribe((event) => {
			if (event.type === "notice") notices.push(event.text);
		});
		const done = engine.start();
		await runner.waitForRequest(4);

		engine.steer("NEW_DIRECTION");
		gate.resolve();
		await done;

		expect(
			runner.requests.filter((request) => request.kind === "discussion").map((request) => request.participantId),
		).toEqual(["ada", "bob", "cy", "ada", "bob", "cy", "ada", "bob"]);
		expect(engine.round).toBe(3);
		expect(engine.phase).toBe("completed");
		expect(engine.messages.some((entry) => entry.kind === "steer" && entry.content === "NEW_DIRECTION")).toBe(true);
		expect(notices.some((text) => text.includes("Quorum reached after 2/3 speakers"))).toBe(true);
	});

	test("an early-quorum round snapshot keeps the triggering reply across resume", async () => {
		const runner = new ScriptedRunner([
			ok("ADA_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_R1_FALSE\n<QUORUM>FALSE</QUORUM>"),
			ok("CY_R1_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_R1"),
			ok("ADA_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB_R2_TRUE\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES_R2"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(config({ participants: [ada, bob, cy] }), runner);
		const roundSnapshots: PersistedSessionState[] = [];
		engine.subscribe((event) => {
			if (event.type === "round") roundSnapshots.push(engine.snapshot());
		});

		await engine.start();

		const saved = roundSnapshots.find((snapshot) => snapshot.round === 2);
		if (!saved) throw new Error("expected an early-quorum round snapshot");
		expect(saved.currentIndex).toBe(3);
		expect(
			saved.messages.filter((message) => message.kind === "discussion" && message.role === "agent").map((message) => message.authorId),
		).toEqual(["ada", "bob", "cy", "ada", "bob"]);
		expect(saved.messages.at(-1)?.content).toContain("BOB_R2_TRUE");

		const resumeRunner = new ScriptedRunner([
			ok("NOTES_R2"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const resumed = createEngine(config({ participants: [ada, bob, cy] }), resumeRunner, saved);
		await resumed.resume();

		expect(resumeRunner.requests[0]?.kind).toBe("notes");
		expect(resumeRunner.requests[0]?.prompt).toContain("BOB_R2_TRUE");
		expect(resumed.messages.filter((entry) => entry.content.includes("BOB_R2_TRUE"))).toHaveLength(1);
		expect(resumed.phase).toBe("completed");
	});

	test("retries a failed turn before it commits", async () => {
		const runner = new ScriptedRunner([
			{ status: "error", error: "BOOM_1" },
			{ status: "error", error: "BOOM_2" },
			ok("ADA\n<QUORUM>TRUE</QUORUM>"),
			ok("BOB\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = new DiscussionEngine(config(), runner, undefined, TEST_ENVIRONMENT, undefined, {
			attempts: 3,
			delayMs: 0,
		});

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.paused).toBe(false);
		expect(
			runner.requests.filter((request) => request.kind === "discussion" && request.participantId === "ada"),
		).toHaveLength(3);
		expect(engine.messages.find((entry) => entry.authorId === "ada")?.content).toBe("ADA");
	});

	test("pauses after the retry budget is exhausted", async () => {
		let calls = 0;
		const runner: TurnRunner = {
			async run() {
				calls++;
				return { status: "error", error: "BOOM" };
			},
			effectiveThinking: (_provider, _modelId, requested) => requested,
		};
		const engine = new DiscussionEngine(config(), runner, undefined, TEST_ENVIRONMENT, undefined, {
			attempts: 3,
			delayMs: 0,
		});

		await engine.start();

		expect(calls).toBe(3);
		expect(engine.phase).toBe("discussion");
		expect(engine.paused).toBe(true);
		expect(engine.current).toBeNull();
		expect(
			engine.messages.some((entry) => entry.content.includes("Ada could not respond after 3 attempts: BOOM")),
		).toBe(true);
	});

	test("notes failure pauses before reporting", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			{ status: "error", error: "NOTES_DOWN" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("discussion");
		expect(engine.paused).toBe(true);
		expect(engine.notes).toBe("");
		expect(engine.report).toBe("");
		expect(engine.messages.some((entry) => entry.content.includes("NOTES_DOWN"))).toBe(true);
	});

	test("report draft failure pauses with a visible message", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			{ status: "error", error: "WRITER_DOWN" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("reporting");
		expect(engine.paused).toBe(true);
		expect(engine.messages.some((entry) => entry.content.includes("WRITER_DOWN"))).toBe(true);
	});

	test("report pass cap finalizes the latest draft with a warning", async () => {
		const warnings: string[] = [];
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT_V1"),
			ok("fix it"),
			ok("REPORT_V2"),
			ok("fix it again"),
			ok("REPORT_V3"),
		]);
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 4, maxReportPasses: 1 } }),
			runner,
		);
		engine.subscribe((event) => {
			if (event.type === "notice" && event.level === "warning") warnings.push(event.text);
		});

		await engine.start();

		expect(engine.phase).toBe("completed");
		expect(engine.report).toBe("REPORT_V3");
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2, 3]);
		expect(warnings.some((text) => text.includes("Report pass cap"))).toBe(true);
	});

	test("stop aborts the in-flight turn and ends as stopped", async () => {
		const runner = new AbortAwareRunner([]);
		const engine = createEngine(config(), runner);
		const done = engine.start();
		await runner.waitForFirstRequest();

		engine.stop();
		await done;

		expect(engine.phase).toBe("stopped");
		expect(runner.requests[0]?.signal.aborted).toBe(true);
		expect(runner.requests).toHaveLength(1);
	});

	test("snapshots survive JSON round-trips and restore runtime usage", async () => {
		const runner = new ScriptedRunner([
			ok("a\n<QUORUM>TRUE</QUORUM>", "THINK_A"),
			ok("b\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(config(), runner);
		await engine.start();

		const restored = createEngine(
			config(),
			new ScriptedRunner([]),
			JSON.parse(JSON.stringify(engine.snapshot())) as PersistedSessionState,
		);
		const snapshot = restored.snapshot();

		expect(snapshot.phase).toBe("completed");
		expect(snapshot.messages).toEqual(engine.messages);
		expect(snapshot.reportHistory).toEqual(engine.reportHistory);
		expect([...snapshot.approved].sort()).toEqual(["ada", "bob"]);
		expect(snapshot.runtime.ada?.usage.turns).toBe(2);
		expect(snapshot.runtime.ada?.usage.total).toBe(30);
		expect(snapshot.momUsage).toEqual({ input: 40, output: 20, total: 60, cost: 0.004, turns: 4 });
		expect(restored.momUsage).toEqual(snapshot.momUsage);
		expect(restored.totalUsage).toEqual({ input: 80, output: 40, total: 120, cost: 0.008, turns: 8 });
	});

	test("unsubscribe detaches a listener while the session keeps running", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = new ScriptedRunner(
			[
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("NOTES"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			{ 0: gate.promise },
		);
		const engine = createEngine(config(), runner);
		const events: string[] = [];
		const unsubscribe = engine.subscribe((event) => events.push(event.type));
		const done = engine.start();
		await runner.waitForFirstRequest();

		unsubscribe();
		const beforeRelease = events.slice();
		gate.resolve();
		await done;

		expect(beforeRelease).toContain("turn_start");
		expect(events).toEqual(beforeRelease);
		expect(engine.phase).toBe("completed");
	});

	test("a failed review pauses without advancing the reviewer", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			{ status: "error", error: "REVIEW_DOWN" },
		]);
		const engine = createEngine(config(), runner);

		await engine.start();

		expect(engine.phase).toBe("reporting");
		expect(engine.paused).toBe(true);
		expect(engine.messages.filter((entry) => entry.content.includes("could not review"))).toHaveLength(1);
		expect(engine.messages.some((entry) => entry.content.includes("could not review the report after 1 attempts"))).toBe(
			true,
		);
	});

	test("a thrown runner error becomes a visible turn failure", async () => {
		const engine = createEngine(
			config({ settings: { ...DEFAULT_SETTINGS, maxRounds: 1, maxReportPasses: 1 } }),
			new ThrowingRunner(),
		);

		await engine.start();

		expect(engine.phase).toBe("discussion");
		expect(engine.paused).toBe(true);
		expect(engine.messages.some((entry) => entry.content.includes("RUNNER_THROW"))).toBe(true);
	});

	test("an attempt boundary clears live partial text before retry deltas", async () => {
		const runner = new RetryingTurnRunner();
		const engine = createEngine(config(), runner);
		const partialAtDelta: string[] = [];
		engine.subscribe((event) => {
			if (event.type === "delta") partialAtDelta.push(engine.partial);
			if (event.type === "message" && event.message.authorId === "ada") engine.stop();
		});

		await engine.start();

		expect(runner.requests[0]?.participantId).toBe("ada");
		expect(partialAtDelta).toEqual(["FAILED_PARTIAL", "SUCCESS"]);
		expect(engine.messages.find((entry) => entry.authorId === "ada")?.content).toBe("SUCCESS");
		expect(engine.partial).toBe("");
	});

	test("tracks elapsed time between start and completion", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = new ScriptedRunner(
			[
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("<QUORUM>TRUE</QUORUM>"),
				ok("NOTES"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
				ok("<APPROVED>"),
				ok("REPORT"),
			],
			{ 0: gate.promise },
		);
		setSystemTime(new Date(1_000));
		try {
			const engine = createEngine(config(), runner);
			const done = engine.start();
			await runner.waitForFirstRequest();
			expect(engine.endedAt).toBeNull();
			expect(engine.elapsedMs).toBe(0);
			setSystemTime(new Date(2_500));
			gate.resolve();
			await done;

			expect(engine.startedAt).toBe(1_000);
			expect(engine.endedAt).toBe(2_500);
			expect(engine.elapsedMs).toBe(1_500);
		} finally {
			setSystemTime();
		}
	});

	test("fresh engines snapshot injected identity and require it", () => {
		const first = createEngine(config(), new ScriptedRunner([]), undefined, {
			sessionId: "fresh-one",
			cwd: "/tmp/fresh-one",
		});
		const second = createEngine(config(), new ScriptedRunner([]), undefined, {
			sessionId: "fresh-two",
			cwd: "/tmp/fresh-two",
		});

		expect(first.snapshot()).toMatchObject({ id: "fresh-one", cwd: "/tmp/fresh-one" });
		expect(second.snapshot()).toMatchObject({ id: "fresh-two", cwd: "/tmp/fresh-two" });
		expect(() => new DiscussionEngine(config(), new ScriptedRunner([]))).toThrow(
			"requires explicit sessionId and cwd",
		);
	});

	test("rejects invalid start configurations and empty resumes", async () => {
		const runner = new ScriptedRunner([]);
		expect(() => createEngine(config({ topic: " " }), runner).start()).toThrow("topic is empty");
		expect(() => createEngine(config({ participants: [ada] }), runner).start()).toThrow("two participants");
		expect(() => createEngine(config({ mom: null }), runner).start()).toThrow("Minutes writer");
		expect(() => createEngine(config(), runner).resume()).toThrow("nothing to resume");
	});

	test("steering after completion is ignored", async () => {
		const runner = new ScriptedRunner([
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
			ok("<APPROVED>"),
			ok("REPORT"),
		]);
		const engine = createEngine(config(), runner);
		await engine.start();
		const count = engine.messages.length;

		engine.steer("too late");

		expect(engine.messages.length).toBe(count);
	});

	test("effectiveThinking preserves off and delegates model clamps", () => {
		const runner = new ScriptedRunner([]);
		const engine = createEngine(config(), runner);

		expect(engine.effectiveThinking({ ...ada, thinking: "off" })).toBe("off");
		expect(runner.thinkingRequests).toEqual([]);
		expect(engine.effectiveThinking(ada)).toBe("low");
		expect(runner.thinkingRequests).toEqual([["p", "m", "low"]]);
	});

	test("resumes from a persisted review cursor", async () => {
		const snapshot: PersistedSessionState = {
			version: 1,
			id: "session-1",
			cwd: "/tmp/state-cwd",
			savedAt: Date.now(),
			config: config(),
			phase: "reporting",
			round: 1,
			messages: [
				message({ role: "user", authorId: null, authorName: "You", content: "TOPIC" }),
				message({ id: 2, content: "ada answer" }),
				message({ id: 3, authorId: "bob", authorName: "Bob", content: "bob answer" }),
			],
			notes: "NOTES",
			notesHistory: [{ round: 1, text: "NOTES" }],
			report: "REPORT",
			reportVersion: 1,
			reportHistory: [{ version: 1, text: "REPORT", timestamp: 1 }],
			writerAttempts: [],
			currentIndex: 2,
			reviewIndex: 1,
			pass: 0,
			approved: ["ada"],
			pendingRevision: null,
			pendingReportDraft: false,
			quorumReached: true,
			fileMutations: [],
			momUsage: { input: 7, output: 3, total: 10, cost: 0.0005, turns: 1 },
			runtime: {
				ada: { quorum: true, approved: true, usage: emptyUsage() },
				bob: { quorum: true, approved: false, usage: emptyUsage() },
			},
			startedAt: 1,
			endedAt: null,
		};
		const runner = new ScriptedRunner([ok("<APPROVED>"), ok("REPORT")]);
		const engine = createEngine(config(), runner, snapshot, {
			sessionId: "injected-id",
			cwd: "/tmp/injected-cwd",
		});
		expect(engine.snapshot()).toMatchObject({ id: "session-1", cwd: "/tmp/state-cwd" });

		await engine.resume();

		expect(engine.phase).toBe("completed");
		expect(engine.reportVersion).toBe(1);
		expect(runner.requests).toHaveLength(2);
		expect(runner.requests[0]?.participantId).toBe("bob");
		expect(runner.requests[0]?.kind).toBe("review");
		expect(runner.requests[1]?.participantId).toBe("mom");
		expect(runner.requests[1]?.kind).toBe("revision");
		expect(engine.momUsage).toEqual({ input: 17, output: 8, total: 25, cost: 0.0015, turns: 2 });
	});

	test("exposes the persisted report review pass", () => {
		const base = createEngine(config(), new ScriptedRunner([])).snapshot();
		const engine = createEngine(config(), new ScriptedRunner([]), { ...base, phase: "reporting", pass: 2 });
		expect(engine.reportPass).toBe(2);
	});

	test("edit-report revises the report in place without re-emitting it", async () => {
		const editReport = createEditReportTool();
		const results: TurnResult[] = [
			ok("ada\n<QUORUM>TRUE</QUORUM>"),
			ok("bob\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT"),
			ok("Needs a correction."),
			ok("Applied the correction."),
		];
		const runner: TurnRunner = {
			effectiveThinking: (_provider, _modelId, requested) => requested,
			getTools: (names) =>
				names.map((name) =>
					name === "edit-report"
						? editReport
						: { name, description: name, parameters: { type: "object" }, execute: async () => ({ content: "ok" }) },
				),
			async run(request) {
				const result = results.shift() ?? { status: "error", error: "no scripted result" };
				if (result.status === "ok") request.onDelta(result.text);
				if (request.kind === "revision") {
					const tool = request.tools?.find((entry) => entry.name === "edit-report");
					const report = request.toolContext?.report;
					if (tool && report) {
						const toolResult = await tool.execute(
							{ old_string: "REPORT", new_string: "REPORT v2" },
							new AbortController().signal,
							{ actor: { id: "mom", name: "Minutes", role: "writer" }, report },
						);
						const call: ToolCallRecord = {
							id: "edit-1",
							name: "edit-report",
							input: { old_string: "REPORT", new_string: "REPORT v2" },
							startedAt: 1,
							endedAt: 2,
							output: toolResult.content,
						};
						return { ...(result as Extract<TurnResult, { status: "ok" }>), toolCalls: [call] };
					}
				}
				return result;
			},
		};
		const sessionConfig = config({ mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["edit-report"] } });
		const engine = createEngine(sessionConfig, runner);

		let version: number | undefined;
		engine.subscribe((event) => {
			if (event.type === "report" && event.version === 2) {
				version = event.version;
				engine.stop();
			}
		});

		await engine.start();

		expect(version).toBe(2);
		expect(engine.report).toBe("REPORT v2");
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
		// The revision turn was applied as an edit, not as full replacement text.
		expect(engine.messages.some((entry) => entry.content === "Applied the correction.")).toBe(false);
	});

	test("reopen-discussion reverses reporting to discussion and stales all quorum", async () => {
		const reopenCall: ToolCallRecord = {
			id: "call-reopen",
			name: "reopen-discussion",
			input: { reason: "rate-limit semantics were never discussed" },
			startedAt: 1,
		};
		const runner = new ScriptedRunner([
			ok("ada\n<QUORUM>TRUE</QUORUM>"),
			ok("bob\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES"),
			ok("REPORT v1"),
			okCalls("This depends on something we never discussed.", [reopenCall]),
		]);
		const engine = createEngine(config(), runner);

		let captured: { phase: string; quorums: Array<boolean | null>; stale: boolean[] } | undefined;
		let sawReporting = false;
		engine.subscribe((event) => {
			if (event.type === "phase" && event.phase === "reporting") sawReporting = true;
			if (sawReporting && event.type === "phase" && event.phase === "discussion") {
				captured = {
					phase: engine.phase,
					quorums: [...engine.runtime.values()].map((state) => state.quorum),
					stale: [...engine.runtime.values()].map((state) => state.quorumStale === true),
				};
				engine.stop();
			}
		});

		await engine.start();

		expect(captured?.phase).toBe("discussion");
		expect(captured?.quorums).toEqual([null, null]);
		expect(captured?.stale).toEqual([true, true]);
		// The report is kept and the round restarts from the first participant.
		expect(engine.report).toBe("REPORT v1");
		expect(engine.snapshot().currentIndex).toBe(0);
		expect(engine.messages.some((entry) => entry.content.includes("reopened discussion"))).toBe(true);
	});

	test("a reopened session re-drafts the report as the next version", async () => {
		const reopenCall: ToolCallRecord = {
			id: "call-reopen",
			name: "reopen-discussion",
			input: { reason: "an unmentioned constraint" },
			startedAt: 1,
		};
		const runner = new ScriptedRunner([
			ok("ada\n<QUORUM>TRUE</QUORUM>"),
			ok("bob\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES1"),
			ok("REPORT v1"),
			okCalls("needs discussion", [reopenCall]),
			ok("ada\n<QUORUM>TRUE</QUORUM>"),
			ok("bob\n<QUORUM>TRUE</QUORUM>"),
			ok("NOTES2"),
			ok("REPORT v2"),
		]);
		const engine = createEngine(config(), runner);

		let secondVersion: number | undefined;
		engine.subscribe((event) => {
			if (event.type === "report" && event.version === 2) {
				secondVersion = event.version;
				engine.stop();
			}
		});

		await engine.start();

		expect(secondVersion).toBe(2);
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
	});
});

describe("user answers", () => {
	test("publishes an answer to the shared transcript", () => {
		const engine = createEngine(config(), new ScriptedRunner([]));
		engine.phase = "discussion";
		engine.publishUserAnswer("Question from Ada:\n- Session store: SQLite");
		expect(engine.messages.at(-1)).toMatchObject({
			role: "user",
			authorId: null,
			authorName: "You",
			kind: "answer",
			content: "Question from Ada:\n- Session store: SQLite",
		});
		const prompt = discussantPrompt(
			engine.config.participants[1]!,
			engine.config.participants,
			engine.messages,
			engine.config.topic,
		).prompt;
		expect(prompt).toContain("[USER ANSWER]");
		expect(prompt).toContain("Session store: SQLite");
	});

	test("ignores an answer after the session finished", () => {
		const engine = createEngine(config(), new ScriptedRunner([]));
		engine.phase = "completed";
		engine.publishUserAnswer("Question from Ada:\n- Session store: SQLite");
		expect(engine.messages.some((message) => message.kind === "answer")).toBe(false);
	});
});
