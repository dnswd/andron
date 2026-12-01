import { describe, expect, test } from "bun:test";
import {
	createSessionPersistence,
	deleteSessionArtifacts,
	syncSessionArtifacts,
} from "../../src/adapters/session-persistence.ts";
import { DEFAULT_SETTINGS, emptyUsage, type PersistedSessionState } from "../../src/core/types.ts";

function state(overrides: Partial<PersistedSessionState> = {}): PersistedSessionState {
	return {
		version: 1,
		id: "session-a",
		cwd: "/tmp/persistence-project",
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
		round: 1,
		messages: [],
		notes: "",
		notesHistory: [],
		report: "",
		reportVersion: 0,
		reportHistory: [],
		writerAttempts: [],
		currentIndex: 0,
		reviewIndex: 0,
		pass: 0,
		approved: [],
		pendingRevision: null,
		pendingReportDraft: false,
		quorumReached: true,
		fileMutations: [],
		momUsage: emptyUsage(),
		runtime: {},
		startedAt: 1,
		endedAt: null,
		...overrides,
	};
}

describe("session persistence ordering", () => {
	test("saves, flushes, then syncs artifacts once per artifact-relevant change", async () => {
		const events: string[] = [];
		const persistence = createSessionPersistence(
			{
				save: () => events.push("save"),
				flush: async () => {
					events.push("flush");
				},
			},
			{
				sync: async () => {
					events.push("sync");
				},
			},
			(error) => events.push(`status:${error ?? "ok"}`),
		);

		await persistence.record(state({ messages: [] }));
		await persistence.record(state({ messages: [] }));
		await persistence.record(state({ phase: "reporting" }));
		await persistence.flush();

		expect(events).toEqual([
			"save",
			"flush",
			"sync",
			"status:ok",
			"save",
			"flush",
			"save",
			"flush",
			"sync",
			"status:ok",
		]);
	});

	test("reports sync failures and retries the artifact key", async () => {
		const statuses: Array<string | null> = [];
		let syncs = 0;
		const persistence = createSessionPersistence(
			{ save: () => undefined, flush: async () => undefined },
			{
				sync: async () => {
					syncs++;
					if (syncs === 1) throw new Error("ARTIFACT_DOWN");
				},
			},
			(error) => statuses.push(error),
		);

		await persistence.record(state());
		await persistence.record(state());

		expect(syncs).toBe(2);
		expect(statuses).toEqual(["ARTIFACT_DOWN", null]);
	});

	test("includes the session id in the artifact dedupe key", async () => {
		const synced: string[] = [];
		const persistence = createSessionPersistence(
			{ save: () => undefined, flush: async () => undefined },
			{
				sync: async (value) => {
					synced.push(value.id);
				},
			},
		);

		await persistence.record(state({ id: "session-a" }));
		await persistence.record(state({ id: "session-b" }));
		await persistence.record(state({ id: "session-b" }));

		expect(synced).toEqual(["session-a", "session-b"]);
	});

	test("wires open healing and delete cleanup", async () => {
		const events: string[] = [];
		const snapshot = state({ id: "session-wired" });

		expect(
			await syncSessionArtifacts(
				{
					sync: async (value) => {
						events.push(`sync:${value.id}`);
					},
				},
				snapshot,
			),
		).toBeNull();
		expect(
			await syncSessionArtifacts({ sync: async () => Promise.reject(new Error("SYNC_DOWN")) }, snapshot),
		).toBe("SYNC_DOWN");
		expect(await syncSessionArtifacts({ sync: async () => Promise.reject("TEXT_DOWN") }, snapshot)).toBe("TEXT_DOWN");

		deleteSessionArtifacts(
			{
				delete: (value) => {
					events.push(`delete:${value.id}`);
				},
			},
			{
				remove: async (value) => {
					events.push(`remove:${value.id}`);
				},
			},
			snapshot,
		);

		expect(events).toEqual(["sync:session-wired", "delete:session-wired", "remove:session-wired"]);

		deleteSessionArtifacts(
			{
				delete: (value) => {
					events.push(`delete:${value.id}`);
				},
			},
			{
				remove: async () => {
					throw new Error("REMOVE_DOWN");
				},
			},
			snapshot,
		);
		await Promise.resolve();
		await Promise.resolve();
		expect(events.at(-1)).toBe("delete:session-wired");
	});

	test("flush waits for an in-flight sync", async () => {
		const gate = Promise.withResolvers<void>();
		let started = false;
		const persistence = createSessionPersistence(
			{ save: () => undefined, flush: async () => undefined },
			{
				sync: async () => {
					started = true;
					await gate.promise;
				},
			},
		);

		const pending = persistence.record(state());
		while (!started) await Promise.resolve();
		let flushed = false;
		const flush = persistence.flush().then(() => {
			flushed = true;
		});
		await Promise.resolve();
		expect(flushed).toBe(false);

		gate.resolve();
		await pending;
		await flush;
		expect(flushed).toBe(true);
	});
});
