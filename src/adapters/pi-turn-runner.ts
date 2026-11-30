import {
	Effort,
	streamSimple,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type Tool as PiTool,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { clampThinkingLevel, findModel } from "./catalog.ts";
import type { TurnRequest, TurnResult, TurnRunner } from "../core/turn-runner.ts";
import type { ToolCallRecord, ToolSpec } from "../core/tools.ts";
import type { ModelUsage, ThinkingLevel } from "../core/types.ts";

const REASONING_EFFORT: Record<Exclude<ThinkingLevel, "off">, Effort> = {
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

export const MAX_TOOL_STEPS = 8;
export const MAX_TOOL_PREVIEW = 4096;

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

function emptyUsage(): ModelUsage {
	return { input: 0, output: 0, totalTokens: 0, cost: 0 };
}

function addUsage(total: ModelUsage, usage: ModelUsage): void {
	total.input += usage.input;
	total.output += usage.output;
	total.totalTokens += usage.totalTokens;
	total.cost += usage.cost;
}

function previewOutput(text: string): string {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= MAX_TOOL_PREVIEW) return text;
	let end = MAX_TOOL_PREVIEW;
	while (end > 0 && (buffer[end] ?? 0) >= 0x80) end--;
	return `${buffer.subarray(0, end).toString("utf8")}… [truncated ${buffer.length - end} bytes]`;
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
	/** Tool catalog available to participants. */
	tools?: readonly ToolSpec[];
}

type RequestOutcome =
	| {
			status: "ok";
			text: string;
			thinking: string;
			usage: ModelUsage;
			assistant: AssistantMessage | undefined;
			calls: ToolCall[];
	  }
	| { status: "aborted" }
	| { status: "error"; error: string };

/**
 * pi-ai adapter for {@link TurnRunner}: owns credentials, model resolution,
 * thinking clamping, streaming, usage normalization, transport retries, and the
 * tool-call loop.
 *
 * Each model request retries once on transport failure; tools execute between
 * requests until the model stops calling them or the step cap is reached.
 */
export class PiTurnRunner implements TurnRunner {
	#registry: ModelRegistry;
	#retryDelayMs: number;
	#stream: StreamFunction;
	#tools = new Map<string, ToolSpec>();

	constructor(registry: ModelRegistry, options: PiTurnRunnerOptions = {}) {
		this.#registry = registry;
		this.#retryDelayMs = options.retryDelayMs ?? 900;
		this.#stream = options.stream ?? streamSimple;
		for (const tool of options.tools ?? []) this.#tools.set(tool.name, tool);
	}

	effectiveThinking(provider: string, modelId: string, requested: ThinkingLevel): ThinkingLevel {
		if (requested === "off") return "off";
		return clampThinkingLevel(this.#registry, provider, modelId, requested);
	}

	getTools(names: readonly string[]): readonly ToolSpec[] {
		const tools: ToolSpec[] = [];
		for (const name of names) {
			const tool = this.#tools.get(name);
			if (tool && !tools.includes(tool)) tools.push(tool);
		}
		return tools;
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		const model = findModel(this.#registry, request.provider, request.modelId);
		if (!model) {
			return { status: "error", error: `Model ${request.provider}/${request.modelId} is unavailable` };
		}
		const tools = request.tools ?? [];
		const piTools: PiTool[] | undefined =
			tools.length > 0
				? tools.map((tool) => ({
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters,
					}))
				: undefined;
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: request.prompt }],
				timestamp: Date.now(),
			},
		];
		const usage = emptyUsage();
		const records: ToolCallRecord[] = [];

		let step = 0;
		while (true) {
			const outcome = await this.#requestWithRetry(request, model, messages, piTools);
			if (outcome.status !== "ok") return outcome;
			addUsage(usage, outcome.usage);
			if (outcome.calls.length === 0) {
				return {
					status: "ok",
					text: outcome.text.trim(),
					thinking: outcome.thinking.trim(),
					usage,
					...(records.length > 0 ? { toolCalls: records } : {}),
				};
			}
			if (step === MAX_TOOL_STEPS) {
				return { status: "error", error: `Tool step limit (${MAX_TOOL_STEPS}) reached before a final response` };
			}
			if (!outcome.assistant) {
				return { status: "error", error: "Model returned tool calls without an assistant message" };
			}
			messages.push(outcome.assistant);
			for (const call of outcome.calls) {
				if (request.signal.aborted) return { status: "aborted" };
				const spec = this.#tools.get(call.name);
				const record: ToolCallRecord = {
					id: call.id,
					name: call.name,
					input: call.arguments,
					startedAt: Date.now(),
				};
				request.onToolStart?.(record);
				let content: string;
				let isError = false;
				if (!spec) {
					content = `Tool "${call.name}" is not available.`;
					isError = true;
				} else {
					try {
						const result = await spec.execute(call.arguments, request.signal);
						content = result.content;
						isError = result.isError === true;
					} catch (error) {
						if (request.signal.aborted) return { status: "aborted" };
						content = error instanceof Error ? error.message : String(error);
						isError = true;
					}
				}
				if (request.signal.aborted) return { status: "aborted" };
				record.endedAt = Date.now();
				record.output = previewOutput(content);
				if (isError) record.error = previewOutput(content);
				request.onToolEnd?.(record);
				records.push(record);
				const toolMessage: ToolResultMessage = {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: content }],
					isError,
					timestamp: Date.now(),
				};
				messages.push(toolMessage);
			}
			step++;
		}
	}

	async #requestWithRetry(
		request: TurnRequest,
		model: Model,
		messages: Message[],
		tools: PiTool[] | undefined,
	): Promise<RequestOutcome> {
		request.onAttemptStart?.(1);
		const first = await this.#attemptRequest(request, model, messages, tools);
		if (first.status !== "error" || request.signal.aborted) return first;
		await delay(this.#retryDelayMs, request.signal);
		if (request.signal.aborted) return { status: "aborted" };
		request.onAttemptStart?.(2);
		return this.#attemptRequest(request, model, messages, tools);
	}

	async #attemptRequest(
		request: TurnRequest,
		model: Model,
		messages: Message[],
		tools: PiTool[] | undefined,
	): Promise<RequestOutcome> {
		let text = "";
		let thinking = "";
		let usage: Usage | undefined;
		let failure: string | undefined;
		let assistant: AssistantMessage | undefined;
		const calls: ToolCall[] = [];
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
					messages,
					...(tools ? { tools } : {}),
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
					case "toolcall_end":
						calls.push(event.toolCall);
						break;
					case "done":
						usage = event.message.usage;
						assistant = event.message;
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
			if (calls.length === 0 && assistant) {
				for (const block of assistant.content) {
					if (block.type === "toolCall") calls.push(block);
				}
			}
			if (!text.trim() && calls.length === 0) {
				const reason = usage ? "the output token cap was likely consumed by thinking" : "no content returned";
				return { status: "error", error: `Empty response from model (${reason})` };
			}
			return { status: "ok", text, thinking, usage: toUsage(usage), assistant, calls };
		} catch (error) {
			if (request.signal.aborted) return { status: "aborted" };
			return { status: "error", error: error instanceof Error ? error.message : String(error) };
		}
	}
}
