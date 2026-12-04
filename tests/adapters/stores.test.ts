import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfigStore } from "../../src/adapters/config-store.ts";
import { createPromptLibrary } from "../../src/adapters/prompt-library.ts";
import { createSessionStore } from "../../src/adapters/session-store.ts";
import { DiscussionEngine } from "../../src/core/engine.ts";
import { isRecord } from "../../src/core/guards.ts";
import type { TurnRunner } from "../../src/core/turn-runner.ts";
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
		writerAttempts: [],
		currentIndex: 0,
		reviewIndex: 0,
		pass: 0,
		approved: [],
		pendingRevision: null,
		pendingReportDraft: false,
		quorumReached: false,
		fileMutations: [],
		momUsage: emptyUsage(),
		runtime: { ada: { quorum: null, approved: false, usage: emptyUsage() } },
		startedAt: 1,
		endedAt: null,
		...overrides,
	};
}

async function sessionFolder(home: string): Promise<string> {
	const dir = join(home, "sessions");
	const folder = (await readdir(dir))[0];
	if (!folder) throw new Error("missing session folder");
	return join(dir, folder);
}

function recordAt(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("expected an object");
	return value;
}

function configOf(raw: Record<string, unknown>): Record<string, unknown> {
	return recordAt(raw.config);
}

function settingsOf(raw: Record<string, unknown>): Record<string, unknown> {
	return recordAt(configOf(raw).settings);
}

function firstParticipant(raw: Record<string, unknown>): Record<string, unknown> {
	const participants = configOf(raw).participants;
	if (!Array.isArray(participants)) throw new Error("expected an array");
	return recordAt(participants[0]);
}

function messageAt(raw: Record<string, unknown>, index: number): Record<string, unknown> {
	const messages = raw.messages;
	if (!Array.isArray(messages)) throw new Error("expected an array");
	return recordAt(messages[index]);
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 1,
		role: "agent",
		authorId: "ada",
		authorName: "Ada",
		kind: "discussion",
		content: "hello",
		timestamp: 1,
		...overrides,
	};
}

interface RejectionScene {
	name: string;
	damage(raw: Record<string, unknown>): void;
}

