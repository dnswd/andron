import { describe, expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../src/core/guards.ts";
import { createSessionArtifacts, ArtifactReadError } from "../../src/adapters/session-artifacts.ts";
import { DEFAULT_SETTINGS, emptyUsage, type PersistedSessionState } from "../../src/core/types.ts";

const CWD = "/tmp/artifact-project";

function state(overrides: Partial<PersistedSessionState> = {}): PersistedSessionState {
	return {
		version: 1,
		id: "session-a",
		cwd: CWD,
		savedAt: 10,
		config: {
			topic: "TOPIC",
			participants: [
				{ id: "ada", name: "Ada", provider: "p", modelId: "m", thinking: "off" },
				{ id: "bob", name: "Bob", provider: "p", modelId: "m", thinking: "off" },
			],
			mom: { name: "Minutes", provider: "p", modelId: "m" },
			settings: { ...DEFAULT_SETTINGS },
		},
		phase: "reporting",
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

function completed(): PersistedSessionState {
	return state({
		phase: "completed",
		notes: "NOTE ONE",
		notesHistory: [{ round: 1, text: "NOTE ONE", timestamp: 2 }],
		report: "REPORT TWO",
		reportVersion: 2,
		reportHistory: [
			{ version: 1, text: "REPORT ONE", timestamp: 3 },
			{ version: 2, text: "REPORT TWO", after: "Ada", timestamp: 4 },
		],
		endedAt: 5,
	});
}

async function home(): Promise<string> {
	return mkdtemp(join(tmpdir(), "andron-artifacts-"));
}

async function readManifest(dir: string): Promise<Record<string, unknown>> {
	const raw: unknown = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
	if (!isRecord(raw)) throw new Error("manifest is not an object");
	return raw;
}

async function findTempFiles(dir: string): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await findTempFiles(full)));
		else if (entry.name.endsWith(".tmp")) found.push(full);
	}
	return found;
}

async function readError(promise: Promise<unknown>): Promise<ArtifactReadError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof ArtifactReadError) return error;
		throw error;
	}
	throw new Error("expected an ArtifactReadError");
}

