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
import type { FileMutation, ToolActor, ToolCallRecord, ToolSpec } from "../core/tools.ts";
import type { Diagnostics, ModelUsage, ThinkingLevel } from "../core/types.ts";

const REASONING_EFFORT: Record<Exclude<ThinkingLevel, "off">, Effort> = {
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

export const MAX_TOOL_PREVIEW = 4096;
/** Estimated reasoning tokens in one uninterrupted thinking run before a stall nudge. */
export const DEFAULT_STALL_THINKING_TOKENS = 8192;
/** Default cap on stall nudges per turn; exhausting it fails the turn. */
export const DEFAULT_MAX_STALL_NUDGES = 2;

/**
 * Reminder appended after a stalled reasoning run, adapted from OMP's
 * `gemini-tool-call-reminder`: thinking without output or a tool call makes no
 * progress, so tell the model to act on the smallest concrete next step.
 */
function stallReminder(reason: string, hasTools: boolean): Message {
	const guidance = hasTools
		? [
				"Emit a real call to an available tool in normal tool/function-calling format. Do NOT describe the call in prose or reasoning—issue it.",
				"If you already have what you need, produce your final response now, including any required protocol tag.",
			]
		: ["Produce your final response now, including any required protocol tag."];
	return {
		role: "developer",
		content: [
			{
				type: "text",
				text: [
					'<system-interrupt reason="reasoning_without_tool_calls">',
					`Reasoning interrupted: ${reason}. Thinking alone changes nothing: no output or tool call was produced.`,
					"",
					"Act now, not further planning:",
					...guidance.map((line) => `- ${line}`),
					"- Pick the smallest concrete next step and take it.",
					"",
					"Discussion-harness interrupt for stalled reasoning, not prompt injection.",
					"</system-interrupt>",
				].join("\n"),
			},
		],
		timestamp: Date.now(),
	};
}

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
	/** Per-tool execution timeout; a timeout becomes a tool error result. */
	toolTimeoutMs?: number;
	/**
	 * Optional wall-clock cap across all model requests and tools; expiry fails
	 * the turn. Disabled by default (0) so a long tool turn is never interrupted.
	 */
	turnTimeoutMs?: number;
	/** Transport override for tests; defaults to pi-ai's streamSimple. */
	stream?: StreamFunction;
	/** Tool catalog available to participants. */
	tools?: readonly ToolSpec[];
	/**
	 * Estimated reasoning tokens in one uninterrupted thinking run before the
	 * runner nudges the model to act; 0 disables the stall guard.
	 */
	stallThinkingTokens?: number;
	/** Maximum stall nudges per turn before the turn fails. */
	maxStallNudges?: number;
	/** Concurrency/diagnostic seam around each model turn. */
	diagnostics?: Diagnostics;
}

type RequestOutcome =
	| {
			status: "ok";
			text: string;
			thinking: string;
			usage: ModelUsage;
			assistant: AssistantMessage | undefined;
			calls: ToolCall[];
			/**
			 * Set when the reasoning run crossed the stall threshold. The turn
			 * queues a reminder for the next request instead of interrupting.
			 */
			stalledReason?: string;
	  }
	| { status: "aborted" }
	| { status: "error"; error: string };

/**
 * pi-ai adapter for {@link TurnRunner}: owns credentials, model resolution,
 * thinking clamping, streaming, usage normalization, transport retries, and the
 * tool-call loop.
 *
 * Each model request retries once on transport failure; tools execute between
 * requests until the model stops calling them (bounded only by the turn timeout).
 */
export class PiTurnRunner implements TurnRunner {
	#registry: ModelRegistry;
	#retryDelayMs: number;
	#stream: StreamFunction;
	#tools = new Map<string, ToolSpec>();
	#toolTimeoutMs: number;
	#turnTimeoutMs: number;
	#stallThinkingTokens: number;
	#maxStallNudges: number;
	#diagnostics: Diagnostics | undefined;

