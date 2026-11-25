import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { andronDir } from "./config-store.ts";
import type { PersistedSessionState } from "./types.ts";

const SESSION_ID = /^[A-Za-z0-9-]+$/;

function projectKey(cwd: string): string {
	const slug =
		basename(cwd)
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "workspace";
	const hash = createHash("sha1").update(resolve(cwd)).digest("hex").slice(0, 10);
	return `${slug}-${hash}`;
}

export function projectSessionsDir(cwd: string): string {
	return join(andronDir(), "sessions", projectKey(cwd));
}

function sessionFile(state: PersistedSessionState): string {
	return join(projectSessionsDir(state.cwd), `${state.id}.json`);
}

let writeChain: Promise<void> = Promise.resolve();
let lastQueued = "";

async function writeAtomic(path: string, json: string): Promise<void> {
	const tmp = `${path}.${process.pid}.tmp`;
	const handle = await open(tmp, "w", 0o600);
	try {
		await handle.writeFile(json);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tmp, path);
}

/** Queue a durable snapshot for this session's workspace. Last state wins. */
export function saveSession(state: PersistedSessionState): void {
	if (!SESSION_ID.test(state.id)) return;
	let json: string;
	try {
		json = JSON.stringify(state);
	} catch {
		return;
	}
	if (json === lastQueued) return;
	lastQueued = json;
	const path = sessionFile(state);
	writeChain = writeChain
		.then(async () => {
			await mkdir(projectSessionsDir(state.cwd), { recursive: true });
			await writeAtomic(path, json);
		})
		.catch(() => undefined);
}

export async function flushSession(): Promise<void> {
	await writeChain;
}

function sanitize(raw: unknown, cwd: string): PersistedSessionState | null {
	if (typeof raw !== "object" || raw === null) return null;
	const value = raw as Record<string, unknown>;
	if (value.version !== 1) return null;
	if (typeof value.phase !== "string" || !["discussion", "reporting", "completed", "stopped"].includes(value.phase)) {
		return null;
	}
	if (typeof value.config !== "object" || value.config === null) return null;
	const config = value.config as Record<string, unknown>;
	if (!Array.isArray(config.participants) || !Array.isArray(value.messages)) return null;
	if (typeof value.startedAt !== "number") return null;
	const id = typeof value.id === "string" && SESSION_ID.test(value.id) ? value.id : randomUUID();
	return { ...(raw as PersistedSessionState), id, cwd: resolve(cwd) };
}

export async function listSessions(cwd: string): Promise<PersistedSessionState[]> {
	const dir = projectSessionsDir(cwd);
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return [];
	}
	const sessions: PersistedSessionState[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json") || entry.endsWith(".tmp")) continue;
		try {
			const raw = JSON.parse(await readFile(join(dir, entry), "utf8"));
			const state = sanitize(raw, cwd);
			if (state) sessions.push(state);
		} catch {
			// ignore corrupt snapshots
		}
	}
	return sessions.sort((left, right) => right.savedAt - left.savedAt);
}

export function deleteSession(state: PersistedSessionState): void {
	lastQueued = "";
	const path = sessionFile(state);
	writeChain = writeChain.then(() => rm(path, { force: true })).catch(() => undefined);
}

/** Adopt the pre-folder-store snapshot once, then delete it. */
export async function migrateLegacySession(cwd: string): Promise<void> {
	const legacy = join(andronDir(), "session.json");
	try {
		const raw = JSON.parse(await readFile(legacy, "utf8"));
		const state = sanitize(raw, cwd);
		if (state) {
			saveSession(state);
			await flushSession();
		}
		await rm(legacy, { force: true });
	} catch {
		// nothing to migrate
	}
}
