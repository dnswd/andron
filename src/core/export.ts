import { toolDurationLabel, toolInputDetail, toolOutputPreview, toolStatus } from "./tool-preview.ts";
import {
	MESSAGE_KIND_LABELS,
	type Phase,
	type SessionConfig,
	type TranscriptMessage,
	type UsageTotals,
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
	runtime?: ReadonlyMap<string, { quorum: boolean | null; approved: boolean; usage?: UsageTotals }>;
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
		if (runtime?.approved) flags.push("approved");
		lines.push(
			`- ${participant.name} — ${participant.provider}/${participant.modelId} (thinking: ${participant.thinking})${flags.length ? ` [${flags.join(", ")}]` : ""}${usageSuffix(runtime?.usage)} — tools: ${participant.tools?.length ? participant.tools.join(", ") : "none"}`,
		);
	}
	if (input.config.mom) {
		lines.push(
			`- ${input.config.mom.name} — ${input.config.mom.provider}/${input.config.mom.modelId} (Minutes writer)${usageSuffix(input.momUsage)} — tools: none`,
		);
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
			for (const call of message.toolCalls) {
				const duration = toolDurationLabel(call);
				const status = toolStatus(call);
				lines.push(
					`- \`${call.name}\` · ${status}${duration ? ` · ${duration}` : ""} · args: \`${toolInputDetail(call.input, 500)}\``,
				);
				for (const mutation of call.mutations ?? []) {
					lines.push(`  - file: ${mutation.path} (+${mutation.additions}/−${mutation.deletions})`);
				}
				const body = call.error ?? call.output;
				if (body) {
					lines.push("", `  ${call.error ? "error" : "output"}:`, "", "```text", toolOutputPreview(body, 6, 800), "```");
				}
			}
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
	return `${lines.join("\n")}\n`;
}