const REJECTION_SCENES: RejectionScene[] = [
	{ name: "wrong version", damage: (raw) => { raw.version = 2; } },
	{ name: "unknown phase", damage: (raw) => { raw.phase = "bogus"; } },
	{ name: "omitted runtime", damage: (raw) => { delete raw.runtime; } },
	{ name: "omitted approved", damage: (raw) => { delete raw.approved; } },
	{ name: "omitted notesHistory", damage: (raw) => { delete raw.notesHistory; } },
	{ name: "omitted reportHistory", damage: (raw) => { delete raw.reportHistory; } },
	{ name: "non-object config", damage: (raw) => { raw.config = null; } },
	{ name: "non-string topic", damage: (raw) => { configOf(raw).topic = 7; } },
	{ name: "non-array participants", damage: (raw) => { configOf(raw).participants = {}; } },
	{ name: "malformed participant", damage: (raw) => { configOf(raw).participants = [null]; } },
	{ name: "participant without id", damage: (raw) => { firstParticipant(raw).id = 7; } },
	{ name: "participant with unknown thinking", damage: (raw) => { firstParticipant(raw).thinking = "hyper"; } },
	{ name: "participant with non-string prompt", damage: (raw) => { firstParticipant(raw).systemPrompt = 7; } },
	{ name: "participant with non-string prompt file", damage: (raw) => { firstParticipant(raw).systemPromptFile = 7; } },
	{ name: "participant with non-array tools", damage: (raw) => { firstParticipant(raw).tools = "read"; } },
	{ name: "participant with non-string tool", damage: (raw) => { firstParticipant(raw).tools = ["read", 7]; } },
	{ name: "missing mom", damage: (raw) => { delete configOf(raw).mom; } },
	{ name: "non-object mom", damage: (raw) => { configOf(raw).mom = "minutes"; } },
	{ name: "mom without model", damage: (raw) => { configOf(raw).mom = { name: "M", provider: "p" }; } },
	{
		name: "mom with non-string prompt",
		damage: (raw) => { configOf(raw).mom = { name: "M", provider: "p", modelId: "m", systemPrompt: 1 }; },
	},
	{
		name: "mom with non-string prompt file",
		damage: (raw) => { configOf(raw).mom = { name: "M", provider: "p", modelId: "m", systemPromptFile: 1 }; },
	},
	{ name: "missing settings", damage: (raw) => { delete configOf(raw).settings; } },
	{ name: "rounds below bound", damage: (raw) => { settingsOf(raw).maxRounds = 0; } },
	{ name: "rounds above bound", damage: (raw) => { settingsOf(raw).maxRounds = 51; } },
	{ name: "passes above bound", damage: (raw) => { settingsOf(raw).maxReportPasses = 21; } },
	{ name: "unknown steer behavior", damage: (raw) => { settingsOf(raw).steerBehavior = "later"; } },
	{ name: "tokens below bound", damage: (raw) => { settingsOf(raw).maxOutputTokens = 128; } },
	{ name: "non-array attachments", damage: (raw) => { configOf(raw).attachments = "files"; } },
	{ name: "malformed attachment", damage: (raw) => { configOf(raw).attachments = [null]; } },
	{ name: "attachment without path", damage: (raw) => { configOf(raw).attachments = [{ path: 1, content: "" }]; } },
	{ name: "attachment without content", damage: (raw) => { configOf(raw).attachments = [{ path: "a", content: 1 }]; } },
	{ name: "non-array messages", damage: (raw) => { raw.messages = {}; } },
	{ name: "malformed message", damage: (raw) => { raw.messages = [null]; } },
	{ name: "message with non-number id", damage: (raw) => { raw.messages = [message({ id: "1" })]; } },
	{ name: "message with unknown role", damage: (raw) => { raw.messages = [message({ role: "robot" })]; } },
	{ name: "message with non-string author id", damage: (raw) => { raw.messages = [message({ authorId: 5 })]; } },
	{ name: "message with unknown kind", damage: (raw) => { raw.messages = [message({ kind: "bogus" })]; } },
	{ name: "message with non-string content", damage: (raw) => { raw.messages = [message({ content: 5 })]; } },
	{ name: "message with non-string thinking", damage: (raw) => { raw.messages = [message({ thinking: 5 })]; } },
	{ name: "message with non-boolean quorum", damage: (raw) => { raw.messages = [message({ quorum: "yes" })]; } },
	{ name: "message with non-number timestamp", damage: (raw) => { raw.messages = [message({ timestamp: "now" })]; } },
	{ name: "message with non-array tool calls", damage: (raw) => { raw.messages = [message({ toolCalls: {} })]; } },
	{
		name: "message with malformed tool call",
		damage: (raw) => { raw.messages = [message({ toolCalls: [null] })]; },
	},
	{
		name: "message tool call missing input",
		damage: (raw) => {
			raw.messages = [message({ toolCalls: [{ id: "t", name: "read", startedAt: 1 }] })];
		},
	},
	{
		name: "message tool call with non-string output",
		damage: (raw) => {
			raw.messages = [message({ toolCalls: [{ id: "t", name: "read", input: {}, startedAt: 1, output: 5 }] })];
		},
	},
	{
		name: "message tool call with non-number end",
		damage: (raw) => {
			raw.messages = [message({ toolCalls: [{ id: "t", name: "read", input: {}, startedAt: 1, endedAt: "now" }] })];
		},
	},
	{
		name: "tool call with non-array mutations",
		damage: (raw) => {
			raw.messages = [message({ toolCalls: [{ id: "t", name: "edit", input: {}, startedAt: 1, mutations: {} }] })];
		},
	},
	{
		name: "tool call with malformed mutation",
		damage: (raw) => {
			raw.messages = [message({ toolCalls: [{ id: "t", name: "edit", input: {}, startedAt: 1, mutations: [null] }] })];
		},
	},
	{
		name: "mutation with missing counts",
		damage: (raw) => {
			raw.messages = [
				message({
					toolCalls: [
						{ id: "t", name: "edit", input: {}, startedAt: 1, mutations: [{ path: "a", tool: "edit", at: 1 }] },
					],
				}),
			];
		},
	},
	{
		name: "mutation with non-string agent",
		damage: (raw) => {
			raw.messages = [
				message({
					toolCalls: [
						{
							id: "t",
							name: "edit",
							input: {},
							startedAt: 1,
							mutations: [{ path: "a", tool: "edit", agentId: 5, at: 1, additions: 1, deletions: 1 }],
						},
					],
				}),
			];
		},
	},
	{ name: "non-array file mutation history", damage: (raw) => { raw.fileMutations = {}; } },
	{ name: "malformed file mutation history entry", damage: (raw) => { raw.fileMutations = [null]; } },
	{
		name: "file mutation without counts",
		damage: (raw) => { raw.fileMutations = [{ path: "a", tool: "edit", at: 1 }]; },
	},
	{
		name: "file mutation with non-string agent",
		damage: (raw) => {
			raw.fileMutations = [{ path: "a", tool: "edit", agentId: 5, at: 1, additions: 1, deletions: 1 }];
		},
	},
	{ name: "non-array notes history", damage: (raw) => { raw.notesHistory = {}; } },
	{ name: "malformed notes history entry", damage: (raw) => { raw.notesHistory = [null]; } },
	{ name: "notes history without round", damage: (raw) => { raw.notesHistory = [{ text: "n" }]; } },
	{
		name: "notes history with non-number timestamp",
		damage: (raw) => { raw.notesHistory = [{ round: 1, text: "n", timestamp: "now" }]; },
	},
	{
		name: "notes history with non-array tool calls",
		damage: (raw) => { raw.notesHistory = [{ round: 1, text: "n", toolCalls: {} }]; },
	},
	{
		name: "notes history with malformed tool call",
		damage: (raw) => { raw.notesHistory = [{ round: 1, text: "n", toolCalls: [null] }]; },
	},
	{ name: "non-array report history", damage: (raw) => { raw.reportHistory = {}; } },
	{ name: "malformed report history entry", damage: (raw) => { raw.reportHistory = [null]; } },
	{ name: "report history without version", damage: (raw) => { raw.reportHistory = [{ text: "r", timestamp: 1 }]; } },
	{
		name: "report history with non-array tool calls",
		damage: (raw) => {
			raw.reportHistory = [{ version: 1, text: "r", timestamp: 1, toolCalls: {} }];
		},
	},
	{
		name: "report history with non-string after",
		damage: (raw) => { raw.reportHistory = [{ version: 1, text: "r", timestamp: 1, after: 5 }]; },
	},
	{ name: "non-array writer attempts", damage: (raw) => { raw.writerAttempts = {}; } },
	{ name: "malformed writer attempt", damage: (raw) => { raw.writerAttempts = [null]; } },
	{
		name: "writer attempt with unknown task",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "minutes", round: 1, version: 0, status: "ok", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "writer attempt with unknown status",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "notes", round: 1, version: 0, status: "failed", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "writer attempt without times",
		damage: (raw) => {
			raw.writerAttempts = [{ task: "notes", round: 1, version: 0, status: "ok" }];
		},
	},
	{
		name: "writer attempt with non-number result version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "report", round: 1, version: 0, resultVersion: "1", status: "ok", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "writer attempt with non-string error",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "report", round: 1, version: 0, status: "error", startedAt: 1, endedAt: 2, error: 5 },
			];
		},
	},
	{
		name: "writer attempt with non-array tool calls",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "notes", round: 1, version: 0, status: "ok", startedAt: 1, endedAt: 2, toolCalls: {} },
			];
		},
	},
	{
		name: "writer attempt with malformed tool call",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "notes", round: 1, version: 0, status: "ok", startedAt: 1, endedAt: 2, toolCalls: [null] },
			];
		},
	},
	{
		name: "notes attempt with a result version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "notes", round: 1, version: 0, resultVersion: 1, status: "ok", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "failed report attempt with a result version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "report", round: 1, version: 0, resultVersion: 1, status: "error", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "report attempt with a non-one result version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "report", round: 1, version: 0, resultVersion: 2, status: "ok", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "revision success without a result version",
		damage: (raw) => {
			raw.writerAttempts = [{ task: "revision", round: 1, version: 1, status: "ok", startedAt: 1, endedAt: 2 }];
		},
	},
	{
		name: "revision success that does not advance the version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "revision", round: 1, version: 1, resultVersion: 1, status: "ok", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "no-change revision with a result version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "revision", round: 1, version: 1, resultVersion: 2, status: "no-change", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{
		name: "failed revision with a result version",
		damage: (raw) => {
			raw.writerAttempts = [
				{ task: "revision", round: 1, version: 1, resultVersion: 2, status: "error", startedAt: 1, endedAt: 2 },
			];
		},
	},
	{ name: "non-object runtime", damage: (raw) => { raw.runtime = []; } },
	{ name: "malformed runtime entry", damage: (raw) => { raw.runtime = { ada: null }; } },
	{
		name: "runtime with non-boolean quorum",
		damage: (raw) => { raw.runtime = { ada: { quorum: "yes", approved: false, usage: emptyUsage() } }; },
	},
	{
		name: "runtime with non-boolean approval",
		damage: (raw) => { raw.runtime = { ada: { quorum: null, approved: "no", usage: emptyUsage() } }; },
	},
	{
		name: "runtime with malformed usage",
		damage: (raw) => { raw.runtime = { ada: { quorum: null, approved: false, usage: null } }; },
	},
	{
		name: "runtime with incomplete usage",
		damage: (raw) => {
			raw.runtime = { ada: { quorum: null, approved: false, usage: { input: 1, output: 1, total: 2, cost: 0 } } };
		},
	},
	{
		name: "runtime with non-string error",
		damage: (raw) => { raw.runtime = { ada: { quorum: null, approved: false, usage: emptyUsage(), error: 5 } }; },
	},
	{
		name: "runtime with non-boolean quorum stale flag",
		damage: (raw) => {
			raw.runtime = { ada: { quorum: null, approved: false, usage: emptyUsage(), quorumStale: "yes" } };
		},
	},
	{
		name: "runtime with non-string quorum stale reason",
		damage: (raw) => {
			raw.runtime = { ada: { quorum: null, approved: false, usage: emptyUsage(), quorumStaleReason: 5 } };
		},
	},
	{
		name: "runtime with non-boolean approval stale flag",
		damage: (raw) => {
			raw.runtime = { ada: { quorum: null, approved: false, usage: emptyUsage(), approvalStale: "yes" } };
		},
	},
	{
		name: "runtime with non-string approval stale reason",
		damage: (raw) => {
			raw.runtime = { ada: { quorum: null, approved: false, usage: emptyUsage(), approvalStaleReason: 5 } };
		},
	},
	{ name: "non-array approvals", damage: (raw) => { raw.approved = "ada"; } },
	{ name: "approval with non-string id", damage: (raw) => { raw.approved = ["ada", 7]; } },
	{ name: "non-number savedAt", damage: (raw) => { raw.savedAt = "now"; } },
	{ name: "non-number startedAt", damage: (raw) => { raw.startedAt = null; } },
	{ name: "non-number round", damage: (raw) => { raw.round = "0"; } },
	{ name: "non-number reportVersion", damage: (raw) => { raw.reportVersion = "0"; } },
	{ name: "non-number currentIndex", damage: (raw) => { raw.currentIndex = "0"; } },
	{ name: "non-number reviewIndex", damage: (raw) => { raw.reviewIndex = "0"; } },
	{ name: "non-number pass", damage: (raw) => { raw.pass = "0"; } },
	{ name: "non-number endedAt", damage: (raw) => { raw.endedAt = "done"; } },
	{ name: "non-string notes", damage: (raw) => { raw.notes = 1; } },
	{ name: "non-string report", damage: (raw) => { raw.report = 1; } },
	{ name: "non-boolean pendingReportDraft", damage: (raw) => { raw.pendingReportDraft = "yes"; } },
	{ name: "non-boolean quorumReached", damage: (raw) => { raw.quorumReached = 0; } },
	{
		name: "malformed mom usage",
		damage: (raw) => { raw.momUsage = { input: 1, output: 1, total: 2, cost: 0 }; },
	},
	{ name: "non-object pending revision", damage: (raw) => { raw.pendingRevision = "x"; } },
	{
		name: "pending revision without reviewer",
		damage: (raw) => { raw.pendingRevision = { reviewerId: 1, reviewerName: "Ada", feedback: "" }; },
	},
	{
		name: "pending revision without feedback",
		damage: (raw) => { raw.pendingRevision = { reviewerId: "a", reviewerName: "Ada", feedback: 1 }; },
	},
	{
		name: "pending revision with non-boolean approved",
		damage: (raw) => {
			raw.pendingRevision = {
				reviewerId: "a",
				reviewerName: "Ada",
				feedback: "",
				approved: "yes",
				reviewerIndex: 0,
			};
		},
	},
	{
		name: "pending revision with non-number reviewer index",
		damage: (raw) => {
			raw.pendingRevision = {
				reviewerId: "a",
				reviewerName: "Ada",
				feedback: "",
				approved: false,
				reviewerIndex: "0",
			};
		},
	},
];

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
		await writeFile(join(dir, folder, "legacy-two.json"), JSON.stringify({ ...withoutId, savedAt: 2 }));

		const listed = await store.list("/tmp/project-a");
		const legacyIds = listed.filter((entry) => entry.id !== "placeholder").map((entry) => entry.id);
		expect(legacyIds).toHaveLength(2);
		for (const id of legacyIds) expect(id).toMatch(/^[A-Za-z0-9-]+$/u);
		expect(new Set(legacyIds).size).toBe(2);
	});

	test("defaults missing momUsage to zero for legacy snapshots", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		const raw: Record<string, unknown> = { ...session({ id: "legacy" }) };
		delete raw.momUsage;
		await writeFile(join(folder, "legacy-mom.json"), JSON.stringify(raw));

		const listed = await store.list("/tmp/project-a");

		const restored = listed.find((entry) => entry.id === "legacy");
		expect(restored?.momUsage).toEqual(emptyUsage());
	});

	test("defaults legacy pending revision fields", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		const raw: Record<string, unknown> = { ...session({ id: "legacy-pending", reviewIndex: 1 }) };
		raw.pendingRevision = { reviewerId: "ada", reviewerName: "Ada", feedback: "more detail" };
		await writeFile(join(folder, "legacy-pending.json"), JSON.stringify(raw));

		const listed = await store.list("/tmp/project-a");

		const restored = listed.find((entry) => entry.id === "legacy-pending");
		expect(restored?.pendingRevision).toEqual({
			reviewerId: "ada",
			reviewerName: "Ada",
			feedback: "more detail",
			approved: false,
			reviewerIndex: 1,
		});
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
		const home = await tempHome();
		const store = createSessionStore(home);
		await store.migrateLegacy("/tmp/project-a");
		expect(await store.list("/tmp/project-a")).toEqual([]);
		expect(await stat(join(home, "sessions")).catch(() => null)).toBeNull();
	});

	test("rejects valid JSON snapshots that are not objects", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		await writeFile(join(folder, "array.json"), "[]");
		await writeFile(join(folder, "null.json"), "null");
		await writeFile(join(folder, "string.json"), '"snapshot"');

		expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["anchor"]);
	});

	for (const scene of REJECTION_SCENES) {
		test(`rejects snapshots with ${scene.name}`, async () => {
			const home = await tempHome();
			const store = createSessionStore(home);
			store.save(session({ id: "anchor" }));
			await store.flush();
			const folder = await sessionFolder(home);
			const raw: Record<string, unknown> = { ...session({ id: "damaged" }) };
			scene.damage(raw);
			await writeFile(join(folder, "damaged.json"), JSON.stringify(raw));

			expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["anchor"]);
		});
	}

	test("accepts and restores a complete snapshot", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		const rich = session({
			id: "rich",
			savedAt: 9,
			config: {
				topic: "Rich",
				participants: [
					{
						id: "ada",
						name: "Ada",
						provider: "p",
						modelId: "m",
						thinking: "high",
						systemPrompt: "Be terse",
						systemPromptFile: "ada.md",
						tools: ["read", "bash"],
					},
					{ id: "bob", name: "Bob", provider: "p", modelId: "m", thinking: "off", systemPromptFile: "bob.md" },
				],
				mom: {
					name: "Minutes",
					provider: "p",
					modelId: "m",
					systemPrompt: "Summarize",
					systemPromptFile: "mom.md",
					tools: ["read", "bash"],
				},
				settings: { maxRounds: 50, maxReportPasses: 20, steerBehavior: "queue", maxOutputTokens: 64000 },
				attachments: [{ path: "notes.txt", content: "attached" }],
			},
			messages: [
				{
					id: 3,
					role: "agent",
					authorId: "ada",
					authorName: "Ada",
					kind: "discussion",
					content: "hi",
					thinking: "because",
					quorum: true,
					toolCalls: [
						{
							id: "tool-1",
							name: "read",
							input: { path: "a.txt" },
							output: "DATA",
							startedAt: 2,
							endedAt: 3,
							mutations: [
								{ path: "a.txt", tool: "edit", agentId: "ada", at: 3, additions: 1, deletions: 1 },
							],
						},
					],
					timestamp: 2,
				},
				{ id: 4, role: "system", authorId: null, authorName: "System", kind: "system", content: "notice", timestamp: 3 },
			],
			notes: "notes",
			notesHistory: [
				{
					round: 1,
					text: "n1",
					timestamp: 4,
					toolCalls: [
						{ id: "note-tool", name: "read", input: { path: "notes.md" }, output: "NOTE", startedAt: 3, endedAt: 4 },
					],
				},
				{ round: 2, text: "n2" },
			],
			report: "report",
			reportVersion: 1,
			reportHistory: [
				{ version: 1, text: "r1", timestamp: 5, after: "ada" },
				{
					version: 2,
					text: "r2",
					timestamp: 6,
					toolCalls: [
						{
							id: "report-tool",
							name: "read",
							input: { path: "report.md" },
							output: "REPORT",
							startedAt: 5,
							endedAt: 6,
						},
					],
				},
			],
			writerAttempts: [
				{
					task: "notes",
					round: 1,
					version: 0,
					status: "ok",
					startedAt: 3,
					endedAt: 4,
					toolCalls: [
						{ id: "attempt-note", name: "read", input: { path: "n.md" }, output: "N", startedAt: 3, endedAt: 4 },
					],
				},
				{
					task: "report",
					round: 1,
					version: 0,
					resultVersion: 1,
					status: "ok",
					startedAt: 4,
					endedAt: 5,
				},
				{
					task: "revision",
					round: 1,
					version: 1,
					resultVersion: 2,
					status: "ok",
					startedAt: 5,
					endedAt: 6,
					toolCalls: [
						{ id: "attempt-report", name: "read", input: { path: "r.md" }, output: "R", startedAt: 5, endedAt: 6 },
					],
				},
			],
			currentIndex: 1,
			reviewIndex: 2,
			pass: 1,
			approved: ["ada"],
			pendingRevision: { reviewerId: "bob", reviewerName: "Bob", feedback: "tighten", approved: false, reviewerIndex: 1 },
			pendingReportDraft: true,
			quorumReached: true,
			fileMutations: [
				{ path: "src/a.ts", tool: "edit", agentId: "ada", at: 2, additions: 1, deletions: 1 },
				{ path: "docs/b.md", tool: "write", agentId: "bob", at: 4, additions: 4, deletions: 0 },
			],
			momUsage: { input: 10, output: 5, total: 15, cost: 0.001, turns: 2 },
			runtime: {
				ada: {
					quorum: null,
					quorumStale: true,
					quorumStaleReason: "a steer was added after your vote",
					approved: false,
					approvalStale: true,
					approvalStaleReason: "the report changed to draft v2 after your approval",
					usage: { input: 1, output: 2, total: 3, cost: 0.5, turns: 4 },
					error: "warn",
				},
				bob: { quorum: null, approved: false, usage: emptyUsage() },
			},
			startedAt: 1,
			endedAt: 7,
		});
		store.save(rich);
		store.save(session({ id: "minimal", savedAt: 2 }));
		await store.flush();

		const listed = await store.list("/tmp/project-a");
		expect(listed.map((entry) => entry.id)).toEqual(["rich", "minimal"]);
		const restored = listed.find((entry) => entry.id === "rich");
		if (!restored) throw new Error("rich session missing");
		expect(restored).toEqual(rich);

		const idleRunner: TurnRunner = {
			run: () => Promise.resolve({ status: "aborted" }),
			effectiveThinking: (_provider, _model, requested) => requested,
		};
		for (const state of listed) {
			expect(() => new DiscussionEngine(state.config, idleRunner, state)).not.toThrow();
		}
		const engine = new DiscussionEngine(restored.config, idleRunner, restored);
		expect(engine.messages.map((entry) => entry.id)).toEqual([3, 4]);
		expect(engine.messages[0]?.toolCalls?.[0]).toMatchObject({ id: "tool-1", name: "read", output: "DATA" });
		expect(engine.messages[0]?.toolCalls?.[0]?.mutations?.[0]).toEqual({
			path: "a.txt",
			tool: "edit",
			agentId: "ada",
			at: 3,
			additions: 1,
			deletions: 1,
		});
		expect(engine.config.participants[0]?.tools).toEqual(["read", "bash"]);
		expect(engine.config.mom?.tools).toEqual(["read", "bash"]);
		expect(engine.notesHistory[0]?.toolCalls?.[0]?.id).toBe("note-tool");
		expect(engine.reportHistory[1]?.toolCalls?.[0]?.id).toBe("report-tool");
		expect(engine.writerAttempts).toHaveLength(3);
		expect(engine.writerAttempts[0]?.toolCalls?.[0]?.id).toBe("attempt-note");
		expect(engine.writerAttempts[2]).toMatchObject({ task: "revision", version: 1, resultVersion: 2, status: "ok" });
		expect([...engine.approved]).toEqual(["ada"]);
		expect(engine.runtime.get("ada")?.usage.total).toBe(3);
		expect(engine.runtime.get("ada")?.error).toBe("warn");
		expect(engine.runtime.get("ada")?.quorumStale).toBe(true);
		expect(engine.runtime.get("ada")?.quorumStaleReason).toBe("a steer was added after your vote");
		expect(engine.runtime.get("ada")?.approvalStale).toBe(true);
		expect(engine.runtime.get("ada")?.approvalStaleReason).toBe(
			"the report changed to draft v2 after your approval",
		);
		expect(engine.momUsage).toEqual({ input: 10, output: 5, total: 15, cost: 0.001, turns: 2 });
		expect(engine.reportHistory.map((entry) => entry.version)).toEqual([1, 2]);
	});

	test("defaults missing file mutation history and caps legacy arrays", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		const legacy: Record<string, unknown> = { ...session({ id: "legacy" }) };
		delete legacy.fileMutations;
		await writeFile(join(folder, "legacy.json"), JSON.stringify(legacy));
		const mutations = Array.from({ length: 205 }, (_, index) => ({
			path: `src/file-${index}.ts`,
			tool: "edit",
			agentId: "ada",
			at: index,
			additions: 1,
			deletions: 0,
		}));
		const attempts: PersistedSessionState["writerAttempts"] = Array.from({ length: 205 }, (_, index) => ({
			task: "notes",
			round: index + 1,
			version: 0,
			status: "ok",
			startedAt: index,
			endedAt: index,
		}));
		await writeFile(join(folder, "capped.json"), JSON.stringify(session({ id: "capped", fileMutations: mutations })));
		await writeFile(
			join(folder, "writer-capped.json"),
			JSON.stringify(session({ id: "writer-capped", writerAttempts: attempts })),
		);

		const listed = await store.list("/tmp/project-a");
		const legacyState = listed.find((entry) => entry.id === "legacy");
		const capped = listed.find((entry) => entry.id === "capped");
		const writerCapped = listed.find((entry) => entry.id === "writer-capped");
		expect(legacyState?.fileMutations).toEqual([]);
		expect(capped?.fileMutations).toHaveLength(200);
		expect(capped?.fileMutations[0]?.path).toBe("src/file-5.ts");
		expect(capped?.fileMutations.at(-1)?.path).toBe("src/file-204.ts");
		expect(writerCapped?.writerAttempts).toHaveLength(200);
		expect(writerCapped?.writerAttempts[0]?.startedAt).toBe(5);
		expect(writerCapped?.writerAttempts.at(-1)?.startedAt).toBe(204);
	});

	test("sanitizes writer tools and writer tool-call history", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		const toolCall = {
			id: "writer-tool",
			name: "read",
			input: { path: "a.md" },
			output: "DATA",
			startedAt: 1,
			endedAt: 2,
		};
		const raw: Record<string, unknown> = {
			...session({ id: "writer" }),
			config: {
				...session().config,
				mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["read", 7, "read", "bash"] },
			},
			notesHistory: [{ round: 1, text: "n", timestamp: 1, toolCalls: [toolCall] }],
			reportHistory: [{ version: 1, text: "r", timestamp: 2, toolCalls: [toolCall] }],
		};
		delete raw.writerAttempts;
		await writeFile(join(folder, "writer.json"), JSON.stringify(raw));
		const legacy: Record<string, unknown> = {
			...session({ id: "legacy" }),
			config: {
				...session().config,
				mom: { name: "Minutes", provider: "p", modelId: "m" },
			},
			notesHistory: [{ round: 1, text: "n" }],
			reportHistory: [{ version: 1, text: "r", timestamp: 1 }],
		};
		delete legacy.writerAttempts;
		await writeFile(join(folder, "legacy.json"), JSON.stringify(legacy));

		const listed = await store.list("/tmp/project-a");
		const writer = listed.find((entry) => entry.id === "writer");
		const old = listed.find((entry) => entry.id === "legacy");
		expect(writer?.config.mom?.tools).toEqual(["read", "bash"]);
		expect(writer?.notesHistory[0]?.toolCalls?.[0]?.id).toBe("writer-tool");
		expect(writer?.reportHistory[0]?.toolCalls?.[0]?.id).toBe("writer-tool");
		expect(writer?.writerAttempts).toHaveLength(2);
		expect(writer?.writerAttempts[0]).toMatchObject({
			task: "notes",
			round: 1,
			version: 0,
			status: "ok",
			toolCalls: [toolCall],
		});
		expect(writer?.writerAttempts[1]).toMatchObject({
			task: "report",
			round: 0,
			version: 0,
			resultVersion: 1,
			status: "ok",
			toolCalls: [toolCall],
		});
		expect(old?.config.mom).not.toHaveProperty("tools");
		expect(old?.notesHistory[0]).not.toHaveProperty("toolCalls");
		expect(old?.reportHistory[0]).not.toHaveProperty("toolCalls");
		expect(old?.writerAttempts).toHaveLength(2);
		expect(old?.writerAttempts[0]).toMatchObject({ task: "notes", round: 1, status: "ok" });
		expect(old?.writerAttempts[1]).toMatchObject({ task: "report", resultVersion: 1, status: "ok" });
		expect(old?.writerAttempts[0]?.toolCalls).toBeUndefined();
	});

	test("accepts failure and no-change attempts without result versions", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		const raw: Record<string, unknown> = {
			...session({ id: "failures" }),
			writerAttempts: [
				{ task: "notes", round: 1, version: 0, status: "error", startedAt: 1, endedAt: 2, error: "NOTES_DOWN" },
				{ task: "report", round: 1, version: 0, status: "error", startedAt: 3, endedAt: 4, error: "REPORT_DOWN" },
				{ task: "revision", round: 1, version: 1, status: "no-change", startedAt: 5, endedAt: 6 },
				{ task: "revision", round: 1, version: 1, status: "error", startedAt: 7, endedAt: 8, error: "REVISE_DOWN" },
			],
		};
		await writeFile(join(folder, "failures.json"), JSON.stringify(raw));

		const listed = await store.list("/tmp/project-a");
		const restored = listed.find((entry) => entry.id === "failures");
		expect(restored?.writerAttempts.map((attempt) => `${attempt.task}:${attempt.status}`)).toEqual([
			"notes:error",
			"report:error",
			"revision:no-change",
			"revision:error",
		]);
		expect(restored?.writerAttempts.every((attempt) => attempt.resultVersion === undefined)).toBe(true);
	});

	test("fresh engines keep injected identity and separate folder paths", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		const idleRunner: TurnRunner = {
			run: () => Promise.resolve({ status: "aborted" }),
			effectiveThinking: (_provider, _model, requested) => requested,
		};
		const base = session().config;
		const first = new DiscussionEngine(base, idleRunner, undefined, {
			sessionId: "fresh-one",
			cwd: "/tmp/project-a",
		});
		const second = new DiscussionEngine(base, idleRunner, undefined, {
			sessionId: "fresh-two",
			cwd: "/tmp/project-b",
		});
		first.phase = "stopped";
		second.phase = "stopped";

		store.save(first.snapshot());
		store.save(second.snapshot());
		await store.flush();

		expect(first.snapshot()).toMatchObject({ id: "fresh-one", cwd: "/tmp/project-a" });
		expect(second.snapshot()).toMatchObject({ id: "fresh-two", cwd: "/tmp/project-b" });
		expect((await store.list("/tmp/project-a")).map((entry) => entry.id)).toEqual(["fresh-one"]);
		expect((await store.list("/tmp/project-b")).map((entry) => entry.id)).toEqual(["fresh-two"]);
	});

	test("ignores snapshots that cannot be serialized", async () => {
		const store = createSessionStore(await tempHome());
		const cyclic = session({ id: "cyclic" });
		(cyclic as unknown as Record<string, unknown>).self = cyclic;
		store.save(cyclic);
		await store.flush();
		expect(await store.list("/tmp/project-a")).toEqual([]);
	});

	test("swallows failed writes and deletes", async () => {
		const home = await tempHome();
		const store = createSessionStore(home);
		store.save(session({ id: "anchor" }));
		await store.flush();
		const folder = await sessionFolder(home);
		await rm(folder, { recursive: true });
		await writeFile(folder, "blocked");

		store.delete(session({ id: "gone" }));
		store.save(session({ id: "blocked-save" }));
		await store.flush();
		expect(await store.list("/tmp/project-a")).toEqual([]);
	});

	test("forks a stopped session into a new resumable snapshot", async () => {
		const store = createSessionStore(await tempHome());
		const original = session({
			id: "origin",
			phase: "stopped",
			endedAt: 99,
			round: 2,
			currentIndex: 1,
			messages: [
				{
					id: 1,
					role: "user",
					authorId: null,
					authorName: "You",
					kind: "discussion",
					content: "TOPIC",
					timestamp: 1,
				},
			],
		});

		const forked = store.fork(original);

		expect(forked.id).not.toBe(original.id);
		expect(forked.id).toMatch(/^[A-Za-z0-9-]+$/u);
		expect(forked.phase).toBe("discussion");
		expect(forked.endedAt).toBeNull();
		expect(forked.messages).toEqual(original.messages);
		expect(forked.messages).not.toBe(original.messages);
		expect(forked.currentIndex).toBe(1);
		expect(forked.round).toBe(2);
		// The source session is untouched.
		expect(original.phase).toBe("stopped");
		expect(original.endedAt).toBe(99);

		// The fork round-trips through the durable store.
		store.save(forked);
		await store.flush();
		const listed = await store.list(original.cwd);
		expect(listed.find((entry) => entry.id === forked.id)?.phase).toBe("discussion");
	});

	test("forks a completed session into a reporting continuation", async () => {
		const store = createSessionStore(await tempHome());
		const forked = store.fork(session({ id: "done", phase: "completed", report: "R", reportVersion: 1 }));
		expect(forked.phase).toBe("reporting");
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
					tools: ["read", "read", "bash"],
				},
			],
			mom: null,
			settings: { maxRounds: 999, maxReportPasses: 0, steerBehavior: "queue", maxOutputTokens: 1 },
			lastTopic: "TOPIC",
		});
		const loaded = await store.load();
		expect(loaded?.participants[0]?.systemPrompt).toBe("PERSONA");
		expect(loaded?.participants[0]?.systemPromptFile).toBeUndefined();
		expect(loaded?.participants[0]?.tools).toEqual(["read", "bash"]);
		expect(loaded?.settings.maxRounds).toBe(50);
		expect(loaded?.settings.maxReportPasses).toBe(DEFAULT_SETTINGS.maxReportPasses);
		expect(loaded?.settings.maxOutputTokens).toBe(DEFAULT_SETTINGS.maxOutputTokens);
		expect(loaded?.lastTopic).toBe("TOPIC");
	});

	test("keeps valid prompt links and bounded numeric settings", async () => {
		const home = await tempHome();
		const store = createConfigStore(home);
		await store.save({
			participants: [
				{ id: "a", name: "A", provider: "p", modelId: "m", thinking: "low", systemPromptFile: "ada.md" },
			],
			mom: { name: "M", provider: "p", modelId: "m", systemPromptFile: "../escape.md", tools: ["read", "read"] },
			settings: { maxRounds: 6, maxReportPasses: 4, steerBehavior: "interrupt", maxOutputTokens: 5000 },
			lastTopic: "T",
		});

		const loaded = await store.load();
		expect(loaded?.participants[0]?.systemPromptFile).toBe("ada.md");
		expect(loaded?.mom?.systemPromptFile).toBeUndefined();
		expect(loaded?.mom?.tools).toEqual(["read"]);
		expect(loaded?.settings.maxReportPasses).toBe(4);
		expect(loaded?.settings.maxOutputTokens).toBe(5000);
	});

	test("drops invalid tool allowlists", async () => {
		const home = await tempHome();
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				participants: [
					{ id: "a", name: "A", provider: "p", modelId: "m", thinking: "low", tools: "read" },
					{ id: "b", name: "B", provider: "p", modelId: "m", thinking: "low", tools: ["read", 7] },
				],
				mom: null,
				settings: {},
				lastTopic: "T",
			}),
		);

		const loaded = await createConfigStore(home).load();
		expect(loaded?.participants.map((participant) => participant.tools)).toEqual([undefined, ["read"]]);
	});

	test("sanitizes writer tools", async () => {
		const home = await tempHome();
		const tools = Array.from({ length: 20 }, (_, index) => `tool${index}`);
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				participants: [],
				mom: { name: "Minutes", provider: "p", modelId: "m", tools: ["read", 7, "read", "bash", ...tools] },
				settings: {},
				lastTopic: "T",
			}),
		);
		const loaded = await createConfigStore(home).load();
		expect(loaded?.mom?.tools).toEqual(["read", "bash", ...tools.slice(0, 14)]);

		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				participants: [],
				mom: { name: "Minutes", provider: "p", modelId: "m", tools: "read" },
				settings: {},
				lastTopic: "T",
			}),
		);
		const legacy = await createConfigStore(home).load();
		expect(legacy?.mom).not.toHaveProperty("tools");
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
