export type ToolRisk = "read-only" | "mutating" | "host" | "network" | "interactive";

export type ToolActorRole = "participant" | "writer";

/** Host-supplied identity for the agent requesting a tool call. */
export interface ToolActor {
	id: string;
	name: string;
	role: ToolActorRole;
}

/** Optional execution context forwarded by the runner; model input cannot set it. */
export interface ToolExecutionContext {
	actor: ToolActor;
	/** Writer-only editor for the in-memory report, supplied by the engine during reporting. */
	report?: ReportEditor;
}

/** Edits the current report draft in place, mirroring the `edit` tool's replace semantics. */
export interface ReportEditor {
	current(): string;
	edit(
		oldString: string,
		newString: string,
		replaceAll: boolean,
	): { ok: true; changed: boolean; additions: number; deletions: number } | { ok: false; error: string };
}

export interface ToolSpec {
	name: string;
	description: string;
	/** Plain JSON Schema object (`type: "object"`, properties, required). */
	parameters: Record<string, unknown>;
	/** Impact tier shown in setup; missing tiers are treated as host tools. */
	risk?: ToolRisk;
	/** Per-call timeout override; defaults to the runner's tool timeout. */
	timeoutMs?: number;
	/** Clear per-session state (approval caches, tabs, etc.) before a new or resumed session. */
	resetSession?(): void | Promise<void>;
	execute(input: unknown, signal: AbortSignal, context?: ToolExecutionContext): Promise<ToolExecutionResult>;
}

export interface FileMutation {
	path: string;
	tool: string;
	agentId?: string;
	at: number;
	additions: number;
	deletions: number;
}

/** Newest successful file mutations retained in a session history. */
export const MAX_FILE_MUTATIONS = 200;

export interface ToolExecutionResult {
	content: string;
	isError?: boolean;
	mutations?: FileMutation[];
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
	mutations?: FileMutation[];
}

/** Setup-facing description of one available tool. */
export interface ToolCatalogEntry {
	name: string;
	description: string;
	risk: ToolRisk;
	readOnly: boolean;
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

/** Build the setup catalog from the ToolSpecs a runner actually has. */
export function buildToolCatalog(tools: readonly ToolSpec[]): ToolCatalogEntry[] {
	return tools.map((tool) => {
		const risk = tool.risk ?? "host";
		return {
			name: tool.name,
			description: tool.description,
			risk,
			readOnly: risk === "read-only",
		};
	});
}

/**
 * Keep only configured names the current build exposes, in configured order.
 * Duplicates collapse and the allowlist cap is preserved.
 */
export function filterToolNames(names: readonly string[] | undefined, available: readonly string[]): string[] {
	const allowed = new Set(available);
	const selected: string[] = [];
	for (const raw of names ?? []) {
		const name = raw.trim();
		if (!name || !allowed.has(name) || selected.includes(name)) continue;
		selected.push(name);
		if (selected.length >= MAX_TOOL_NAMES) break;
	}
	return selected;
}
