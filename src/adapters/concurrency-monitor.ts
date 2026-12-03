import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

export const CONCURRENCY_LOG_MAX_BYTES = 8 * 1024 * 1024;

export interface ConcurrencyMonitorOptions {
	/** File size that triggers rotation to `concurrency.1.jsonl`. */
	maxBytes?: number;
}

interface ActiveOperation {
	scope: string;
	op: string;
	id: number;
	startedAt: number;
	stack?: string;
}

/** Append-only diagnostics log for overlapping operations; see {@link createConcurrencyMonitor}. */
export interface ConcurrencyMonitor {
	/** Absolute JSONL log path. */
	readonly file: string;
	/** Current session id tagged on entries; set on attach, cleared on detach. */
	setSession(sessionId: string | null): void;
	/** Marks the start of an operation; the returned function marks its end. */
	enter(scope: string, op: string, details?: Record<string, unknown>): (details?: Record<string, unknown>) => void;
	/** Records a one-off diagnostic entry. */
	record(kind: string, details?: Record<string, unknown>): void;
	flush(): Promise<void>;
	close(): void;
}

function captureStack(): string | undefined {
	const stack = new Error().stack;
	if (!stack) return undefined;
	return stack
		.split("\n")
		.slice(1)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.join("\n");
}

/**
 * A bounded JSONL journal for concurrency diagnostics: every `enter`/`exit`
 * pair is logged, and entering a scope that is still active logs a violation
 * with both call stacks. Writes are queued and rotated to `concurrency.1.jsonl`
 * when the file reaches `maxBytes`, so a run cannot grow it without bound.
 */
export function createConcurrencyMonitor(
	dir: string,
	options: ConcurrencyMonitorOptions = {},
): ConcurrencyMonitor {
	const file = join(dir, "concurrency.jsonl");
	const backup = join(dir, "concurrency.1.jsonl");
	const maxBytes = Math.max(4096, options.maxBytes ?? CONCURRENCY_LOG_MAX_BYTES);
	const active = new Map<string, ActiveOperation[]>();
	let sessionId: string | null = null;
	let sequence = 0;
	let operationId = 0;
	let bytes = 0;
	let closed = false;
	let queue: Promise<void> = Promise.resolve();
	const ready = mkdir(dir, { recursive: true }).then(async () => {
		try {
			bytes = (await stat(file)).size;
		} catch {
			bytes = 0;
		}
	});

	const append = (entry: Record<string, unknown>): void => {
		if (closed) return;
		let line: string;
		try {
			line = `${JSON.stringify({ ts: Date.now(), seq: sequence++, sessionId, ...entry })}\n`;
		} catch {
			return;
		}
		const size = Buffer.byteLength(line, "utf8");
		queue = queue
			.then(async () => {
				await ready;
				if (closed) return;
				if (bytes + size > maxBytes) {
					try {
						await rename(file, backup);
					} catch {
						// No current file to rotate.
					}
					bytes = 0;
				}
				await appendFile(file, line);
				bytes += size;
			})
			.catch(() => undefined);
	};

	const summarize = (operation: ActiveOperation): Record<string, unknown> => ({
		scope: operation.scope,
		op: operation.op,
		id: operation.id,
		startedAt: operation.startedAt,
		...(operation.stack ? { stack: operation.stack } : {}),
	});

	return {
		file,

		setSession(next) {
			if (sessionId === next) return;
			sessionId = next;
			append({ kind: "session", session: next });
		},

		enter(scope, op, details = {}) {
			const id = ++operationId;
			const startedAt = Date.now();
			const stack = captureStack();
			const list = active.get(scope) ?? [];
			if (list.length > 0) {
				append({
					kind: "violation",
					reason: "overlap",
					scope,
					op,
					id,
					startedAt,
					details,
					active: list.map(summarize),
					incoming: { scope, op, id, startedAt, ...(stack ? { stack } : {}) },
				});
			}
			const operation: ActiveOperation = { scope, op, id, startedAt, ...(stack ? { stack } : {}) };
			list.push(operation);
			active.set(scope, list);
			append({ kind: "start", scope, op, id, startedAt, details });
			let released = false;
			return (endDetails = {}) => {
				if (released) {
					append({ kind: "violation", reason: "double_release", scope, op, id });
					return;
				}
				released = true;
				const current = active.get(scope) ?? [];
				const index = current.findIndex((candidate) => candidate.id === id);
				if (index >= 0) current.splice(index, 1);
				else {
					append({
						kind: "violation",
						reason: "release_mismatch",
						scope,
						op,
						id,
						active: current.map(summarize),
					});
				}
				if (current.length === 0) active.delete(scope);
				append({ kind: "end", scope, op, id, durationMs: Date.now() - startedAt, details: endDetails });
			};
		},

		record(kind, details = {}) {
			append({ kind: "event", name: kind, ...details });
		},

		async flush() {
			await queue;
		},

		close() {
			closed = true;
		},
	};
}
