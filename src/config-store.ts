import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_SETTINGS, THINKING_LEVELS, type SessionConfig, type ThinkingLevel } from "./types.ts";

export interface StoredConfig {
	participants: SessionConfig["participants"];
	mom: SessionConfig["mom"];
	settings: SessionConfig["settings"];
	lastTopic: string;
}

export function andronDir(): string {
	return process.env.ANDRON_HOME ? join(process.env.ANDRON_HOME) : join(homedir(), ".andron");
}

export function configPath(): string {
	return join(andronDir(), "config.json");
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
			});
		}
	}
	let mom: StoredConfig["mom"] = null;
	if (typeof source.mom === "object" && source.mom !== null) {
		const m = source.mom as Record<string, unknown>;
		if (typeof m.name === "string" && typeof m.provider === "string" && typeof m.modelId === "string") {
			mom = {
				name: m.name,
				provider: m.provider,
				modelId: m.modelId,
				systemPrompt: typeof m.systemPrompt === "string" ? m.systemPrompt.slice(0, 8000) : undefined,
				systemPromptFile:
					typeof m.systemPromptFile === "string" && !/[/\\]/.test(m.systemPromptFile)
						? m.systemPromptFile
						: undefined,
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

export async function loadConfig(): Promise<StoredConfig | null> {
	try {
		const text = await readFile(configPath(), "utf8");
		return sanitize(JSON.parse(text));
	} catch {
		return null;
	}
}

export async function saveConfig(config: StoredConfig): Promise<void> {
	const path = configPath();
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
	await rename(tmp, path);
}
