import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import {
	clampThinkingLevel,
	findModel,
	modelKey,
	supportedThinkingLevels,
} from "../../src/adapters/catalog.ts";

function model(efforts?: string[]): Model {
	return {
		id: "m",
		provider: "p",
		name: "M",
		reasoning: efforts !== undefined,
		thinking: efforts ? { efforts } : undefined,
	} as unknown as Model;
}

function registry(resolved: Model | undefined, all: Model[] = []): ModelRegistry {
	return {
		find: () => resolved,
		getAll: () => all,
	} as unknown as ModelRegistry;
}

describe("thinking capability catalog", () => {
	test("exposes only supported levels and falls back to off", () => {
		const catalog = registry(model(["low", "high"]));
		expect(supportedThinkingLevels(catalog, "p", "m")).toEqual(["off", "low", "high"]);
		expect(supportedThinkingLevels(registry(model()), "p", "m")).toEqual(["off"]);
		expect(supportedThinkingLevels(registry(undefined), "p", "none")).toEqual(["off"]);
	});

	test("clamps to the exact level or nearest lower tier", () => {
		const catalog = registry(model(["low", "high"]));
		expect(clampThinkingLevel(catalog, "p", "m", "high")).toBe("high");
		expect(clampThinkingLevel(catalog, "p", "m", "medium")).toBe("low");
		expect(clampThinkingLevel(catalog, "p", "m", "minimal")).toBe("low");
		expect(clampThinkingLevel(catalog, "p", "m", "off")).toBe("off");
		expect(clampThinkingLevel(registry(model()), "p", "m", "high")).toBe("off");
	});

	test("resolves by provider and id, with an id fallback", () => {
		const direct = model();
		expect(findModel(registry(direct), "p", "m")).toBe(direct);
		const fallback = model();
		expect(findModel(registry(undefined, [fallback]), "p", "m")).toBe(fallback);
		expect(findModel(registry(undefined), "p", "missing")).toBeUndefined();
		expect(modelKey("p", "m")).toBe("p/m");
	});
});
