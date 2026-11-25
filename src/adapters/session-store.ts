import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { PersistedSessionState } from "../core/types.ts";

const SESSION_ID = /^[A-Za-z0-9-]+$/;

export interface SessionStore {
	save(state: PersistedSessionState): void;
	flush(): Promise<void>;
	list(cwd: string): Promise<PersistedSessionState[]>;
	delete(state: PersistedSessionState): void;
	migrateLegacy(cwd: string): Promise<void>;
}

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

/**
 * Durable per-folder session adapter. Each store instance owns its write queue,
 * so tests can run isolated stores in parallel without process-global state.
 */
export function createSessionStore(homeDir: string): SessionStore {
	const sessionsRoot = join(homeDir, "sessions");
	let writeChain: Promise<void> = Promise.resolve();
	let lastQueued = "";

	const projectDir = (cwd: string): string => join(sessionsRoot, projectKey(cwd));
	const filePath = (state: PersistedSessionState): string => join(projectDir(state.cwd), `${state.id}.json`);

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

	return {
		save(state) {
			if (!SESSION_ID.test(state.id)) return;
			let json: string;
			try {
				json = JSON.stringify(state);
			} catch {
				return;
			}
			if (json === lastQueued) return;
			lastQueued = json;
			const path = filePath(state);
			const dir = projectDir(state.cwd);
			writeChain = writeChain
				.then(async () => {
					await mkdir(dir, { recursive: true });
					await writeAtomic(path, json);
				})
				.catch(() => undefined);
		},

		async flush() {
			await writeChain;
		},

		async list(cwd) {
			await writeChain;
			const dir = projectDir(cwd);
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
		},

		delete(state) {
			lastQueued = "";
			const path = filePath(state);
			writeChain = writeChain.then(() => rm(path, { force: true })).catch(() => undefined);
		},

		async migrateLegacy(cwd) {
			const legacy = join(homeDir, "session.json");
			try {
				const raw = JSON.parse(await readFile(legacy, "utf8"));
				const state = sanitize(raw, cwd);
				if (state) {
					this.save(state);
					await this.flush();
				}
				await rm(legacy, { force: true });
			} catch {
				// nothing to migrate
			}
		},
	};
}
