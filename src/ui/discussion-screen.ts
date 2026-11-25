import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	Editor,
	getEditorTheme,
	getMarkdownTheme,
	Markdown,
	matchesKey,
	ScrollView,
	theme,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TUI,
} from "@oh-my-pi/pi-tui";
import type { DiscussionEngine } from "../engine.ts";
import {
	PARTICIPANT_COLORS,
	type ParticipantConfig,
	type ParticipantRuntime,
	type SessionConfig,
	type TranscriptMessage,
} from "../types.ts";
import { humanCost, humanDuration, humanTokens, hintLine, padRight, rule, spinnerGlyph } from "./chrome.ts";
import { modalFrame, modalInnerWidth } from "./modal.ts";

export interface DiscussionCallbacks {
	onReturnToSetup(): void;
	onQuit(): void;
}

type Overlay = "notes" | "report" | "details" | "confirm" | "thoughts" | null;

const PHASE_LABEL: Record<string, string> = {
	setup: "setup",
	discussion: "discussion",
	reporting: "reporting",
	completed: "complete",
	stopped: "stopped",
};

const KIND_LABEL: Record<string, string> = {
	discussion: "discussion",
	notes: "minutes",
	report: "report",
	review: "review",
	revision: "revision",
	steer: "steering",
	system: "system",
};

function colorFor(participantIndex: number): (typeof PARTICIPANT_COLORS)[number] {
	return PARTICIPANT_COLORS[participantIndex % PARTICIPANT_COLORS.length] ?? "subagent1";
}

function timestamp(ms: number): string {
	const date = new Date(ms);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || "session";
}

export class DiscussionScreen implements Component {
	#ui: TUI;
	#engine: DiscussionEngine;
	#config: SessionConfig;
	#callbacks: DiscussionCallbacks;
	#editor: Editor;
	#scroll: ScrollView;
	#overlayScroll: ScrollView;
	#overlay: Overlay = null;
	#rosterFocus = false;
	#selected = 0;
	#thoughtsSpeakerId: string | null = null;
	#thoughtsCache: { key: string; lines: readonly string[] } | null = null;
	#blockCache = new Map<number, { width: number; lines: string[] }>();
	#partialCache: { key: string; lines: string[] } | null = null;
	#liveThinkingCache: { key: string; lines: string[] } | null = null;
	#transcriptCache: { key: string; lines: string[] } | null = null;
	#overlayCache: { key: string; lines: readonly string[] } | null = null;
	#flash: { text: string; error: boolean } | null = null;
	#unsubscribe: () => void;
	#ticker: NodeJS.Timeout | undefined = undefined;
	#flashTimer: NodeJS.Timeout | undefined = undefined;

