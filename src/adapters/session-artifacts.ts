import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isRecord } from "../core/guards.ts";
import type { Diagnostics, PersistedSessionState } from "../core/types.ts";
import { projectKey } from "./session-store.ts";

const SESSION_ID = /^[A-Za-z0-9-]+$/;

export type ArtifactRef =
	| { kind: "notes"; round: number }
	| { kind: "report"; version: number }
	| { kind: "final" };

export type ArtifactErrorCode = "not_found" | "stale" | "empty" | "unreadable" | "ambiguous";

export class ArtifactReadError extends Error {
	readonly code: ArtifactErrorCode;
	readonly sessionId: string;
	readonly ref: ArtifactRef;
	readonly path: string;

	constructor(code: ArtifactErrorCode, sessionId: string, ref: ArtifactRef, path: string) {
		super(`Artifact ${ref.kind} unavailable (${code})`);
		this.name = "ArtifactReadError";
		this.code = code;
		this.sessionId = sessionId;
		this.ref = ref;
		this.path = path;
	}
}

export interface ArtifactReadResult {
	text: string;
	path: string;
	savedAt: number;
}

export interface SessionArtifacts {
	/** Reconcile the snapshot into artifacts and rewrite the manifest. */
	sync(state: PersistedSessionState): Promise<void>;
	/** Resolve a snapshot-backed artifact, healing once from the snapshot when needed. */
	read(state: PersistedSessionState, ref: ArtifactRef): Promise<ArtifactReadResult>;
	/** Remove the session artifact directory (notes, reports, manifest, orphans). */
	remove(state: PersistedSessionState): Promise<void>;
	/** Wait for all queued writes/removals. */
	flush(): Promise<void>;
	/** Absolute session artifact directory (empty for an invalid session id). */
	dirFor(state: PersistedSessionState): string;
}

interface NotesRecord {
	round: number;
	path: string;
	savedAt: number;
	bytes: number;
	sha256: string;
}

interface ReportRecord {
	version: number;
	after?: string;
	path: string;
	savedAt: number;
	bytes: number;
	sha256: string;
}

interface FinalRecord {
	version: number;
	path: string;
	savedAt: number;
	bytes: number;
	sha256: string;
}

interface Manifest {
	version: 1;
	sessionId: string;
	cwd: string;
	updatedAt: number;
	notes: NotesRecord[];
	reports: ReportRecord[];
	final?: FinalRecord;
}

interface DesiredEntry {
	kind: ArtifactRef["kind"];
	path: string;
	text: string;
	savedAt: number;
	round?: number;
	version?: number;
	after?: string;
}

function safeReviewer(name: string): string {
	const slug = name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return slug || "reviewer";
}

function notesPath(round: number): string {
	return `notes/round-${String(round).padStart(2, "0")}.md`;
}

function reportPath(version: number, after: string | undefined): string {
	return after ? `report/v${version}-after-${safeReviewer(after)}.md` : `report/v${version}.md`;
}

function expectedPath(ref: ArtifactRef): string {
	if (ref.kind === "notes") return notesPath(ref.round);
	if (ref.kind === "report") return `report/v${ref.version}.md`;
	return "final.md";
}

