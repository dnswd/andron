import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isRecord } from "../core/guards.ts";
import { MAX_FILE_MUTATIONS, normalizeToolNames, type FileMutation, type ToolCallRecord } from "../core/tools.ts";
import {
	emptyUsage,
	MAX_WRITER_ATTEMPTS,
	MESSAGE_KIND_LABELS,
	synthesizeWriterAttempts,
	THINKING_LEVELS,
	type Diagnostics,
	type HarnessSettings,
	type MomConfig,
	type ParticipantConfig,
	type PersistedSessionState,
	type Phase,
	type ReportFeedback,
	type ReportVersion,
	type SessionConfig,
	type ThinkingLevel,
	type TopicAttachment,
	type TranscriptMessage,
	type UsageTotals,
	type WriterAttempt,
} from "../core/types.ts";

const SESSION_ID = /^[A-Za-z0-9-]+$/;
const PHASES: readonly string[] = ["discussion", "reporting", "completed", "stopped"];
const MESSAGE_ROLES: readonly string[] = ["user", "agent", "mom", "system"];

export interface SessionStore {
	save(state: PersistedSessionState): void;
	/**
	 * Clone a snapshot into a new session with a fresh id, resumable phase, and
	 * cleared end time. The original snapshot is untouched; the caller saves the
	 * result.
	 */
	fork(state: PersistedSessionState): PersistedSessionState;
	flush(): Promise<void>;
	list(cwd: string): Promise<PersistedSessionState[]>;
	delete(state: PersistedSessionState): void;
	migrateLegacy(cwd: string): Promise<void>;
}

