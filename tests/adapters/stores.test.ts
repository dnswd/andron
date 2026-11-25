import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfigStore } from "../../src/adapters/config-store.ts";
import { createPromptLibrary } from "../../src/adapters/prompt-library.ts";
import { createSessionStore } from "../../src/adapters/session-store.ts";
import { DEFAULT_SETTINGS, emptyUsage, type PersistedSessionState, type SessionConfig } from "../../src/core/types.ts";

async function tempHome(): Promise<string> {
	return mkdtemp(join(tmpdir(), "andron-store-"));
}

function session(overrides: Partial<PersistedSessionState> = {}): PersistedSessionState {
	const cwd = overrides.cwd ?? "/tmp/project-a";
	return {
		version: 1,
		id: "session-a",
		cwd,
		savedAt: 1,
		config: {
			topic: "TOPIC",
			participants: [
				{ id: "ada", name: "Ada", provider: "p", modelId: "m", thinking: "off" },
				{ id: "bob", name: "Bob", provider: "p", modelId: "m", thinking: "off" },
			],
			mom: { name: "Minutes", provider: "p", modelId: "m" },
			settings: { ...DEFAULT_SETTINGS },
		},
		phase: "discussion",
		round: 0,
		messages: [],
		notes: "",
		notesHistory: [],
		report: "",
		reportVersion: 0,
		reportHistory: [],
		currentIndex: 0,
		reviewIndex: 0,
		pass: 0,
		approved: [],
		pendingRevision: null,
		pendingReportDraft: false,
		quorumReached: false,
		runtime: { ada: { quorum: null, approved: false, usage: emptyUsage() } },
		startedAt: 1,
		endedAt: null,
		...overrides,
	};
}

describe("session store", () => {
	test("saves, lists, and deletes sessions per folder", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		const a = session({ id: "a", cwd: "/tmp/project-a", savedAt: 1 });
		const b = session({ id: "b", cwd: "/tmp/project-b", savedAt: 2 });
		store.save(a);
		store.save(b);
		await store.flush();

		expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["a"]);
		expect((await store.list("/tmp/project-b")).map((entry) => entry.id)).toEqual(["b"]);
		expect(await store.list("/tmp/project-c")).toEqual([]);

		store.delete(a);
		await store.flush();
		expect(await store.list("/tmp/project-a")).toEqual([]);
	});

	test("sorts newest first and survives corrupt files", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "old", savedAt: 1 }));
		store.save(session({ id: "new", savedAt: 5 }));
		await store.flush();
		const dir = join(home, "sessions");
		const folder = (await readdir(dir))[0];
		if (folder) await writeFile(join(dir, folder, "broken.json"), "{not json");

		expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["new", "old"]);
	});

	test("lists queued saves without an explicit flush", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "queued" }));
		expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["queued"]);
	});

	test("ignores invalid ids and snapshots", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "../escape" }));
		store.save(session({ id: "valid" }));
		await store.flush();
		const dir = join(home, "sessions");
		const folder = (await readdir(dir))[0];
		if (folder) {
			await writeFile(
				join(dir, folder, "bad-phase.json"),
				JSON.stringify({ ...session({ id: "bad-phase" }), phase: "bogus" }),
			);
			await writeFile(
				join(dir, folder, "bad-config.json"),
				JSON.stringify({ version: 1, phase: "discussion", messages: [], startedAt: 1 }),
			);
		}

		expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["valid"]);
	});

	test("deletes queued sessions before listing", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		const value = session({ id: "gone" });
		store.save(value);
		store.delete(value);
		expect(await store.list("/tmp/project-a")).toEqual([]);
	});

	test("assigns an id to legacy snapshots without one", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "placeholder" }));
		await store.flush();
		const dir = join(home, "sessions");
		const folder = (await readdir(dir))[0];
		if (!folder) throw new Error("missing session folder");
		const raw = session({ id: "" });
		const { id: _id, ...withoutId } = raw;
		await writeFile(join(dir, folder, "legacy.json"), JSON.stringify(withoutId));

		const listed = await store.list("/tmp/project-a");
		expect(listed).toHaveLength(2);
		expect(listed.every((entry) => entry.id.length > 0)).toBe(true);
	});

	test("migrates the legacy single-session file", async () => {
		const home = await tempHome();
		const legacy = session({ id: undefined as unknown as string, cwd: undefined as unknown as string });
		await writeFile(join(home, "session.json"), JSON.stringify(legacy));
		const store = createSessionStore(home);

		await store.migrateLegacy("/tmp/project-a");
		await store.flush();

		const listed = await store.list("/tmp/project-a");
		expect(listed).toHaveLength(1);
		expect(await stat(join(home, "session.json")).catch(() => null)).toBeNull();
	});

	test("migration is a no-op without a legacy file", async () => {
		const store = createSessionStore(await tempHome());
		await expect(store.migrateLegacy("/tmp/project-a")).resolves.toBeUndefined();
	});
});