function buildDesired(state: PersistedSessionState): DesiredEntry[] {
	const desired: DesiredEntry[] = [];
	for (const note of state.notesHistory) {
		if (!note.text.trim()) continue;
		desired.push({
			kind: "notes",
			round: note.round,
			path: notesPath(note.round),
			text: note.text,
			savedAt: note.timestamp ?? state.savedAt,
		});
	}
	for (const report of state.reportHistory) {
		if (!report.text.trim()) continue;
		desired.push({
			kind: "report",
			version: report.version,
			after: report.after,
			path: reportPath(report.version, report.after),
			text: report.text,
			savedAt: report.timestamp,
		});
	}
	if (state.phase === "completed" && state.report.trim()) {
		desired.push({
			kind: "final",
			version: state.reportVersion,
			path: "final.md",
			text: state.report,
			savedAt: state.endedAt ?? state.savedAt,
		});
	}
	return desired;
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function recordBase(entry: DesiredEntry) {
	return {
		path: entry.path,
		savedAt: entry.savedAt,
		bytes: Buffer.byteLength(entry.text, "utf8"),
		sha256: hashText(entry.text),
	};
}

function noteRecord(entry: DesiredEntry): NotesRecord {
	return { round: entry.round ?? 0, ...recordBase(entry) };
}

function reportRecord(entry: DesiredEntry): ReportRecord {
	return {
		version: entry.version ?? 0,
		...(entry.after ? { after: entry.after } : {}),
		...recordBase(entry),
	};
}

function finalRecord(entry: DesiredEntry): FinalRecord {
	return { version: entry.version ?? 0, ...recordBase(entry) };
}

function buildManifest(state: PersistedSessionState, desired: readonly DesiredEntry[]): Manifest {
	const notes: NotesRecord[] = [];
	const reports: ReportRecord[] = [];
	let final: FinalRecord | undefined;
	for (const entry of desired) {
		if (entry.kind === "notes") notes.push(noteRecord(entry));
		else if (entry.kind === "report") reports.push(reportRecord(entry));
		else final = finalRecord(entry);
	}
	return {
		version: 1,
		sessionId: state.id,
		cwd: state.cwd,
		updatedAt: Date.now(),
		notes,
		reports,
		...(final ? { final } : {}),
	};
}

function isSafeRelative(path: string): boolean {
	if (!path || isAbsolute(path) || path.includes("\0")) return false;
	const parts = path.split(/[\\/]/);
	return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function isHash(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parseNoteRecord(value: unknown): NotesRecord | null {
	if (!isRecord(value)) return null;
	const { round, path, savedAt, bytes, sha256 } = value;
	if (!isFiniteNumber(round) || !Number.isSafeInteger(round) || round < 0) return null;
	if (typeof path !== "string" || !path.startsWith("notes/") || !isSafeRelative(path)) return null;
	if (!isFiniteNumber(savedAt) || !isFiniteNumber(bytes) || !isHash(sha256)) return null;
	return { round, path, savedAt, bytes, sha256 };
}

function parseReportRecord(value: unknown): ReportRecord | null {
	if (!isRecord(value)) return null;
	const { version, after, path, savedAt, bytes, sha256 } = value;
	if (!isFiniteNumber(version) || !Number.isSafeInteger(version) || version < 1) return null;
	if (after !== undefined && typeof after !== "string") return null;
	if (typeof path !== "string" || !path.startsWith("report/") || !isSafeRelative(path)) return null;
	if (!isFiniteNumber(savedAt) || !isFiniteNumber(bytes) || !isHash(sha256)) return null;
	return { version, path, savedAt, bytes, sha256, ...(after !== undefined ? { after } : {}) };
}

function parseFinalRecord(value: unknown): FinalRecord | null {
	if (!isRecord(value)) return null;
	const { version, path, savedAt, bytes, sha256 } = value;
	if (!isFiniteNumber(version) || !Number.isSafeInteger(version) || version < 1) return null;
	if (path !== "final.md" || !isFiniteNumber(savedAt) || !isFiniteNumber(bytes) || !isHash(sha256)) return null;
	return { version, path, savedAt, bytes, sha256 };
}

function parseManifest(raw: unknown): Manifest | null {
	if (!isRecord(raw) || raw.version !== 1) return null;
	const { sessionId, cwd, updatedAt, notes, reports, final } = raw;
	if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
	if (typeof cwd !== "string" || !isFiniteNumber(updatedAt)) return null;
	if (!Array.isArray(notes) || !Array.isArray(reports)) return null;
	const parsedNotes: NotesRecord[] = [];
	for (const entry of notes) {
		const record = parseNoteRecord(entry);
		if (!record) return null;
		parsedNotes.push(record);
	}
	const parsedReports: ReportRecord[] = [];
	for (const entry of reports) {
		const record = parseReportRecord(entry);
		if (!record) return null;
		parsedReports.push(record);
	}
	let parsedFinal: FinalRecord | undefined;
	if (final !== undefined) {
		const record = parseFinalRecord(final);
		if (!record) return null;
		parsedFinal = record;
	}
	return {
		version: 1,
		sessionId,
		cwd,
		updatedAt,
		notes: parsedNotes,
		reports: parsedReports,
		...(parsedFinal ? { final: parsedFinal } : {}),
	};
}

function findRecord(manifest: Manifest, entry: DesiredEntry): NotesRecord | ReportRecord | FinalRecord | null {
	if (entry.kind === "notes") {
		return manifest.notes.find((record) => record.round === entry.round && record.path === entry.path) ?? null;
	}
	if (entry.kind === "report") {
		return (
			manifest.reports.find((record) => record.version === entry.version && record.path === entry.path) ?? null
		);
	}
	return manifest.final?.path === entry.path ? manifest.final : null;
}

function sessionDirFor(homeDir: string, state: PersistedSessionState): string {
	if (!SESSION_ID.test(state.id)) return "";
	return join(homeDir, "sessions", projectKey(state.cwd), state.id);
}

type DirectoryState = "ok" | "missing" | "unsafe";

async function directoryState(path: string): Promise<DirectoryState> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isDirectory()) return "unsafe";
		return "ok";
	} catch {
		return "missing";
	}
}

