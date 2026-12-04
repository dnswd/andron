import type { ReportEditor, ToolActorRole, ToolCallRecord, ToolSpec } from "./tools.ts";
import type { ModelUsage, ThinkingLevel, TurnKind } from "./types.ts";

export interface TurnRequest {
	participantId: string;
	/** Display identity for tool/approval attribution; falls back to participantId. */
	participantName?: string;
	/** Defaults to "participant"; writer turns set "writer". */
	actorRole?: ToolActorRole;
	kind: TurnKind;
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	system: string;
	prompt: string;
	maxTokens?: number;
	signal: AbortSignal;
	/** Resolved tool definitions for this turn; absent/empty preserves the no-tool request shape. */
	tools?: readonly ToolSpec[];
	/** Extra tool-execution context the engine supplies (e.g. the report editor). */
	toolContext?: { report?: ReportEditor };
	/** Invoked when a tool call starts executing. */
	onToolStart?(call: ToolCallRecord): void;
	/** Invoked after a tool call finishes (success or error). */
	onToolEnd?(call: ToolCallRecord): void;
	/**
	 * Called before each transport attempt (1-based), including the first.
	 * Retries invoke it again so consumers can clear live accumulators before
	 * the next attempt streams; committed text still comes only from the final result.
	 */
	onAttemptStart?(attempt: number): void;
	/** Streaming text delta; the adapter also returns the final text. */
	onDelta(delta: string): void;
	/** Streaming reasoning-summary delta; never part of another agent's prompt. */
	onThinking(delta: string): void;
}

export type TurnResult =
	| { status: "ok"; text: string; thinking: string; usage: ModelUsage; toolCalls?: ToolCallRecord[] }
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
	/** Resolve configured tool names to available definitions (unknown names are dropped). */
	getTools?(names: readonly string[]): readonly ToolSpec[];
}
