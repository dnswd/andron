import type { FileMutation, ToolCallRecord } from "./tools.ts";

/** Shared domain types for the discussion harness. */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type Phase = "setup" | "discussion" | "reporting" | "completed" | "stopped";

export type TurnKind = "discussion" | "notes" | "report" | "review" | "revision";

export type SpeakerStatus = "idle" | "thinking" | "speaking" | "error";

export type MessageRole = "user" | "agent" | "mom" | "system";

export type MessageKind = TurnKind | "steer" | "system" | "answer";

export const MESSAGE_KIND_LABELS: Record<MessageKind, string> = {
	discussion: "discussion",
	notes: "minutes",
	report: "report",
	review: "review",
	revision: "revision",
	steer: "steering",
	system: "system",
	answer: "answer",
};

export type SteerBehavior = "interrupt" | "queue";

export interface ParticipantConfig {
	/** Stable identity; survives renames. */
	id: string;
	name: string;
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	/** Extra system instructions prepended before the canonical discussion rules. */
	systemPrompt?: string;
	/** Prompt-library file (relative to the prompts dir) reloaded at each new session start. */
	systemPromptFile?: string;
	/** Enabled tool names; undefined/empty means no tools. */
	tools?: string[];
}

export interface MomConfig {
	name: string;
	provider: string;
	modelId: string;
	/** Extra system instructions prepended before the canonical writer rules. */
	systemPrompt?: string;
	/** Prompt-library file (relative to the prompts dir) reloaded at each new session start. */
	systemPromptFile?: string;
	/** Enabled tool names; undefined/empty means no tools. */
	tools?: string[];
}

export interface HarnessSettings {
	/** Safety cap for discussion rounds before the report is forced. */
	maxRounds: number;
	/** Safety cap for full review passes over the report. */
	maxReportPasses: number;
	/** Interrupt the in-flight turn and re-run it with the steer, or let the turn finish. */
	steerBehavior: SteerBehavior;
	/** Per-turn output cap. */
	maxOutputTokens: number;
}

export interface TopicAttachment {
	path: string;
	content: string;
}

export interface SessionConfig {
	topic: string;
	participants: ParticipantConfig[];
	mom: MomConfig | null;
	settings: HarnessSettings;
	/** Files resolved from @mentions in the topic at session start. */
	attachments?: TopicAttachment[];
}

export interface UsageTotals {
	input: number;
	output: number;
	total: number;
	cost: number;
	turns: number;
}

/** Provider usage for one turn, normalized away from provider payloads. */
export interface ModelUsage {
	input: number;
	output: number;
	totalTokens: number;
	cost: number;
}

/**
 * Optional concurrency/diagnostic seam. Core and adapters call it around
 * operations that must not overlap; an implementation may persist a timeline
 * and flag overlapping entries.
 */
export interface Diagnostics {
	enter?(scope: string, op: string, details?: Record<string, unknown>): (details?: Record<string, unknown>) => void;
	record?(kind: string, details?: Record<string, unknown>): void;
	setSession?(sessionId: string | null): void;
	flush?(): Promise<void>;
}

export interface ParticipantRuntime {
	status: SpeakerStatus;
	/** Latest explicit quorum vote, null before the first or after a steer reset. */
	quorum: boolean | null;
	/**
	 * True when the latest TRUE vote stopped counting because the discussion
	 * state changed afterwards (external input or a workspace mutation).
	 */
	quorumStale?: boolean;
	/** Why the quorum vote went stale; surfaced to the agent on its next turn. */
	quorumStaleReason?: string;
	/** Whether this agent approved the current report draft. */
	approved: boolean;
	/**
	 * True when the latest approval stopped counting because a later review
	 * asked for corrections or the draft changed afterwards.
	 */
	approvalStale?: boolean;
	/** Why the approval went stale; surfaced to the agent on its next review. */
	approvalStaleReason?: string;
	usage: UsageTotals;
	error?: string;
}

export interface TranscriptMessage {
	id: number;
	role: MessageRole;
	authorId: string | null;
	authorName: string;
	kind: MessageKind;
	content: string;
	/** Provider reasoning summary. User-visible only; never serialized into prompts for other agents. */
	thinking?: string;
	quorum?: boolean;
	/** Tool calls executed during this turn (preview-capped). */
	toolCalls?: ToolCallRecord[];
	timestamp: number;
}