describe("session artifacts", () => {
	test("writes notes, report versions, final, and a manifest", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();

		await artifacts.sync(snapshot);

		const dir = artifacts.dirFor(snapshot);
		expect(await readFile(join(dir, "notes/round-01.md"), "utf8")).toBe("NOTE ONE");
		expect(await readFile(join(dir, "report/v1.md"), "utf8")).toBe("REPORT ONE");
		expect(await readFile(join(dir, "report/v2-after-ada.md"), "utf8")).toBe("REPORT TWO");
		expect(await readFile(join(dir, "final.md"), "utf8")).toBe("REPORT TWO");
		expect(await findTempFiles(dir)).toEqual([]);

		const notes = await artifacts.read(snapshot, { kind: "notes", round: 1 });
		expect(notes.text).toBe("NOTE ONE");
		expect(notes.path).toBe(join(dir, "notes/round-01.md"));
		expect(notes.savedAt).toBe(2);
		const report = await artifacts.read(snapshot, { kind: "report", version: 2 });
		expect(report.text).toBe("REPORT TWO");
		expect(report.savedAt).toBe(4);
		const final = await artifacts.read(snapshot, { kind: "final" });
		expect(final.text).toBe("REPORT TWO");
		expect(final.path).toBe(join(dir, "final.md"));

		const manifest = await readManifest(dir);
		expect(manifest.version).toBe(1);
		expect(manifest.sessionId).toBe("session-a");
		expect(Array.isArray(manifest.notes) ? manifest.notes.length : -1).toBe(1);
		expect(Array.isArray(manifest.reports) ? manifest.reports.length : -1).toBe(2);
	});

	test("is idempotent and keeps different versions for duplicate reviewer names", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		snapshot.reportHistory.push({ version: 3, text: "REPORT THREE", after: "Ada", timestamp: 6 });

		await artifacts.sync(snapshot);
		await artifacts.sync(snapshot);

		const dir = artifacts.dirFor(snapshot);
		expect((await artifacts.read(snapshot, { kind: "report", version: 2 })).text).toBe("REPORT TWO");
		expect((await artifacts.read(snapshot, { kind: "report", version: 3 })).text).toBe("REPORT THREE");
		expect(await readFile(join(dir, "report/v2-after-ada.md"), "utf8")).toBe("REPORT TWO");
		expect(await readFile(join(dir, "report/v3-after-ada.md"), "utf8")).toBe("REPORT THREE");
		expect(await findTempFiles(dir)).toEqual([]);
	});

	test("never writes empty or whitespace-only artifacts", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = state({
			notesHistory: [{ round: 1, text: "   " }],
			reportHistory: [{ version: 1, text: "\n\t", timestamp: 1 }],
			phase: "reporting",
		});

		await artifacts.sync(snapshot);

		const dir = artifacts.dirFor(snapshot);
		expect(await readdir(dir)).not.toContain("final.md");
		const notesError = await readError(artifacts.read(snapshot, { kind: "notes", round: 1 }));
		expect(notesError.code).toBe("not_found");
		const reportError = await readError(artifacts.read(snapshot, { kind: "report", version: 1 }));
		expect(reportError.code).toBe("not_found");
		const finalError = await readError(artifacts.read(snapshot, { kind: "final" }));
		expect(finalError.code).toBe("not_found");
	});

	test("heals missing, empty, and hash-mismatched files from the snapshot", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);
		const notePath = join(dir, "notes/round-01.md");

		await rm(notePath);
		expect((await artifacts.read(snapshot, { kind: "notes", round: 1 })).text).toBe("NOTE ONE");

		await writeFile(notePath, "");
		expect((await artifacts.read(snapshot, { kind: "notes", round: 1 })).text).toBe("NOTE ONE");

		await writeFile(notePath, "TAMPERED");
		expect((await artifacts.read(snapshot, { kind: "notes", round: 1 })).text).toBe("NOTE ONE");

		await rm(dir, { recursive: true });
		expect((await artifacts.read(snapshot, { kind: "notes", round: 1 })).text).toBe("NOTE ONE");
	});

	test("rebuilds a corrupt manifest", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);

		await writeFile(join(dir, "manifest.json"), "{broken");

		expect((await artifacts.read(snapshot, { kind: "notes", round: 1 })).text).toBe("NOTE ONE");
		expect((await readManifest(dir)).sessionId).toBe("session-a");

		await writeFile(
			join(dir, "manifest.json"),
			JSON.stringify({ version: 1, sessionId: "session-a", cwd: CWD, updatedAt: 0, notes: [], reports: [null] }),
		);
		expect((await artifacts.read(snapshot, { kind: "report", version: 2 })).text).toBe("REPORT TWO");
		expect((await readManifest(dir)).sessionId).toBe("session-a");
	});

	test("quarantines orphan artifacts and collision-safe destinations", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = state();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);
		await mkdir(join(dir, "notes"), { recursive: true });
		await mkdir(join(dir, "report"), { recursive: true });
		await mkdir(join(dir, "orphaned"), { recursive: true });
		await writeFile(join(dir, "notes/round-99.md"), "ORPHAN NOTE");
		await writeFile(join(dir, "report/v9.md"), "ORPHAN REPORT");
		await writeFile(join(dir, "final.md"), "ORPHAN FINAL");
		await writeFile(join(dir, "orphaned/notes__round-99.md"), "previous orphan");

		await artifacts.sync(snapshot);

		expect(await readFile(join(dir, "orphaned/notes__round-99.md"), "utf8")).toBe("previous orphan");
		expect(await readFile(join(dir, "orphaned/notes__round-99.md-1"), "utf8")).toBe("ORPHAN NOTE");
		expect(await readFile(join(dir, "orphaned/report__v9.md"), "utf8")).toBe("ORPHAN REPORT");
		expect(await readFile(join(dir, "orphaned/final.md"), "utf8")).toBe("ORPHAN FINAL");
		expect((await readError(artifacts.read(snapshot, { kind: "notes", round: 99 }))).code).toBe("not_found");
		expect((await readError(artifacts.read(snapshot, { kind: "final" }))).code).toBe("not_found");
	});

	test("removes stale temp files and replaces symlinks/directories", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);
		const notePath = join(dir, "notes/round-01.md");
		const outside = join(root, "outside.txt");
		await writeFile(outside, "OUTSIDE");
		await mkdir(join(dir, "notes/nested"), { recursive: true });
		await writeFile(join(dir, "notes/nested/stale.tmp"), "tmp");
		await rm(notePath);
		await symlink(outside, notePath);

		await artifacts.sync(snapshot);
		expect((await lstat(notePath)).isSymbolicLink()).toBe(false);
		expect(await readFile(notePath, "utf8")).toBe("NOTE ONE");
		expect(await findTempFiles(dir)).toEqual([]);

		await rm(notePath);
		await mkdir(notePath);
		await artifacts.sync(snapshot);
		expect((await stat(notePath)).isDirectory()).toBe(false);
		expect(await readFile(notePath, "utf8")).toBe("NOTE ONE");
	});

	test("rejects ambiguity, cross-session manifests, traversal, and missing versions", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const duplicate = state({
			notesHistory: [
				{ round: 1, text: "ONE", timestamp: 1 },
				{ round: 1, text: "TWO", timestamp: 2 },
			],
		});
		await artifacts.sync(duplicate);
		expect((await readError(artifacts.read(duplicate, { kind: "notes", round: 1 }))).code).toBe("ambiguous");

		const snapshot = completed();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);
		const manifest = await readManifest(dir);
		manifest.sessionId = "other-session";
		await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
		expect((await readError(artifacts.read(snapshot, { kind: "notes", round: 1 }))).code).toBe("stale");

		expect(
			(await readError(artifacts.read(state({ id: "../escape" }), { kind: "notes", round: 1 }))).code,
		).toBe("not_found");
		expect((await readError(artifacts.read(snapshot, { kind: "report", version: 9 }))).code).toBe("not_found");
	});

	test("reads see a complete old or new version during concurrent writes", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const first = state({
			reportHistory: [{ version: 1, text: "AAAA", timestamp: 1 }],
			report: "AAAA",
			reportVersion: 1,
		});
		const second = state({
			reportHistory: [{ version: 1, text: "BBBB", timestamp: 2 }],
			report: "BBBB",
			reportVersion: 1,
		});
		await artifacts.sync(first);

		const [oldRead, , newRead] = await Promise.all([
			artifacts.read(first, { kind: "report", version: 1 }),
			artifacts.sync(second),
			artifacts.read(second, { kind: "report", version: 1 }),
		]);

		expect(["AAAA", "BBBB"]).toContain(oldRead.text);
		expect(newRead.text).toBe("BBBB");
	});

	test("rejects a symlinked session directory and removes only the link", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		const dir = artifacts.dirFor(snapshot);
		const projectDir = dirname(dir);
		await mkdir(projectDir, { recursive: true });
		const outside = join(root, "outside-session");
		await mkdir(outside);
		await writeFile(join(outside, "sentinel.txt"), "KEEP");
		await symlink(outside, dir);

		await expect(artifacts.sync(snapshot)).rejects.toThrow("safe directory");
		expect(await readdir(outside)).toEqual(["sentinel.txt"]);
		expect((await readError(artifacts.read(snapshot, { kind: "notes", round: 1 }))).code).toBe("unreadable");

		await artifacts.remove(snapshot);
		expect(await lstat(dir).catch(() => null)).toBeNull();
		expect(await readFile(join(outside, "sentinel.txt"), "utf8")).toBe("KEEP");
	});

	test("rejects symlinked project and sessions directories", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		const dir = artifacts.dirFor(snapshot);
		const projectDir = dirname(dir);
		const sessionsRoot = dirname(projectDir);
		await mkdir(sessionsRoot, { recursive: true });
		const outsideProject = join(root, "outside-project");
		await mkdir(outsideProject);
		await symlink(outsideProject, projectDir);

		await expect(artifacts.sync(snapshot)).rejects.toThrow("safe directory");
		expect(await readdir(outsideProject)).toEqual([]);
		expect((await readError(artifacts.read(snapshot, { kind: "notes", round: 1 }))).code).toBe("unreadable");
		await artifacts.remove(snapshot);
		expect((await stat(outsideProject)).isDirectory()).toBe(true);

		const secondRoot = await home();
		const second = createSessionArtifacts(secondRoot);
		const outsideSessions = join(secondRoot, "outside-sessions");
		await mkdir(outsideSessions);
		await symlink(outsideSessions, join(secondRoot, "sessions"));
		await expect(second.sync(snapshot)).rejects.toThrow("safe directory");
		expect(await readdir(outsideSessions)).toEqual([]);
		expect((await readError(second.read(snapshot, { kind: "notes", round: 1 }))).code).toBe("unreadable");
		await second.remove(snapshot);
		expect((await stat(outsideSessions)).isDirectory()).toBe(true);
	});

	test("rejects a symlinked notes directory and reads heal to a typed error", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);
		const outside = join(root, "outside-notes");
		await mkdir(outside);
		await writeFile(join(outside, "sentinel.txt"), "KEEP");
		await rm(join(dir, "notes"), { recursive: true });
		await symlink(outside, join(dir, "notes"));

		await expect(artifacts.sync(snapshot)).rejects.toThrow("safe directory");
		expect((await readError(artifacts.read(snapshot, { kind: "notes", round: 1 }))).code).toBe("unreadable");
		expect(await readFile(join(outside, "sentinel.txt"), "utf8")).toBe("KEEP");
	});

	test("removes the session artifact directory", async () => {
		const root = await home();
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();
		await artifacts.sync(snapshot);
		const dir = artifacts.dirFor(snapshot);

		await artifacts.remove(snapshot);
		await artifacts.flush();
		await artifacts.remove(snapshot);
		await artifacts.flush();

		expect(await stat(dir).catch(() => null)).toBeNull();
		expect(await artifacts.remove(state({ id: "../invalid" }))).toBeUndefined();
	});

	test("returns unreadable when healing cannot create the artifact directory", async () => {
		const root = await home();
		await writeFile(join(root, "sessions"), "blocked");
		const artifacts = createSessionArtifacts(root);
		const snapshot = completed();

		const error = await readError(artifacts.read(snapshot, { kind: "notes", round: 1 }));
		expect(error.code).toBe("unreadable");
		expect(error.sessionId).toBe("session-a");
		expect(error.path).toBe("notes/round-01.md");
	});
});
