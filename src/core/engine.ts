import { isRecord } from "./guards.ts";
import { renderTopicWithAttachments } from "./mentions.ts";
import type { TurnRunner } from "./turn-runner.ts";
import { MAX_FILE_MUTATIONS, type FileMutation, type ReportEditor, type ToolCallRecord, type ToolSpec } from "./tools.ts";
import {
	approvalRevisionPrompt,
	discussantPrompt,
	notesPrompt,
	parseApproval,
	parseQuorum,
	reportDraftPrompt,
	reviewPrompt,
	revisionPrompt,
} from "./prompts.ts";
import {
	MAX_WRITER_ATTEMPTS,
	emptyUsage,
	synthesizeWriterAttempts,
	type Diagnostics,
	type MessageKind,
	type ModelUsage,
	type MomConfig,
	type ParticipantConfig,
	type ParticipantRuntime,
	type PersistedSessionState,
	type Phase,
	type ReportFeedback,
	type ReportVersion,
	type SessionConfig,
	type ThinkingLevel,
	type TranscriptMessage,
	type TurnKind,
	type UsageTotals,
	type WriterAttempt,
} from "./types.ts";

export type EngineEvent =
	| { type: "phase"; phase: Phase }
	| { type: "round"; round: number }
	| { type: "participant"; participantId: string }
	| { type: "turn_start"; participantId: string; kind: TurnKind }
	| { type: "delta"; participantId: string; kind: TurnKind; delta: string }
	| { type: "tool_start"; call: ToolCallRecord }
	| { type: "tool_end"; call: ToolCallRecord }
	| { type: "turn_end"; participantId: string; kind: TurnKind }
	| { type: "message"; message: TranscriptMessage }
	| { type: "notes"; text: string }
	| { type: "report"; text: string; version: number }
	| { type: "approvals"; ids: string[] }
	| { type: "notice"; level: "info" | "warning" | "error"; text: string }
	| { type: "completed"; report: string }
	| { type: "paused" }
	| { type: "resumed" }
	| { type: "stopped" };

type StepResult = "ok" | "aborted";

type Step =
	| { type: "agent"; index: number }
	| { type: "notes" }
	| { type: "report" }
	| { type: "review"; index: number }
	| { type: "revision" }
	| { type: "newPass" }
	| { type: "done" };

interface TurnSpec {
	participantId: string;
	kind: TurnKind;
	model: ParticipantConfig | MomConfig;
	thinking: ThinkingLevel;
	system: string;
	prompt: string;
	maxTokens?: number;
	tools?: readonly ToolSpec[];
}

type TurnOutcome =
	| { status: "ok"; text: string; thinking: string; usage: ModelUsage; toolCalls?: ToolCallRecord[] }
	| { status: "aborted" }
	| { status: "error"; error: string; toolCalls?: ToolCallRecord[] };

/** Retry budget for a failed turn: the first try plus `attempts - 1` retries. */
export interface TurnRetryPolicy {
	/** Total attempts per turn (clamped to at least 1). */
	attempts: number;
	/** Base backoff in ms; the wait before retry `n` is `delayMs * n`. */
	delayMs: number;
}

const DEFAULT_TURN_RETRY: TurnRetryPolicy = { attempts: 3, delayMs: 1000 };

