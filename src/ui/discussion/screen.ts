import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	Editor,
	getEditorTheme,
	getMarkdownTheme,
	Markdown,
	matchesKey,
	routeSgrMouseInput,
	ScrollView,
	theme,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
} from "@oh-my-pi/pi-tui";
import type { DiscussionEngine } from "../../core/engine.ts";
import { buildSessionMarkdown } from "../../core/export.ts";
import type { FileMutation } from "../../core/tools.ts";
import {
	MESSAGE_KIND_LABELS,
	PARTICIPANT_COLORS,
	type ParticipantRuntime,
	type SessionConfig,
	type TranscriptMessage,
} from "../../core/types.ts";
import { humanCost, humanDuration, humanTokens, hintLine, padRight, rule, spinnerGlyph } from "../components/chrome.ts";
import {
	liveLogLines,
	momLogLines,
	participantLogLines,
	thinkingLines,
	timestamp,
} from "./agent-log.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";
import { transcriptToolCallLines } from "./tool-call.ts";
import type { ShellApprovalRequest } from "../../adapters/tools/shell.ts";
import { HtmlFormDialog } from "@oh-my-pi/pi-tui/html-form/dialog";
import { parseHtmlForm } from "@oh-my-pi/pi-tui/html-form/parse";
import type { ApprovalBroker } from "./approval.ts";
import type { AskBroker } from "./ask.ts";

export interface DiscussionCallbacks {
	onReturnToSetup(): void;
	onQuit(): void;
}

export interface DiscussionArtifacts {
	dir: string;
	warning?: () => string | null;
}

type Overlay = "notes" | "report" | "details" | "confirm" | "thoughts" | null;

const PHASE_LABEL: Record<string, string> = {
	setup: "setup",
	discussion: "discussion",
	reporting: "reporting",
	completed: "complete",
	stopped: "stopped",
};

function colorFor(participantIndex: number): (typeof PARTICIPANT_COLORS)[number] {
	return PARTICIPANT_COLORS[participantIndex % PARTICIPANT_COLORS.length] ?? "subagent1";
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || "session";
}

/** Keep control characters from spoofing the approval modal; printable text is unchanged. */
function displaySafe(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f]/g, (character) => {
		const code = character.charCodeAt(0).toString(16).padStart(2, "0");
		return `\\x${code}`;
	});
}

const MAX_VISIBLE_FILES = 8;

interface FileGroup {
	path: string;
	count: number;
	additions: number;
	deletions: number;
	lastAt: number;
	lastAgentId: string | undefined;
}

/** Newest-first path groups; each path keeps its latest agent/time and total counts. */
function groupFileMutations(mutations: readonly FileMutation[]): FileGroup[] {
	const groups = new Map<string, FileGroup>();
	const ordered: FileGroup[] = [];
	for (let index = mutations.length - 1; index >= 0; index--) {
		const mutation = mutations[index];
		if (!mutation) continue;
		let group = groups.get(mutation.path);
		if (!group) {
			group = {
				path: mutation.path,
				count: 0,
				additions: 0,
				deletions: 0,
				lastAt: mutation.at,
				lastAgentId: mutation.agentId,
			};
			groups.set(mutation.path, group);
			ordered.push(group);
		}
		group.count++;
		group.additions += mutation.additions;
		group.deletions += mutation.deletions;
	}
	return ordered.sort((left, right) => right.lastAt - left.lastAt || left.path.localeCompare(right.path));
}

/** Preserve the filename while trimming a path from the left to the given width. */
function truncatePathLeft(path: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(path) <= width) return path;
	if (width === 1) return "…";
	const characters = Array.from(path);
	let tail = "";
	let used = 0;
	for (let index = characters.length - 1; index >= 0; index--) {
		const character = characters[index];
		if (character === undefined) continue;
		const characterWidth = visibleWidth(character);
		if (used + characterWidth > width - 1) break;
		tail = `${character}${tail}`;
		used += characterWidth;
	}
	return `…${tail}`;
}

/** Rows moved by one vertical wheel notch. */
export const WHEEL_SCROLL_LINES = 3;