async function ensureDirectory(path: string): Promise<void> {
	const before = await directoryState(path);
	if (before === "unsafe") throw new Error("Artifact path is not a safe directory");
	if (before === "missing") await mkdir(path, { recursive: true });
	const after = await directoryState(path);
	if (after !== "ok") throw new Error("Artifact path is not a safe directory");
}

function sessionPaths(
	homeDir: string,
	state: PersistedSessionState,
): { sessionsRoot: string; projectDir: string; sessionDir: string } | null {
	if (!SESSION_ID.test(state.id)) return null;
	const sessionsRoot = join(homeDir, "sessions");
	const projectDir = join(sessionsRoot, projectKey(state.cwd));
	return { sessionsRoot, projectDir, sessionDir: join(projectDir, state.id) };
}

async function prepareSessionWriteDir(homeDir: string, state: PersistedSessionState): Promise<string> {
	const paths = sessionPaths(homeDir, state);
	if (!paths) return "";
	await ensureDirectory(paths.sessionsRoot);
	await ensureDirectory(paths.projectDir);
	await ensureDirectory(paths.sessionDir);
	for (const subdir of ["notes", "report", "orphaned", "debug"]) {
		await ensureDirectory(join(paths.sessionDir, subdir));
	}
	return paths.sessionDir;
}

async function inspectSessionRead(homeDir: string, state: PersistedSessionState): Promise<DirectoryState> {
	const paths = sessionPaths(homeDir, state);
	if (!paths) return "unsafe";
	for (const path of [paths.sessionsRoot, paths.projectDir, paths.sessionDir]) {
		const status = await directoryState(path);
		if (status !== "ok") return status;
	}
	return "ok";
}

async function safeParentChain(dir: string, relative: string): Promise<boolean> {
	const parts = relative.split("/");
	let current = dir;
	for (const part of parts.slice(0, -1)) {
		current = join(current, part);
		if ((await directoryState(current)) !== "ok") return false;
	}
	return true;
}

async function removeSessionDir(homeDir: string, state: PersistedSessionState): Promise<void> {
	const paths = sessionPaths(homeDir, state);
	if (!paths) return;
	if ((await directoryState(paths.sessionsRoot)) !== "ok") return;
	if ((await directoryState(paths.projectDir)) !== "ok") return;
	try {
		const info = await lstat(paths.sessionDir);
		if (info.isSymbolicLink()) {
			await rm(paths.sessionDir, { force: true });
		} else if (info.isDirectory()) {
			await rm(paths.sessionDir, { recursive: true, force: true });
		}
	} catch {
		// Missing session directory.
	}
}

