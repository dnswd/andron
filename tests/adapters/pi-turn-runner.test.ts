import { describe, expect, test, vi } from "bun:test";
import { Effort, type AssistantMessage, type AssistantMessageEvent, type Context, type Model, type ToolCall, type Usage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { PiTurnRunner, type StreamFunction } from "../../src/adapters/pi-turn-runner.ts";
import type { ToolExecutionContext, ToolSpec } from "../../src/core/tools.ts";
import type { TurnRequest } from "../../src/core/turn-runner.ts";

const usage: Usage = {
	input: 2,
	output: 3,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 5,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
};

const model = {
	id: "m",
	provider: "p",
	name: "M",
	reasoning: true,
	thinking: { efforts: ["low", "high"] },
	contextWindow: 1_000,
	maxTokens: 100,
} as unknown as Model;

function assistant(errorMessage?: string, text?: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "p",
		provider: "p",
		model: "m",
		usage,
		stopReason: errorMessage ? "error" : "stop",
		errorMessage,
		timestamp: 1,
	} as unknown as AssistantMessage;
}

function done(text?: string): AssistantMessageEvent {
	return { type: "done", reason: "stop", message: assistant(undefined, text) };
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

function assistantWith(content: AssistantMessage["content"], reason: "stop" | "toolUse" = "stop"): AssistantMessage {
	return { ...assistant(), content, stopReason: reason } as unknown as AssistantMessage;
}

function toolDone(calls: ToolCall[], text = ""): AssistantMessageEvent {
	const content: AssistantMessage["content"] = [...(text ? [{ type: "text" as const, text }] : []), ...calls];
	return { type: "done", reason: "toolUse", message: assistantWith(content, "toolUse") };
}

function textDone(text: string): AssistantMessageEvent {
	return { type: "done", reason: "stop", message: assistantWith([{ type: "text", text }]) };
}

function thinkingDelta(delta: string): AssistantMessageEvent {
	return { type: "thinking_delta", contentIndex: 0, delta, partial: assistant() };
}

function toolSpec(name: string, execute: ToolSpec["execute"], overrides: Partial<ToolSpec> = {}): ToolSpec {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute,
		...overrides,
	};
}

function streamOf(events: AssistantMessageEvent[]): AsyncIterable<AssistantMessageEvent> {
	return (async function* generate() {
		for (const event of events) yield event;
	})();
}

function registry(options: { model?: Model; key?: string; failKey?: boolean } = {}): ModelRegistry {
	return {
		find: () => options.model,
		getAll: () => (options.model ? [options.model] : []),
		getApiKey: async () => {
			if (options.failKey) throw new Error("KEY_STORE");
			return "key" in options ? options.key : "KEY";
		},
	} as unknown as ModelRegistry;
}

function request(overrides: Partial<TurnRequest> = {}): TurnRequest {
	return {
		participantId: "ada",
		kind: "discussion",
		provider: "p",
		modelId: "m",
		thinking: "high",
		system: "SYS",
		prompt: "PROMPT",
		maxTokens: 123,
		signal: new AbortController().signal,
		onDelta: () => undefined,
		onThinking: () => undefined,
		...overrides,
	};
}