describe("config store", () => {
	test("round-trips and sanitizes settings", async () => {
		const home = await tempHome();
		const store = createConfigStore(home);
		expect(await store.load()).toBeNull();

		await store.save({
			participants: [
				{
					id: "ada",
					name: "Ada",
					provider: "p",
					modelId: "m",
					thinking: "high",
					systemPrompt: "PERSONA",
					systemPromptFile: "../escape.md",
				},
			],
			mom: null,
			settings: { maxRounds: 999, maxReportPasses: 0, steerBehavior: "queue", maxOutputTokens: 1 },
			lastTopic: "TOPIC",
		});
		const loaded = await store.load();
		expect(loaded?.participants[0]?.systemPrompt).toBe("PERSONA");
		expect(loaded?.participants[0]?.systemPromptFile).toBeUndefined();
		expect(loaded?.settings.maxRounds).toBe(50);
		expect(loaded?.settings.maxReportPasses).toBe(DEFAULT_SETTINGS.maxReportPasses);
		expect(loaded?.settings.maxOutputTokens).toBe(DEFAULT_SETTINGS.maxOutputTokens);
		expect(loaded?.lastTopic).toBe("TOPIC");
	});

	test("returns null for corrupt config", async () => {
		const home = await tempHome();
		await writeFile(join(home, "config.json"), "{broken");
		expect(await createConfigStore(home).load()).toBeNull();
	});

	test("sanitizes invalid participants, writer links, and settings", async () => {
		const home = await tempHome();
		const store = createConfigStore(home);
		await store.save({
			participants: [
				{
					id: "ada",
					name: "Ada",
					provider: "p",
					modelId: "m",
					thinking: "bogus" as unknown as "low",
					systemPromptFile: "../escape.md",
				},
				{ id: "skip", name: "Skip" } as never,
			],
			mom: { name: "Minutes", provider: "p", modelId: "m", systemPromptFile: "writer.md" },
			settings: {
				maxRounds: 0,
				maxReportPasses: "nope" as unknown as number,
				steerBehavior: "bogus" as unknown as "queue",
				maxOutputTokens: 10,
			},
			lastTopic: "T",
		});

		const loaded = await store.load();
		expect(loaded?.participants).toHaveLength(1);
		expect(loaded?.participants[0]?.thinking).toBe("medium");
		expect(loaded?.participants[0]?.systemPromptFile).toBeUndefined();
		expect(loaded?.mom?.systemPromptFile).toBe("writer.md");
		expect(loaded?.settings).toEqual({
			maxRounds: DEFAULT_SETTINGS.maxRounds,
			maxReportPasses: DEFAULT_SETTINGS.maxReportPasses,
			steerBehavior: "interrupt",
			maxOutputTokens: DEFAULT_SETTINGS.maxOutputTokens,
		});
	});
});

describe("prompt library", () => {
	test("lists, reads, and resolves linked prompt files", async () => {
		const home = await tempHome();
		const library = createPromptLibrary(home);
		await mkdir(library.dir, { recursive: true });
		await writeFile(join(library.dir, "reviewer.md"), "REVIEWER_INSTRUCTIONS");
		await writeFile(join(library.dir, "notes.txt"), "NOTES");
		await writeFile(join(library.dir, "ignored.json"), "{}");

		expect(await library.list()).toEqual(["notes.txt", "reviewer.md"]);
		expect(await library.read("reviewer.md")).toBe("REVIEWER_INSTRUCTIONS");

		const config: SessionConfig = {
			topic: "T",
			participants: [
				{
					id: "ada",
					name: "Ada",
					provider: "p",
					modelId: "m",
					thinking: "off" as const,
					systemPromptFile: "reviewer.md",
				},
			],
			mom: null,
			settings: { ...DEFAULT_SETTINGS },
		};
		const resolved = await library.resolve(config);
		expect(resolved.participants[0]?.systemPrompt).toBe("REVIEWER_INSTRUCTIONS");
		expect(config.participants[0]?.systemPrompt).toBeUndefined();
	});

	test("rejects path traversal and missing files", async () => {
		const home = await tempHome();
		const library = createPromptLibrary(home);
		await expect(library.read("../secret.md")).rejects.toThrow("Invalid prompt file name");
		await expect(library.read("missing.md")).rejects.toThrow("could not be read");
	});

	test("resolves the writer prompt and creates an empty library", async () => {
		const home = await tempHome();
		const library = createPromptLibrary(home);
		expect(await library.list()).toEqual([]);
		await mkdir(library.dir, { recursive: true });
		await writeFile(join(library.dir, "writer.md"), "WRITER");
		const config: SessionConfig = {
			topic: "T",
			participants: [],
			mom: { name: "Minutes", provider: "p", modelId: "m", systemPromptFile: "writer.md" },
			settings: { ...DEFAULT_SETTINGS },
		};

		const resolved = await library.resolve(config);

		expect(resolved.mom?.systemPrompt).toBe("WRITER");
		expect(config.mom?.systemPrompt).toBeUndefined();
	});
});