/**
 * Apply one wheel notch to a scroll view. Transcript callers restore tail-follow
 * once the viewport is back at the bottom; overlays keep their own anchoring.
 */
export function scrollViewByWheel(view: ScrollView, wheel: -1 | 1, followTail: boolean): void {
	view.setScrollOffset(view.getScrollOffset() + wheel * WHEEL_SCROLL_LINES);
	if (followTail) view.setFollowTail(view.getScrollOffset() >= view.getMaxScrollOffset());
}

export class DiscussionScreen implements Component {
	#ui: TUI;
	#engine: DiscussionEngine;
	#config: SessionConfig;
	#callbacks: DiscussionCallbacks;
	#artifacts: DiscussionArtifacts | undefined;
	#editor: Editor;
	#scroll: ScrollView;
	#overlayScroll: ScrollView;
	#overlay: Overlay = null;
	#rosterFocus = false;
	#selected = 0;
	#thoughtsSpeakerId: string | null = null;
	#thoughtsCache: { key: string; lines: readonly string[] } | null = null;
	#blockCache = new Map<number, { width: number; lines: string[] }>();
	#liveBlockCache = new Map<string, string[]>();
	#transcriptCache: { key: string; lines: string[] } | null = null;
	#overlayCache: { key: string; lines: readonly string[] } | null = null;
	#flash: { text: string; error: boolean } | null = null;
	#unsubscribe: () => void;
	#approval: ApprovalBroker | undefined;
	#approvalUnsubscribe: (() => void) | undefined;
	#ask: AskBroker | undefined;
	#askUnsubscribe: (() => void) | undefined;
	#askDialog: HtmlFormDialog | undefined;
	#askHtml: string | undefined;
	#askReleased = false;
	#ticker: NodeJS.Timeout | undefined = undefined;
	#flashTimer: NodeJS.Timeout | undefined = undefined;