describe("PiTurnRunner", () => {
	test("streams text and reasoning, forwards request options, and maps usage", async () => {
		const deltas: string[] = [];
		const thoughts: string[] = [];
		let seenOptions: Record<string, unknown> | undefined;
		let seenSystem: string | undefined;
		const stream: StreamFunction = (_model, context, options) => {
			seenSystem = context.systemPrompt?.[0];
			seenOptions = options as Record<string, unknown>;
			return streamOf([
				{ type: "thinking_start", contentIndex: 0, partial: assistant() },
				{ type: "thinking_delta", contentIndex: 0, delta: "THINK", partial: assistant() },
				{ type: "text_delta", contentIndex: 1, delta: "HEL", partial: assistant() },
				{ type: "text_delta", contentIndex: 1, delta: "LO", partial: assistant() },
				done(),
			]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0 });

		const result = await runner.run(
			request({
				onDelta: (delta) => deltas.push(delta),
				onThinking: (delta) => thoughts.push(delta),
			}),
		);

		expect(result).toEqual({
			status: "ok",
			text: "HELLO",
			thinking: "THINK",
			usage: { input: 2, output: 3, totalTokens: 5, cost: 0.01 },
		});
		expect(deltas).toEqual(["HEL", "LO"]);
		expect(thoughts).toEqual(["THINK"]);
		expect(seenSystem).toBe("SYS");
		expect(seenOptions?.reasoning).toBe(Effort.High);
		expect(seenOptions?.maxTokens).toBe(123);
	});

	test("disables reasoning when thinking is off", async () => {
		let options: Record<string, unknown> | undefined;
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: (_model, _context, streamOptions) => {
				options = streamOptions as Record<string, unknown>;
				return streamOf([{ type: "text_delta", contentIndex: 0, delta: "OK", partial: assistant() }, done()]);
			},
		});

		await runner.run(request({ thinking: "off" }));

		expect(options?.disableReasoning).toBe(true);
		expect(options?.reasoning).toBeUndefined();
	});

	test("clamps thinking to the model ladder", async () => {
		let options: Record<string, unknown> | undefined;
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: (_model, _context, streamOptions) => {
				options = streamOptions as Record<string, unknown>;
				return streamOf([{ type: "text_delta", contentIndex: 0, delta: "OK", partial: assistant() }, done()]);
			},
		});

		await runner.run(request({ thinking: "medium" }));

		expect(options?.reasoning).toBe(Effort.Low);
		expect(runner.effectiveThinking("p", "m", "medium")).toBe("low");
	});

	test("retries a transport error once", async () => {
		let calls = 0;
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 1,
			stream: () => {
				calls++;
				if (calls === 1) {
					return streamOf([
						{
							type: "error",
							reason: "error",
							error: assistant("429 rate limited"),
						},
					]);
				}
				return streamOf([{ type: "text_delta", contentIndex: 0, delta: "OK", partial: assistant() }, done()]);
			},
		});

		const result = await runner.run(request());

		expect(calls).toBe(2);
		expect(result.status).toBe("ok");
	});

	test("signals each transport attempt before streaming on retry", async () => {
		let calls = 0;
		const attempts: number[] = [];
		const deltas: string[] = [];
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: () => {
				calls++;
				if (calls === 1) {
					return streamOf([
						{ type: "text_delta", contentIndex: 0, delta: "ABC", partial: assistant() },
						{ type: "error", reason: "error", error: assistant("429 rate limited") },
					]);
				}
				return streamOf([{ type: "text_delta", contentIndex: 0, delta: "ABC", partial: assistant() }, done()]);
			},
		});

		const result = await runner.run(
			request({
				onAttemptStart: (attempt) => attempts.push(attempt),
				onDelta: (delta) => deltas.push(delta),
			}),
		);

		expect(attempts).toEqual([1, 2]);
		expect(deltas).toEqual(["ABC", "ABC"]);
		expect(result.status).toBe("ok");
		expect(result).toMatchObject({ text: "ABC" });
	});

	test("aborts during the retry delay without a second attempt", async () => {
		vi.useFakeTimers();
		try {
			const controller = new AbortController();
			const firstErrorSeen = Promise.withResolvers<void>();
			let calls = 0;
			const attempts: number[] = [];
			const runner = new PiTurnRunner(registry({ model }), {
				retryDelayMs: 1000,
				stream: () => {
					calls++;
					return (async function* generate() {
						yield { type: "error", reason: "error", error: assistant("429 rate limited") };
						firstErrorSeen.resolve();
					})();
				},
			});

			const pending = runner.run(
				request({
					signal: controller.signal,
					onAttemptStart: (attempt) => attempts.push(attempt),
				}),
			);
			await firstErrorSeen.promise;
			for (let tick = 0; tick < 100 && vi.getTimerCount() < 1; tick++) await Promise.resolve();
			expect(vi.getTimerCount()).toBe(1);

			controller.abort();

			expect(await pending).toEqual({ status: "aborted" });
			expect(calls).toBe(1);
			expect(attempts).toEqual([1]);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("contains synchronous tool throws as tool errors", async () => {
		vi.useFakeTimers();
		try {
			const call = toolCall("call-sync", "sync", {});
			const tool: ToolSpec = {
				name: "sync",
				description: "sync throw",
				parameters: { type: "object", properties: {} },
				execute: () => {
					throw new Error("SYNC_BOOM");
				},
			};
			let requests = 0;
			const stream: StreamFunction = () => {
				requests++;
				if (requests === 1) return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
				return streamOf([textDone("AFTER_SYNC_THROW")]);
			};
			const runner = new PiTurnRunner(registry({ model }), {
				stream,
				retryDelayMs: 0,
				tools: [tool],
				toolTimeoutMs: 1000,
			});

			const result = await runner.run(request({ tools: [tool] }));

			if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
			expect(result.text).toBe("AFTER_SYNC_THROW");
			expect(result.toolCalls?.[0]?.error).toContain("SYNC_BOOM");
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("returns aborted without calling the stream for a pre-aborted signal", async () => {
		const controller = new AbortController();
		controller.abort();
		let calls = 0;
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: () => {
				calls++;
				return streamOf([{ type: "text_delta", contentIndex: 0, delta: "IGNORED", partial: assistant() }]);
			},
		});

		expect(await runner.run(request({ signal: controller.signal }))).toEqual({ status: "aborted" });
		expect(calls).toBe(0);
	});

	test("reports an unavailable model without calling the transport", async () => {
		let called = false;
		const runner = new PiTurnRunner(registry({ model: undefined }), {
			retryDelayMs: 0,
			stream: () => {
				called = true;
				return streamOf([]);
			},
		});

		const result = await runner.run(request());

		expect(result.status).toBe("error");
		expect(result).toMatchObject({ error: expect.stringContaining("unavailable") });
		expect(called).toBe(false);
	});

	test("reports missing credentials", async () => {
		const runner = new PiTurnRunner(registry({ model, key: undefined }), {
			stream: () => streamOf([]),
			retryDelayMs: 0,
		});
		const result = await runner.run(request());
		expect(result).toMatchObject({ error: expect.stringContaining("No credentials") });
	});

	test("uses the final assistant text when no deltas streamed", async () => {
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: () => streamOf([done("FINAL")]),
		});

		const result = await runner.run(request());

		expect(result).toMatchObject({ status: "ok", text: "FINAL" });
	});

	test("reports an empty response with the token-cap hint", async () => {
		const runner = new PiTurnRunner(registry({ model }), { stream: () => streamOf([done()]), retryDelayMs: 0 });
		const result = await runner.run(request());
		expect(result).toMatchObject({ error: expect.stringContaining("Empty response") });
	});

	test("surfaces a provider error message", async () => {
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: () => streamOf([{ type: "error", reason: "error", error: assistant("OVERLOADED") }]),
		});
		const result = await runner.run(request());
		expect(result).toEqual({ status: "error", error: "OVERLOADED" });
	});

	test("surfaces a thrown transport failure after the retry", async () => {
		let calls = 0;
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: () => {
				calls++;
				throw new Error("SOCKET");
			},
		});

		const result = await runner.run(request());

		expect(calls).toBe(2);
		expect(result).toEqual({ status: "error", error: "SOCKET" });
	});

	test("keeps the no-tools request shape unchanged", async () => {
		let seen: Context | undefined;
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: (_model, context) => {
				seen = context;
				return streamOf([textDone("OK")]);
			},
		});

		await runner.run(request());

		expect(seen?.tools).toBeUndefined();
		expect(seen?.systemPrompt).toEqual(["SYS"]);
		expect(seen?.messages).toHaveLength(1);
		expect(seen?.messages[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "PROMPT" }],
		});
	});

	test("executes tool calls, feeds results back, and aggregates usage", async () => {
		const contexts: Context[] = [];
		const inputs: unknown[] = [];
		const starts: string[] = [];
		const ends: number[] = [];
		const call = toolCall("call-1", "lookup", { key: "value" });
		const tool = toolSpec("lookup", async (input) => {
			inputs.push(input);
			return { content: "TOOL_DATA" };
		});
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			contexts.push(context);
			requests++;
			if (requests === 1) {
				return streamOf([
					{ type: "text_delta", contentIndex: 0, delta: "checking", partial: assistant() },
					{ type: "toolcall_end", contentIndex: 1, toolCall: call, partial: assistant() },
					toolDone([call], "checking"),
				]);
			}
			return streamOf([{ type: "text_delta", contentIndex: 0, delta: "FINAL", partial: assistant() }, textDone("FINAL")]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const result = await runner.run(
			request({
				tools: [tool],
				onToolStart: (record) => starts.push(record.name),
				onToolEnd: (record) => ends.push(record.endedAt ?? 0),
			}),
		);

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("FINAL");
		expect(result.usage).toEqual({ input: 4, output: 6, totalTokens: 10, cost: 0.02 });
		expect(result.toolCalls).toHaveLength(1);
		expect(result.toolCalls?.[0]).toMatchObject({ id: "call-1", name: "lookup", input: { key: "value" }, output: "TOOL_DATA" });
		expect(inputs).toEqual([{ key: "value" }]);
		expect(starts).toEqual(["lookup"]);
		expect(ends[0]).toBeGreaterThan(0);
		expect(contexts[0]?.tools?.map((toolDef) => toolDef.name)).toEqual(["lookup"]);
		expect(contexts[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		const toolResult = contexts[1]?.messages[2];
		expect(toolResult).toMatchObject({ role: "toolResult", toolCallId: "call-1", isError: false });
	});

	test("passes participant and writer actor context to tool execution", async () => {
		const seen: ToolExecutionContext[] = [];
		const tool = toolSpec("lookup", async (_input, _signal, context) => {
			if (context) seen.push(context);
			return { content: "OK" };
		});
		const runOnce = async (overrides: Partial<TurnRequest>) => {
			const call = toolCall(`call-${seen.length}`, "lookup", {});
			let requests = 0;
			const stream: StreamFunction = () => {
				requests++;
				if (requests === 1) {
					return streamOf([
						{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() },
						toolDone([call]),
					]);
				}
				return streamOf([textDone("DONE")]);
			};
			const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });
			const result = await runner.run(request({ tools: [tool], ...overrides }));
			if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		};

		await runOnce({
			participantId: "ada",
			participantName: "Ada",
			actorRole: "participant",
		});
		await runOnce({
			participantId: "mom",
			participantName: "Minutes",
			actorRole: "writer",
			kind: "notes",
		});
		await runOnce({
			participantId: "mom",
			kind: "revision",
		});

		expect(seen).toEqual([
			{ actor: { id: "ada", name: "Ada", role: "participant" } },
			{ actor: { id: "mom", name: "Minutes", role: "writer" } },
			{ actor: { id: "mom", name: "mom", role: "writer" } },
		]);
	});

	test("feeds tool errors back to the model", async () => {
		const contexts: Context[] = [];
		const call = toolCall("call-err", "lookup", {});
		const tool = toolSpec("lookup", async () => Promise.reject(new Error("TOOL_BOOM")));
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			contexts.push(context);
			requests++;
			if (requests === 1) return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
			return streamOf([textDone("RECOVERED")]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("RECOVERED");
		expect(result.toolCalls?.[0]?.error).toContain("TOOL_BOOM");
		expect(contexts[1]?.messages[2]).toMatchObject({
			role: "toolResult",
			isError: true,
			content: [{ type: "text", text: "TOOL_BOOM" }],
		});
	});

	test("keeps executing tools past the old step cap until the model yields", async () => {
		let executions = 0;
		let requestCount = 0;
		const tool = toolSpec("lookup", async () => {
			executions++;
			return { content: "MORE" };
		});
		const stream: StreamFunction = () => {
			requestCount++;
			if (requestCount > 10) return streamOf([textDone("FINAL")]);
			const call = toolCall(`call-${requestCount}`, "lookup", {});
			return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("FINAL");
		expect(executions).toBe(10);
		expect(requestCount).toBe(11);
	});

	test("queues a reminder for the next request without interrupting the stall", async () => {
		const call = toolCall("call-lookup", "lookup", {});
		const tool = toolSpec("lookup", async () => ({ content: "DATA" }));
		const snapshots: { roles: string[]; reminder?: string }[] = [];
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			const reminder = context.messages.find((message) => message.role === "developer");
			snapshots.push({
				roles: context.messages.map((message) => message.role),
				reminder: reminder ? JSON.stringify(reminder) : undefined,
			});
			requests++;
			if (requests === 1) return streamOf([thinkingDelta("AAAA"), thinkingDelta("BBBB"), toolDone([call])]);
			return streamOf([textDone("ACTED")]);
		};
		const runner = new PiTurnRunner(registry({ model }), {
			stream,
			retryDelayMs: 0,
			tools: [tool],
			stallThinkingTokens: 1,
		});

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("ACTED");
		expect(requests).toBe(2);
		// The stalled request still completed and its tool ran; the reminder is
		// queued after the committed assistant turn and tool result.
		expect(snapshots[0]?.roles).toEqual(["user"]);
		expect(snapshots[1]?.roles).toEqual(["user", "assistant", "toolResult", "developer"]);
		expect(snapshots[1]?.reminder).toContain("system-interrupt reason=");
		expect(snapshots[1]?.reminder).toContain("reasoning_without_tool_calls");
		expect(snapshots[1]?.reminder).toContain("tokens of reasoning without any output or tool call");
	});

	test("resets the reasoning-stall counter when output starts", async () => {
		const call = toolCall("call-lookup", "lookup", {});
		const tool = toolSpec("lookup", async () => ({ content: "DATA" }));
		const snapshots: string[][] = [];
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			snapshots.push(context.messages.map((message) => message.role));
			requests++;
			if (requests === 1) {
				return streamOf([
					thinkingDelta("AAA"),
					{ type: "text_delta", contentIndex: 1, delta: "x", partial: assistant() },
					thinkingDelta("BBB"),
					toolDone([call]),
				]);
			}
			return streamOf([textDone("DONE")]);
		};
		const runner = new PiTurnRunner(registry({ model }), {
			stream,
			retryDelayMs: 0,
			tools: [tool],
			stallThinkingTokens: 1,
		});

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("DONE");
		expect(snapshots[1]).toEqual(["user", "assistant", "toolResult"]);
	});

	test("does not queue a reminder when the nudge budget is zero", async () => {
		const call = toolCall("call-lookup", "lookup", {});
		const tool = toolSpec("lookup", async () => ({ content: "DATA" }));
		const snapshots: string[][] = [];
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			snapshots.push(context.messages.map((message) => message.role));
			requests++;
			if (requests === 1) return streamOf([thinkingDelta("AAAA"), toolDone([call])]);
			return streamOf([textDone("ACTED")]);
		};
		const runner = new PiTurnRunner(registry({ model }), {
			stream,
			retryDelayMs: 0,
			tools: [tool],
			stallThinkingTokens: 1,
			maxStallNudges: 0,
		});

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("ACTED");
		expect(snapshots[1]).toEqual(["user", "assistant", "toolResult"]);
	});

	test("disables the stall guard when the thinking threshold is zero", async () => {
		const call = toolCall("call-lookup", "lookup", {});
		const tool = toolSpec("lookup", async () => ({ content: "DATA" }));
		const snapshots: string[][] = [];
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			snapshots.push(context.messages.map((message) => message.role));
			requests++;
			if (requests === 1) return streamOf([thinkingDelta("A".repeat(4000)), toolDone([call])]);
			return streamOf([textDone("ACTED")]);
		};
		const runner = new PiTurnRunner(registry({ model }), {
			stream,
			retryDelayMs: 0,
			tools: [tool],
			stallThinkingTokens: 0,
		});

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.text).toBe("ACTED");
		expect(snapshots[1]).toEqual(["user", "assistant", "toolResult"]);
	});

	test("aborts while a tool is running", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const call = toolCall("call-abort", "lookup", {});
		const tool = toolSpec("lookup", async (_input, signal) => {
			started.resolve();
			await new Promise<void>((resolve) => {
				if (signal.aborted) return resolve();
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return { content: "LATE" };
		});
		let requests = 0;
		const stream: StreamFunction = () => {
			requests++;
			return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const pending = runner.run(request({ tools: [tool], signal: controller.signal }));
		await started.promise;
		controller.abort();

		expect(await pending).toEqual({ status: "aborted" });
		expect(requests).toBe(1);
	});

	test("unknown tool calls become error results", async () => {
		const call = toolCall("call-unknown", "bash", {});
		let requests = 0;
		const stream: StreamFunction = () => {
			requests++;
			if (requests === 1) return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
			return streamOf([textDone("DONE")]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0 });

		const result = await runner.run(request({ tools: [] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.toolCalls?.[0]?.error).toContain('Tool "bash" is not available');
	});

	test("resolves requested tool names", () => {
		const tool = toolSpec("lookup", async () => ({ content: "OK" }));
		const runner = new PiTurnRunner(registry({ model }), { tools: [tool] });

		expect(runner.getTools(["lookup", "missing", "lookup"]).map((entry) => entry.name)).toEqual(["lookup"]);
		expect(runner.getTools([])).toEqual([]);
	});

	test("caps stored tool previews while giving the model the full result", async () => {
		const contexts: Context[] = [];
		const call = toolCall("call-long", "lookup", {});
		const full = "z".repeat(5000);
		const tool = toolSpec("lookup", async () => ({ content: full }));
		let requests = 0;
		const stream: StreamFunction = (_model, context) => {
			contexts.push(context);
			requests++;
			if (requests === 1) return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
			return streamOf([textDone("DONE")]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.toolCalls?.[0]?.output).toContain("truncated 904 bytes");
		expect(contexts[1]?.messages[2]).toMatchObject({
			role: "toolResult",
			content: [{ type: "text", text: full }],
		});
	});

	test("errors when tool calls arrive without an assistant message", async () => {
		const call = toolCall("call-no-message", "lookup", {});
		const tool = toolSpec("lookup", async () => ({ content: "OK" }));
		const stream: StreamFunction = () =>
			streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }]);
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const result = await runner.run(request({ tools: [tool] }));

		expect(result).toEqual({
			status: "error",
			error: "Model returned tool calls without an assistant message",
		});
	});

	test("times out a never-resolving tool and continues", async () => {
		vi.useFakeTimers();
		try {
			const started = Promise.withResolvers<void>();
			const call = toolCall("call-slow", "slow", {});
			const tool = toolSpec("slow", async () => {
				started.resolve();
				await new Promise<void>(() => {});
				return { content: "NEVER" };
			});
			const contexts: Context[] = [];
			let requests = 0;
			const stream: StreamFunction = (_model, context) => {
				contexts.push(context);
				requests++;
				if (requests === 1) return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
				return streamOf([textDone("AFTER_TIMEOUT")]);
			};
			const runner = new PiTurnRunner(registry({ model }), {
				stream,
				retryDelayMs: 0,
				tools: [tool],
				toolTimeoutMs: 1000,
			});

			const pending = runner.run(request({ tools: [tool] }));
			await started.promise;
			vi.advanceTimersByTime(1000);
			const result = await pending;

			if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
			expect(result.text).toBe("AFTER_TIMEOUT");
			expect(result.toolCalls?.[0]?.error).toContain('Tool "slow" timed out after 1000ms');
			expect(contexts[1]?.messages[2]).toMatchObject({
				role: "toolResult",
				isError: true,
				content: [{ type: "text", text: 'Tool "slow" timed out after 1000ms' }],
			});
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("uses a tool's per-spec timeout instead of the runner default", async () => {
		vi.useFakeTimers();
		try {
			const started = Promise.withResolvers<void>();
			const call = toolCall("call-spec-slow", "spec-slow", {});
			const tool = toolSpec(
				"spec-slow",
				async () => {
					started.resolve();
					await new Promise<void>(() => {});
					return { content: "NEVER" };
				},
				{ timeoutMs: 4000 },
			);
			let requests = 0;
			const stream: StreamFunction = () => {
				requests++;
				if (requests === 1) {
					return streamOf([
						{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() },
						toolDone([call]),
					]);
				}
				return streamOf([textDone("AFTER_SPEC_TIMEOUT")]);
			};
			const runner = new PiTurnRunner(registry({ model }), {
				stream,
				retryDelayMs: 0,
				tools: [tool],
				toolTimeoutMs: 1000,
			});

			const pending = runner.run(request({ tools: [tool] }));
			await started.promise;
			vi.advanceTimersByTime(1000);
			expect(vi.getTimerCount()).toBeGreaterThan(0);
			vi.advanceTimersByTime(3000);
			const result = await pending;

			if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
			expect(result.text).toBe("AFTER_SPEC_TIMEOUT");
			expect(result.toolCalls?.[0]?.error).toContain('Tool "spec-slow" timed out after 4000ms');
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("fails the turn when the global timeout expires", async () => {
		vi.useFakeTimers();
		try {
			const started = Promise.withResolvers<void>();
			const stream: StreamFunction = (_model, _context, options) =>
				(async function* generate() {
					started.resolve();
					await new Promise<void>((resolve) => {
						const signal = options?.signal;
						if (!signal) return resolve();
						if (signal.aborted) return resolve();
						signal.addEventListener("abort", () => resolve(), { once: true });
					});
				})();
			const runner = new PiTurnRunner(registry({ model }), {
				stream,
				retryDelayMs: 0,
				turnTimeoutMs: 1000,
			});

			const pending = runner.run(request());
			await started.promise;
			vi.advanceTimersByTime(1000);

			expect(await pending).toEqual({ status: "error", error: "Turn timed out after 1000ms" });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("times out the turn while a tool is running", async () => {
		vi.useFakeTimers();
		try {
			const started = Promise.withResolvers<void>();
			const call = toolCall("call-hang", "hang", {});
			const tool = toolSpec("hang", async () => {
				started.resolve();
				await new Promise<void>(() => {});
				return { content: "NEVER" };
			});
			const stream: StreamFunction = () =>
				streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
			const runner = new PiTurnRunner(registry({ model }), {
				stream,
				retryDelayMs: 0,
				tools: [tool],
				toolTimeoutMs: 5000,
				turnTimeoutMs: 1000,
			});

			const pending = runner.run(request({ tools: [tool] }));
			await started.promise;
			vi.advanceTimersByTime(1000);

			expect(await pending).toEqual({ status: "error", error: "Turn timed out after 1000ms" });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("times out the turn during the retry delay", async () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const stream: StreamFunction = () => {
				calls++;
				return streamOf([{ type: "error", reason: "error", error: assistant("429 rate limited") }]);
			};
			const runner = new PiTurnRunner(registry({ model }), {
				stream,
				retryDelayMs: 5000,
				turnTimeoutMs: 1000,
			});

			const pending = runner.run(request());
			for (let tick = 0; tick < 100 && vi.getTimerCount() < 2; tick++) await Promise.resolve();
			expect(vi.getTimerCount()).toBe(2);
			vi.advanceTimersByTime(1000);

			expect(await pending).toEqual({ status: "error", error: "Turn timed out after 1000ms" });
			expect(calls).toBe(1);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("stamps returned mutations with the participant id", async () => {
		const call = toolCall("call-edit", "edit", { path: "a.txt" });
		const tool = toolSpec("edit", async () => ({
			content: "Edited a.txt",
			mutations: [{ path: "a.txt", tool: "edit", at: 1, additions: 1, deletions: 1 }],
		}));
		let requests = 0;
		const stream: StreamFunction = () => {
			requests++;
			if (requests === 1) return streamOf([{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: assistant() }, toolDone([call])]);
			return streamOf([textDone("DONE")]);
		};
		const runner = new PiTurnRunner(registry({ model }), { stream, retryDelayMs: 0, tools: [tool] });

		const result = await runner.run(request({ tools: [tool] }));

		if (result.status !== "ok") throw new Error(`unexpected ${result.status}`);
		expect(result.toolCalls?.[0]?.mutations).toEqual([
			{ path: "a.txt", tool: "edit", agentId: "ada", at: 1, additions: 1, deletions: 1 },
		]);
	});

	test("effectiveThinking keeps off local and clamps other levels", () => {
		const runner = new PiTurnRunner(registry({ model }));
		expect(runner.effectiveThinking("p", "m", "off")).toBe("off");
		expect(runner.effectiveThinking("p", "m", "high")).toBe("high");
		expect(runner.effectiveThinking("p", "m", "medium")).toBe("low");
	});

	test("surfaces a credential store failure", async () => {
		const runner = new PiTurnRunner(registry({ model, failKey: true }), {
			retryDelayMs: 0,
			stream: () => streamOf([]),
		});
		expect(await runner.run(request())).toEqual({ status: "error", error: "KEY_STORE" });
	});
});