	constructor(ui: TUI, engine: DiscussionEngine, config: SessionConfig, callbacks: DiscussionCallbacks) {
		this.#ui = ui;
		this.#engine = engine;
		this.#config = config;
		this.#callbacks = callbacks;
		this.#editor = new Editor(getEditorTheme());
		this.#editor.focused = true;
		this.#editor.placeholder = () =>
			this.#engine.phase === "discussion" || this.#engine.phase === "reporting"
				? "Steer the discussion…  enter sends · ctrl+j newline"
				: "Session finished";
		this.#editor.onSubmit = (text) => {
			if (!text.trim()) return;
			if (this.#engine.phase !== "discussion" && this.#engine.phase !== "reporting") {
				this.#setFlash("Session is finished.", true);
				return;
			}
			this.#engine.steer(text);
			this.#editor.setText("");
			this.#setFlash("Steering sent. Speaking order retained.", false);
			this.#ui.requestRender();
		};
		this.#scroll = new ScrollView([], { height: 1, followTail: true, anchor: "start", scrollbar: "never" });
		this.#overlayScroll = new ScrollView([], { height: 1, followTail: false, anchor: "start", scrollbar: "never" });
		this.#unsubscribe = engine.subscribe((event) => {
			if (event.type === "completed" && this.#overlay === null) this.#overlay = "report";
			if (event.type === "stopped") this.#setFlash("Session stopped.", true);
			if (event.type === "notice") this.#setFlash(event.text, event.level === "error");
			this.#ui.requestRender();
		});
		this.#ticker = setInterval(() => {
			const running = engine.phase === "discussion" || engine.phase === "reporting";
			if (engine.current || running || this.#flash) this.#ui.requestRender();
		}, 120);
	}

	dispose(): void {
		this.#unsubscribe();
		clearInterval(this.#ticker);
		clearTimeout(this.#flashTimer);
		this.#ticker = undefined;
		this.#flashTimer = undefined;
	}

	handleInput(data: string): void {
		if (this.#overlay) {
			this.#handleOverlayInput(data);
			return;
		}
		if (matchesKey(data, "ctrl+c")) {
			this.#engine.stop();
			this.#callbacks.onQuit();
			return;
		}
		if (matchesKey(data, "ctrl+q")) {
			this.#overlay = "confirm";
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+n")) {
			this.#openOverlay("notes");
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			this.#openOverlay("report");
			return;
		}
		if (matchesKey(data, "ctrl+g")) {
			this.#openOverlay("details");
			return;
		}
		if (matchesKey(data, "ctrl+t")) {
			this.#openThoughts();
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			void this.#export();
			return;
		}
		if (
			matchesKey(data, "pageUp") ||
			matchesKey(data, "pageDown") ||
			matchesKey(data, "shift+up") ||
			matchesKey(data, "shift+down")
		) {
			this.#scroll.handleScrollKey(data);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "tab")) {
			this.#rosterFocus = !this.#rosterFocus;
			this.#editor.focused = !this.#rosterFocus;
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.#rosterFocus = !this.#rosterFocus;
			this.#editor.focused = !this.#rosterFocus;
			this.#ui.requestRender();
			return;
		}
		if (this.#rosterFocus) {
			if (matchesKey(data, "home") || matchesKey(data, "end")) {
				this.#scroll.handleScrollKey(data);
				this.#ui.requestRender();
				return;
			}
			if (matchesKey(data, "up") || data === "k") {
				this.#selected = Math.max(0, this.#selected - 1);
				this.#ui.requestRender();
				return;
			}
			if (matchesKey(data, "down") || data === "j") {
				this.#selected = Math.min(this.#config.participants.length - 1, this.#selected + 1);
				this.#ui.requestRender();
				return;
			}
			if (matchesKey(data, "enter")) {
				this.#openOverlay("details");
				return;
			}
			if (data === "m") return this.#openOverlay("notes");
			if (data === "r") return this.#openOverlay("report");
			if (data === "n") return this.#openOverlay("notes");
			if (data === "t") return this.#openThoughts();
			if (data === "q") {
				this.#overlay = "confirm";
				this.#ui.requestRender();
			}
			return;
		}
		this.#editor.handleInput(data);
		this.#ui.requestRender();
	}

	#handleOverlayInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			this.#engine.stop();
			this.#callbacks.onQuit();
			return;
		}
		if (this.#overlay === "confirm") {
			if (data === "r" || matchesKey(data, "enter")) {
				this.#engine.stop();
				this.#callbacks.onReturnToSetup();
				return;
			}
			if (data === "q") {
				this.#engine.stop();
				this.#callbacks.onQuit();
				return;
			}
			if (matchesKey(data, "escape") || data === "n") {
				this.#overlay = null;
				this.#ui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "escape") || (this.#overlay === "notes" && matchesKey(data, "ctrl+n")) || (this.#overlay === "report" && matchesKey(data, "ctrl+r")) || (this.#overlay === "thoughts" && matchesKey(data, "ctrl+t"))) {
			this.#overlay = null;
			this.#ui.requestRender();
			return;
		}
		if (this.#overlay === "thoughts") {
			if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
				this.#cycleThoughts(-1);
				return;
			}
			if (matchesKey(data, "right") || matchesKey(data, "tab")) {
				this.#cycleThoughts(1);
				return;
			}
		}
		if (this.#overlay === "details" && data === "t") {
			const participant = this.#config.participants[this.#selected];
			if (participant) this.#openThoughts(participant.id);
			return;
		}
		if (
			matchesKey(data, "up") ||
			matchesKey(data, "down") ||
			matchesKey(data, "pageUp") ||
			matchesKey(data, "pageDown") ||
			matchesKey(data, "home") ||
			matchesKey(data, "end")
		) {
			this.#overlayScroll.handleScrollKey(data);
			this.#ui.requestRender();
		}
	}

	#speakerIds(): string[] {
		const ids = this.#config.participants.map((participant) => participant.id);
		if (this.#config.mom) ids.push("mom");
		return ids;
	}

	#openThoughts(participantId?: string): void {
		const currentId = this.#engine.current?.participantId;
		const targetId =
			participantId ??
			(this.#rosterFocus ? this.#config.participants[this.#selected]?.id : currentId) ??
			this.#config.participants[this.#selected]?.id ??
			(this.#config.mom ? "mom" : undefined);
		if (!targetId) {
			this.#setFlash("No speaker selected.", true);
			return;
		}
		this.#thoughtsSpeakerId = targetId;
		if (targetId !== "mom") {
			const index = this.#config.participants.findIndex((p) => p.id === targetId);
			if (index >= 0) this.#selected = index;
		}
		this.#thoughtsCache = null;
		this.#overlay = "thoughts";
		this.#overlayScroll.scrollToTop();
		this.#ui.requestRender();
	}

	#cycleThoughts(direction: number): void {
		const ids = this.#speakerIds();
		if (ids.length === 0) return;
		const current = ids.indexOf(this.#thoughtsSpeakerId ?? "");
		const next = ids[(current + direction + ids.length) % ids.length];
		if (!next) return;
		this.#thoughtsSpeakerId = next;
		if (next !== "mom") {
			const index = this.#config.participants.findIndex((p) => p.id === next);
			if (index >= 0) this.#selected = index;
		}
		this.#thoughtsCache = null;
		this.#overlayScroll.scrollToTop();
		this.#ui.requestRender();
	}

	#openOverlay(overlay: Exclude<Overlay, null>): void {
		if (overlay === "notes" && !this.#engine.notes) {
			this.#setFlash("No minutes recorded yet.", true);
			return;
		}
		if (overlay === "report" && !this.#engine.report) {
			this.#setFlash("No report drafted yet.", true);
			return;
		}
		this.#overlay = overlay;
		this.#overlayScroll.scrollToTop();
		this.#ui.requestRender();
	}

	#setFlash(text: string, error: boolean): void {
		this.#flash = { text, error };
		clearTimeout(this.#flashTimer);
		this.#flashTimer = setTimeout(() => {
			this.#flash = null;
			this.#flashTimer = undefined;
			this.#ui.requestRender();
		}, 5200);
	}

	async #export(): Promise<void> {
		const engine = this.#engine;
		const lines: string[] = [];
		lines.push(`# ${this.#config.topic.split("\n")[0] || "Multi-agent discussion"}`);
		lines.push("");
		lines.push(`- Mode: ${engine.phase}`);
		lines.push(`- Rounds: ${engine.round}`);
		lines.push(`- Report version: ${engine.reportVersion}`);
		lines.push(`- Elapsed: ${humanDuration(engine.elapsedMs)}`);
		lines.push("");
		lines.push("## Participants");
		for (const participant of this.#config.participants) {
			const runtime = engine.runtime.get(participant.id);
			const flags: string[] = [];
			if (runtime?.quorum) flags.push("quorum");
			if (runtime?.approved) flags.push("approved");
			lines.push(
				`- ${participant.name} — ${participant.provider}/${participant.modelId} (thinking: ${participant.thinking})${flags.length ? ` [${flags.join(", ")}]` : ""}`,
			);
		}
		if (this.#config.mom) lines.push(`- ${this.#config.mom.name} — ${this.#config.mom.provider}/${this.#config.mom.modelId} (Minutes writer)`);
		lines.push("");
		lines.push("## Transcript");
		for (const message of engine.messages) {
			lines.push("");
			lines.push(`### ${message.authorName} — ${KIND_LABEL[message.kind] ?? message.kind}`);
			lines.push("");
			if (message.thinking) {
				lines.push("> **Private reasoning** (visible only to you; never shared with other agents)");
				lines.push("");
				for (const line of message.thinking.split("\n")) lines.push(`> ${line}`);
				lines.push("");
			}
			lines.push(message.content);
		}
		if (engine.notes) {
			lines.push("");
			lines.push("## Private Minutes");
			lines.push("");
			lines.push(engine.notes);
		}
		if (engine.report) {
			lines.push("");
			lines.push(`## Final Report (v${engine.reportVersion})`);
			lines.push("");
			lines.push(engine.report);
		}
		const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const path = join(process.cwd(), `andron-${slugify(this.#config.topic)}-${stamp}.md`);
		try {
			await writeFile(path, `${lines.join("\n")}\n`, "utf8");
			this.#setFlash(`Saved ${path}`, false);
		} catch (error) {
			this.#setFlash(`Export failed: ${error instanceof Error ? error.message : String(error)}`, true);
		}
		this.#ui.requestRender();
	}

	#phaseChip(): string {
		const phase = this.#engine.phase;
		const label = PHASE_LABEL[phase] ?? phase;
		const color: "success" | "error" | "warning" | "accent" =
			phase === "completed" ? "success" : phase === "stopped" ? "error" : phase === "reporting" ? "warning" : "accent";
		const glyph = phase === "completed" ? "●" : phase === "stopped" ? "○" : spinnerGlyph();
		return theme.fg(color, `${glyph} ${label}`);
	}

	render(width: number): readonly string[] {
		const rows = Math.max(12, this.#ui.terminal.rows);
		if (this.#overlay) return this.#renderOverlay(width, rows);

		const editorLines = this.#editor.render(width).map((line) => truncateToWidth(line, width));
		const flashLine = this.#flash ? 1 : 0;
		const headerLines = this.#renderHeader(width);
		const bodyHeight = Math.max(3, rows - headerLines.length - 2 - editorLines.length - flashLine);
		const body = this.#renderBody(width, bodyHeight);
		const hints = this.#renderHints(width);
		const lines = [...headerLines, ...body, ...editorLines, flashLine ? this.#flashLine(width) : "", hints];
		return lines.slice(0, rows).map((line) => truncateToWidth(line, width));
	}

	#renderHeader(width: number): string[] {
		const engine = this.#engine;
		const quorum = this.#config.participants.filter((p) => engine.runtime.get(p.id)?.quorum === true).length;
		const usage = engine.totalUsage;
		const left = [
			theme.fg("accent", theme.bold("◈ ANDRON")),
			this.#phaseChip(),
			theme.fg("muted", `round ${Math.max(1, engine.round)}`),
			theme.fg("muted", `quorum ${quorum}/${this.#config.participants.length}`),
		];
		if (engine.reportVersion > 0) left.push(theme.fg("muted", `report v${engine.reportVersion}`));
		const right = theme.fg(
			"dim",
			`${humanDuration(engine.elapsedMs)} · ${humanTokens(usage.total)} tok · ${humanCost(usage.cost)}`,
		);
		const maxScroll = this.#scroll.getMaxScrollOffset();
		const scrollOffset = this.#scroll.getScrollOffset();
		const scrolled = maxScroll > 0 && scrollOffset < maxScroll ? theme.fg("warning", ` · ↑ ${maxScroll - scrollOffset} rows`) : "";
		const leftText = left.join(theme.fg("dim", " · "));
		const gap = Math.max(1, width - visibleWidth(leftText) - visibleWidth(right) - visibleWidth(scrolled));
		const first = `${leftText}${" ".repeat(gap)}${right}${scrolled}`;
		const topics = engine.config.topic.split("\n")[0] ?? "";
		const second = theme.fg("dim", truncateToWidth(`  ${topics}`, width));
		return [truncateToWidth(first, width), second];
	}

	#renderBody(width: number, height: number): string[] {
		const wide = width >= 96;
		if (!wide) return this.#renderCompactBody(width, height);
		const rosterWidth = Math.max(30, Math.min(44, Math.floor(width * 0.32)));
		const transcriptWidth = Math.max(20, width - rosterWidth - 1);
		const roster = this.#renderRoster(rosterWidth, height);
		const transcript = this.#transcriptView(transcriptWidth, height);
		const out: string[] = [];
		for (let index = 0; index < height; index++) {
			const left = roster[index] ?? "";
			const right = transcript[index] ?? "";
			out.push(`${padRight(left, rosterWidth)}${theme.fg("borderMuted", "│")}${truncateToWidth(right, transcriptWidth)}`);
		}
		return out;
	}

	#renderCompactBody(width: number, height: number): string[] {
		const out: string[] = [];
		const engine = this.#engine;
		for (let index = 0; index < this.#config.participants.length; index++) {
			const participant = this.#config.participants[index];
			if (!participant) continue;
			const runtime = engine.runtime.get(participant.id);
			const active = engine.current?.participantId === participant.id;
			const glyph = active ? spinnerGlyph() : runtime?.status === "error" ? "✕" : runtime?.approved ? "●" : runtime?.quorum ? "◉" : "○";
			const name = theme.fg(colorFor(index), participant.name);
			const meta = theme.fg("dim", participant.modelId);
			const badge = runtime?.approved ? theme.fg("success", " approved") : runtime?.quorum ? theme.fg("success", " Q") : "";
			const line = `${active ? theme.fg("accent", glyph) : theme.fg("muted", glyph)} ${name} ${meta}${badge}`;
			out.push(active ? theme.bgFill("selectedBg", padRight(truncateToWidth(line, width), width)) : truncateToWidth(line, width));
			if (out.length >= 4) break;
		}
		out.push(rule(theme, "", width));
		const remaining = Math.max(1, height - out.length);
		out.push(...this.#transcriptView(width, remaining));
		return out.slice(0, height);
	}

	#renderRoster(width: number, height: number): string[] {
		const engine = this.#engine;
		const lines: string[] = [];
		const quorum = this.#config.participants.filter((p) => engine.runtime.get(p.id)?.quorum === true).length;
		lines.push(rule(theme, "PARTICIPANTS", width));
		lines.push(
			fitLeft(
				`${theme.fg("muted", `${quorum}/${this.#config.participants.length} quorum`)} ${theme.fg("dim", `· ${humanTokens(engine.totalUsage.total)} tok`)}`,
				width,
			),
		);
		for (let index = 0; index < this.#config.participants.length; index++) {
			const participant = this.#config.participants[index];
			if (!participant) continue;
			const runtime = engine.runtime.get(participant.id);
			const active = engine.current?.participantId === participant.id;
			const selected = this.#rosterFocus && index === this.#selected;
			const marker = active ? theme.fg("accent", "▸") : selected ? theme.fg("accent", "›") : " ";
			const glyph = this.#statusGlyph(participant.id, runtime, active);
			const name = active ? theme.fg("accent", theme.bold(participant.name)) : theme.fg(colorFor(index), participant.name);
			const badge = this.#consensusBadge(participant.id, runtime);
			const first = fitLeft(`${marker}${glyph} ${name}${badge}`, width);
			const meta = theme.fg("dim", `    ${participant.modelId} · ${this.#engine.effectiveThinking(participant)}`);
			const usage = runtime && runtime.usage.turns > 0 ? theme.fg("dim", ` · ${humanTokens(runtime.usage.total)} tok`) : "";
			const second = fitLeft(`${meta}${usage}`, width);
			if (active) {
				lines.push(theme.bgFill("selectedBg", padRight(first, width)));
				lines.push(theme.bgFill("selectedBg", padRight(second, width)));
			} else {
				lines.push(first, second);
			}
		}
		lines.push("");
		lines.push(rule(theme, "MINUTES", width));
		const mom = this.#config.mom;
		if (mom) {
			const active = engine.current?.participantId === "mom";
			const glyph = active ? spinnerGlyph() : engine.report ? "●" : engine.notes ? "◉" : "○";
			const meta = engine.report
				? `report v${engine.reportVersion}`
				: engine.notes
					? `notes · ${engine.notesHistory.length} round(s)`
					: "waiting";
			const first = `${active ? theme.fg("accent", glyph) : theme.fg("muted", glyph)} ${theme.fg("success", mom.name)}`;
			lines.push(fitLeft(first, width));
			lines.push(fitLeft(theme.fg("dim", `    ${mom.provider}/${mom.modelId} · ${meta}`), width));
		} else {
			lines.push(theme.fg("dim", "    not assigned"));
		}
		lines.push("");
		const hint = this.#rosterFocus
			? hintLine(theme, [["↑↓", "select"], ["enter", "details"], ["t", "log"], ["n", "notes"], ["r", "report"], ["tab", "editor"]], width)
			: hintLine(theme, [["tab", "roster"], ["ctrl+n", "notes"], ["ctrl+r", "report"]], width);
		lines.push(hint);
		while (lines.length < height) lines.push("");
		return lines.slice(0, height).map((line) => truncateToWidth(line, width));
	}

	#statusGlyph(participantId: string, runtime: ParticipantRuntime | undefined, active: boolean): string {
		if (active) {
			const spinning = spinnerGlyph();
			return theme.fg("accent", spinning);
		}
		if (runtime?.status === "error") return theme.fg("error", "✕");
		if (runtime?.status === "speaking") return theme.fg("accent", "▸");
		if (this.#engine.approved.has(participantId)) return theme.fg("success", "●");
		if (runtime?.quorum) return theme.fg("success", "◉");
		return theme.fg("muted", "○");
	}

	#consensusBadge(participantId: string, runtime: ParticipantRuntime | undefined): string {
		if (!runtime) return "";
		const badges: string[] = [];
		if (this.#engine.approved.has(participantId)) badges.push(theme.fg("success", "✓ report"));
		if (runtime.quorum === true) badges.push(theme.fg("success", "Q"));
		else if (runtime.quorum === false) badges.push(theme.fg("muted", "—"));
		return badges.length ? `  ${badges.join(" ")}` : "";
	}

	#transcriptView(width: number, height: number): string[] {
		const key = `${width}:${this.#engine.messages.length}:${this.#engine.partial.length}:${this.#engine.current?.participantId ?? ""}:${this.#engine.partialThinking.length}:${this.#engine.reportVersion}`;
		if (!this.#transcriptCache || this.#transcriptCache.key !== key) {
			const lines = this.#composeTranscript(width);
			this.#transcriptCache = { key, lines };
			this.#scroll.setLines(lines);
		}
		this.#scroll.setHeight(height);
		return this.#scroll.render(width).map((line) => truncateToWidth(line, width));
	}

	#composeTranscript(width: number): string[] {
		const engine = this.#engine;
		const lines: string[] = [];
		for (let index = 0; index < engine.messages.length; index++) {
			const message = engine.messages[index];
			if (!message) continue;
			const cached = this.#blockCache.get(message.id);
			if (cached && cached.width === width) {
				lines.push(...cached.lines);
			} else {
				const block = this.#renderMessage(message, width);
				this.#blockCache.set(message.id, { width, lines: block });
				lines.push(...block);
			}
			lines.push("");
		}
		const current = engine.current;
		if (current) {
			const participantIndex = this.#config.participants.findIndex((p) => p.id === current.participantId);
			const participant = this.#config.participants[participantIndex];
			const name = participant?.name ?? engine.config.mom?.name ?? "Assistant";
			const color = participantIndex >= 0 ? colorFor(participantIndex) : "success";
			const hasText = engine.partial.length > 0;
			const header = `${theme.fg("accent", spinnerGlyph())} ${theme.fg(color, theme.bold(name))} ${theme.fg("muted", hasText ? "responding" : "thinking…")}`;
			lines.push(truncateToWidth(header, width));
			if (engine.partialThinking) {
				const thinkingKey = `${width}:${engine.partialThinking}`;
				if (!this.#liveThinkingCache || this.#liveThinkingCache.key !== thinkingKey) {
					this.#liveThinkingCache = { key: thinkingKey, lines: this.#thinkingLines(engine.partialThinking, width) };
				}
				lines.push(...this.#liveThinkingCache.lines);
			}
			if (hasText) {
				const textKey = `${width}:${engine.partial}`;
				if (!this.#partialCache || this.#partialCache.key !== textKey) {
					const markdown = new Markdown(`${engine.partial}▌`, 1, 0, getMarkdownTheme()).render(width);
					this.#partialCache = { key: textKey, lines: markdown.map((line) => truncateToWidth(line, width)) };
				}
				lines.push(...this.#partialCache.lines);
			}
		}
		if (lines.length === 0) {
			lines.push(theme.fg("dim", "Waiting for the first response…"));
			lines.push("");
			lines.push(theme.fg("dim", "Type below to steer at any time. Tab focuses the participant roster."));
		}
		return lines;
	}

	#renderMessage(message: TranscriptMessage, width: number): string[] {
		const participantIndex = this.#config.participants.findIndex((p) => p.id === message.authorId);
		const color =
			message.role === "system"
				? "dim"
				: message.role === "user"
					? "accent"
					: message.role === "mom"
						? "success"
						: colorFor(Math.max(0, participantIndex));
		const name = message.role === "user" ? "You" : message.authorName;
		const label = KIND_LABEL[message.kind] ?? message.kind;
		const quorum =
			message.quorum === true ? theme.fg("success", " · Q") : message.quorum === false ? theme.fg("dim", " · no Q") : "";
		const header = `${theme.fg(color, theme.bold(name))} ${theme.fg("dim", `· ${label} · ${timestamp(message.timestamp)}`)}${quorum}`;
		const thinking = message.thinking ? this.#thinkingLines(message.thinking, width) : [];
		const markdown = new Markdown(message.content, 1, 0, getMarkdownTheme()).render(width);
		return [
			truncateToWidth(header, width),
			...thinking,
			...markdown.map((line) => truncateToWidth(line, width)),
		];
	}

	#thinkingLines(text: string, width: number): string[] {
		const label = `  ${theme.fg("thinkingText", "✻ thinking")} ${theme.fg("dim", `· ${text.length} chars · private`)}`;
		const body = wrapTextWithAnsi(text, Math.max(10, width - 4)).map((line) =>
			theme.fg("dim", `  ${line}`),
		);
		return [truncateToWidth(label, width), ...body];
	}

	#renderHints(width: number): string {
		const pairs: Array<readonly [string, string]> = [
			["tab", "roster"],
			["pgup/pgdn", "scroll"],
			["ctrl+t", "log"],
			["ctrl+n", "minutes"],
			["ctrl+r", "report"],
			["ctrl+s", "export"],
			["ctrl+q", "menu"],
		];
		return hintLine(theme, pairs, width);
	}

	#flashLine(width: number): string {
		if (!this.#flash) return "";
		return truncateToWidth(theme.fg(this.#flash.error ? "error" : "success", `  ${this.#flash.text}`), width);
	}

	#renderOverlay(width: number, rows: number): readonly string[] {
		if (this.#overlay === "confirm") {
			const running = this.#engine.phase === "discussion" || this.#engine.phase === "reporting";
			const lines = [
				theme.fg("text", running ? "The discussion is still running." : "This session has finished."),
				"",
				`${theme.fg("accent", "r")} ${theme.fg("muted", running ? "stop and return to sessions" : "return to sessions")}`,
				`${theme.fg("accent", "q")} ${theme.fg("muted", "quit andron")}`,
				`${theme.fg("accent", "esc")} ${theme.fg("muted", "cancel")}`,
			];
			return modalFrame(running ? "STOP SESSION?" : "SESSION MENU", lines, width, rows);
		}
		if (this.#overlay === "details") return this.#renderDetails(width, rows);
		if (this.#overlay === "thoughts") return this.#renderThoughts(width, rows);
		const engine = this.#engine;
		const isReport = this.#overlay === "report";
		const text = isReport ? engine.report : engine.notes;
		const title = isReport ? `REPORT v${engine.reportVersion}` : `PRIVATE MINUTES · ${engine.notesHistory.length} ROUND(S)`;
		const key = `${isReport ? "r" : "n"}:${width}:${text.length}`;
		if (!this.#overlayCache || this.#overlayCache.key !== key) {
			const rendered = new Markdown(text, 2, 0, getMarkdownTheme()).render(Math.max(10, width - 4));
			this.#overlayCache = { key, lines: rendered };
			this.#overlayScroll.setLines(rendered);
		}
		const bodyHeight = Math.max(3, rows - 4);
		this.#overlayScroll.setHeight(bodyHeight);
		const body = this.#overlayScroll.render(width);
		const hints = hintLine(theme, [["↑↓/pg", "scroll"], ["esc", "back"]], width);
		return [
			truncateToWidth(`${theme.fg("accent", theme.bold("◈ ANDRON"))} ${theme.fg("muted", title)}`, width),
			theme.fg("borderMuted", "─".repeat(width)),
			...body.map((line) => truncateToWidth(line, width)),
			hints,
		].slice(0, rows);
	}

	#renderThoughts(width: number, rows: number): readonly string[] {
		const engine = this.#engine;
		const speakerId = this.#thoughtsSpeakerId;
		const isMom = speakerId === "mom";
		const participant = isMom
			? undefined
			: (this.#config.participants.find((p) => p.id === speakerId) ?? this.#config.participants[this.#selected]);
		if (!isMom && !participant) {
			return modalFrame("AGENT LOG", [theme.fg("dim", "No speaker selected.")], width, rows);
		}
		const speakerKey = isMom ? "mom" : participant!.id;
		const liveHere = engine.current?.participantId === speakerKey;
		const key = `${speakerKey}:${width}:${engine.messages.length}:${engine.notesHistory.length}:${engine.reportHistory.length}:${liveHere ? engine.partialThinking.length : -1}:${liveHere ? engine.partial.length : -1}`;
		if (!this.#thoughtsCache || this.#thoughtsCache.key !== key) {
			const lines = isMom ? this.#momLogLines(width) : this.#participantLogLines(participant!, width);
			if (liveHere) lines.push(...this.#liveLogLines(width));
			if (lines.length === 0) {
				lines.push(
					theme.fg("dim", `  Nothing emitted by ${isMom ? (this.#config.mom?.name ?? "Minutes") : participant!.name} yet.`),
					"",
					theme.fg("dim", "  Reasoning summaries appear only when the model and thinking level provide them."),
				);
			}
			this.#thoughtsCache = { key, lines };
			this.#overlayScroll.setLines(lines);
		}
		const bodyHeight = Math.max(3, rows - 4);
		this.#overlayScroll.setHeight(bodyHeight);
		const body = this.#overlayScroll.render(width);
		const name = isMom ? (this.#config.mom?.name ?? "Minutes") : participant!.name;
		const meta = isMom
			? "writer · notes and report versions"
			: `${participant!.modelId} · ${engine.effectiveThinking(participant!)}`;
		const header = truncateToWidth(
			`${theme.fg("accent", theme.bold("◈ ANDRON"))} ${theme.fg("muted", `AGENT LOG · ${name}`)} ${theme.fg("dim", `· ${meta}`)}`,
			width,
		);
		return [
			header,
			theme.fg("borderMuted", "─".repeat(width)),
			...body.map((line) => truncateToWidth(line, width)),
			hintLine(theme, [["esc", "back"], ["←→", "switch speaker"], ["↑↓/pg", "scroll"]], width),
		].slice(0, rows);
	}

	#participantLogLines(participant: ParticipantConfig, width: number): string[] {
		const lines: string[] = [];
		for (const message of this.#engine.messages) {
			if (message.authorId !== participant.id) continue;
			const quorum =
				message.quorum === true ? theme.fg("success", " · Q") : message.quorum === false ? theme.fg("dim", " · no Q") : "";
			const label = `${theme.fg("thinkingText", "✻")} ${theme.fg("muted", KIND_LABEL[message.kind] ?? message.kind)} ${theme.fg("dim", `· ${timestamp(message.timestamp)}`)}${quorum}`;
			lines.push(truncateToWidth(label, width));
			if (message.thinking) lines.push(...this.#reasoningBody(message.thinking, width));
			if (message.content.trim()) {
				const markdown = new Markdown(message.content, 2, 0, getMarkdownTheme()).render(width);
				lines.push(...markdown.map((line) => truncateToWidth(line, width)));
			}
			lines.push("");
		}
		return lines;
	}

	#momLogLines(width: number): string[] {
		const engine = this.#engine;
		const entries: Array<{ at: number; label: string; text: string }> = [];
		for (const note of engine.notesHistory) {
			entries.push({ at: note.timestamp ?? 0, label: `notes · round ${note.round}`, text: note.text });
		}
		if (entries.length === 0 && engine.notes) {
			entries.push({ at: engine.startedAt, label: `notes · round ${Math.max(1, engine.round)}`, text: engine.notes });
		}
		for (const report of engine.reportHistory) {
			entries.push({
				at: report.timestamp,
				label: `report v${report.version}${report.after ? ` · after ${report.after}` : ""}`,
				text: report.text,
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
			lines.push("");
		}
		return lines;
	}

	#liveLogLines(width: number): string[] {
		const engine = this.#engine;
		const kind = engine.current?.kind ?? "turn";
		const hasText = engine.partial.length > 0;
		const lines = [
			truncateToWidth(
				`${theme.fg("accent", spinnerGlyph())} ${theme.fg("muted", `live · ${KIND_LABEL[kind] ?? kind}`)} ${theme.fg("dim", hasText ? "responding" : "thinking…")}`,
				width,
			),
		];
		if (engine.partialThinking) lines.push(...this.#reasoningBody(engine.partialThinking, width));
		if (hasText) {
			const markdown = new Markdown(`${engine.partial}▌`, 2, 0, getMarkdownTheme()).render(width);
			lines.push(...markdown.map((line) => truncateToWidth(line, width)));
		}
		lines.push("");
		return lines;
	}

	#reasoningBody(text: string, width: number): string[] {
		return wrapTextWithAnsi(text, Math.max(10, width - 4)).map((line) =>
			truncateToWidth(theme.fg("thinkingText", `  ${line}`), width),
		);
	}

	#renderDetails(width: number, rows: number): readonly string[] {
		const participant = this.#config.participants[this.#selected];
		const engine = this.#engine;
		if (!participant) return modalFrame("PARTICIPANT", [theme.fg("dim", "No participant selected.")], width, rows);
		const runtime = engine.runtime.get(participant.id);
		const lines: string[] = [];
		lines.push(`${theme.fg("muted", "model")}     ${participant.provider}/${participant.modelId}`);
		lines.push(`${theme.fg("muted", "thinking")}  ${participant.thinking}`);
		lines.push(`${theme.fg("muted", "status")}    ${runtime?.status ?? "idle"}`);
		lines.push(`${theme.fg("muted", "quorum")}    ${runtime?.quorum === true ? "yes" : runtime?.quorum === false ? "no" : "—"}`);
		lines.push(`${theme.fg("muted", "report")}    ${engine.approved.has(participant.id) ? "approved" : "not approved"}`);
		lines.push("");
		lines.push(`${theme.fg("muted", "turns")}     ${runtime?.usage.turns ?? 0}`);
		lines.push(`${theme.fg("muted", "tokens")}    ${humanTokens(runtime?.usage.total ?? 0)}`);
		lines.push(`${theme.fg("muted", "cost")}      ${humanCost(runtime?.usage.cost ?? 0)}`);
		if (runtime?.error) {
			lines.push("");
			lines.push(theme.fg("error", runtime.error));
		}
		lines.push("");
		lines.push(hintLine(theme, [["esc", "back"], ["t", "log"]], modalInnerWidth(width)));
		return modalFrame(participant.name.toUpperCase(), lines, width, rows);
	}

	invalidate(): void {
		this.#editor.invalidate?.();
		this.#scroll.invalidate();
	}
}

function fitLeft(text: string, width: number): string {
	return padRight(truncateToWidth(text, width), width);
}