async function loadManifest(dir: string): Promise<Manifest | null> {
	try {
		return parseManifest(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
	} catch {
		return null;
	}
}

let tempCounter = 0;

async function writeAtomic(dir: string, relative: string, text: string): Promise<void> {
	const target = join(dir, relative);
	await mkdir(dirname(target), { recursive: true });
	const temp = `${target}.${process.pid}.${tempCounter++}.tmp`;
	const handle = await open(temp, "w", 0o600);
	try {
		await handle.writeFile(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(temp, target);
}

async function cleanTemps(dir: string): Promise<void> {
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) await cleanTemps(full);
		else if (entry.name.endsWith(".tmp")) await rm(full, { force: true });
	}
}

async function writeIfNeeded(dir: string, entry: DesiredEntry): Promise<void> {
	const target = join(dir, entry.path);
	try {
		const info = await lstat(target);
		if (info.isSymbolicLink()) {
			await rm(target, { force: true });
		} else if (info.isFile()) {
			if ((await readFile(target, "utf8")) === entry.text) return;
		} else {
			await rm(target, { force: true, recursive: true });
		}
	} catch {
		// Missing target: write it below.
	}
	await writeAtomic(dir, entry.path, entry.text);
}

async function quarantine(dir: string, relative: string): Promise<void> {
	const orphanDir = join(dir, "orphaned");
	await mkdir(orphanDir, { recursive: true });
	const base = relative.replace(/[\\/]/g, "__");
	let target = join(orphanDir, base);
	let suffix = 1;
	while (true) {
		try {
			await lstat(target);
			target = join(orphanDir, `${base}-${suffix++}`);
		} catch {
			break;
		}
	}
	await rename(join(dir, relative), target);
}

async function quarantineOrphans(dir: string, desiredPaths: ReadonlySet<string>): Promise<void> {
	const candidates: string[] = [];
	for (const subdir of ["notes", "report"]) {
		const entries = await readdir(join(dir, subdir), { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isFile()) candidates.push(`${subdir}/${entry.name}`);
		}
	}
	try {
		const finalInfo = await lstat(join(dir, "final.md"));
		if (finalInfo.isFile() || finalInfo.isSymbolicLink()) candidates.push("final.md");
	} catch {
		// No final artifact.
	}
	for (const relative of candidates) {
		if (desiredPaths.has(relative) || relative.endsWith(".tmp")) continue;
		await quarantine(dir, relative);
	}
}

async function syncNow(homeDir: string, state: PersistedSessionState): Promise<void> {
	const dir = await prepareSessionWriteDir(homeDir, state);
	if (!dir) return;
	const desired = buildDesired(state);
	await cleanTemps(dir);
	for (const entry of desired) await writeIfNeeded(dir, entry);
	await quarantineOrphans(dir, new Set(desired.map((entry) => entry.path)));
	const manifest = buildManifest(state, desired);
	await writeAtomic(dir, "manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
}

export function createSessionArtifacts(homeDir: string, diagnostics?: Diagnostics): SessionArtifacts {
	let chain: Promise<void> = Promise.resolve();
	const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
		const run = chain.then(task);
		chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const matchDesired = (desired: readonly DesiredEntry[], ref: ArtifactRef): DesiredEntry[] => {
		if (ref.kind === "notes") return desired.filter((entry) => entry.kind === "notes" && entry.round === ref.round);
		if (ref.kind === "report") {
			return desired.filter((entry) => entry.kind === "report" && entry.version === ref.version);
		}
		return desired.filter((entry) => entry.kind === "final");
	};

	const verify = async (
		dir: string,
		state: PersistedSessionState,
		entry: DesiredEntry,
	): Promise<ArtifactReadResult | ArtifactErrorCode> => {
		const manifest = await loadManifest(dir);
		if (!manifest) return "unreadable";
		if (manifest.sessionId !== state.id) return "stale";
		const record = findRecord(manifest, entry);
		if (!record || record.path !== entry.path) return "stale";
		if (!(await safeParentChain(dir, record.path))) return "unreadable";
		const target = resolve(dir, record.path);
		if (!target.startsWith(`${resolve(dir)}${sep}`)) return "unreadable";
		try {
			const info = await lstat(target);
			if (info.isSymbolicLink() || !info.isFile()) return "unreadable";
			const buffer = await readFile(target);
			const text = buffer.toString("utf8");
			if (buffer.length === 0 || !text.trim()) return "empty";
			if (buffer.length !== record.bytes) return "stale";
			if (hashText(text) !== record.sha256) return "stale";
			return { text, path: target, savedAt: record.savedAt };
		} catch {
			return "unreadable";
		}
	};

	return {
		sync(state) {
			return enqueue(async () => {
				const end = diagnostics?.enter?.("artifacts.sync", state.id, { sessionId: state.id });
				try {
					await syncNow(homeDir, state);
				} finally {
					end?.();
				}
			});
		},

		async read(state, ref) {
			await this.flush();
			const dir = sessionDirFor(homeDir, state);
			if (!dir) {
				throw new ArtifactReadError("not_found", state.id, ref, expectedPath(ref));
			}
			const entryMatches = matchDesired(buildDesired(state), ref);
			if (entryMatches.length === 0) {
				throw new ArtifactReadError("not_found", state.id, ref, expectedPath(ref));
			}
			if (entryMatches.length > 1) {
				throw new ArtifactReadError("ambiguous", state.id, ref, expectedPath(ref));
			}
			const entry = entryMatches[0];
			if (!entry) throw new ArtifactReadError("not_found", state.id, ref, expectedPath(ref));
			const treeState = await inspectSessionRead(homeDir, state);
			if (treeState === "unsafe") {
				throw new ArtifactReadError("unreadable", state.id, ref, entry.path);
			}
			let healed = false;
			const heal = async (): Promise<void> => {
				try {
					await this.sync(state);
				} catch {
					// The verification below returns a typed error.
				}
			};
			const initial = await loadManifest(dir);
			if (initial && initial.sessionId !== state.id) {
				throw new ArtifactReadError("stale", state.id, ref, entry.path);
			}
			if (!initial) {
				await heal();
				healed = true;
			}
			let result = await verify(dir, state, entry);
			if (typeof result === "string" && !healed) {
				await heal();
				healed = true;
				result = await verify(dir, state, entry);
			}
			if (typeof result === "string") {
				throw new ArtifactReadError(result, state.id, ref, entry.path);
			}
			return result;
		},

		remove(state) {
			return enqueue(() => removeSessionDir(homeDir, state));
		},

		async flush() {
			await chain;
		},

		dirFor(state) {
			return sessionDirFor(homeDir, state);
		},
	};
}