export function projectKey(cwd: string): string {
	const slug =
		basename(cwd)
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "workspace";
	const hash = createHash("sha1").update(resolve(cwd)).digest("hex").slice(0, 10);
	return `${slug}-${hash}`;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isPhase(value: unknown): value is Phase {
	return typeof value === "string" && PHASES.includes(value);
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && THINKING_LEVELS.some((level) => level === value);
}

function isMessageKind(value: unknown): value is TranscriptMessage["kind"] {
	return typeof value === "string" && Object.hasOwn(MESSAGE_KIND_LABELS, value);
}

function isMessageRole(value: unknown): value is TranscriptMessage["role"] {
	return typeof value === "string" && MESSAGE_ROLES.includes(value);
}

function sanitizeSettings(value: unknown): HarnessSettings | null {
	if (!isRecord(value)) return null;
	const { maxRounds, maxReportPasses, steerBehavior, maxOutputTokens } = value;
	// Same bounds the config store enforces before persisting settings.
	if (!isFiniteNumber(maxRounds) || maxRounds < 1 || maxRounds > 50) return null;
	if (!isFiniteNumber(maxReportPasses) || maxReportPasses < 1 || maxReportPasses > 20) return null;
	if (steerBehavior !== "interrupt" && steerBehavior !== "queue") return null;
	if (!isFiniteNumber(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 64000) return null;
	return { maxRounds, maxReportPasses, steerBehavior, maxOutputTokens };
}

function sanitizeUsage(value: unknown): UsageTotals | null {
	if (!isRecord(value)) return null;
	const { input, output, total, cost, turns } = value;
	if (!isFiniteNumber(input) || !isFiniteNumber(output) || !isFiniteNumber(total)) return null;
	if (!isFiniteNumber(cost) || !isFiniteNumber(turns)) return null;
	return { input, output, total, cost, turns };
}

function sanitizeRuntimeEntry(value: unknown): PersistedSessionState["runtime"][string] | null {
	if (!isRecord(value)) return null;
	const { quorum, quorumStale, quorumStaleReason, approved, approvalStale, approvalStaleReason, usage, error } =
		value;
	if (quorum !== null && typeof quorum !== "boolean") return null;
	if (quorumStale !== undefined && typeof quorumStale !== "boolean") return null;
	if (quorumStaleReason !== undefined && typeof quorumStaleReason !== "string") return null;
	if (typeof approved !== "boolean") return null;
	if (approvalStale !== undefined && typeof approvalStale !== "boolean") return null;
	if (approvalStaleReason !== undefined && typeof approvalStaleReason !== "string") return null;
	const parsedUsage = sanitizeUsage(usage);
	if (!parsedUsage) return null;
	if (error !== undefined && typeof error !== "string") return null;
	return {
		quorum,
		...(quorumStale === true ? { quorumStale: true } : {}),
		...(typeof quorumStaleReason === "string" ? { quorumStaleReason } : {}),
		approved,
		...(approvalStale === true ? { approvalStale: true } : {}),
		...(typeof approvalStaleReason === "string" ? { approvalStaleReason } : {}),
		usage: parsedUsage,
		...(typeof error === "string" ? { error } : {}),
	};
}

function sanitizeRuntime(value: unknown): PersistedSessionState["runtime"] | null {
	if (!isRecord(value)) return null;
	const runtime: PersistedSessionState["runtime"] = {};
	for (const [id, entry] of Object.entries(value)) {
		const parsed = sanitizeRuntimeEntry(entry);
		if (!parsed) return null;
		runtime[id] = parsed;
	}
	return runtime;
}

function sanitizeParticipant(value: unknown): ParticipantConfig | null {
	if (!isRecord(value)) return null;
	const { id, name, provider, modelId, thinking, systemPrompt, systemPromptFile } = value;
	if (typeof id !== "string" || typeof name !== "string") return null;
	if (typeof provider !== "string" || typeof modelId !== "string" || !isThinkingLevel(thinking)) return null;
	if (systemPrompt !== undefined && typeof systemPrompt !== "string") return null;
	if (systemPromptFile !== undefined && typeof systemPromptFile !== "string") return null;
	const tools = normalizeToolNames(value.tools);
	if (!tools) return null;
	return {
		id,
		name,
		provider,
		modelId,
		thinking,
		...(typeof systemPrompt === "string" ? { systemPrompt } : {}),
		...(typeof systemPromptFile === "string" ? { systemPromptFile } : {}),
		...(tools.length > 0 ? { tools } : {}),
	};
}

function sanitizeMom(value: unknown): MomConfig | null | undefined {
	if (value === null) return null;
	if (!isRecord(value)) return undefined;
	const { name, provider, modelId, systemPrompt, systemPromptFile } = value;
	if (typeof name !== "string" || typeof provider !== "string" || typeof modelId !== "string") return undefined;
	if (systemPrompt !== undefined && typeof systemPrompt !== "string") return undefined;
	if (systemPromptFile !== undefined && typeof systemPromptFile !== "string") return undefined;
	const tools = normalizeToolNames(
		Array.isArray(value.tools) ? value.tools.filter((entry) => typeof entry === "string") : value.tools,
	);
	return {
		name,
		provider,
		modelId,
		...(typeof systemPrompt === "string" ? { systemPrompt } : {}),
		...(typeof systemPromptFile === "string" ? { systemPromptFile } : {}),
		...(tools && tools.length > 0 ? { tools } : {}),
	};
}

function sanitizeAttachment(value: unknown): TopicAttachment | null {
	if (!isRecord(value)) return null;
	const { path, content } = value;
	if (typeof path !== "string" || typeof content !== "string") return null;
	return { path, content };
}

function sanitizeMutations(value: unknown): FileMutation[] | null {
	if (!Array.isArray(value)) return null;
	const mutations: FileMutation[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) return null;
		const { path, tool, agentId, at, additions, deletions } = entry;
		if (
			typeof path !== "string" ||
			typeof tool !== "string" ||
			!isFiniteNumber(at) ||
			!isFiniteNumber(additions) ||
			!isFiniteNumber(deletions)
		) {
			return null;
		}
		if (agentId !== undefined && typeof agentId !== "string") return null;
		mutations.push({
			path,
			tool,
			...(typeof agentId === "string" ? { agentId } : {}),
			at,
			additions,
			deletions,
		});
	}
	return mutations;
}

function sanitizeToolCalls(value: unknown): ToolCallRecord[] | null {
	if (!Array.isArray(value)) return null;
	const records: ToolCallRecord[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) return null;
		const { id, name, input, output, error, startedAt, endedAt } = entry;
		if (typeof id !== "string" || typeof name !== "string") return null;
		if (!("input" in entry) || !isFiniteNumber(startedAt)) return null;
		if (output !== undefined && typeof output !== "string") return null;
		if (error !== undefined && typeof error !== "string") return null;
		if (endedAt !== undefined && !isFiniteNumber(endedAt)) return null;
		let mutations: FileMutation[] | undefined;
		if (entry.mutations !== undefined) {
			const parsed = sanitizeMutations(entry.mutations);
			if (!parsed) return null;
			mutations = parsed;
		}
		records.push({
			id,
			name,
			input,
			...(typeof output === "string" ? { output } : {}),
			...(typeof error === "string" ? { error } : {}),
			startedAt,
			...(isFiniteNumber(endedAt) ? { endedAt } : {}),
			...(mutations ? { mutations } : {}),
		});
	}
	return records;
}