	constructor(
		ui: TUI,
		engine: DiscussionEngine,
		config: SessionConfig,
		callbacks: DiscussionCallbacks,
		artifacts?: DiscussionArtifacts,
		approval?: ApprovalBroker,
		ask?: AskBroker,
	) {
		this.#ui = ui;
		this.#engine = engine;
		this.#config = config;
		this.#callbacks = callbacks;
		this.#artifacts = artifacts;
		this.#approval = approval;
		this.#approvalUnsubscribe = approval?.subscribe(() => this.#ui.requestRender());
		this.#ask = ask;
		this.#askUnsubscribe = ask?.subscribe(() => this.#ui.requestRender());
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
			if (this.#ask?.pending()) {
				this.#ask.resolve(null);
				this.#askReleased = false;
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
			if (event.type === "paused") this.#setFlash("Session paused. alt+p resumes.", false);
			if (event.type === "resumed") this.#setFlash("Session resumed.", false);
			if (event.type === "notice") this.#setFlash(event.text, event.level === "error");
			this.#ui.requestRender();
		});
		this.#ticker = setInterval(() => {
			const running = (engine.phase === "discussion" || engine.phase === "reporting") && !engine.paused;
			if (engine.current || running || this.#flash) this.#ui.requestRender();
		}, 120);
	}

	dispose(): void {
		this.#unsubscribe();
		this.#approvalUnsubscribe?.();
		this.#approvalUnsubscribe = undefined;
		this.#askUnsubscribe?.();
		this.#askUnsubscribe = undefined;
		this.#askDialog?.dispose();
		this.#askDialog = undefined;
		clearInterval(this.#ticker);
		clearTimeout(this.#flashTimer);
		this.#ticker = undefined;
		this.#flashTimer = undefined;
	}

	handleInput(data: string): void {
		if (this.#handleMouseInput(data)) return;
		this.#syncAsk();
		if (this.#ask?.pending()) {
			this.#handleAskInput(data);
			return;
		}
		if (this.#approval?.pending()) {
			this.#handleApprovalInput(data);
			return;
		}
		if (this.#overlay) {
			this.#handleOverlayInput(data);
			return;
		}
		if (matchesKey(data, "ctrl+c")) {
			// A paused session has no in-flight turn to abort; stopping it would
			// make it read-only, so quit without destroying resumability.
			if (!this.#engine.paused) this.#engine.stop();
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
		if (matchesKey(data, "alt+g")) {
			this.#toggleShellGuard();
			return;
		}
		if (matchesKey(data, "alt+p")) {
			this.#togglePause();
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

	/**
	 * Scroll the focused surface with wheel reports. Every parsed SGR report is
	 * consumed, including presses/releases, so no escape sequence can reach the
	 * editor buffer.
	 */
	#handleMouseInput(data: string): boolean {
		return routeSgrMouseInput(data, (event) => {
			if (event.wheel === null) return true;
			if (this.#overlay) {
				scrollViewByWheel(this.#overlayScroll, event.wheel, false);
			} else {
				scrollViewByWheel(this.#scroll, event.wheel, true);
			}
			this.#ui.requestRender();
			return true;
		});
	}

	/** Build the OMP form dialog for the current ask and drop it once answered. */
	#syncAsk(): void {
		const pending = this.#ask?.pending() ?? null;
		if (!pending) {
			const hadAsk = this.#askDialog !== undefined;
			if (this.#askDialog) this.#askDialog.dispose();
			this.#askDialog = undefined;
			this.#askHtml = undefined;
			this.#askReleased = false;
			if (hadAsk) this.#editor.focused = !this.#rosterFocus;
			return;
		}
		if (this.#askDialog && this.#askHtml === pending.html) return;
		this.#askDialog?.dispose();
		this.#askDialog = undefined;
		this.#askHtml = undefined;
		this.#askReleased = false;
		try {
			const form = parseHtmlForm(pending.html);
			this.#askDialog = new HtmlFormDialog(form, {
				tui: this.#ui,
				cwd: process.cwd(),
				onSubmit: (data, notes) => this.#ask?.resolve({ data, notes }),
				onTimeout: (data, notes) => this.#ask?.resolve({ data, notes, timedOut: true }),
				onCancel: () => this.#ask?.resolve(null),
				claimKeys: () => {
					this.#askReleased = false;
					this.#editor.focused = false;
					if (this.#askDialog) this.#askDialog.focused = true;
					this.#ui.requestRender();
				},
				releaseKeys: () => {
					this.#askReleased = true;
					if (this.#askDialog) this.#askDialog.focused = false;
					this.#editor.focused = true;
					this.#ui.requestRender();
				},
			});
			this.#askDialog.focused = true;
			this.#editor.focused = false;
			this.#askHtml = pending.html;
			this.#overlay = null;
		} catch {
			this.#ask?.resolve(null);
		}
	}

	#handleAskInput(data: string): void {
		if (!this.#askDialog) return;
		if (matchesKey(data, "ctrl+c")) {
			this.#ask?.resolve(null);
			this.#engine.stop();
			this.#callbacks.onQuit();
			return;
		}
		if (this.#askReleased) {
			if (matchesKey(data, "tab")) {
				this.#askReleased = false;
				this.#askDialog.focused = true;
				this.#ui.requestRender();
				return;
			}
			if (matchesKey(data, "escape")) {
				this.#ask?.resolve(null);
				this.#ui.requestRender();
				return;
			}
			this.#editor.handleInput(data);
			this.#ui.requestRender();
			return;
		}
		this.#askDialog.handleInput(data);
		this.#ui.requestRender();
	}

	#handleApprovalInput(data: string): void {
		const approval = this.#approval;
		if (!approval) return;
		if (matchesKey(data, "ctrl+c")) {
			approval.resolve("deny");
			this.#engine.stop();
			this.#callbacks.onQuit();
			return;
		}
		if (data === "a") {
			approval.resolve("once");
		} else if (data === "s") {
			approval.resolve("session");
		} else if (data === "d" || matchesKey(data, "escape")) {
			approval.resolve("deny");
		} else {
			return;
		}
		this.#ui.requestRender();
	}

	#handleOverlayInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			// A paused session has no in-flight turn to abort; stopping it would
			// make it read-only, so quit without destroying resumability.
			if (!this.#engine.paused) this.#engine.stop();
			this.#callbacks.onQuit();
			return;
		}
		if (this.#overlay === "confirm") {
			if (data === "r" || matchesKey(data, "enter")) {
				if (!this.#engine.paused) this.#engine.stop();
				this.#callbacks.onReturnToSetup();
				return;
			}
			if (data === "q") {
				if (!this.#engine.paused) this.#engine.stop();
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

	#togglePause(): void {
		const engine = this.#engine;
		if (engine.paused) {
			try {
				void engine.resume();
			} catch (error) {
				this.#setFlash(error instanceof Error ? error.message : String(error), true);
			}
			return;
		}
		engine.pause();
	}

	#toggleShellGuard(): void {
		const approval = this.#approval;
		if (!approval) return;
		const enabled = !approval.guardEnabled();
		approval.setGuard(enabled);
		this.#setFlash(
			enabled
				? "Shell guard enabled: host commands require approval again."
				: "Shell guard disabled: host commands run without approval.",
			!enabled,
		);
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
		const markdown = buildSessionMarkdown({
			config: this.#config,
			phase: engine.phase,
			round: engine.round,
			reportVersion: engine.reportVersion,
			elapsedMs: engine.elapsedMs,
			messages: engine.messages,
			notes: engine.notes,
			report: engine.report,
			notesHistory: engine.notesHistory,
			reportHistory: engine.reportHistory,
			writerAttempts: engine.writerAttempts,
			fileMutations: engine.fileMutations,
			runtime: engine.runtime,
			momUsage: engine.momUsage,
		});
		const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const path = join(process.cwd(), `andron-${slugify(this.#config.topic)}-${stamp}.md`);
		try {
			await writeFile(path, markdown, "utf8");
			this.#setFlash(`Saved ${path}`, false);
		} catch (error) {
			this.#setFlash(`Export failed: ${error instanceof Error ? error.message : String(error)}`, true);
		}
		this.#ui.requestRender();
	}

	#phaseChip(): string {
		const phase = this.#engine.phase;
		if (this.#engine.paused) return theme.fg("warning", "⏸ paused");
		const label = PHASE_LABEL[phase] ?? phase;
		const color: "success" | "error" | "warning" | "accent" =
			phase === "completed" ? "success" : phase === "stopped" ? "error" : phase === "reporting" ? "warning" : "accent";
		const glyph = phase === "completed" ? "●" : phase === "stopped" ? "○" : spinnerGlyph();
		return theme.fg(color, `${glyph} ${label}`);
	}

	render(width: number): readonly string[] {
		const rows = Math.max(12, this.#ui.terminal.rows);
		this.#syncAsk();
		const approval = this.#approval?.pending();
		if (approval) return this.#renderApproval(approval, width, rows);
		if (this.#overlay) return this.#renderOverlay(width, rows);

		const askDialog = this.#askDialog;
		const askLines = askDialog ? askDialog.render(width).map((line) => truncateToWidth(line, width)) : [];
		const askHints = askDialog ? [truncateToWidth(askDialog.keyHints(), width)] : [];
		const editorLines = this.#editor.render(width).map((line) => truncateToWidth(line, width));
		const flashLine = this.#flash ? 1 : 0;
		const headerLines = this.#renderHeader(width);
		const bodyHeight = askDialog
			? Math.max(0, rows - headerLines.length - askLines.length - askHints.length - editorLines.length - 1)
			: Math.max(3, rows - headerLines.length - 2 - editorLines.length - flashLine);
		const body = this.#renderBody(width, bodyHeight);
		const hints = askDialog ? "" : this.#renderHints(width);
		const lines = [
			...headerLines,
			...body,
			...askLines,
			...askHints,
			...editorLines,
			flashLine ? this.#flashLine(width) : "",
			hints,
		];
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
		];
		if (engine.phase === "reporting") {
			left.push(theme.fg("muted", `pass ${engine.reportPass + 1}/${this.#config.settings.maxReportPasses}`));
		}
		left.push(theme.fg("muted", `quorum ${quorum}/${this.#config.participants.length}`));
		if (engine.reportVersion > 0) left.push(theme.fg("muted", `report v${engine.reportVersion}`));
		if (this.#approval && !this.#approval.guardEnabled()) left.push(theme.fg("warning", "shell guard OFF"));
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
			const usage = theme.fg(
				"dim",
				` · ${humanTokens(runtime?.usage.total ?? 0)} tok · ${humanCost(runtime?.usage.cost ?? 0)}`,
			);
			const line = `${active ? theme.fg("accent", glyph) : theme.fg("muted", glyph)} ${name} ${meta}${badge}${usage}`;
			out.push(active ? theme.bgFill("selectedBg", padRight(truncateToWidth(line, width), width)) : truncateToWidth(line, width));
			if (out.length >= 4) break;
		}
		const order = this.#reportingOrderLine(width);
		if (order) out.push(order);
		if (engine.fileMutations.length > 0) {
			const fileCount = groupFileMutations(engine.fileMutations).length;
			const changes = engine.fileMutations.length;
			out.push(
				truncateToWidth(
					theme.fg("dim", `  files ${fileCount} · ${changes} change${changes === 1 ? "" : "s"}`),
					width,
				),
			);
		}
		out.push(rule(theme, "", width));
		const remaining = Math.max(1, height - out.length);
		out.push(...this.#transcriptView(width, remaining));
		return out.slice(0, height);
	}

	#renderRoster(width: number, height: number): string[] {
		const engine = this.#engine;
		const fileGroups = groupFileMutations(engine.fileMutations);
		const hasFiles = fileGroups.length > 0;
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
			const second = fitLeft(meta, width);
			const usage = theme.fg(
				"dim",
				`    ${humanTokens(runtime?.usage.total ?? 0)} tok · ${humanCost(runtime?.usage.cost ?? 0)}`,
			);
			if (active) {
				lines.push(theme.bgFill("selectedBg", padRight(first, width)));
				lines.push(theme.bgFill("selectedBg", padRight(second, width)));
				lines.push(theme.bgFill("selectedBg", padRight(usage, width)));
			} else {
				lines.push(first, second, usage);
			}
		}
		if (engine.phase === "reporting") {
			const order = this.#reportingOrderLine(width);
			if (order) lines.push(order);
		}
		if (!hasFiles) lines.push("");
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
			lines.push(
				fitLeft(
					theme.fg("dim", `    ${humanTokens(engine.momUsage.total)} tok · ${humanCost(engine.momUsage.cost)}`),
					width,
				),
			);
		} else {
			lines.push(theme.fg("dim", "    not assigned"));
		}
		if (!hasFiles) lines.push("");
		if (hasFiles) {
			const budget = Math.max(0, height - lines.length - 1);
			if (budget > 0) lines.push(...this.#fileSectionLines(width, budget, fileGroups));
		}
		const hint = this.#rosterFocus
			? hintLine(theme, [["↑↓", "select"], ["enter", "details"], ["t", "log"], ["n", "notes"], ["r", "report"], ["tab", "editor"]], width)
			: hintLine(theme, [["tab", "roster"], ["ctrl+n", "notes"], ["ctrl+r", "report"]], width);
		lines.push(hint);
		while (lines.length < height) lines.push("");
		return lines.slice(0, height).map((line) => truncateToWidth(line, width));
	}

	#fileSectionLines(width: number, budget: number, groups: readonly FileGroup[]): string[] {
		const lines = [rule(theme, `FILES · ${this.#engine.fileMutations.length}`, width)];
		const rowBudget = Math.max(0, budget - 1);
		const visible = Math.min(MAX_VISIBLE_FILES, rowBudget, groups.length);
		for (let index = 0; index < visible; index++) {
			const group = groups[index];
			if (group) lines.push(this.#fileRow(group, width));
		}
		if (groups.length > visible && rowBudget > visible) {
			lines.push(theme.fg("dim", `  +${groups.length - visible} more file${groups.length - visible === 1 ? "" : "s"}`));
		}
		return lines;
	}

	#fileRow(group: FileGroup, width: number): string {
		const participantIndex = this.#config.participants.findIndex((entry) => entry.id === group.lastAgentId);
		const color = participantIndex >= 0 ? colorFor(participantIndex) : "muted";
		const glyph = participantIndex >= 0 ? "●" : "○";
		const prefix = `${theme.fg(color, glyph)} ${theme.fg("dim", timestamp(group.lastAt))} `;
		const suffix = theme.fg(
			"dim",
			`${group.count > 1 ? ` ×${group.count}` : ""} +${group.additions}/−${group.deletions}`,
		);
		const pathWidth = Math.max(1, width - visibleWidth(prefix) - visibleWidth(suffix));
		const path = theme.fg("text", truncatePathLeft(group.path, pathWidth));
		return fitLeft(`${prefix}${path}${suffix}`, width);
	}

	#reportingOrderLine(width: number): string | null {
		const engine = this.#engine;
		if (engine.phase !== "reporting") return null;
		const momName = this.#config.mom?.name ?? "Minutes";
		const steps: Array<{ id: string; name: string }> = [];
		for (const participant of this.#config.participants) {
			steps.push({ id: "mom", name: momName }, { id: participant.id, name: participant.name });
		}
		const rendered = steps.map((step) =>
			step.id === engine.current?.participantId ? theme.fg("accent", theme.bold(step.name)) : theme.fg("dim", step.name),
		);
		return fitLeft(`  ${rendered.join(theme.fg("dim", " → "))}`, width);
	}

	#statusGlyph(participantId: string, runtime: ParticipantRuntime | undefined, active: boolean): string {
		if (active) {
			const spinning = spinnerGlyph();
			return theme.fg("accent", spinning);
		}
		if (runtime?.status === "error") return theme.fg("error", "✕");
		if (runtime?.status === "speaking") return theme.fg("accent", "▸");
		if (this.#engine.approved.has(participantId)) return theme.fg("success", "●");
		if (runtime?.approvalStale || runtime?.quorumStale) return theme.fg("warning", "◐");
		if (runtime?.quorum) return theme.fg("success", "◉");
		return theme.fg("muted", "○");
	}

	#consensusBadge(participantId: string, runtime: ParticipantRuntime | undefined): string {
		if (!runtime) return "";
		const badges: string[] = [];
		if (this.#engine.approved.has(participantId)) badges.push(theme.fg("success", "✓ report"));
		if (runtime.approvalStale) badges.push(theme.fg("warning", "stale report"));
		if (runtime.quorum === true) badges.push(theme.fg("success", "Q"));
		else if (runtime.quorum === false) badges.push(theme.fg("muted", "—"));
		if (runtime.quorumStale) badges.push(theme.fg("warning", "stale Q"));
		return badges.length ? `  ${badges.join(" ")}` : "";
	}

	#transcriptView(width: number, height: number): string[] {
		const liveTools = this.#engine.liveToolCalls
			.map((call) => `${call.id}:${call.endedAt ?? "running"}:${call.output?.length ?? 0}:${call.error?.length ?? 0}`)
			.join(",");
		const key = `${width}:${this.#engine.messages.length}:${this.#engine.liveBlocks.length}:${this.#engine.partial.length}:${this.#engine.current?.participantId ?? ""}:${this.#engine.partialThinking.length}:${this.#engine.reportVersion}:${liveTools}`;
		if (!this.#transcriptCache || this.#transcriptCache.key !== key) {
			const lines = this.#composeTranscript(width);
			this.#transcriptCache = { key, lines };
			this.#scroll.setLines(lines);
		}
		this.#scroll.setHeight(height);
		return this.#scroll.render(width).map((line) => truncateToWidth(line, width));
	}

	/** Renders a live block once per width/content; keeps streaming recomposes cheap. */
	#liveBlockLines(key: string, render: () => string[]): string[] {
		const cached = this.#liveBlockCache.get(key);
		if (cached) return cached;
		const lines = render();
		if (this.#liveBlockCache.size > 128) this.#liveBlockCache.clear();
		this.#liveBlockCache.set(key, lines);
		return lines;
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
			const blocks = engine.liveTurnBlocks;
			for (const [index, block] of blocks.entries()) {
				if (block.kind === "thinking") {
					lines.push(
						...this.#liveBlockLines(`thinking:${width}:${block.text}`, () => thinkingLines(block.text, width)),
					);
				} else if (block.kind === "tool") {
					lines.push(...transcriptToolCallLines(block.call, width));
				} else if (block.text) {
					const last = index === blocks.length - 1;
					const key = `text:${width}:${last ? 1 : 0}:${block.text}`;
					lines.push(
						...this.#liveBlockLines(key, () =>
							new Markdown(`${block.text}${last ? "▌" : ""}`, 1, 0, getMarkdownTheme())
								.render(width)
								.map((line) => truncateToWidth(line, width)),
						),
					);
				}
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
		const label = MESSAGE_KIND_LABELS[message.kind] ?? message.kind;
		const quorum =
			message.quorum === true ? theme.fg("success", " · Q") : message.quorum === false ? theme.fg("dim", " · no Q") : "";
		const header = `${theme.fg(color, theme.bold(name))} ${theme.fg("dim", `· ${label} · ${timestamp(message.timestamp)}`)}${quorum}${message.toolCalls?.length ? theme.fg("dim", ` · ${message.toolCalls.length} tool${message.toolCalls.length === 1 ? "" : "s"}`) : ""}`;
		const thinking = message.thinking ? thinkingLines(message.thinking, width) : [];
		const toolLines = (message.toolCalls ?? []).flatMap((call) => transcriptToolCallLines(call, width));
		const reportCard = message.role === "mom" && (message.kind === "report" || message.kind === "revision");
		const noChange = reportCard && message.content.includes("no changes");
		const content = noChange ? theme.fg("dim", message.content) : message.content;
		const markdown = new Markdown(content, 1, 0, getMarkdownTheme()).render(width);
		const lines = [
			truncateToWidth(header, width),
			...thinking,
			...toolLines,
			...markdown.map((line) => truncateToWidth(line, width)),
		];
		if (reportCard) lines.push(truncateToWidth(theme.fg("dim", "  ctrl+r report · ctrl+t agent log"), width));
		return lines;
	}

	#renderHints(width: number): string {
		const pairs: Array<readonly [string, string]> = [
			["tab", "roster"],
			["alt+p", this.#engine.paused ? "resume" : "pause"],
			["alt+g", "guard"],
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

	#renderApproval(request: ShellApprovalRequest, width: number, rows: number): readonly string[] {
		const lines = [
			theme.fg("warning", "Host command: runs on your machine, inherits your environment, and is not sandboxed."),
			"",
			`${theme.fg("muted", "requester")}  ${theme.fg("text", displaySafe(request.requester.name))} ${theme.fg("dim", `· ${request.requester.role}`)}`,
			"",
			theme.fg("muted", "command"),
			...request.command.split("\n").map((line) => `  ${theme.fg("text", displaySafe(line))}`),
			"",
			`${theme.fg("muted", "cwd")}      ${theme.fg("text", displaySafe(request.cwd))}`,
			`${theme.fg("muted", "timeout")}  ${theme.fg("text", `${request.timeoutMs}ms`)}`,
			"",
			hintLine(
				theme,
				[
					["a", "allow once"],
					["s", "allow command this session"],
					["d/esc", "deny"],
					["ctrl+c", "stop"],
				],
				modalInnerWidth(width),
			),
		];
		return modalFrame("SHELL APPROVAL", lines, width, rows);
	}

	#renderOverlay(width: number, rows: number): readonly string[] {
		if (this.#overlay === "confirm") {
			const paused = this.#engine.paused;
			const running = !paused && (this.#engine.phase === "discussion" || this.#engine.phase === "reporting");
			const lines = [
				theme.fg(
					"text",
					paused
						? "The session is paused and will stay resumable."
						: running
							? "The discussion is still running."
							: "This session has finished.",
				),
				"",
				`${theme.fg("accent", "r")} ${theme.fg("muted", paused ? "return to sessions (keep it resumable)" : running ? "stop and return to sessions" : "return to sessions")}`,
				`${theme.fg("accent", "q")} ${theme.fg("muted", "quit andron")}`,
				`${theme.fg("accent", "esc")} ${theme.fg("muted", "cancel")}`,
			];
			return modalFrame(paused ? "PAUSED SESSION" : running ? "STOP SESSION?" : "SESSION MENU", lines, width, rows);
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
		const artifactWarning = isReport ? this.#artifacts?.warning?.() : undefined;
		const artifactExtra = isReport && this.#artifacts ? 1 + (artifactWarning ? 1 : 0) : 0;
		const bodyHeight = Math.max(3, rows - 4 - artifactExtra);
		this.#overlayScroll.setHeight(bodyHeight);
		const body = this.#overlayScroll.render(width);
		const hints = hintLine(theme, [["↑↓/pg", "scroll"], ["esc", "back"]], width);
		const artifactLines: string[] = [];
		if (isReport && this.#artifacts) {
			artifactLines.push(theme.fg("dim", truncateToWidth(`artifacts: ${this.#artifacts.dir}`, width)));
			if (artifactWarning) {
				artifactLines.push(
					theme.fg("warning", truncateToWidth(`artifact warning: ${artifactWarning.replace(/\s+/g, " ").trim()}`, width)),
				);
			}
		}
		return [
			truncateToWidth(`${theme.fg("accent", theme.bold("◈ ANDRON"))} ${theme.fg("muted", title)}`, width),
			theme.fg("borderMuted", "─".repeat(width)),
			...body.map((line) => truncateToWidth(line, width)),
			...artifactLines,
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
		const liveTools = liveHere
			? engine.liveToolCalls
					.map((call) => `${call.id}:${call.endedAt ?? "running"}:${call.output?.length ?? 0}:${call.error?.length ?? 0}`)
					.join(",")
			: "";
		const attemptsKey = engine.writerAttempts
			.map(
				(attempt) =>
					`${attempt.task}:${attempt.round}:${attempt.version}:${attempt.resultVersion ?? ""}:${attempt.status}:${attempt.endedAt}:${attempt.toolCalls?.length ?? 0}:${attempt.error?.length ?? 0}`,
			)
			.join(",");
		const key = `${speakerKey}:${width}:${engine.messages.length}:${engine.notesHistory.length}:${engine.reportHistory.length}:${attemptsKey}:${liveHere ? engine.partialThinking.length : -1}:${liveHere ? engine.partial.length : -1}:${liveTools}`;
		if (!this.#thoughtsCache || this.#thoughtsCache.key !== key) {
			const lines = isMom ? momLogLines(engine, width) : participantLogLines(engine, participant!, width);
			if (liveHere) lines.push(...liveLogLines(engine, width));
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

	#renderDetails(width: number, rows: number): readonly string[] {
		const participant = this.#config.participants[this.#selected];
		const engine = this.#engine;
		if (!participant) return modalFrame("PARTICIPANT", [theme.fg("dim", "No participant selected.")], width, rows);
		const runtime = engine.runtime.get(participant.id);
		const lines: string[] = [];
		lines.push(`${theme.fg("muted", "model")}     ${participant.provider}/${participant.modelId}`);
		lines.push(`${theme.fg("muted", "thinking")}  ${engine.effectiveThinking(participant)}`);
		lines.push(`${theme.fg("muted", "status")}    ${runtime?.status ?? "idle"}`);
		const quorumLabel =
			runtime?.quorumStale === true ? "stale" : runtime?.quorum === true ? "yes" : runtime?.quorum === false ? "no" : "—";
		lines.push(`${theme.fg("muted", "quorum")}    ${quorumLabel}`);
		const reportLabel = engine.approved.has(participant.id)
			? "approved"
			: runtime?.approvalStale === true
				? "stale"
				: "not approved";
		lines.push(`${theme.fg("muted", "report")}    ${reportLabel}`);
		if (runtime?.quorumStaleReason) lines.push(theme.fg("warning", `stale: ${runtime.quorumStaleReason}`));
		if (runtime?.approvalStaleReason) lines.push(theme.fg("warning", `stale: ${runtime.approvalStaleReason}`));
		lines.push(`${theme.fg("muted", "tools")}     ${participant.tools?.length ? participant.tools.join(", ") : "none"}`);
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
		this.#askDialog?.invalidate();
		this.#editor.invalidate?.();
		this.#scroll.invalidate();
	}
}

function fitLeft(text: string, width: number): string {
	return padRight(truncateToWidth(text, width), width);
}
