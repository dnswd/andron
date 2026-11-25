import type { ModelUsage, ThinkingLevel, TurnKind } from "./types.ts";

export interface TurnRequest {
	participantId: string;
	kind: TurnKind;
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	system: string;
	prompt: string;
	maxTokens?: number;
	signal: AbortSignal;
	/** Streaming text delta; the adapter also returns the final text. */
	onDelta(delta: string): void;
	/** Streaming reasoning-summary delta; never part of another agent's prompt. */
	onThinking(delta: string): void;
}

export type TurnResult =
	| { status: "ok"; text: string; thinking: string; usage: ModelUsage }
	| { status: "aborted" }
	| { status: "error"; error: string };

/**
 * Deep seam between the discussion state machine and a model provider.
 *
 * Implementations own credential resolution, thinking-level clamping, streaming,
 * and transport retries. The engine owns turn ordering and consensus.
 */
export interface TurnRunner {
	run(request: TurnRequest): Promise<TurnResult>;
	/** Model-clamped thinking level actually used for a request. */
	effectiveThinking(provider: string, modelId: string, requested: ThinkingLevel): ThinkingLevel;
}
