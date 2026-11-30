import { afterAll, describe, expect, mock, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import * as piCodingAgentModule from "@oh-my-pi/pi-coding-agent";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import {
	clampThinkingLevel,
	findModel,
	loadCatalog,
	modelKey,
	supportedThinkingLevels,
} from "../../src/adapters/catalog.ts";

// mock.module is process-global; snapshot the real exports before overriding them.
const realPiCodingAgent = { ...piCodingAgentModule };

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

	test("filters unknown efforts and keeps canonical ladder order", () => {
		const catalog = registry(model(["high", "turbo", "low"]));
		expect(supportedThinkingLevels(catalog, "p", "m")).toEqual(["off", "low", "high"]);
		expect(clampThinkingLevel(catalog, "p", "m", "max")).toBe("high");

		const unknownTop = registry(model(["low", "turbo"]));
		expect(supportedThinkingLevels(unknownTop, "p", "m")).toEqual(["off", "low"]);
		expect(clampThinkingLevel(unknownTop, "p", "m", "max")).toBe("low");
	});

	test("uses the id fallback for thinking ladders", () => {
		const fallback = model(["low", "high"]);
		const catalog = registry(undefined, [fallback]);
		expect(supportedThinkingLevels(catalog, "other", "m")).toEqual(["off", "low", "high"]);
		expect(clampThinkingLevel(catalog, "other", "m", "medium")).toBe("low");
	});

	test("loads available models deduplicated and sorted by key", async () => {
		const available = [
			{ provider: "b", id: "two", name: "Two", contextWindow: 2, maxTokens: 20 },
			{ provider: "a", id: "one", name: "One", contextWindow: 1, maxTokens: 10 },
			{ provider: "a", id: "one", name: "Duplicate", contextWindow: 1, maxTokens: 10 },
		];
		class FakeRegistry {
			static instance: FakeRegistry | undefined;
			refreshCalls = 0;
			backgroundCalls = 0;

			constructor(readonly auth: unknown) {
				FakeRegistry.instance = this;
			}

			async refresh(): Promise<void> {
				this.refreshCalls++;
			}

			refreshInBackground(): void {
				this.backgroundCalls++;
			}

			async awaitBackgroundRefresh(): Promise<void> {}

			getAvailable() {
				return available;
			}
		}
		mock.module("@oh-my-pi/pi-coding-agent", () => ({
			discoverAuthStorage: async () => "AUTH",
			ModelRegistry: FakeRegistry,
		}));

		const catalog = await loadCatalog();

		expect(catalog.options.map((option) => option.key)).toEqual(["a/one", "b/two"]);
		expect(catalog.options[0]?.name).toBe("One");
		expect(catalog.registry).toBeInstanceOf(FakeRegistry);
		expect(FakeRegistry.instance?.auth).toBe("AUTH");
		expect(FakeRegistry.instance?.refreshCalls).toBe(1);
		expect(FakeRegistry.instance?.backgroundCalls).toBe(1);
	});

	afterAll(() => {
		// The @oh-my-pi/pi-coding-agent mock is process-global and mock.restore() does
		// not reset module overrides, so re-register the real exports captured above.
		mock.module("@oh-my-pi/pi-coding-agent", () => realPiCodingAgent);
		mock.restore();
	});
});