function sanitizeMessage(value: unknown): TranscriptMessage | null {
	if (!isRecord(value)) return null;
	const { id, role, authorId, authorName, kind, content, thinking, quorum, timestamp } = value;
	if (!isFiniteNumber(id) || !isMessageRole(role)) return null;
	if (authorId !== null && typeof authorId !== "string") return null;
	if (typeof authorName !== "string" || !isMessageKind(kind) || typeof content !== "string") return null;
	if (thinking !== undefined && typeof thinking !== "string") return null;
	if (quorum !== undefined && typeof quorum !== "boolean") return null;
	if (!isFiniteNumber(timestamp)) return null;
	let toolCalls: ToolCallRecord[] | undefined;
	if (value.toolCalls !== undefined) {
		const parsed = sanitizeToolCalls(value.toolCalls);
		if (!parsed) return null;
		toolCalls = parsed;
	}
	return {
		id,
		role,
		authorId,
		authorName,
		kind,
		content,
		...(typeof thinking === "string" ? { thinking } : {}),
		...(typeof quorum === "boolean" ? { quorum } : {}),
		...(toolCalls ? { toolCalls } : {}),
		timestamp,
	};
}

function sanitizeMessages(value: unknown): TranscriptMessage[] | null {
	if (!Array.isArray(value)) return null;
	const messages: TranscriptMessage[] = [];
	for (const entry of value) {
		const message = sanitizeMessage(entry);
		if (!message) return null;
		messages.push(message);
	}
	return messages;
}

function sanitizeNotesHistory(value: unknown): PersistedSessionState["notesHistory"] | null {
	if (!Array.isArray(value)) return null;
	const history: PersistedSessionState["notesHistory"] = [];
	for (const entry of value) {
		if (!isRecord(entry)) return null;
		const { round, text, timestamp } = entry;
		if (!isFiniteNumber(round) || typeof text !== "string") return null;
		if (timestamp !== undefined && !isFiniteNumber(timestamp)) return null;
		let toolCalls: ToolCallRecord[] | undefined;
		if (entry.toolCalls !== undefined) {
			const parsed = sanitizeToolCalls(entry.toolCalls);
			if (!parsed) return null;
			toolCalls = parsed;
		}
		history.push({
			round,
			text,
			...(isFiniteNumber(timestamp) ? { timestamp } : {}),
			...(toolCalls ? { toolCalls } : {}),
		});
	}
	return history;
}

function sanitizeReportHistory(value: unknown): ReportVersion[] | null {
	if (!Array.isArray(value)) return null;
	const history: ReportVersion[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) return null;
		const { version, text, timestamp, after } = entry;
		if (!isFiniteNumber(version) || typeof text !== "string" || !isFiniteNumber(timestamp)) return null;
		if (after !== undefined && typeof after !== "string") return null;
		let toolCalls: ToolCallRecord[] | undefined;
		if (entry.toolCalls !== undefined) {
			const parsed = sanitizeToolCalls(entry.toolCalls);
			if (!parsed) return null;
			toolCalls = parsed;
		}
		history.push({
			version,
			text,
			timestamp,
			...(typeof after === "string" ? { after } : {}),
			...(toolCalls ? { toolCalls } : {}),
		});
	}
	return history;
}

