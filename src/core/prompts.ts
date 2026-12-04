import type { ParticipantConfig, TranscriptMessage } from "./types.ts";

export interface PromptPair {
	system: string;
	prompt: string;
}

/**
 * Build the public transcript injected into every prompt.
 *
 * Reads `content` only. `TranscriptMessage.thinking` is provider reasoning shown
 * exclusively in the user's UI/export and MUST never reach another agent.
 */
function renderTranscript(messages: readonly TranscriptMessage[]): string {
	const blocks: string[] = [];
	for (const message of messages) {
		if (message.role === "system") continue;
		const label =
			message.role === "user"
				? message.kind === "steer"
					? "USER STEERING"
					: message.kind === "answer"
						? "USER ANSWER"
						: "USER"
				: message.authorName;
		blocks.push(`[${label}]\n${message.content.trim()}`);
	}
	return blocks.join("\n\n");
}

function roster(participants: readonly ParticipantConfig[]): string {
	return participants.map((p, index) => `${index + 1}. ${p.name}`).join("\n");
}

export function discussantPrompt(
	participant: ParticipantConfig,
	participants: readonly ParticipantConfig[],
	messages: readonly TranscriptMessage[],
	topic: string,
	staleReason?: string,
): PromptPair {
	const custom = participant.systemPrompt?.trim();
	const stale = staleReason?.trim();
	const system = [
		...(custom ? ["PARTICIPANT INSTRUCTIONS", custom, ""] : []),
		`You are ${participant.name}, participant ${participants.indexOf(participant) + 1} of ${participants.length} in a structured multi-agent discussion.`,
		"Speaking order:",
		roster(participants),
		"",
		...(stale
			? [
					"STALE AGREEMENT",
					`Your earlier <QUORUM>TRUE</QUORUM> no longer counts: ${stale}.`,
					"Re-read the current transcript and decide again; update your position if the change affects it, then end with a fresh quorum line.",
					"",
				]
			: []),
		"Rules:",
		`- Respond only as ${participant.name}. Never write another participant's turn or invent their messages.`,
		"- Read the entire transcript, including any [USER STEERING] and [USER ANSWER] messages, before replying.",
		"- Engage with the topic and with what other participants actually said. Add substance: agreements, disagreements, tradeoffs, concrete proposals.",
		"- Be concise and direct. No preamble, no restating the whole transcript.",
		"- End your response with exactly one final line:",
		"  <QUORUM>TRUE</QUORUM> if you believe the group has fully and correctly addressed the topic, or",
		"  <QUORUM>FALSE</QUORUM> otherwise.",
	].join("\n");

	const prompt = [
		`TOPIC\n${topic.trim()}`,
		"",
		"TRANSCRIPT SO FAR",
		renderTranscript(messages),
		"",
		`It is your turn, ${participant.name}. Reply now, ending with your quorum line.`,
	].join("\n");

	return { system, prompt };
}

export function notesPrompt(
	momName: string,
	messages: readonly TranscriptMessage[],
	topic: string,
	previousNotes: string,
	round: number,
	instructions?: string,
): PromptPair {
	const custom = instructions?.trim();
	const system = [
		...(custom ? ["WRITER INSTRUCTIONS", custom, ""] : []),
		`You are ${momName}, the silent Minutes-of-Meeting writer for this discussion.`,
		"You do not participate as a debater. You maintain private notes for the user.",
		"Be factual and faithful to what each participant actually said. Never invent positions.",
		"Output only the updated notes in Markdown.",
	].join("\n");

	const prompt = [
		`TOPIC\n${topic.trim()}`,
		"",
		`PREVIOUS NOTES\n${previousNotes.trim() || "(none — this is the first round)"}`,
		"",
		`FULL PUBLIC TRANSCRIPT AFTER ROUND ${round}`,
		renderTranscript(messages),
		"",
		"Update the private notes. Keep these sections:",
		"1. Agreements and emerging consensus",
		"2. Open disagreements and unresolved tradeoffs",
		"3. User steering directives and whether they are addressed",
		"4. Per-participant stance summary",
	].join("\n");

	return { system, prompt };
}

export function reportDraftPrompt(
	momName: string,
	messages: readonly TranscriptMessage[],
	topic: string,
	notes: string,
	quorumReached: boolean,
	instructions?: string,
): PromptPair {
	const custom = instructions?.trim();
	const system = [
		...(custom ? ["WRITER INSTRUCTIONS", custom, ""] : []),
		`You are ${momName}, the Minutes-of-Meeting writer.`,
		quorumReached
			? "Every participant has reached quorum. Write the complete final report of the discussion."
			: "The round cap was reached before every participant declared quorum. Write the report from what was actually discussed, and explicitly mark unresolved questions and participants who did not contribute.",
		"Capture decisions, rationale, dissenting views, caveats, and action items. Do not invent facts or claim agreement that did not occur.",
		"Output only the report in Markdown.",
	].join("\n");

	const prompt = [
		`TOPIC\n${topic.trim()}`,
		"",
		`PRIVATE NOTES\n${notes.trim()}`,
		"",
		"FULL TRANSCRIPT",
		renderTranscript(messages),
		"",
		quorumReached
			? "Produce the complete initial Final Report (draft v1)."
			: "Produce the complete initial Final Report (draft v1) for an incomplete discussion.",
	].join("\n");

	return { system, prompt };
}