export interface ReportFeedback {
	reviewerId: string;
	reviewerName: string;
	feedback: string;
	/** Whether the triggering review approved the current draft. */
	approved: boolean;
	/** Participant index of the triggering review; the writer advances past it. */
	reviewerIndex: number;
}

export interface ReportVersion {
	version: number;
	text: string;
	timestamp: number;
	/** Reviewer whose feedback produced this revision. */
	after?: string;
	/** Legacy writer tool calls; superseded by WriterAttempt.toolCalls. */
	toolCalls?: ToolCallRecord[];
}

export type WriterAttemptTask = "notes" | "report" | "revision";
export type WriterAttemptStatus = "ok" | "no-change" | "error";

/** One committed Minutes-writer turn, including no-op and failed attempts. */
export interface WriterAttempt {
	task: WriterAttemptTask;
	round: number;
	/** Version the turn operated on: 0 for notes/report draft, current version for revision. */
	version: number;
	/** Version produced by a successful report/revision. */
	resultVersion?: number;
	status: WriterAttemptStatus;
	startedAt: number;
	endedAt: number;
	toolCalls?: ToolCallRecord[];
	error?: string;
}

export const MAX_WRITER_ATTEMPTS = 200;

/** Build legacy journal entries from notes/report history that predates writerAttempts. */
export function synthesizeWriterAttempts(
	notesHistory: readonly PersistedSessionState["notesHistory"][number][],
	reportHistory: readonly ReportVersion[],
	fallbackRound: number,
): WriterAttempt[] {
	const attempts: WriterAttempt[] = [];
	for (const note of notesHistory) {
		const at = note.timestamp ?? 0;
		attempts.push({
			task: "notes",
			round: note.round,
			version: 0,
			status: "ok",
			startedAt: at,
			endedAt: at,
			...(note.toolCalls?.length ? { toolCalls: note.toolCalls } : {}),
		});
	}
	for (const report of reportHistory) {
		const task: WriterAttemptTask = report.version === 1 ? "report" : "revision";
		attempts.push({
			task,
			round: fallbackRound,
			version: task === "report" ? 0 : report.version - 1,
			resultVersion: report.version,
			status: "ok",
			startedAt: report.timestamp,
			endedAt: report.timestamp,
			...(report.toolCalls?.length ? { toolCalls: report.toolCalls } : {}),
		});
	}
	return attempts.sort((left, right) => left.startedAt - right.startedAt || left.endedAt - right.endedAt);
}

/** Crash-safe snapshot of an in-progress session. */
export interface PersistedSessionState {
	version: 1;
	id: string;
	cwd: string;
	savedAt: number;
	config: SessionConfig;
	phase: Phase;
	round: number;
	messages: TranscriptMessage[];
	notes: string;
	notesHistory: Array<{ round: number; text: string; timestamp?: number; toolCalls?: ToolCallRecord[] }>;
	report: string;
	reportVersion: number;
	reportHistory: ReportVersion[];
	/** Committed writer turns, oldest first and bounded. */
	writerAttempts: WriterAttempt[];
	currentIndex: number;
	reviewIndex: number;
	pass: number;
	approved: string[];
	pendingRevision: ReportFeedback | null;
	pendingReportDraft: boolean;
	quorumReached: boolean;
	/** Successful participant edit/write mutations, oldest first and bounded. */
	fileMutations: FileMutation[];
	/** Cumulative usage for the Minutes writer (notes, report drafts, revisions). */
	momUsage: UsageTotals;
	runtime: Record<
		string,
		{
			quorum: boolean | null;
			quorumStale?: boolean;
			quorumStaleReason?: string;
			approved: boolean;
			approvalStale?: boolean;
			approvalStaleReason?: string;
			usage: UsageTotals;
			error?: string;
		}
	>;
	startedAt: number;
	endedAt: number | null;
}

export const DEFAULT_SETTINGS: HarnessSettings = {
	maxRounds: 6,
	maxReportPasses: 4,
	steerBehavior: "interrupt",
	maxOutputTokens: 4096,
};

export function emptyUsage(): UsageTotals {
	return { input: 0, output: 0, total: 0, cost: 0, turns: 0 };
}

/** Palette tokens reserved for participants; mirrors OMP's subagent colors. */
export const PARTICIPANT_COLORS = ["subagent1", "subagent2", "subagent3", "subagent4", "subagent5", "subagent6"] as const;
