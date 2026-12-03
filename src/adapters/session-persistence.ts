import type { Diagnostics, PersistedSessionState } from "../core/types.ts";
import type { SessionArtifacts } from "./session-artifacts.ts";
import type { SessionStore } from "./session-store.ts";

export interface SessionPersistence {
	/** Queue the snapshot save, wait for durability, then reconcile artifacts. */
	record(state: PersistedSessionState): Promise<void>;
	/** Wait for every queued record/sync. */
	flush(): Promise<void>;
}

type SnapshotWriter = Pick<SessionStore, "save" | "flush">;
type ArtifactWriter = Pick<SessionArtifacts, "sync">;

/**
 * Heal artifacts before a session is exposed. Returns a warning message on failure.
 */
export async function syncSessionArtifacts(
	artifacts: Pick<SessionArtifacts, "sync">,
	state: PersistedSessionState,
): Promise<string | null> {
	try {
		await artifacts.sync(state);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Delete both the snapshot and its derived artifact directory. */
export function deleteSessionArtifacts(
	sessions: Pick<SessionStore, "delete">,
	artifacts: Pick<SessionArtifacts, "remove">,
	state: PersistedSessionState,
): void {
	sessions.delete(state);
	void artifacts.remove(state).catch(() => undefined);
}

/**
 * Snapshot-first writer: the snapshot is durable before artifacts are derived.
 * Syncs are deduplicated by artifact-relevant state (notes count, report version, phase).
 */
export function createSessionPersistence(
	sessions: SnapshotWriter,
	artifacts: ArtifactWriter,
	onStatus?: (error: string | null) => void,
	diagnostics?: Diagnostics,
): SessionPersistence {
	let chain: Promise<void> = Promise.resolve();
	let lastKey = "";
	let pending = 0;

	return {
		record(state) {
			pending++;
			if (pending > 1) diagnostics?.record?.("persistence_backlog", { sessionId: state.id, pending });
			chain = chain
				.then(async () => {
					const end = diagnostics?.enter?.("persistence.record", "record", { sessionId: state.id });
					try {
						sessions.save(state);
						await sessions.flush();
						const lastNotes = state.notesHistory[state.notesHistory.length - 1]?.text ?? "";
						const key = `${state.id}:${state.notesHistory.length}:${lastNotes.length}:${state.reportHistory.length}:${state.reportVersion}:${state.report.length}:${state.phase}`;
						if (key === lastKey) return;
						await artifacts.sync(state);
						lastKey = key;
						onStatus?.(null);
					} finally {
						end?.();
					}
				})
				.catch((error: unknown) => {
					onStatus?.(error instanceof Error ? error.message : String(error));
				})
				.finally(() => {
					pending--;
				});
			return chain;
		},

		async flush() {
			await chain;
		},
	};
}