function sanitizeWriterAttempts(value: unknown): WriterAttempt[] | null {
	if (!Array.isArray(value)) return null;
	const attempts: WriterAttempt[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) return null;
		const { task, round, version, resultVersion, status, startedAt, endedAt, error } = entry;
		if (task !== "notes" && task !== "report" && task !== "revision") return null;
		if (status !== "ok" && status !== "no-change" && status !== "error") return null;
		if (!isFiniteNumber(round) || !isFiniteNumber(version) || !isFiniteNumber(startedAt) || !isFiniteNumber(endedAt)) {
			return null;
		}
		if (resultVersion !== undefined && !isFiniteNumber(resultVersion)) return null;
		// Cross-field rules keep the journal renderable: versions exist only where a
		// successful turn produced one, and revision results must advance the source.
		if (task === "notes" && resultVersion !== undefined) return null;
		if (task === "report" && resultVersion !== undefined && (status !== "ok" || resultVersion !== 1)) return null;
		if (task === "revision") {
			if (status === "ok") {
				if (!isFiniteNumber(resultVersion) || resultVersion <= version) return null;
			} else if (resultVersion !== undefined) {
				return null;
			}
		}
		if ((status === "no-change" || status === "error") && resultVersion !== undefined) return null;
		if (error !== undefined && typeof error !== "string") return null;
		let toolCalls: ToolCallRecord[] | undefined;
		if (entry.toolCalls !== undefined) {
			const parsed = sanitizeToolCalls(entry.toolCalls);
			if (!parsed) return null;
			toolCalls = parsed;
		}
		attempts.push({
			task,
			round,
			version,
			...(isFiniteNumber(resultVersion) ? { resultVersion } : {}),
			status,
			startedAt,
			endedAt,
			...(toolCalls ? { toolCalls } : {}),
			...(typeof error === "string" ? { error } : {}),
		});
	}
	return attempts.slice(-MAX_WRITER_ATTEMPTS);
}

function sanitizeFeedback(value: unknown, fallbackReviewerIndex: number): ReportFeedback | null {
	if (!isRecord(value)) return null;
	const { reviewerId, reviewerName, feedback, approved, reviewerIndex } = value;
	if (typeof reviewerId !== "string" || typeof reviewerName !== "string") return null;
	if (typeof feedback !== "string") return null;
	if (approved !== undefined && typeof approved !== "boolean") return null;
	if (reviewerIndex !== undefined && !isFiniteNumber(reviewerIndex)) return null;
	return {
		reviewerId,
		reviewerName,
		feedback,
		approved: typeof approved === "boolean" ? approved : false,
		reviewerIndex: isFiniteNumber(reviewerIndex) ? reviewerIndex : fallbackReviewerIndex,
	};
}

function sanitizeStringArray(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const result: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return null;
		result.push(entry);
	}
	return result;
}

function sanitizeConfig(value: unknown): SessionConfig | null {
	if (!isRecord(value)) return null;
	const { topic, participants, mom, settings, attachments } = value;
	if (typeof topic !== "string" || !Array.isArray(participants)) return null;
	const parsedParticipants: ParticipantConfig[] = [];
	for (const entry of participants) {
		const participant = sanitizeParticipant(entry);
		if (!participant) return null;
		parsedParticipants.push(participant);
	}
	const parsedMom = sanitizeMom(mom);
	if (parsedMom === undefined) return null;
	const parsedSettings = sanitizeSettings(settings);
	if (!parsedSettings) return null;
	let parsedAttachments: TopicAttachment[] | undefined;
	if (attachments !== undefined) {
		if (!Array.isArray(attachments)) return null;
		parsedAttachments = [];
		for (const entry of attachments) {
			const attachment = sanitizeAttachment(entry);
			if (!attachment) return null;
			parsedAttachments.push(attachment);
		}
	}
	return {
		topic,
		participants: parsedParticipants,
		mom: parsedMom,
		settings: parsedSettings,
		...(parsedAttachments ? { attachments: parsedAttachments } : {}),
	};
}

/**
 * Validate a parsed snapshot and rebuild a complete `PersistedSessionState`.
 * Structurally damaged snapshots are rejected (`null`) rather than partially
 * normalized, so nothing returned from `list()` can throw in the engine.
 */
