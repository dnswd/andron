import { describe, expect, test, vi } from "bun:test";
import { Effort, type AssistantMessage, type AssistantMessageEvent, type Model, type Usage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { PiTurnRunner, type StreamFunction } from "../../src/adapters/pi-turn-runner.ts";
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
			for (let tick = 0; tick < 100 && vi.getTimerCount() === 0; tick++) await Promise.resolve();
			expect(vi.getTimerCount()).toBe(1);

			controller.abort();

			expect(await pending).toEqual({ status: "aborted" });
			expect(calls).toBe(1);
			expect(attempts).toEqual([1]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("returns aborted when the signal is aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const runner = new PiTurnRunner(registry({ model }), {
			retryDelayMs: 0,
			stream: () => streamOf([{ type: "text_delta", contentIndex: 0, delta: "IGNORED", partial: assistant() }]),
		});

		expect(await runner.run(request({ signal: controller.signal }))).toEqual({ status: "aborted" });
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
