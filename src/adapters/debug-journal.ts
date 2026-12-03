import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { EngineEvent } from "../core/engine.ts";
import type { TurnRequest, TurnRunner, TurnResult } from "../core/turn-runner.ts";
import type { ToolSpec } from "../core/tools.ts";
import type { ThinkingLevel } from "../core/types.ts";

export const DEBUG_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;

export interface DebugJournalOptions {
	/** File size that triggers rotation to `journal.1.jsonl`. */
	maxBytes?: number;
}

type Entry = Record<string, unknown>;

/**
 * Full per-session debug journal: `<artifacts>/debug/journal.jsonl`. Records the
 * engine event stream (except per-token deltas), every turn's full request and
 * result (system, prompt, text, reasoning, usage, tool calls, errors), and
 * session markers. Writes are queued and rotated to `journal.1.jsonl` at
 * `maxBytes`, so a session cannot grow it without bound.
 */
export class DebugJournal {
	readonly dir: string;
	readonly file: string;
	#backup: string;
	#maxBytes: number;
	#bytes = 0;
	#closed = false;
	#queue: Promise<void> = Promise.resolve();
	#ready: Promise<void>;

	constructor(dir: string, options: DebugJournalOptions = {}) {
		this.dir = dir;
		this.file = join(dir, "journal.jsonl");
		this.#backup = join(dir, "journal.1.jsonl");
		this.#maxBytes = Math.max(4096, options.maxBytes ?? DEBUG_JOURNAL_MAX_BYTES);
		this.#ready = mkdir(dir, { recursive: true }).then(async () => {
			try {
				this.#bytes = (await stat(this.file)).size;
			} catch {
				this.#bytes = 0;
			}
		});
	}

	append(entry: Entry): void {
		if (this.#closed) return;
		let line: string;
		try {
			line = `${JSON.stringify({ ts: Date.now(), ...entry })}\n`;
		} catch {
			return;
		}
		const size = Buffer.byteLength(line, "utf8");
		this.#queue = this.#queue
			.then(async () => {
				await this.#ready;
				if (this.#closed) return;
				if (this.#bytes + size > this.#maxBytes) {
					try {
						await rename(this.file, this.#backup);
					} catch {
						// No current file to rotate.
					}
					this.#bytes = 0;
				}
				await appendFile(this.file, line);
				this.#bytes += size;
			})
			.catch(() => undefined);
	}

	session(kind: string, details: Entry = {}): void {
		this.append({ type: "session", kind, ...details });
	}

	event(event: EngineEvent): void {
		if (event.type === "delta") return;
		this.append({ type: "event", event });
	}

	turn(request: TurnRequest, result: TurnResult, durationMs: number): void {
		this.append({
			type: "turn",
			participantId: request.participantId,
			participantName: request.participantName,
			role: request.actorRole,
			kind: request.kind,
			provider: request.provider,
			modelId: request.modelId,
			thinking: request.thinking,
			maxTokens: request.maxTokens,
			durationMs,
			system: request.system,
			prompt: request.prompt,
			status: result.status,
			...(result.status === "error" ? { error: result.error } : {}),
			...(result.status === "ok"
				? {
						text: result.text,
						thinkingText: result.thinking,
						usage: result.usage,
						toolCalls: result.toolCalls ?? [],
					}
				: {}),
		});
		if (result.status === "error") {
			this.append({ type: "error", scope: `turn:${request.kind}`, message: result.error });
		}
	}

	error(scope: string, error: unknown): void {
		this.append({
			type: "error",
			scope,
			message: error instanceof Error ? error.message : String(error),
			...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
		});
	}

	async flush(): Promise<void> {
		await this.#queue;
	}

	close(): void {
		this.#closed = true;
	}
}

/** Wraps a TurnRunner to journal the full request/result for the active session. */
export class DebugTurnRunner implements TurnRunner {
	#inner: TurnRunner;
	#journalFor: () => DebugJournal | null;

	constructor(inner: TurnRunner, journalFor: () => DebugJournal | null) {
		this.#inner = inner;
		this.#journalFor = journalFor;
	}

	effectiveThinking(provider: string, modelId: string, requested: ThinkingLevel): ThinkingLevel {
		return this.#inner.effectiveThinking(provider, modelId, requested);
	}

	getTools(names: readonly string[]): readonly ToolSpec[] {
		return this.#inner.getTools?.(names) ?? [];
	}

	async run(request: TurnRequest): Promise<TurnResult> {
		const journal = this.#journalFor();
		const started = Date.now();
		try {
			const result = await this.#inner.run(request);
			journal?.turn(request, result, Date.now() - started);
			return result;
		} catch (error) {
			journal?.error(`turn:${request.kind}`, error);
			throw error;
		}
	}
}