function sanitize(raw: unknown, cwd: string): PersistedSessionState | null {
	if (!isRecord(raw)) return null;
	if (raw.version !== 1) return null;
	if (!isPhase(raw.phase)) return null;
	const config = sanitizeConfig(raw.config);
	if (!config) return null;
	const messages = sanitizeMessages(raw.messages);
	if (!messages) return null;
	const notesHistory = sanitizeNotesHistory(raw.notesHistory);
	if (!notesHistory) return null;
	const reportHistory = sanitizeReportHistory(raw.reportHistory);
	if (!reportHistory) return null;
	const runtime = sanitizeRuntime(raw.runtime);
	if (!runtime) return null;
	const approved = sanitizeStringArray(raw.approved);
	if (!approved) return null;
	if (!isFiniteNumber(raw.savedAt) || !isFiniteNumber(raw.startedAt)) return null;
	if (!isFiniteNumber(raw.round)) return null;
	if (!isFiniteNumber(raw.reportVersion)) return null;
	if (!isFiniteNumber(raw.currentIndex)) return null;
	const reviewIndex = raw.reviewIndex;
	if (!isFiniteNumber(reviewIndex)) return null;
	if (!isFiniteNumber(raw.pass)) return null;
	const endedAt = raw.endedAt;
	if (endedAt !== null && !isFiniteNumber(endedAt)) return null;
	if (typeof raw.notes !== "string" || typeof raw.report !== "string") return null;
	if (typeof raw.pendingReportDraft !== "boolean") return null;
	if (typeof raw.quorumReached !== "boolean") return null;
	// Legacy snapshots predate writer accounting; a missing value normalizes to zero.
	let momUsage: UsageTotals;
	if (raw.momUsage === undefined) {
		momUsage = emptyUsage();
	} else {
		const parsed = sanitizeUsage(raw.momUsage);
		if (!parsed) return null;
		momUsage = parsed;
	}
	// Legacy snapshots predate file history; a missing value normalizes to empty.
	let fileMutations: FileMutation[];
	if (raw.fileMutations === undefined) {
		fileMutations = [];
	} else {
		const parsed = sanitizeMutations(raw.fileMutations);
		if (!parsed) return null;
		fileMutations = parsed.slice(-MAX_FILE_MUTATIONS);
	}
	let writerAttempts: WriterAttempt[];
	if (raw.writerAttempts === undefined) {
		writerAttempts = synthesizeWriterAttempts(notesHistory, reportHistory, raw.round).slice(-MAX_WRITER_ATTEMPTS);
	} else {
		const parsed = sanitizeWriterAttempts(raw.writerAttempts);
		if (!parsed) return null;
		writerAttempts = parsed;
	}
	let pendingRevision: ReportFeedback | null = null;
	if (raw.pendingRevision !== null) {
		const parsed = sanitizeFeedback(raw.pendingRevision, reviewIndex);
		if (!parsed) return null;
		pendingRevision = parsed;
	}
	const id = typeof raw.id === "string" && SESSION_ID.test(raw.id) ? raw.id : randomUUID();
	return {
		version: 1,
		id,
		cwd: resolve(cwd),
		savedAt: raw.savedAt,
		config,
		phase: raw.phase,
		round: raw.round,
		messages,
		notes: raw.notes,
		notesHistory,
		report: raw.report,
		reportVersion: raw.reportVersion,
		reportHistory,
		writerAttempts,
		currentIndex: raw.currentIndex,
		reviewIndex,
		pass: raw.pass,
		approved,
		pendingRevision,
		pendingReportDraft: raw.pendingReportDraft,
		quorumReached: raw.quorumReached,
		fileMutations,
		momUsage,
		runtime,
		startedAt: raw.startedAt,
		endedAt,
	};
}

/**
 * Durable per-folder session adapter. Each store instance owns its write queue,
 * so tests can run isolated stores in parallel without process-global state.
 */
export function createSessionStore(homeDir: string, diagnostics?: Diagnostics): SessionStore {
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
					const end = diagnostics?.enter?.("store.write", "save", { sessionId: state.id });
					try {
						await mkdir(dir, { recursive: true });
						await writeAtomic(path, json);
					} finally {
						end?.();
					}
				})
				.catch(() => undefined);
		},

		fork(state) {
			const forked = structuredClone(state);
			const hasReportWork =
				state.report.trim().length > 0 ||
				state.reportVersion > 0 ||
				state.reportHistory.length > 0 ||
				state.pendingReportDraft ||
				state.pendingRevision !== null;
			forked.id = randomUUID();
			forked.phase =
				state.phase === "discussion" || state.phase === "reporting"
					? state.phase
					: hasReportWork
						? "reporting"
						: "discussion";
			forked.endedAt = null;
			forked.savedAt = Date.now();
			return forked;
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
