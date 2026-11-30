import type { Model } from "@oh-my-pi/pi-ai";
import { discoverAuthStorage, ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { THINKING_LEVELS, type ThinkingLevel } from "../core/types.ts";

export interface ModelOption {
	key: string;
	provider: string;
	id: string;
	name: string;
	contextWindow: number | null;
	maxTokens: number | null;
}

export interface Catalog {
	registry: ModelRegistry;
	options: ModelOption[];
}

/** Load OMP's model registry with authenticated, chat-capable models only. */
export async function loadCatalog(): Promise<Catalog> {
	const authStorage = await discoverAuthStorage();
	const registry = new ModelRegistry(authStorage);
	await registry.refresh();
	registry.refreshInBackground();
	await registry.awaitBackgroundRefresh();
	const seen = new Map<string, ModelOption>();
	for (const model of registry.getAvailable()) {
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.set(key, {
			key,
			provider: model.provider,
			id: model.id,
			name: model.name,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		});
	}
	const options = [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
	return { registry, options };
}

export function findModel(registry: ModelRegistry, provider: string, id: string): Model | undefined {
	return registry.find(provider, id) ?? registry.getAll().find((m) => m.id === id);
}

export function modelKey(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/** Thinking levels a model actually accepts, always including "off". */
export function supportedThinkingLevels(
	registry: ModelRegistry,
	provider: string,
	id: string,
): readonly ThinkingLevel[] {
	const model = findModel(registry, provider, id);
	if (!model?.reasoning) return ["off"];
	const efforts = new Set((model.thinking?.efforts ?? []).map((effort) => String(effort)));
	return THINKING_LEVELS.filter((level) => level === "off" || efforts.has(level));
}

/** Clamp a desired level to the model's ladder: exact match, else the nearest lower tier. */
export function clampThinkingLevel(
	registry: ModelRegistry,
	provider: string,
	id: string,
	requested: ThinkingLevel,
): ThinkingLevel {
	const levels = supportedThinkingLevels(registry, provider, id);
	if (levels.length <= 1) return "off";
	if (requested === "off" || levels.includes(requested)) return requested;
	const requestedIndex = THINKING_LEVELS.indexOf(requested);
	let best: ThinkingLevel = levels[1] ?? "off";
	for (const level of levels.slice(1)) {
		if (THINKING_LEVELS.indexOf(level) <= requestedIndex) best = level;
		else break;
	}
	return best;
}