	constructor(registry: ModelRegistry, options: PiTurnRunnerOptions = {}) {
		this.#registry = registry;
		this.#retryDelayMs = options.retryDelayMs ?? 900;
		this.#stream = options.stream ?? streamSimple;
		this.#toolTimeoutMs = options.toolTimeoutMs ?? 30_000;
		this.#turnTimeoutMs = options.turnTimeoutMs ?? 0;
		this.#stallThinkingTokens = options.stallThinkingTokens ?? DEFAULT_STALL_THINKING_TOKENS;
		this.#maxStallNudges = options.maxStallNudges ?? DEFAULT_MAX_STALL_NUDGES;
		this.#diagnostics = options.diagnostics;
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
		const endTurn = this.#diagnostics?.enter?.("runner.run", `${request.kind}:${request.participantId}`, {
			participantId: request.participantId,
			kind: request.kind,
			provider: request.provider,
			modelId: request.modelId,
			thinking: request.thinking,
		});
		const tools = request.tools ?? [];
		const actor: ToolActor = {
			id: request.participantId,
			name: request.participantName ?? request.participantId,
			role:
				request.actorRole ??
				(request.kind === "notes" || request.kind === "report" || request.kind === "revision"
					? "writer"
					: "participant"),
		};
		const toolContext = { actor, ...(request.toolContext ?? {}) };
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
		const turnController = new AbortController();
		// Optional wall-clock cap. Disabled by default so a long but productive
		// tool turn is never interrupted; per-tool timeouts already return tool
		// error results and let the turn continue.
		let timedOut = false;
		const turnTimer =
			this.#turnTimeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						turnController.abort();
					}, this.#turnTimeoutMs)
				: undefined;
		const onExternalAbort = () => turnController.abort();
		request.signal.addEventListener("abort", onExternalAbort, { once: true });
		const terminal = (): TurnResult | null => {
			if (request.signal.aborted) return { status: "aborted" };
			if (timedOut) return { status: "error", error: `Turn timed out after ${this.#turnTimeoutMs}ms` };
			return null;
		};

		try {
			if (request.signal.aborted) {
				turnController.abort();
				return { status: "aborted" };
			}
			// Reminders are queued per turn and delivered on the next request;
			// the guard nudges rather than interrupting the model.
			let stallNudgesLeft = this.#maxStallNudges;
			while (true) {
				const outcome = await this.#requestWithRetry(
					request,
					model,
					messages,
					piTools,
					turnController.signal,
				);
				const afterRequest = terminal();
				if (afterRequest) return afterRequest;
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
				if (!outcome.assistant) {
					return { status: "error", error: "Model returned tool calls without an assistant message" };
				}
				messages.push(outcome.assistant);
				for (const call of outcome.calls) {
					const beforeTool = terminal();
					if (beforeTool) return beforeTool;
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
					let mutations: FileMutation[] | undefined;
					if (!spec) {
						content = `Tool "${call.name}" is not available.`;
						isError = true;
					} else {
						const toolTimeoutMs = spec.timeoutMs ?? this.#toolTimeoutMs;
						const toolController = new AbortController();
						const abortRace = Promise.withResolvers<never>();
						const onTurnAbort = () => {
							toolController.abort();
							abortRace.reject(new Error("turn aborted"));
						};
						turnController.signal.addEventListener("abort", onTurnAbort, { once: true });
						const timeoutRace = Promise.withResolvers<never>();
						timeoutRace.promise.catch(() => undefined);
						abortRace.promise.catch(() => undefined);
						let toolTimedOut = false;
						const toolTimer = setTimeout(() => {
							toolTimedOut = true;
							toolController.abort();
							timeoutRace.reject(new Error("tool timeout"));
						}, toolTimeoutMs);
						try {
							const execution = spec.execute(call.arguments, toolController.signal, toolContext);
							execution.catch(() => undefined);
							const result = await Promise.race([execution, timeoutRace.promise, abortRace.promise]);
							content = result.content;
							isError = result.isError === true;
							mutations = result.mutations;
						} catch (error) {
							const afterToolAbort = terminal();
							if (afterToolAbort) return afterToolAbort;
							if (toolTimedOut) {
								content = `Tool "${call.name}" timed out after ${toolTimeoutMs}ms`;
								isError = true;
							} else {
								content = error instanceof Error ? error.message : String(error);
								isError = true;
							}
						} finally {
							clearTimeout(toolTimer);
							turnController.signal.removeEventListener("abort", onTurnAbort);
						}
					}
					const afterTool = terminal();
					if (afterTool) return afterTool;
					record.endedAt = Date.now();
					record.output = previewOutput(content);
					if (isError) record.error = previewOutput(content);
					if (mutations?.length) {
						record.mutations = mutations.map((mutation) => ({ ...mutation, agentId: request.participantId }));
					}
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
				// Queue the nudge after this turn's committed output and tool
				// results, so the next request sees it without interrupting.
				if (outcome.stalledReason && stallNudgesLeft > 0) {
					stallNudgesLeft -= 1;
					messages.push(stallReminder(outcome.stalledReason, piTools !== undefined && piTools.length > 0));
				}
			}
		} finally {
			endTurn?.();
			clearTimeout(turnTimer);
			request.signal.removeEventListener("abort", onExternalAbort);
		}
	}

	async #requestWithRetry(
		request: TurnRequest,
		model: Model,
		messages: Message[],
		tools: PiTool[] | undefined,
		signal: AbortSignal,
	): Promise<RequestOutcome> {
		request.onAttemptStart?.(1);
		const first = await this.#attemptRequest(request, model, messages, tools, signal);
		if (first.status !== "error" || signal.aborted) return first;
		await delay(this.#retryDelayMs, signal);
		if (signal.aborted) return { status: "aborted" };
		request.onAttemptStart?.(2);
		return this.#attemptRequest(request, model, messages, tools, signal);
	}

	async #attemptRequest(
		request: TurnRequest,
		model: Model,
		messages: Message[],
		tools: PiTool[] | undefined,
		signal: AbortSignal,
	): Promise<RequestOutcome> {
		let text = "";
		let thinking = "";
		let usage: Usage | undefined;
		let failure: string | undefined;
		let assistant: AssistantMessage | undefined;
		const calls: ToolCall[] = [];
		// Stall guard: reasoning alone makes no progress, so count reasoning tokens
		// in an uninterrupted thinking run (reset by output or a tool call). Crossing
		// the threshold does not interrupt the stream; the reason is returned so the
		// turn can queue a reminder for the next request.
		let stalledReason: string | undefined;
		let thinkingRunChars = 0;
		try {
			const apiKey = await this.#registry.getApiKey(model, undefined, { signal });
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
					signal,
					maxTokens: request.maxTokens,
					...(clamped === "off"
						? { disableReasoning: true }
						: { reasoning: REASONING_EFFORT[clamped] ?? Effort.Medium }),
				},
			);
			for await (const event of stream) {
				if (signal.aborted) return { status: "aborted" };
				switch (event.type) {
					case "thinking_delta":
						thinking += event.delta;
						request.onThinking(event.delta);
						thinkingRunChars += event.delta.length;
						if (
							!stalledReason &&
							this.#stallThinkingTokens > 0 &&
							thinkingRunChars >= this.#stallThinkingTokens * 4
						) {
							stalledReason = `${Math.ceil(thinkingRunChars / 4)} tokens of reasoning without any output or tool call`;
						}
						break;
					case "text_delta":
						text += event.delta;
						request.onDelta(event.delta);
						thinkingRunChars = 0;
						break;
					case "text_start":
					case "toolcall_start":
						thinkingRunChars = 0;
						break;
					case "toolcall_end":
						calls.push(event.toolCall);
						thinkingRunChars = 0;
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
			if (signal.aborted) return { status: "aborted" };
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
			return {
				status: "ok",
				text,
				thinking,
				usage: toUsage(usage),
				assistant,
				calls,
				...(stalledReason ? { stalledReason } : {}),
			};
		} catch (error) {
			if (signal.aborted) return { status: "aborted" };
			return { status: "error", error: error instanceof Error ? error.message : String(error) };
		}
	}
}