export function reviewPrompt(
	participant: ParticipantConfig,
	messages: readonly TranscriptMessage[],
	topic: string,
	report: string,
	version: number,
	staleReason?: string,
): PromptPair {
	const custom = participant.systemPrompt?.trim();
	const stale = staleReason?.trim();
	const system = [
		...(custom ? ["PARTICIPANT INSTRUCTIONS", custom, ""] : []),
		`You are ${participant.name}. The group reached quorum and the Minutes-of-Meeting writer drafted the final report.`,
		"Your job is to verify that the report faithfully reflects the discussion and your position.",
		"- If it is accurate and complete, reply with only the approval token <APPROVED> as your entire response.",
		"- Otherwise, list the precise corrections required and reply with those corrections only; do not include the approval token.",
		"Do not rewrite the report yourself.",
		...(stale
			? [
					"",
					"STALE APPROVAL",
					`Your earlier approval no longer counts: ${stale}.`,
					"Re-review the current draft; approve it again only if it is still accurate, otherwise list the exact corrections.",
				]
			: []),
	].join("\n");

	const prompt = [
		`TOPIC\n${topic.trim()}`,
		"",
		"TRANSCRIPT",
		renderTranscript(messages),
		"",
		`CURRENT REPORT (draft v${version})`,
		report.trim(),
		"",
		`Review draft v${version} as ${participant.name}. Reply with only <APPROVED> if it is accurate; otherwise reply with exact corrections.`,
	].join("\n");

	return { system, prompt };
}

export function revisionPrompt(
	momName: string,
	messages: readonly TranscriptMessage[],
	topic: string,
	report: string,
	version: number,
	reviewerName: string,
	feedback: string,
	instructions?: string,
): PromptPair {
	const custom = instructions?.trim();
	const system = [
		...(custom ? ["WRITER INSTRUCTIONS", custom, ""] : []),
		`You are ${momName}, the Minutes-of-Meeting writer.`,
		"Revise the report to address the reviewer's feedback while preserving accurate consensus from earlier drafts.",
		"If an edit-report tool is available, apply the changes with targeted edits instead of re-emitting the report; otherwise output only the complete revised report. No meta-commentary.",
	].join("\n");

	const prompt = [
		`TOPIC\n${topic.trim()}`,
		"",
		"TRANSCRIPT",
		renderTranscript(messages),
		"",
		`CURRENT REPORT (draft v${version})`,
		report.trim(),
		"",
		`FEEDBACK FROM ${reviewerName}`,
		feedback.trim(),
		"",
		`Produce draft v${version + 1} — apply edit-report edits if available, otherwise return the complete revised report.`,
	].join("\n");

	return { system, prompt };
}

/**
 * Verify a report after an approval. The writer may only make strictly necessary
 * corrections; returning the draft verbatim keeps the approval valid.
 */
export function approvalRevisionPrompt(
	momName: string,
	messages: readonly TranscriptMessage[],
	topic: string,
	report: string,
	version: number,
	reviewerName: string,
	instructions?: string,
): PromptPair {
	const custom = instructions?.trim();
	const system = [
		...(custom ? ["WRITER INSTRUCTIONS", custom, ""] : []),
		`You are ${momName}, the Minutes-of-Meeting writer.`,
		`${reviewerName} approved the current report. Verify it and make only strictly necessary corrections for accuracy or completeness.`,
		"If no correction is strictly necessary, return the current draft verbatim.",
		"If an edit-report tool is available, use it for any strictly necessary correction instead of re-emitting the report; otherwise output only the complete report. No meta-commentary.",
	].join("\n");

	const prompt = [
		`TOPIC\n${topic.trim()}`,
		"",
		"TRANSCRIPT",
		renderTranscript(messages),
		"",
		`CURRENT REPORT (draft v${version}, approved by ${reviewerName})`,
		report.trim(),
		"",
		"Return the current draft verbatim unless a correction is strictly necessary.",
		`If you change it, that becomes draft v${version + 1}.`,
	].join("\n");

	return { system, prompt };
}

const QUORUM_TAG_LINE = /^<QUORUM>\s*(TRUE|FALSE)\s*<\/QUORUM>$/i;
const QUORUM_PLAIN_LINE = /^QUORUM\s*[:\-]?\s*(TRUE|FALSE)$/i;

/**
 * Extract a quorum vote from the response's final non-empty line only.
 *
 * Inline mentions and examples earlier in the prose never vote, and earlier
 * protocol-looking lines are treated as ordinary text. The final line may be an
 * anchored `<QUORUM>TRUE|FALSE</QUORUM>` tag or a plain `QUORUM: TRUE|FALSE`.
 */
export function parseQuorum(raw: string): { text: string; vote: boolean | null } {
	const lines = raw.split(/\r?\n/);
	let lastIndex = lines.length - 1;
	while (lastIndex >= 0 && (lines[lastIndex] ?? "").trim() === "") lastIndex--;
	if (lastIndex < 0) return { text: raw.trim(), vote: null };
	const finalLine = (lines[lastIndex] ?? "").trim();
	const match = QUORUM_TAG_LINE.exec(finalLine) ?? QUORUM_PLAIN_LINE.exec(finalLine);
	if (!match) return { text: raw.trim(), vote: null };
	const vote = (match[1] ?? "").toUpperCase() === "TRUE";
	lines.splice(lastIndex, 1);
	const remaining = lines.join("\n").trim();
	return { text: remaining || raw.trim(), vote };
}

const APPROVAL_TAG = /<APPROVED>/gi;
const APPROVAL_RESPONSE = /^\s*<APPROVED>\s*[.!]?\s*$/i;

/**
 * Approve only when the whole response is the approval token.
 *
 * Inline, quoted, negated, or explanatory mentions all count as rejection; the
 * token is still stripped from the returned correction text.
 */
export function parseApproval(raw: string): { text: string; approved: boolean } {
	const approved = APPROVAL_RESPONSE.test(raw);
	return { text: raw.replace(APPROVAL_TAG, "").trim(), approved };
}