/** Best-effort backoff between turn attempts; pause/stop are checked after it. */
async function delay(ms: number): Promise<void> {
	if (ms <= 0) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/** Ordered block of the live turn, so thinking, tool calls, and text render in event order. */
export type LiveTurnBlock =
	| { kind: "thinking"; text: string }
	| { kind: "text"; text: string }
	| { kind: "tool"; call: ToolCallRecord };

/** Compare reports without treating CRLF or trailing whitespace as changes. */
function normalizeReportText(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trimEnd();
}

function reportLines(text: string): string[] {
	const normalized = normalizeReportText(text);
	return normalized ? normalized.split("\n") : [];
}

function lineDiffStats(previous: string, next: string): { added: number; removed: number } {
	const previousLines = reportLines(previous);
	const nextLines = reportLines(next);
	let previousRow = new Array<number>(nextLines.length + 1).fill(0);
	for (const before of previousLines) {
		const currentRow = new Array<number>(nextLines.length + 1).fill(0);
		for (let index = 0; index < nextLines.length; index++) {
			const after = nextLines[index] ?? "";
			currentRow[index + 1] =
				before === after
					? (previousRow[index] ?? 0) + 1
					: Math.max(previousRow[index + 1] ?? 0, currentRow[index] ?? 0);
		}
		previousRow = currentRow;
	}
	const common = previousRow[nextLines.length] ?? 0;
	return { added: nextLines.length - common, removed: previousLines.length - common };
}

/** Host-owned identity for a fresh session; restored snapshots override it. */
export interface EngineEnvironment {
	sessionId: string;
	cwd: string;
}

export class DiscussionEngine {
	readonly config: SessionConfig;
	readonly sessionId: string;
	readonly cwd: string;
	readonly runtime = new Map<string, ParticipantRuntime>();
	readonly approved = new Set<string>();
	readonly notesHistory: Array<{ round: number; text: string; timestamp?: number; toolCalls?: ToolCallRecord[] }> = [];
	readonly reportHistory: ReportVersion[] = [];
	/** Committed writer turns, oldest first and bounded. */
	readonly writerAttempts: WriterAttempt[] = [];
	/** Successful participant file mutations, oldest first and bounded. */
	readonly fileMutations: FileMutation[] = [];

	phase: Phase = "setup";
	round = 0;
	messages: TranscriptMessage[] = [];
	notes = "";
	report = "";
	reportVersion = 0;
	current: { participantId: string; kind: TurnKind } | null = null;
	partial = "";
	partialThinking = "";
	/** Tool calls observed in the currently active turn (not persisted). */
	liveToolCalls: ToolCallRecord[] = [];
	/** Ordered blocks of the currently active turn (live only, never persisted). */
	liveBlocks: LiveTurnBlock[] = [];
	/** Runtime-only pause; the persisted cursor stays at the interrupted step. */
	paused = false;
	startedAt = 0;
	endedAt: number | null = null;
	/** Cumulative usage for the Minutes writer across notes, reports, and revisions. */
	momUsage: UsageTotals = emptyUsage();
	/** Invoked after every durable state change (never per token). */
	onStateChange: (() => void) | undefined;

	#turnRunner: TurnRunner;
	#listeners = new Set<(event: EngineEvent) => void>();
	#currentIndex = 0;
	#reviewIndex = 0;
	#pass = 0;
	/** Per-attempt staging copy edited by the writer's `edit-report` tool; committed by the step. */
	#reportEdit: string | null = null;
	#pendingRevision: ReportFeedback | null = null;
	#pendingReportDraft = false;
	#quorumReached = false;
	#interrupt: "steer" | "stop" | "pause" | null = null;
	#activeAbort: AbortController | null = null;
	#stopRequested = false;
	#pauseRequested = false;
	#loopActive = false;
	#nextMessageId = 1;
	#runPromise: Promise<void> | null = null;
	#resolveRun: (() => void) | null = null;
	/** Bumped by every accepted steer; in-flight turns compare it to drop pre-steer consensus effects. */
	#steerEpoch = 0;
	#diagnostics: Diagnostics | undefined;
	#retry: TurnRetryPolicy;

	constructor(
		config: SessionConfig,
		turnRunner: TurnRunner,
		state?: PersistedSessionState,
		environment?: EngineEnvironment,
		diagnostics?: Diagnostics,
		retry?: Partial<TurnRetryPolicy>,
	) {
		this.config = config;
		this.#diagnostics = diagnostics;
		this.#retry = {
			attempts: Math.max(1, Math.trunc(retry?.attempts ?? DEFAULT_TURN_RETRY.attempts)),
			delayMs: Math.max(0, retry?.delayMs ?? DEFAULT_TURN_RETRY.delayMs),
		};
		if (state) {
			this.sessionId = state.id;
			this.cwd = state.cwd;
		} else if (environment) {
			this.sessionId = environment.sessionId;
			this.cwd = environment.cwd;
		} else {
			throw new Error("DiscussionEngine requires explicit sessionId and cwd for a fresh session");
		}
		this.#turnRunner = turnRunner;
		for (const participant of config.participants) {
			this.runtime.set(participant.id, {
				status: "idle",
				quorum: null,
				quorumStale: false,
				approved: false,
				approvalStale: false,
				usage: emptyUsage(),
			});
		}
		if (!state) return;
		this.momUsage = { ...state.momUsage };
		this.fileMutations.push(...(state.fileMutations ?? []).slice(-MAX_FILE_MUTATIONS));
		this.phase = state.phase;
		this.round = state.round;
		this.messages = state.messages.map((message) => ({ ...message }));
		this.notes = state.notes;
		this.notesHistory.push(...state.notesHistory);
		this.report = state.report;
		this.reportVersion = state.reportVersion;
		this.reportHistory.push(...(state.reportHistory ?? []));
		this.writerAttempts.push(
			...(
				state.writerAttempts ?? synthesizeWriterAttempts(state.notesHistory, state.reportHistory, state.round)
			).slice(-MAX_WRITER_ATTEMPTS),
		);
		this.#currentIndex = state.currentIndex;
		this.#reviewIndex = state.reviewIndex;
		this.#pass = state.pass;
		this.#pendingRevision = state.pendingRevision;
		this.#pendingReportDraft = state.pendingReportDraft;
		this.#quorumReached = state.quorumReached;
		this.approved.clear();
		for (const id of state.approved) this.approved.add(id);
		this.startedAt = state.startedAt;
		this.endedAt = state.endedAt;
		this.#nextMessageId = this.messages.reduce((max, message) => Math.max(max, message.id), 0) + 1;
		for (const participant of config.participants) {
			const saved = state.runtime[participant.id];
			if (!saved) continue;
			this.runtime.set(participant.id, {
				status: "idle",
				quorum: saved.quorum,
				quorumStale: saved.quorumStale === true,
				...(saved.quorumStaleReason ? { quorumStaleReason: saved.quorumStaleReason } : {}),
				approved: saved.approved,
				approvalStale: saved.approvalStale === true,
				...(saved.approvalStaleReason ? { approvalStaleReason: saved.approvalStaleReason } : {}),
				usage: { ...saved.usage },
				error: saved.error,
			});
		}
	}

	subscribe(listener: (event: EngineEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Continue a restored or paused session exactly at the persisted step. */
	resume(): Promise<void> {
		if (this.phase !== "discussion" && this.phase !== "reporting") {
			throw new Error("Session has nothing to resume");
		}
		if (this.#loopActive) {
			this.#diagnostics?.record?.("engine_resume_overlap", { sessionId: this.sessionId, phase: this.phase });
			throw new Error("Session is already running");
		}
		this.#diagnostics?.record?.("engine_resume", {
			sessionId: this.sessionId,
			phase: this.phase,
			paused: this.paused,
		});
		this.paused = false;
		this.#pauseRequested = false;
		if (this.#interrupt === "pause") this.#interrupt = null;
		const run = Promise.withResolvers<void>();
		this.#runPromise = run.promise;
		this.#resolveRun = run.resolve;
		this.#stopRequested = false;
		this.#emit({ type: "phase", phase: this.phase });
		this.#emit({ type: "resumed" });
		void this.#loop();
		return this.#runPromise;
	}

	snapshot(): PersistedSessionState {
		const runtime: PersistedSessionState["runtime"] = {};
		for (const [id, value] of this.runtime) {
			runtime[id] = {
				quorum: value.quorum,
				...(value.quorumStale ? { quorumStale: true } : {}),
				...(value.quorumStaleReason ? { quorumStaleReason: value.quorumStaleReason } : {}),
				approved: value.approved,
				...(value.approvalStale ? { approvalStale: true } : {}),
				...(value.approvalStaleReason ? { approvalStaleReason: value.approvalStaleReason } : {}),
				usage: { ...value.usage },
				error: value.error,
			};
		}
		return {
			version: 1,
			id: this.sessionId,
			cwd: this.cwd,
			savedAt: Date.now(),
			config: this.config,
			phase: this.phase,
			round: this.round,
			messages: this.messages.slice(),
			notes: this.notes,
			notesHistory: this.notesHistory.slice(),
			report: this.report,
			reportVersion: this.reportVersion,
			reportHistory: this.reportHistory.slice(),
			writerAttempts: this.writerAttempts.slice(),
			currentIndex: this.#currentIndex,
			reviewIndex: this.#reviewIndex,
			pass: this.#pass,
			approved: [...this.approved],
			pendingRevision: this.#pendingRevision,
			pendingReportDraft: this.#pendingReportDraft,
			quorumReached: this.#quorumReached,
			fileMutations: this.fileMutations.slice(),
			momUsage: { ...this.momUsage },
			runtime,
			startedAt: this.startedAt,
			endedAt: this.endedAt,
		};
	}

	start(): Promise<void> {
		if (this.phase !== "setup") throw new Error("Session already started");
		if (!this.config.topic.trim()) throw new Error("The topic is empty");
		if (this.config.participants.length < 2) throw new Error("Add at least two participants");
		if (!this.config.mom) throw new Error("Assign a Minutes writer");

		this.phase = "discussion";
		this.startedAt = Date.now();
		this.#diagnostics?.record?.("engine_start", { sessionId: this.sessionId });
		this.#pushMessage({
			role: "user",
			authorId: null,
			authorName: "You",
			kind: "discussion",
			content: this.config.topic.trim(),
		});
		this.#emit({ type: "phase", phase: this.phase });
		const run = Promise.withResolvers<void>();
		this.#runPromise = run.promise;
		this.#resolveRun = run.resolve;
		void this.#loop();
		return this.#runPromise;
	}

	steer(text: string): void {
		const trimmed = text.trim();
		if (!trimmed || this.#isFinished()) return;
		for (const runtime of this.runtime.values()) {
			if (runtime.quorum === true) {
				runtime.quorumStale = true;
				runtime.quorumStaleReason = "a steer was added after your vote";
			}
			runtime.quorum = null;
			if (runtime.approved) {
				runtime.approvalStale = true;
				runtime.approvalStaleReason = "a steer was added after your approval";
			}
			runtime.approved = false;
		}
		this.approved.clear();
		this.#steerEpoch++;
		this.#pushMessage({
			role: "user",
			authorId: null,
			authorName: "You",
			kind: "steer",
			content: trimmed,
		});
		this.#emit({ type: "approvals", ids: [] });
		this.#emit({ type: "notice", level: "info", text: "Steering received. Speaking order retained." });
		if (this.config.settings.steerBehavior === "interrupt" && this.#activeAbort) {
			this.#interrupt = "steer";
			this.#activeAbort.abort();
		}
	}

	/** Publish an answered ask to the shared transcript so every later turn sees it. */
	publishUserAnswer(content: string): void {
		const trimmed = content.trim();
		if (!trimmed || this.#isFinished()) return;
		this.#pushMessage({
			role: "user",
			authorId: null,
			authorName: "You",
			kind: "answer",
			content: trimmed,
		});
		if (this.phase === "discussion") this.#staleQuorumVotes("a user answer was added after your vote");
	}

	/** Suspend the running loop at the current step; resume re-runs the interrupted step. */
	pause(): void {
		this.#diagnostics?.record?.("engine_pause", {
			sessionId: this.sessionId,
			loopActive: this.#loopActive,
			paused: this.paused,
		});
		if (this.#isFinished() || this.paused || !this.#loopActive) return;
		this.paused = true;
		this.#pauseRequested = true;
		this.#interrupt = "pause";
		this.#activeAbort?.abort();
		this.#emit({ type: "paused" });
	}

	stop(): void {
		this.#diagnostics?.record?.("engine_stop", {
			sessionId: this.sessionId,
			loopActive: this.#loopActive,
			paused: this.paused,
		});
		if (this.#isFinished()) return;
		this.paused = false;
		this.#pauseRequested = false;
		this.#stopRequested = true;
		this.#interrupt = "stop";
		this.#activeAbort?.abort();
		this.phase = "stopped";
		this.endedAt = Date.now();
		this.#emit({ type: "phase", phase: this.phase });
		this.#emit({ type: "stopped" });
		this.#resolveRun?.();
	}

	get elapsedMs(): number {
		if (this.startedAt === 0) return 0;
		return (this.endedAt ?? Date.now()) - this.startedAt;
	}

	/** Model-clamped thinking level actually used for a participant's requests. */
	effectiveThinking(participant: ParticipantConfig): ThinkingLevel {
		if (participant.thinking === "off") return "off";
		return this.#turnRunner.effectiveThinking(participant.provider, participant.modelId, participant.thinking);
	}

	get totalUsage() {
		const totals = emptyUsage();
		for (const runtime of this.runtime.values()) {
			totals.input += runtime.usage.input;
			totals.output += runtime.usage.output;
			totals.total += runtime.usage.total;
			totals.cost += runtime.usage.cost;
			totals.turns += runtime.usage.turns;
		}
		totals.input += this.momUsage.input;
		totals.output += this.momUsage.output;
		totals.total += this.momUsage.total;
		totals.cost += this.momUsage.cost;
		totals.turns += this.momUsage.turns;
		return totals;
	}

	/**
	 * Ordered live turn blocks. Falls back to grouped live state for callers
	 * (fixtures, restored UI paths) that populate the individual live fields.
	 */
	get liveTurnBlocks(): readonly LiveTurnBlock[] {
		if (this.liveBlocks.length > 0) return this.liveBlocks;
		const blocks: LiveTurnBlock[] = [];
		if (this.partialThinking) blocks.push({ kind: "thinking", text: this.partialThinking });
		for (const call of this.liveToolCalls) blocks.push({ kind: "tool", call });
		if (this.partial) blocks.push({ kind: "text", text: this.partial });
		return blocks;
	}

	/** Completed report review passes; the current pass is this value + 1. */
	get reportPass(): number {
		return this.#pass;
	}

	#isFinished(): boolean {
		return this.phase === "completed" || this.phase === "stopped";
	}

	#emit(event: EngineEvent): void {
		for (const listener of this.#listeners) listener(event);
		if (event.type !== "delta" && event.type !== "tool_start" && event.type !== "tool_end" && this.onStateChange) {
			this.onStateChange();
		}
	}

	#pushMessage(input: {
		role: TranscriptMessage["role"];
		authorId: string | null;
		authorName: string;
		kind: MessageKind;
		content: string;
		thinking?: string;
		quorum?: boolean;
		toolCalls?: ToolCallRecord[];
	}): TranscriptMessage {
		const message: TranscriptMessage = {
			id: this.#nextMessageId++,
			role: input.role,
			authorId: input.authorId,
			authorName: input.authorName,
			kind: input.kind,
			content: input.content,
			thinking: input.thinking,
			quorum: input.quorum,
			toolCalls: input.toolCalls,
			timestamp: Date.now(),
		};
		this.messages.push(message);
		this.#emit({ type: "message", message });
		return message;
	}

	#notice(level: "info" | "warning" | "error", text: string): void {
		this.#emit({ type: "notice", level, text });
	}

	/** Stop counting TRUE quorum votes after an external or workspace change. */
	#staleQuorumVotes(reason: string): void {
		for (const runtime of this.runtime.values()) {
			if (runtime.quorum !== true) continue;
			runtime.quorum = null;
			runtime.quorumStale = true;
			runtime.quorumStaleReason = reason;
		}
	}

	/** Stop counting approvals after a correction request or a draft change. */
	#staleApprovals(reason: string, exceptId?: string): void {
		for (const [id, runtime] of this.runtime) {
			if (id === exceptId) continue;
			if (!this.approved.has(id) && !runtime.approved && !runtime.approvalStale) continue;
			this.approved.delete(id);
			runtime.approved = false;
			runtime.approvalStale = true;
			runtime.approvalStaleReason = reason;
		}
	}

	/**
	 * Apply a `reopen-discussion` tool call from a completed turn: return to the
	 * discussion phase and force every participant to re-vote. The report draft is
	 * kept and re-drafted (as a new version) once quorum is reached again.
	 */
	#maybeReopen(outcome: TurnOutcome, requesterName: string): boolean {
		if (this.phase !== "reporting" || outcome.status === "aborted") return false;
		const call = outcome.toolCalls?.find((entry) => entry.name === "reopen-discussion" && !entry.error);
		if (!call) return false;
		const reason =
			isRecord(call.input) && typeof call.input.reason === "string" && call.input.reason.trim().length > 0
				? call.input.reason.trim()
				: "an undiscussed point";
		this.#applyReopen(reason, requesterName);
		return true;
	}

	#applyReopen(reason: string, requesterName: string): void {
		const detail = `${requesterName} reopened discussion to cover an undiscussed point: ${reason}`;
		this.phase = "discussion";
		this.#currentIndex = 0;
		this.#reviewIndex = 0;
		this.#pass = 0;
		this.#pendingRevision = null;
		this.#pendingReportDraft = false;
		this.#quorumReached = false;
		this.approved.clear();
		for (const runtime of this.runtime.values()) {
			runtime.quorum = null;
			runtime.quorumStale = true;
			runtime.quorumStaleReason = detail;
			runtime.approved = false;
			runtime.approvalStale = true;
			runtime.approvalStaleReason = detail;
			runtime.status = "idle";
			runtime.error = undefined;
		}
		this.#pushMessage({
			role: "system",
			authorId: null,
			authorName: "System",
			kind: "system",
			content: `${detail}. All quorum votes are stale; the draft is kept and revised after the new round.`,
		});
		this.#notice("warning", `Reopened discussion: ${reason}`);
		this.#emit({ type: "phase", phase: this.phase });
		this.#emit({ type: "approvals", ids: [] });
	}

	/**
	 * Apply a SEARCH/REPLACE edit from the writer's `edit-report` tool to the
	 * staged report copy. Staging (rather than mutating `this.report`) keeps a
	 * failed turn attempt or transport retry from corrupting the committed draft;
	 * the reporting step commits the staged text once the turn succeeds.
	 */
	#editReport(
		oldString: string,
		newString: string,
		replaceAll: boolean,
	): { ok: true; changed: boolean; additions: number; deletions: number } | { ok: false; error: string } {
		if (this.phase !== "reporting") return { ok: false, error: "the report is only editable during reporting" };
		if (!oldString) return { ok: false, error: "old_string must not be empty" };
		const before = this.#reportEdit ?? this.report;
		const matches = before.split(oldString).length - 1;
		if (matches === 0) return { ok: false, error: "old_string was not found in the report" };
		if (matches > 1 && !replaceAll) {
			return {
				ok: false,
				error: `old_string matches ${matches} times in the report; set replace_all or provide more context`,
			};
		}
		const after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString);
		if (after === before) return { ok: false, error: "edit produced no change in the report" };
		this.#reportEdit = after;
		const stats = lineDiffStats(before, after);
		return {
			ok: true,
			changed: normalizeReportText(after) !== normalizeReportText(this.report),
			additions: stats.added,
			deletions: stats.removed,
		};
	}

	async #loop(): Promise<void> {
		this.#loopActive = true;
		const endLoop = this.#diagnostics?.enter?.("engine.loop", "loop", {
			sessionId: this.sessionId,
			phase: this.phase,
		});
		try {
			while (!this.#stopRequested && !this.#pauseRequested) {
				const step = this.#nextStep();
				if (step.type === "done") break;
				const result = await this.#execute(step);
				if (result === "aborted") {
					if (this.#interrupt === "steer") {
						this.#interrupt = null;
						continue;
					}
					break;
				}
				if (this.#stopRequested) break;
			}
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			this.paused = false;
			this.#pauseRequested = false;
			this.#notice("error", text);
			this.#pushMessage({
				role: "system",
				authorId: null,
				authorName: "System",
				kind: "system",
				content: `Session stopped: ${text}`,
			});
			this.phase = "stopped";
			this.endedAt = Date.now();
			this.#emit({ type: "phase", phase: this.phase });
		} finally {
			// Stop/error finish the session; pause leaves it resumable at the cursor.
			endLoop?.();
			this.#loopActive = false;
			this.#resolveRun?.();
		}
	}

	#topicText(): string {
		return renderTopicWithAttachments(this.config.topic, this.config.attachments ?? []);
	}

	#nextStep(): Step {
		const participants = this.config.participants;
		if (this.phase === "discussion") {
			if (this.#currentIndex < participants.length) return { type: "agent", index: this.#currentIndex };
			return { type: "notes" };
		}
		if (this.phase === "reporting") {
			if (this.#pendingReportDraft) return { type: "report" };
			if (this.#pendingRevision) return { type: "revision" };
			if (this.#reviewIndex < participants.length) return { type: "review", index: this.#reviewIndex };
			return { type: "newPass" };
		}
		return { type: "done" };
	}

	async #execute(step: Exclude<Step, { type: "done" }>): Promise<StepResult> {
		if (step.type === "agent") return this.#stepAgent(step.index);
		if (step.type === "notes") return this.#stepNotes();
		if (step.type === "report") return this.#stepReport();
		if (step.type === "review") return this.#stepReview(step.index);
		if (step.type === "revision") return this.#stepRevision();
		return this.#stepNewPass();
	}

	async #stepAgent(index: number): Promise<StepResult> {
		const participant = this.config.participants[index];
		if (!participant) return "ok";
		const runtime = this.runtime.get(participant.id);
		if (!runtime) return "ok";
		const epoch = this.#steerEpoch;
		const pair = discussantPrompt(
			participant,
			this.config.participants,
			this.messages,
			this.#topicText(),
			runtime.quorumStale ? runtime.quorumStaleReason : undefined,
		);
		const outcome = await this.#runTurnWithRetry({
			participantId: participant.id,
			kind: "discussion",
			model: participant,
			thinking: participant.thinking,
			system: pair.system,
			prompt: pair.prompt,
			maxTokens: this.config.settings.maxOutputTokens,
			tools: this.#toolsFor(participant),
		});
		if (outcome.status === "aborted") return "aborted";
		const steered = epoch !== this.#steerEpoch;
		if (outcome.status === "error") {
			runtime.status = "error";
			runtime.error = outcome.error;
			this.#pushMessage({
				role: "system",
				authorId: null,
				authorName: "System",
				kind: "system",
				content: `${participant.name} could not respond after ${this.#retry.attempts} attempts: ${outcome.error}`,
			});
			this.#notice("warning", `${participant.name} failed after ${this.#retry.attempts} attempts: ${outcome.error}`);
			this.pause();
			return "aborted";
		}
		const parsed = parseQuorum(outcome.text);
		const text = parsed.text;
		const vote = parsed.vote ?? undefined;
		runtime.status = "idle";
		runtime.error = undefined;
		if (steered) {
			// The prompt never saw the steer: a prior agreement is stale and the
			// pre-steer vote does not count.
			runtime.quorum = null;
			runtime.quorumStale = parsed.vote === true;
			runtime.quorumStaleReason = parsed.vote === true ? "a steer was added after your turn began" : undefined;
		} else {
			runtime.quorum = parsed.vote;
			runtime.quorumStale = false;
			runtime.quorumStaleReason = undefined;
		}
		this.#accumulate(runtime.usage, outcome.usage);
		this.#currentIndex++;
		const spokeThisRound = this.#currentIndex;
		const roundComplete = spokeThisRound >= this.config.participants.length;
		const earlyQuorum =
			!roundComplete &&
			this.config.participants.every((entry) => {
				const state = this.runtime.get(entry.id);
				return state?.quorum === true && state.quorumStale !== true;
			});
		const roundFinished = roundComplete || earlyQuorum;
		if (roundFinished) this.round++;
		if (earlyQuorum) this.#currentIndex = this.config.participants.length;
		this.#pushMessage({
			role: "agent",
			authorId: participant.id,
			authorName: participant.name,
			kind: "discussion",
			content: text,
			thinking: outcome.thinking || undefined,
			quorum: vote,
			toolCalls: outcome.toolCalls,
		});
		this.#emit({ type: "participant", participantId: participant.id });
		if (earlyQuorum) {
			this.#notice(
				"info",
				`Quorum reached after ${spokeThisRound}/${this.config.participants.length} speakers; remaining votes from the previous round.`,
			);
		}
		if (roundFinished) this.#emit({ type: "round", round: this.round });
		return "ok";
	}

	async #stepNotes(): Promise<StepResult> {
		const mom = this.config.mom;
		if (!mom) throw new Error("No Minutes writer configured");
		const round = Math.max(1, this.round);
		const pair = notesPrompt(mom.name, this.messages, this.#topicText(), this.notes, round, mom.systemPrompt);
		const startedAt = Date.now();
		const outcome = await this.#runTurnWithRetry({
			participantId: "mom",
			kind: "notes",
			model: mom,
			thinking: "off",
			system: pair.system,
			prompt: pair.prompt,
			maxTokens: this.config.settings.maxOutputTokens,
			tools: this.#toolsFor(mom),
		});
		const endedAt = Date.now();
		if (outcome.status === "aborted") return "aborted";
		if (outcome.status === "error") {
			this.#recordWriterAttempt({
				task: "notes",
				round,
				version: 0,
				status: "error",
				startedAt,
				endedAt,
				...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
				error: outcome.error,
			});
			this.#notice(
				"warning",
				`${mom.name} could not update notes after ${this.#retry.attempts} attempts: ${outcome.error}`,
			);
			this.#pushMessage({
				role: "system",
				authorId: null,
				authorName: "System",
				kind: "system",
				content: `${mom.name} could not update notes after ${this.#retry.attempts} attempts: ${outcome.error}`,
			});
			this.pause();
			return "aborted";
		} else {
			this.#recordWriterAttempt({
				task: "notes",
				round,
				version: 0,
				status: "ok",
				startedAt,
				endedAt,
				...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
			});
			this.notes = outcome.text;
			this.notesHistory.push({
				round,
				text: outcome.text,
				timestamp: Date.now(),
			});
			this.#accumulate(this.momUsage, outcome.usage);
			this.#emit({ type: "notes", text: this.notes });
		}

		const allQuorum = this.config.participants.every((p) => {
			const state = this.runtime.get(p.id);
			return state?.quorum === true && state.quorumStale !== true;
		});
		if (allQuorum) {
			this.phase = "reporting";
			this.#pendingReportDraft = true;
			this.#quorumReached = true;
			this.#currentIndex = 0;
			this.#reviewIndex = 0;
			this.#emit({ type: "phase", phase: this.phase });
			this.#notice("info", "Quorum reached. Drafting the report.");
		} else if (this.round >= this.config.settings.maxRounds) {
			this.phase = "reporting";
			this.#pendingReportDraft = true;
			this.#quorumReached = false;
			this.#currentIndex = 0;
			this.#reviewIndex = 0;
			this.#emit({ type: "phase", phase: this.phase });
			this.#notice("warning", `Round cap (${this.config.settings.maxRounds}) reached without quorum. Forcing report.`);
		} else {
			this.#currentIndex = 0;
		}
		return "ok";
	}

	async #stepReport(): Promise<StepResult> {
		const mom = this.config.mom;
		if (!mom) throw new Error("No Minutes writer configured");
		const pair = reportDraftPrompt(mom.name, this.messages, this.#topicText(), this.notes, this.#quorumReached, mom.systemPrompt);
		const startedAt = Date.now();
		const outcome = await this.#runTurnWithRetry({
			participantId: "mom",
			kind: "report",
			model: mom,
			thinking: "off",
			system: pair.system,
			prompt: pair.prompt,
			maxTokens: Math.max(this.config.settings.maxOutputTokens, 8192),
			tools: this.#toolsFor(mom),
		});
		const endedAt = Date.now();
		if (outcome.status === "aborted") return "aborted";
		if (this.#maybeReopen(outcome, mom.name)) return "ok";
		if (outcome.status === "error") {
			this.#recordWriterAttempt({
				task: "report",
				round: Math.max(1, this.round),
				version: 0,
				status: "error",
				startedAt,
				endedAt,
				...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
				error: outcome.error,
			});
			this.#notice(
				"warning",
				`${mom.name} could not draft the report after ${this.#retry.attempts} attempts: ${outcome.error}`,
			);
			this.#pushMessage({
				role: "system",
				authorId: null,
				authorName: "System",
				kind: "system",
				content: `${mom.name} could not draft the report after ${this.#retry.attempts} attempts: ${outcome.error}`,
			});
			this.pause();
			return "aborted";
		}
		const nextVersion = this.report.trim().length > 0 ? this.reportVersion + 1 : 1;
		this.#recordWriterAttempt({
			task: "report",
			round: Math.max(1, this.round),
			version: 0,
			resultVersion: nextVersion,
			status: "ok",
			startedAt,
			endedAt,
			...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
		});
		this.report = outcome.text;
		this.reportVersion = nextVersion;
		this.#accumulate(this.momUsage, outcome.usage);
		this.reportHistory.push({
			version: nextVersion,
			text: outcome.text,
			timestamp: Date.now(),
		});
		this.#pendingReportDraft = false;
		this.#reviewIndex = 0;
		this.#pass = 0;
		this.approved.clear();
		for (const runtime of this.runtime.values()) {
			runtime.approved = false;
			runtime.approvalStale = false;
			runtime.approvalStaleReason = undefined;
		}
		this.#pushMessage({
			role: "mom",
			authorId: "mom",
			authorName: mom.name,
			kind: "report",
			content: `Draft v${nextVersion} ready — ${reportLines(outcome.text).length} lines.`,
		});
		this.#emit({ type: "report", text: this.report, version: this.reportVersion });
		this.#emit({ type: "approvals", ids: [] });
		return "ok";
	}

	async #stepReview(index: number): Promise<StepResult> {
		const participant = this.config.participants[index];
		if (!participant) return "ok";
		const runtime = this.runtime.get(participant.id);
		if (!runtime) return "ok";
		const epoch = this.#steerEpoch;
		const pair = reviewPrompt(
			participant,
			this.messages,
			this.#topicText(),
			this.report,
			this.reportVersion,
			runtime.approvalStale ? runtime.approvalStaleReason : undefined,
		);
		const outcome = await this.#runTurnWithRetry({
			participantId: participant.id,
			kind: "review",
			model: participant,
			thinking: participant.thinking,
			system: pair.system,
			prompt: pair.prompt,
			maxTokens: this.config.settings.maxOutputTokens,
			tools: this.#toolsFor(participant),
		});
		if (outcome.status === "aborted") return "aborted";
		if (this.#maybeReopen(outcome, participant.name)) return "ok";
		if (outcome.status === "error") {
			this.#notice(
				"warning",
				`${participant.name} could not review the report after ${this.#retry.attempts} attempts: ${outcome.error}`,
			);
			this.#pushMessage({
				role: "system",
				authorId: null,
				authorName: "System",
				kind: "system",
				content: `${participant.name} could not review the report after ${this.#retry.attempts} attempts: ${outcome.error}`,
			});
			this.pause();
			return "aborted";
		}
		this.#accumulate(runtime.usage, outcome.usage);
		const { text, approved } = parseApproval(outcome.text);
		if (approved && epoch !== this.#steerEpoch) {
			// Reviewed before the steer: the verdict is void, so ask again next pass.
			runtime.status = "idle";
			if (runtime.approved || this.approved.has(participant.id)) {
				runtime.approved = false;
				this.approved.delete(participant.id);
				runtime.approvalStale = true;
				runtime.approvalStaleReason = "a steer was added after this review began";
			}
			this.#reviewIndex++;
			return "ok";
		}
		// A fresh verdict replaces any stale marker.
		runtime.approvalStale = false;
		runtime.approvalStaleReason = undefined;
		if (approved) {
			runtime.status = "idle";
			runtime.approved = true;
			this.approved.add(participant.id);
			this.#pendingRevision = {
				reviewerId: participant.id,
				reviewerName: participant.name,
				feedback: text,
				approved: true,
				reviewerIndex: index,
			};
			this.#pushMessage({
				role: "agent",
				authorId: participant.id,
				authorName: participant.name,
				kind: "review",
				content: `Approved report v${this.reportVersion}.`,
				thinking: outcome.thinking || undefined,
				toolCalls: outcome.toolCalls,
			});
			this.#emit({ type: "participant", participantId: participant.id });
			this.#emit({ type: "approvals", ids: [...this.approved] });
			return "ok";
		}
		runtime.status = "idle";
		runtime.approved = false;
		this.approved.delete(participant.id);
		// A correction invalidates earlier approvals even when the writer later
		// leaves the draft unchanged.
		this.#staleApprovals(`${participant.name} requested corrections after your approval`, participant.id);
		const feedback = text || outcome.text;
		this.#pendingRevision = {
			reviewerId: participant.id,
			reviewerName: participant.name,
			feedback,
			approved: false,
			reviewerIndex: index,
		};
		this.#pushMessage({
			role: "agent",
			authorId: participant.id,
			authorName: participant.name,
			kind: "review",
			content: feedback,
			thinking: outcome.thinking || undefined,
			toolCalls: outcome.toolCalls,
		});
		this.#emit({ type: "participant", participantId: participant.id });
		this.#emit({ type: "approvals", ids: [...this.approved] });
		return "ok";
	}

	async #stepRevision(): Promise<StepResult> {
		const pending = this.#pendingRevision;
		const mom = this.config.mom;
		if (!pending || !mom) return "ok";
		const version = this.reportVersion;
		const startedAt = Date.now();
		const before = this.report;
		const pair = pending.approved
			? approvalRevisionPrompt(
					mom.name,
					this.messages,
					this.#topicText(),
					this.report,
					this.reportVersion,
					pending.reviewerName,
					mom.systemPrompt,
				)
			: revisionPrompt(
					mom.name,
					this.messages,
					this.#topicText(),
					this.report,
					this.reportVersion,
					pending.reviewerName,
					pending.feedback,
					mom.systemPrompt,
				);
		const outcome = await this.#runTurnWithRetry({
			participantId: "mom",
			kind: "revision",
			model: mom,
			thinking: "off",
			system: pair.system,
			prompt: pair.prompt,
			maxTokens: Math.max(this.config.settings.maxOutputTokens, 8192),
			tools: this.#toolsFor(mom),
		});
		const endedAt = Date.now();
		if (outcome.status === "aborted") return "aborted";
		if (this.#maybeReopen(outcome, mom.name)) return "ok";
		if (outcome.status === "error") {
			this.#recordWriterAttempt({
				task: "revision",
				round: Math.max(1, this.round),
				version,
				status: "error",
				startedAt,
				endedAt,
				...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
				error: outcome.error,
			});
			const action = pending.approved ? "verify" : "revise";
			this.#notice(
				"warning",
				`${mom.name} could not ${action} the report after ${this.#retry.attempts} attempts: ${outcome.error}`,
			);
			this.#pushMessage({
				role: "system",
				authorId: null,
				authorName: "System",
				kind: "system",
				content: `${mom.name} could not ${action} the report after ${this.#retry.attempts} attempts: ${outcome.error}`,
			});
			this.pause();
			return "aborted";
		}
		this.#accumulate(this.momUsage, outcome.usage);
		const editCalls = outcome.toolCalls?.filter((call) => call.name === "edit-report") ?? [];
		const candidate = editCalls.length > 0 ? (this.#reportEdit ?? before) : outcome.text;
		const changed = normalizeReportText(candidate) !== normalizeReportText(before);
		this.#reportEdit = null;
		this.#pendingRevision = null;
		this.#reviewIndex = pending.reviewerIndex + 1;
		if (changed) {
			const previous = before;
			this.report = candidate;
			this.reportVersion++;
			this.#recordWriterAttempt({
				task: "revision",
				round: Math.max(1, this.round),
				version,
				resultVersion: this.reportVersion,
				status: "ok",
				startedAt,
				endedAt,
				...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
			});
			this.reportHistory.push({
				version: this.reportVersion,
				text: candidate,
				timestamp: Date.now(),
				after: pending.reviewerName,
			});
			this.#staleApprovals(`the report changed to draft v${this.reportVersion} after your approval`);
			for (const runtime of this.runtime.values()) runtime.approved = false;
			const { added, removed } = lineDiffStats(previous, candidate);
			this.#pushMessage({
				role: "mom",
				authorId: "mom",
				authorName: mom.name,
				kind: "revision",
				content: `Draft v${this.reportVersion} after ${pending.reviewerName} — +${added}/−${removed} lines.`,
			});
			this.#emit({ type: "report", text: this.report, version: this.reportVersion });
			this.#emit({ type: "approvals", ids: [] });
			if (pending.approved) {
				this.#notice("info", "Writer changed the draft after an approval; approvals reset.");
			}
		} else {
			this.#recordWriterAttempt({
				task: "revision",
				round: Math.max(1, this.round),
				version,
				status: "no-change",
				startedAt,
				endedAt,
				...(outcome.toolCalls?.length ? { toolCalls: outcome.toolCalls } : {}),
			});
			this.#pushMessage({
				role: "mom",
				authorId: "mom",
				authorName: mom.name,
				kind: "revision",
				content: pending.approved
					? `Reviewed after ${pending.reviewerName}'s approval — no changes.`
					: `Reviewed after ${pending.reviewerName}'s feedback — no changes.`,
			});
		}
		if (!changed && this.approved.size >= this.config.participants.length) this.#finish();
		return "ok";
	}

	#stepNewPass(): StepResult {
		this.#pass++;
		if (this.#pass >= this.config.settings.maxReportPasses) {
			this.#notice(
				"warning",
				`Report pass cap (${this.config.settings.maxReportPasses}) reached without full approval. Finalizing current draft.`,
			);
			this.#finish();
			return "ok";
		}
		this.#reviewIndex = 0;
		this.#notice("info", `Report review pass ${this.#pass + 1}.`);
		return "ok";
	}

	#finish(): void {
		if (this.#isFinished()) return;
		this.phase = "completed";
		this.endedAt = Date.now();
		this.#pushMessage({
			role: "system",
			authorId: null,
			authorName: "System",
			kind: "system",
			content: "Consensus reached. Final report locked.",
		});
		this.#emit({ type: "phase", phase: this.phase });
		this.#emit({ type: "completed", report: this.report });
	}

	#accumulate(target: UsageTotals, usage: ModelUsage): void {
		target.input += usage.input;
		target.output += usage.output;
		target.total += usage.totalTokens;
		target.cost += usage.cost;
		target.turns++;
	}

	#recordWriterAttempt(attempt: WriterAttempt): void {
		this.writerAttempts.push(attempt);
		if (this.writerAttempts.length > MAX_WRITER_ATTEMPTS) {
			this.writerAttempts.splice(0, this.writerAttempts.length - MAX_WRITER_ATTEMPTS);
		}
	}

	#recordFileMutations(agentId: string, call: ToolCallRecord): void {
		if (call.error !== undefined || call.name === "shell" || !call.mutations?.length) return;
		for (const mutation of call.mutations) {
			this.fileMutations.push({ ...mutation, agentId });
		}
		if (this.fileMutations.length > MAX_FILE_MUTATIONS) {
			this.fileMutations.splice(0, this.fileMutations.length - MAX_FILE_MUTATIONS);
		}
	}

	#toolsFor(owner: { tools?: readonly string[] }): readonly ToolSpec[] | undefined {
		const names = owner.tools ?? [];
		const reporting = this.phase === "reporting";
		// The Minutes writer always has `edit-report` while revising the report,
		// independent of its tool allowlist.
		const writerEditing = owner === this.config.mom && reporting && !this.#pendingReportDraft;
		if (names.length === 0 && !writerEditing) return undefined;
		const resolved = writerEditing && !names.includes("edit-report") ? [...names, "edit-report"] : names;
		const tools = this.#turnRunner.getTools?.(resolved) ?? [];
		const visible = tools.filter((tool) => {
			if (tool.name === "reopen-discussion") return reporting;
			if (tool.name === "edit-report") return writerEditing;
			return true;
		});
		return visible.length > 0 ? visible : undefined;
	}

	/** Runs a turn, retrying the whole turn on failure; the caller pauses on exhaustion. */
	async #runTurnWithRetry(spec: TurnSpec): Promise<TurnOutcome> {
		let lastError = "turn failed";
		let lastOutcome: Extract<TurnOutcome, { status: "error" }> | undefined;
		for (let attempt = 1; attempt <= this.#retry.attempts; attempt++) {
			if (attempt > 1) {
				this.#notice(
					"warning",
					`${spec.model.name} failed: ${lastError}. Retrying (${attempt}/${this.#retry.attempts})…`,
				);
				await delay(this.#retry.delayMs * (attempt - 1));
				if (this.#stopRequested || this.#pauseRequested) return { status: "aborted" };
			}
			const outcome = await this.#runTurn(spec);
			if (outcome.status === "aborted") return outcome;
			if (outcome.status !== "error") return outcome;
			lastError = outcome.error;
			lastOutcome = outcome;
		}
		return lastOutcome ?? { status: "error", error: lastError };
	}

	async #runTurn(spec: TurnSpec): Promise<TurnOutcome> {
		this.#reportEdit = this.report;
		const endTurn = this.#diagnostics?.enter?.("engine.turn", `${spec.kind}:${spec.participantId}`, {
			sessionId: this.sessionId,
			participantId: spec.participantId,
			kind: spec.kind,
		});
		if (this.current || this.#activeAbort) {
			this.#diagnostics?.record?.("turn_overlap", {
				sessionId: this.sessionId,
				current: this.current,
				incoming: { participantId: spec.participantId, kind: spec.kind },
			});
		}
		const runtime = this.runtime.get(spec.participantId);
		const controller = new AbortController();
		this.#activeAbort = controller;
		this.current = { participantId: spec.participantId, kind: spec.kind };
		this.partial = "";
		this.partialThinking = "";
		this.liveToolCalls = [];
		this.liveBlocks = [];
		if (runtime) runtime.status = "thinking";
		this.#emit({ type: "turn_start", participantId: spec.participantId, kind: spec.kind });
		const recordedToolCalls = new Set<string>();
		const turnToolCalls: ToolCallRecord[] = [];
		const recordToolCalls = (call: ToolCallRecord) => {
			if (recordedToolCalls.has(call.id)) return;
			recordedToolCalls.add(call.id);
			turnToolCalls.push({ ...call });
			if (spec.kind === "discussion" || spec.kind === "review") {
				this.#recordFileMutations(spec.participantId, call);
			}
		};
		try {
			const result = await this.#turnRunner.run({
				participantId: spec.participantId,
				participantName: spec.model.name,
				actorRole:
					spec.kind === "notes" || spec.kind === "report" || spec.kind === "revision"
						? "writer"
						: "participant",
				kind: spec.kind,
				provider: spec.model.provider,
				modelId: spec.model.modelId,
				thinking: spec.thinking,
				system: spec.system,
				prompt: spec.prompt,
				maxTokens: spec.maxTokens,
				signal: controller.signal,
				...(spec.tools && spec.tools.length > 0 ? { tools: spec.tools } : {}),
				...(spec.kind === "report" || spec.kind === "revision"
					? {
							toolContext: {
								report: {
									current: () => this.#reportEdit ?? this.report,
									edit: (oldString: string, newString: string, replaceAll: boolean) =>
										this.#editReport(oldString, newString, replaceAll),
								},
							},
						}
					: {}),
				onAttemptStart: () => {
					this.partial = "";
					this.partialThinking = "";
					this.#reportEdit = this.report;
					this.liveToolCalls = this.liveToolCalls.filter((call) => call.endedAt !== undefined);
					// Drop the failed attempt's streamed blocks; keep executed tools.
					while (this.liveBlocks.length > 0 && this.liveBlocks.at(-1)?.kind !== "tool") this.liveBlocks.pop();
					if (runtime) runtime.status = "thinking";
				},
				onToolStart: (call) => {
					const snapshot = { ...call };
					this.liveToolCalls.push(snapshot);
					this.liveBlocks.push({ kind: "tool", call: { ...snapshot } });
					this.#emit({ type: "tool_start", call: { ...snapshot } });
				},
				onToolEnd: (call) => {
					const snapshot = { ...call };
					const index = this.liveToolCalls.findIndex((entry) => entry.id === snapshot.id);
					if (index >= 0) this.liveToolCalls[index] = snapshot;
					else this.liveToolCalls.push(snapshot);
					const block = this.liveBlocks.findLast(
						(candidate): candidate is { kind: "tool"; call: ToolCallRecord } =>
							candidate.kind === "tool" && candidate.call.id === snapshot.id,
					);
					if (block) block.call = { ...snapshot };
					recordToolCalls(call);
					if (this.phase === "discussion" && call.mutations?.length) {
						const paths = call.mutations.map((mutation) => mutation.path);
						const target = paths.length === 1 ? (paths[0] ?? "a file") : `${paths.length} files`;
						this.#staleQuorumVotes(
							`the workspace changed (${call.name} by ${spec.model.name}: ${target}) after your vote`,
						);
					}
					this.#emit({ type: "tool_end", call: { ...snapshot } });
				},
				onDelta: (delta) => {
					this.partial += delta;
					const last = this.liveBlocks.at(-1);
					if (last?.kind === "text") last.text += delta;
					else this.liveBlocks.push({ kind: "text", text: delta });
					if (runtime) runtime.status = "speaking";
					this.#emit({ type: "delta", participantId: spec.participantId, kind: spec.kind, delta });
				},
				onThinking: (delta) => {
					this.partialThinking += delta;
					const last = this.liveBlocks.at(-1);
					if (last?.kind === "thinking") last.text += delta;
					else this.liveBlocks.push({ kind: "thinking", text: delta });
					if (runtime) runtime.status = "thinking";
				},
			});
			if (controller.signal.aborted) return { status: "aborted" };
			if (result.status === "aborted") return result;
			if (result.status === "error") {
				return {
					status: "error",
					error: result.error,
					...(turnToolCalls.length ? { toolCalls: [...turnToolCalls] } : {}),
				};
			}
			for (const call of result.toolCalls ?? []) recordToolCalls(call);
			return {
				status: "ok",
				text: result.text,
				thinking: result.thinking,
				usage: result.usage,
				...(turnToolCalls.length ? { toolCalls: [...turnToolCalls] } : {}),
			};
		} catch (error) {
			if (controller.signal.aborted) return { status: "aborted" };
			return {
				status: "error",
				error: error instanceof Error ? error.message : String(error),
				...(turnToolCalls.length ? { toolCalls: [...turnToolCalls] } : {}),
			};
		} finally {
			endTurn?.();
			this.#activeAbort = null;
			this.current = null;
			this.partial = "";
			this.partialThinking = "";
			this.liveToolCalls = [];
			this.liveBlocks = [];
			if (runtime && runtime.status !== "error") runtime.status = "idle";
			this.#emit({ type: "turn_end", participantId: spec.participantId, kind: spec.kind });
		}
	}
}
