import {
	Effort,
	streamSimple,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type Usage,
} from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { clampThinkingLevel, findModel } from "./catalog.ts";
import type { TurnRequest, TurnResult, TurnRunner } from "../core/turn-runner.ts";
import type { ModelUsage, ThinkingLevel } from "../core/types.ts";

const REASONING_EFFORT: Record<Exclude<ThinkingLevel, "off">, Effort> = {
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

function extractText(message: AssistantMessage): string {
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function toUsage(usage: Usage | undefined): ModelUsage {
	if (!usage) return { input: 0, output: 0, totalTokens: 0, cost: 0 };
	return {
		input: usage.input,
		output: usage.output,
		totalTokens: usage.totalTokens,
		cost: usage.cost?.total ?? 0,
	};
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(() => {
		signal.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	const onAbort = () => {
		clearTimeout(timer);
		resolve();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	return promise;
}

export type StreamFunction = (
	model: Model,
	context: Context,
	options?: SimpleStreamOptions,
) => AsyncIterable<AssistantMessageEvent>;

export interface PiTurnRunnerOptions {
	retryDelayMs?: number;
	/** Transport override for tests; defaults to pi-ai's streamSimple. */
	stream?: StreamFunction;
}

/**
 * pi-ai adapter for {@link TurnRunner}: owns credentials, model resolution,
 * thinking clamping, streaming, usage normalization, and one transport retry.
 *
 * Each attempt calls `request.onAttemptStart` first so live consumers can clear
 * streamed partial output; only the final attempt's text and thinking are returned.
 */
export class PiTurnRunner implements TurnRunner {
	#registry: ModelRegistry;
	#retryDelayMs: number;
	#stream: StreamFunction;

	constructor(registry: ModelRegistry, options: PiTurnRunnerOptions = {}) {
		this.#registry = registry;
		this.#retryDelayMs = options.retryDelayMs ?? 900;
		this.#stream = options.stream ?? streamSimple;
	}

	effectiveThinking(provider: string, modelId: string, requested: ThinkingLevel): ThinkingLevel {
		if (requested === "off") return "off";
		return clampThinkingLevel(this.#registry, provider, modelId, requested);
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		const model = findModel(this.#registry, request.provider, request.modelId);
		if (!model) {
			return { status: "error", error: `Model ${request.provider}/${request.modelId} is unavailable` };
		}
		request.onAttemptStart?.(1);
		const first = await this.#attempt(request, model);
		if (first.status !== "error" || request.signal.aborted) return first;
		await delay(this.#retryDelayMs, request.signal);
		if (request.signal.aborted) return { status: "aborted" };
		request.onAttemptStart?.(2);
		return this.#attempt(request, model);
	}

	async #attempt(request: TurnRequest, model: Model): Promise<TurnResult> {
		let text = "";
		let thinking = "";
		let usage: Usage | undefined;
		let failure: string | undefined;
		try {
			const apiKey = await this.#registry.getApiKey(model, undefined, { signal: request.signal });
			if (apiKey === undefined) {
				return { status: "error", error: `No credentials for provider "${model.provider}"` };
			}
			const clamped =
				request.thinking === "off" ? "off" : this.effectiveThinking(model.provider, model.id, request.thinking);
			const stream = this.#stream(
				model,
				{
					systemPrompt: [request.system],
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: request.prompt }],
							timestamp: Date.now(),
						},
					],
				},
				{
					apiKey,
					signal: request.signal,
					maxTokens: request.maxTokens,
					...(clamped === "off"
						? { disableReasoning: true }
						: { reasoning: REASONING_EFFORT[clamped] ?? Effort.Medium }),
				},
			);
			for await (const event of stream) {
				if (request.signal.aborted) return { status: "aborted" };
				switch (event.type) {
					case "thinking_delta":
						thinking += event.delta;
						request.onThinking(event.delta);
						break;
					case "text_delta":
						text += event.delta;
						request.onDelta(event.delta);
						break;
					case "done":
						usage = event.message.usage;
						if (!text) text = extractText(event.message);
						break;
					case "error":
						if (event.reason === "aborted") return { status: "aborted" };
						failure = event.error.errorMessage ?? "Provider error";
						break;
				}
			}
			if (request.signal.aborted) return { status: "aborted" };
			if (failure) return { status: "error", error: failure };
			if (!text.trim()) {
				const reason = usage ? "the output token cap was likely consumed by thinking" : "no content returned";
				return { status: "error", error: `Empty response from model (${reason})` };
			}
			return { status: "ok", text: text.trim(), thinking: thinking.trim(), usage: toUsage(usage) };
		} catch (error) {
			if (request.signal.aborted) return { status: "aborted" };
			return { status: "error", error: error instanceof Error ? error.message : String(error) };
		}
	}
}
