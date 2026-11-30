export interface ToolSpec {
	name: string;
	description: string;
	/** Plain JSON Schema object (`type: "object"`, properties, required). */
	parameters: Record<string, unknown>;
	execute(input: unknown, signal: AbortSignal): Promise<ToolExecutionResult>;
}

export interface ToolExecutionResult {
	content: string;
	isError?: boolean;
}

export interface ToolCallRecord {
	id: string;
	name: string;
	input: unknown;
	/** Truncated output preview for transcript/snapshot display. */
	output?: string;
	error?: string;
	startedAt: number;
	endedAt?: number;
}

export const MAX_TOOL_NAMES = 16;

/** Normalize a persisted/config tool allowlist: strings only, deduped, capped. */
export function normalizeToolNames(value: unknown): string[] | null {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return null;
	const names: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return null;
		const name = entry.trim();
		if (!name || names.includes(name)) continue;
		names.push(name);
		if (names.length >= MAX_TOOL_NAMES) break;
	}
	return names;
}
