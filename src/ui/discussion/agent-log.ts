import { getMarkdownTheme, Markdown, theme, truncateToWidth, wrapTextWithAnsi } from "@oh-my-pi/pi-tui";
import type { DiscussionEngine } from "../../core/engine.ts";
import type { ToolCallRecord } from "../../core/tools.ts";
import { MESSAGE_KIND_LABELS, type ParticipantConfig, type WriterAttempt } from "../../core/types.ts";
import { spinnerGlyph } from "../components/chrome.ts";
import { logToolCallLines } from "./tool-call.ts";

export function timestamp(ms: number): string {
	const date = new Date(ms);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Dim private-reasoning block above a committed answer. */
export function thinkingLines(text: string, width: number): string[] {
	const label = `  ${theme.fg("thinkingText", "✻ thinking")} ${theme.fg("dim", `· ${text.length} chars · private`)}`;
	const body = wrapTextWithAnsi(text, Math.max(10, width - 4)).map((line) => theme.fg("dim", `  ${line}`));
	return [truncateToWidth(label, width), ...body];
}

/** Every turn a participant emitted: reasoning plus full public output. */
export function participantLogLines(engine: DiscussionEngine, participant: ParticipantConfig, width: number): string[] {
	const lines: string[] = [];
	for (const message of engine.messages) {
		if (message.authorId !== participant.id) continue;
		const quorum =
			message.quorum === true ? theme.fg("success", " · Q") : message.quorum === false ? theme.fg("dim", " · no Q") : "";
		const label = `${theme.fg("thinkingText", "✻")} ${theme.fg("muted", MESSAGE_KIND_LABELS[message.kind] ?? message.kind)} ${theme.fg("dim", `· ${timestamp(message.timestamp)}`)}${quorum}`;
		lines.push(truncateToWidth(label, width));
		if (message.thinking) lines.push(...reasoningBody(message.thinking, width));
		for (const call of message.toolCalls ?? []) lines.push(...logToolCallLines(call, width));
		if (message.content.trim()) {
			const markdown = new Markdown(message.content, 2, 0, getMarkdownTheme()).render(width);
			lines.push(...markdown.map((line) => truncateToWidth(line, width)));
		}
		lines.push("");
	}
	return lines;
}

/** Minutes writer history: attempt journal with legacy history fallback. */
export function momLogLines(engine: DiscussionEngine, width: number): string[] {
	if (engine.writerAttempts.length === 0) return legacyMomLogLines(engine, width);
	const notesByRound = new Map(engine.notesHistory.map((entry) => [entry.round, entry.text]));
	const reportsByVersion = new Map(engine.reportHistory.map((entry) => [entry.version, entry.text]));
	const lines: string[] = [];
	for (const attempt of engine.writerAttempts) {
		lines.push(
			truncateToWidth(
				`${theme.fg("thinkingText", "✻")} ${theme.fg("muted", writerAttemptLabel(attempt))}`,
				width,
			),
		);
		const text = writerAttemptText(attempt, notesByRound, reportsByVersion);
		if (text) {
			const markdown = new Markdown(text, 2, 0, getMarkdownTheme()).render(width);
			lines.push(...markdown.map((line) => truncateToWidth(line, width)));
		}
		if (attempt.status === "error") {
			lines.push(truncateToWidth(theme.fg("error", `  ${attempt.error ?? "writer turn failed"}`), width));
		}
		for (const call of attempt.toolCalls ?? []) lines.push(...logToolCallLines(call, width));
		lines.push("");
	}
	return lines;
}

function writerAttemptLabel(attempt: WriterAttempt): string {
	if (attempt.task === "notes") return `notes · round ${attempt.round} · ${attempt.status}`;
	if (attempt.task === "report") {
		const version = attempt.status === "ok" && attempt.resultVersion !== undefined ? ` v${attempt.resultVersion}` : "";
		return `report${version} · ${attempt.status}`;
	}
	const result = attempt.resultVersion === undefined ? "" : ` → v${attempt.resultVersion}`;
	return `revision v${attempt.version}${result} · ${attempt.status}`;
}

function writerAttemptText(
	attempt: WriterAttempt,
	notesByRound: ReadonlyMap<number, string>,
	reportsByVersion: ReadonlyMap<number, string>,
): string {
	if (attempt.status !== "ok") return "";
	if (attempt.task === "notes") return notesByRound.get(attempt.round) ?? "";
	if (attempt.resultVersion === undefined) return "";
	return reportsByVersion.get(attempt.resultVersion) ?? "";
}

function legacyMomLogLines(engine: DiscussionEngine, width: number): string[] {
	const entries: Array<{ at: number; label: string; text: string; toolCalls?: ToolCallRecord[] }> = [];
	for (const note of engine.notesHistory) {
		entries.push({
			at: note.timestamp ?? 0,
			label: `notes · round ${note.round}`,
			text: note.text,
			...(note.toolCalls?.length ? { toolCalls: note.toolCalls } : {}),
		});
	}
	if (entries.length === 0 && engine.notes) {
		entries.push({ at: engine.startedAt, label: `notes · round ${Math.max(1, engine.round)}`, text: engine.notes });
	}
	for (const report of engine.reportHistory) {
		entries.push({
			at: report.timestamp,
			label: `report v${report.version}${report.after ? ` · after ${report.after}` : ""}`,
			text: report.text,
			...(report.toolCalls?.length ? { toolCalls: report.toolCalls } : {}),
		});
	}
	if (engine.reportHistory.length === 0 && engine.report) {
		entries.push({ at: engine.endedAt ?? engine.startedAt, label: `report v${engine.reportVersion}`, text: engine.report });
	}
	entries.sort((left, right) => left.at - right.at);
	const lines: string[] = [];
	for (const entry of entries) {
		lines.push(truncateToWidth(`${theme.fg("thinkingText", "✻")} ${theme.fg("muted", entry.label)}`, width));
		const markdown = new Markdown(entry.text, 2, 0, getMarkdownTheme()).render(width);
		lines.push(...markdown.map((line) => truncateToWidth(line, width)));
		for (const call of entry.toolCalls ?? []) lines.push(...logToolCallLines(call, width));
		lines.push("");
	}
	return lines;
}

/** Tail of the currently generating speaker's log. */
export function liveLogLines(engine: DiscussionEngine, width: number): string[] {
	const kind = engine.current?.kind ?? "discussion";
	const lines = [
		truncateToWidth(
			`${theme.fg("accent", spinnerGlyph())} ${theme.fg("muted", `live · ${MESSAGE_KIND_LABELS[kind] ?? kind}`)} ${theme.fg("dim", engine.partial.length > 0 ? "responding" : "thinking…")}`,
			width,
		),
	];
	for (const block of engine.liveTurnBlocks) {
		if (block.kind === "thinking") {
			lines.push(...reasoningBody(block.text, width));
		} else if (block.kind === "tool") {
			lines.push(...logToolCallLines(block.call, width));
		} else if (block.text) {
			const markdown = new Markdown(block.text, 2, 0, getMarkdownTheme()).render(width);
			lines.push(...markdown.map((line) => truncateToWidth(line, width)));
		}
	}
	lines.push("");
	return lines;
}

export function reasoningBody(text: string, width: number): string[] {
	return wrapTextWithAnsi(text, Math.max(10, width - 4)).map((line) =>
		truncateToWidth(theme.fg("thinkingText", `  ${line}`), width),
	);
}
