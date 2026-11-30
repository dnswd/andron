import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeToolNames } from "../core/tools.ts";
import { DEFAULT_SETTINGS, THINKING_LEVELS, type SessionConfig, type ThinkingLevel } from "../core/types.ts";

export interface StoredConfig {
	participants: SessionConfig["participants"];
	mom: SessionConfig["mom"];
	settings: SessionConfig["settings"];
	lastTopic: string;
}

export interface ConfigStore {
	readonly path: string;
	load(): Promise<StoredConfig | null>;
	save(config: StoredConfig): Promise<void>;
}

function isThinking(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function sanitize(raw: unknown): StoredConfig | null {
	if (typeof raw !== "object" || raw === null) return null;
	const source = raw as Record<string, unknown>;
	const participants: StoredConfig["participants"] = [];
	if (Array.isArray(source.participants)) {
		for (const entry of source.participants) {
			if (typeof entry !== "object" || entry === null) continue;
			const p = entry as Record<string, unknown>;
			if (typeof p.name !== "string" || typeof p.provider !== "string" || typeof p.modelId !== "string") continue;
			const tools = normalizeToolNames(Array.isArray(p.tools) ? p.tools.filter((value) => typeof value === "string") : p.tools);
			participants.push({
				id: typeof p.id === "string" ? p.id : `${participants.length}-${Date.now().toString(36)}`,
				name: p.name,
				provider: p.provider,
				modelId: p.modelId,
				thinking: isThinking(p.thinking) ? p.thinking : "medium",
				systemPrompt: typeof p.systemPrompt === "string" ? p.systemPrompt.slice(0, 8000) : undefined,
				systemPromptFile:
					typeof p.systemPromptFile === "string" && !/[/\\]/.test(p.systemPromptFile)
						? p.systemPromptFile
						: undefined,
				...(tools && tools.length > 0 ? { tools } : {}),
			});
		}
	}
	let mom: StoredConfig["mom"] = null;
	if (typeof source.mom === "object" && source.mom !== null) {
		const m = source.mom as Record<string, unknown>;
		if (typeof m.name === "string" && typeof m.provider === "string" && typeof m.modelId === "string") {
			const tools = normalizeToolNames(
				Array.isArray(m.tools) ? m.tools.filter((value) => typeof value === "string") : m.tools,
			);
			mom = {
				name: m.name,
				provider: m.provider,
				modelId: m.modelId,
				systemPrompt: typeof m.systemPrompt === "string" ? m.systemPrompt.slice(0, 8000) : undefined,
				systemPromptFile:
					typeof m.systemPromptFile === "string" && !/[/\\]/.test(m.systemPromptFile)
						? m.systemPromptFile
						: undefined,
				...(tools && tools.length > 0 ? { tools } : {}),
			};
		}
	}
	const rawSettings = (source.settings ?? {}) as Record<string, unknown>;
	const settings = {
		maxRounds:
			typeof rawSettings.maxRounds === "number" && rawSettings.maxRounds >= 1
				? Math.min(50, Math.round(rawSettings.maxRounds))
				: DEFAULT_SETTINGS.maxRounds,
		maxReportPasses:
			typeof rawSettings.maxReportPasses === "number" && rawSettings.maxReportPasses >= 1
				? Math.min(20, Math.round(rawSettings.maxReportPasses))
				: DEFAULT_SETTINGS.maxReportPasses,
		steerBehavior: rawSettings.steerBehavior === "queue" ? ("queue" as const) : ("interrupt" as const),
		maxOutputTokens:
			typeof rawSettings.maxOutputTokens === "number" && rawSettings.maxOutputTokens >= 256
				? Math.min(64000, Math.round(rawSettings.maxOutputTokens))
				: DEFAULT_SETTINGS.maxOutputTokens,
	};
	return {
		participants,
		mom,
		settings,
		lastTopic: typeof source.lastTopic === "string" ? source.lastTopic : "",
	};
}

/**
 * Durable configuration adapter. The store accepts its base directory, so tests
 * and embedders never depend on process-global environment.
 */
export function createConfigStore(homeDir: string): ConfigStore {
	const path = join(homeDir, "config.json");
	return {
		path,
		async load() {
			try {
				return sanitize(JSON.parse(await readFile(path, "utf8")));
			} catch {
				return null;
			}
		},
		async save(config) {
			await mkdir(dirname(path), { recursive: true });
			const tmp = `${path}.${process.pid}.tmp`;
			await writeFile(tmp, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
			await rename(tmp, path);
		},
	};
}
