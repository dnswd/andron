import { toolDurationLabel, toolInputDetail, toolOutputPreview, toolStatus } from "./tool-preview.ts";
import type { FileMutation, ToolCallRecord } from "./tools.ts";
import {
	MESSAGE_KIND_LABELS,
	synthesizeWriterAttempts,
	type Phase,
	type ReportVersion,
	type SessionConfig,
	type TranscriptMessage,
	type UsageTotals,
	type WriterAttempt,
} from "./types.ts";

export interface SessionExport {
	config: SessionConfig;
	phase: Phase;
	round: number;
	reportVersion: number;
	elapsedMs: number;
	messages: readonly TranscriptMessage[];
	notes: string;
	report: string;
	notesHistory?: readonly { round: number; text: string; timestamp?: number; toolCalls?: ToolCallRecord[] }[];
	reportHistory?: readonly ReportVersion[];
	writerAttempts?: readonly WriterAttempt[];
	fileMutations?: readonly FileMutation[];
	runtime?: ReadonlyMap<
		string,
		{
			quorum: boolean | null;
			quorumStale?: boolean;
			approved: boolean;
			approvalStale?: boolean;
			usage?: UsageTotals;
		}
	>;
	momUsage?: UsageTotals;
}

function exportCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "—";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function usageSuffix(usage: UsageTotals | undefined): string {
	const turns = usage?.turns ?? 0;
	const total = usage?.total ?? 0;
	const cost = usage?.cost ?? 0;
	return ` — usage: ${turns} turns · ${total} tokens · ${exportCost(cost)}`;
}

function duration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const seconds = totalSeconds % 60;
	const minutes = Math.floor(totalSeconds / 60) % 60;
	const hours = Math.floor(totalSeconds / 3600);
	const clock = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
	return hours > 0 ? `${hours}:${clock}` : clock;
}

function toolCallLines(call: ToolCallRecord): string[] {
	const lines: string[] = [];
	const duration = toolDurationLabel(call);
	const status = toolStatus(call);
	lines.push(`- \`${call.name}\` · ${status}${duration ? ` · ${duration}` : ""} · args: \`${toolInputDetail(call.input, 500)}\``);
	for (const mutation of call.mutations ?? []) {
		lines.push(`  - file: ${mutation.path} (+${mutation.additions}/−${mutation.deletions})`);
	}
	const body = call.error ?? call.output;
	if (body) {
		lines.push("", `  ${call.error ? "error" : "output"}:`, "", "```text", toolOutputPreview(body, 6, 800), "```");
	}
	return lines;
}

function writerAttemptLabel(attempt: WriterAttempt): string {
	if (attempt.task === "notes") return `Notes · round ${attempt.round} · ${attempt.status}`;
	if (attempt.task === "report") {
		const version = attempt.status === "ok" && attempt.resultVersion !== undefined ? ` v${attempt.resultVersion}` : "";
		return `Report${version} · ${attempt.status}`;
	}
	const result = attempt.resultVersion === undefined ? "" : ` → v${attempt.resultVersion}`;
	return `Revision v${attempt.version}${result} · ${attempt.status}`;
}

/** User-facing Markdown export. Reasoning is included only in this artifact. */
export function buildSessionMarkdown(input: SessionExport): string {
	const lines: string[] = [];
	const title = input.config.topic.trim().split("\n")[0] || "Multi-agent discussion";
	lines.push(`# ${title}`, "");
	lines.push(`- Mode: ${input.phase}`);
	lines.push(`- Rounds: ${input.round}`);
	lines.push(`- Report version: ${input.reportVersion}`);
	lines.push(`- Elapsed: ${duration(input.elapsedMs)}`, "");
	lines.push("## Participants");
	for (const participant of input.config.participants) {
		const runtime = input.runtime?.get(participant.id);
		const flags: string[] = [];
		if (runtime?.quorum) flags.push("quorum");
		else if (runtime?.quorumStale) flags.push("stale quorum");
		if (runtime?.approved) flags.push("approved");
		else if (runtime?.approvalStale) flags.push("stale approval");
		lines.push(
			`- ${participant.name} — ${participant.provider}/${participant.modelId} (thinking: ${participant.thinking})${flags.length ? ` [${flags.join(", ")}]` : ""}${usageSuffix(runtime?.usage)} — tools: ${participant.tools?.length ? participant.tools.join(", ") : "none"}`,
		);
	}
	if (input.config.mom) {
		lines.push(
			`- ${input.config.mom.name} — ${input.config.mom.provider}/${input.config.mom.modelId} (Minutes writer)${usageSuffix(input.momUsage)} — tools: ${input.config.mom.tools?.length ? input.config.mom.tools.join(", ") : "none"}`,
		);
	}
	if (input.fileMutations?.length) {
		const groups = new Map<
			string,
			{ path: string; changes: number; additions: number; deletions: number; lastAt: number; agents: Map<string, number> }
		>();
		for (const mutation of input.fileMutations) {
			let group = groups.get(mutation.path);
			if (!group) {
				group = {
					path: mutation.path,
					changes: 0,
					additions: 0,
					deletions: 0,
					lastAt: mutation.at,
					agents: new Map(),
				};
				groups.set(mutation.path, group);
			}
			group.changes++;
			group.additions += mutation.additions;
			group.deletions += mutation.deletions;
			group.lastAt = Math.max(group.lastAt, mutation.at);
			const agent = mutation.agentId ?? "unknown";
			group.agents.set(agent, (group.agents.get(agent) ?? 0) + 1);
		}
		const participantNames = new Map(input.config.participants.map((participant) => [participant.id, participant.name]));
		lines.push("", "## Files");
		for (const group of [...groups.values()].sort((left, right) => right.lastAt - left.lastAt)) {
			const agents = [...group.agents]
				.map(([id, count]) => ({ name: participantNames.get(id) ?? id, count }))
				.sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
				.map((entry) => `${entry.name} ×${entry.count}`)
				.join(", ");
			lines.push(
				`- \`${group.path}\` — ${group.changes} change${group.changes === 1 ? "" : "s"} · +${group.additions}/−${group.deletions} · last ${new Date(group.lastAt).toISOString().slice(11, 16)} · agents: ${agents}`,
			);
		}
	}
	lines.push("", "## Transcript");
	for (const message of input.messages) {
		lines.push("", `### ${message.authorName} — ${MESSAGE_KIND_LABELS[message.kind] ?? message.kind}`, "");
		if (message.thinking) {
			lines.push("> **Private reasoning** (visible only to you; never shared with other agents)", "");
			for (const line of message.thinking.split("\n")) lines.push(`> ${line}`);
			lines.push("");
		}
		if (message.toolCalls?.length) {
			lines.push("**Tool calls**", "");
			for (const call of message.toolCalls) lines.push(...toolCallLines(call));
			lines.push("");
		}
		lines.push(message.content);
	}
	if (input.notes) {
		lines.push("", "## Private Minutes", "", input.notes);
	}
	if (input.report) {
		lines.push("", `## Final Report (v${input.reportVersion})`, "", input.report);
	}
	const attempts =
		input.writerAttempts ??
		synthesizeWriterAttempts(input.notesHistory ?? [], input.reportHistory ?? [], input.round);
	if (attempts.length > 0) {
		lines.push("", "## Writer attempts");
		for (const attempt of attempts) {
			lines.push("", `### ${writerAttemptLabel(attempt)}`, "");
			if (attempt.error) lines.push(`- error: ${attempt.error}`);
			for (const call of attempt.toolCalls ?? []) lines.push(...toolCallLines(call));
		}
	}
	return `${lines.join("\n")}\n`;
}
