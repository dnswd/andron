import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import type { PersistedSessionState } from "../../core/types.ts";
import { fit, hintLine, padRight, rule } from "../components/chrome.ts";

export interface SessionsCallbacks {
	onOpen(state: PersistedSessionState): void;
	onNew(): void;
	/** Clone the selected session into a new resumable one and continue it. */
	onFork(state: PersistedSessionState): void;
	onDelete(state: PersistedSessionState): void;
	onQuit(): void;
}

const PHASE_LABEL: Record<string, string> = {
	discussion: "interrupted",
	reporting: "interrupted",
	completed: "complete",
	stopped: "stopped",
};

function relativeTime(savedAt: number): string {
	const seconds = Math.max(0, Math.floor((Date.now() - savedAt) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

function phaseStyle(phase: string, text: string): string {
	if (phase === "completed") return theme.fg("success", text);
	if (phase === "stopped") return theme.fg("muted", text);
	return theme.fg("warning", text);
}

function topicLine(state: PersistedSessionState): string {
	const first = state.config.topic.trim().split("\n").find((line) => line.trim());
	return first?.trim() || "(untitled session)";
}

export class SessionsScreen implements Component {
	#ui: TUI;
	#cwd: string;
	#sessions: PersistedSessionState[];
	#selected = 0;
	#pendingDelete: string | null = null;
	#callbacks: SessionsCallbacks;

	constructor(
		ui: TUI,
		cwd: string,
		sessions: readonly PersistedSessionState[],
		callbacks: SessionsCallbacks,
	) {
		this.#ui = ui;
		this.#cwd = cwd;
		this.#sessions = sessions.slice();
		this.#callbacks = callbacks;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			this.#callbacks.onQuit();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.#selected = Math.max(0, this.#selected - 1);
			this.#pendingDelete = null;
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.#selected = Math.min(Math.max(0, this.#sessions.length - 1), this.#selected + 1);
			this.#pendingDelete = null;
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "enter") || data === "r") {
			const state = this.#sessions[this.#selected];
			if (state) this.#callbacks.onOpen(state);
			return;
		}
		if (data === "n") {
			this.#callbacks.onNew();
			return;
		}
		if (data === "f") {
			const state = this.#sessions[this.#selected];
			if (state) this.#callbacks.onFork(state);
			return;
		}
		if (data === "d") {
			const state = this.#sessions[this.#selected];
			if (!state) return;
			if (this.#pendingDelete === state.id) {
				this.#pendingDelete = null;
				this.#callbacks.onDelete(state);
				return;
			}
			this.#pendingDelete = state.id;
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			if (this.#pendingDelete) {
				this.#pendingDelete = null;
				this.#ui.requestRender();
				return;
			}
			this.#callbacks.onQuit();
			return;
		}
		if (data === "q") this.#callbacks.onQuit();
	}

	render(width: number): readonly string[] {
		const rows = Math.max(12, this.#ui.terminal.rows);
		const lines: string[] = [];
		lines.push(
			`${theme.fg("accent", theme.bold("◈ ANDRON"))} ${theme.fg("muted", "sessions")} ${theme.fg("dim", `· ${this.#cwd}`)}`,
		);
		lines.push(rule(theme, "SESSIONS IN THIS FOLDER", width));
		if (this.#sessions.length === 0) {
			lines.push("");
			lines.push(theme.fg("dim", "  No saved sessions in this folder."));
			lines.push(theme.fg("dim", "  Press n to start a new one."));
		} else {
			for (let index = 0; index < this.#sessions.length; index++) {
				const state = this.#sessions[index];
				if (!state) continue;
				const selected = index === this.#selected;
				const marker = selected ? theme.fg("accent", "▸ ") : "  ";
				const phase = PHASE_LABEL[state.phase] ?? state.phase;
				const badge = phaseStyle(state.phase, `● ${phase}`);
				const topic = selected ? theme.fg("accent", theme.bold(fit(topicLine(state), width - 24))) : fit(topicLine(state), width - 24);
				const first = `${marker}${badge} ${topic}`;
				const quorum = state.config.participants.filter((p) => state.runtime[p.id]?.quorum === true).length;
				const meta = `    round ${Math.max(1, state.round)} · ${state.messages.length} msgs · quorum ${quorum}/${state.config.participants.length}${state.reportVersion > 0 ? ` · report v${state.reportVersion}` : ""} · ${relativeTime(state.savedAt)}`;
				if (selected) {
					lines.push(theme.bgFill("selectedBg", padRight(fit(first, width), width)));
					lines.push(theme.bgFill("selectedBg", padRight(fit(theme.fg("muted", meta), width), width)));
				} else {
					lines.push(fit(first, width));
					lines.push(fit(theme.fg("muted", meta), width));
				}
			}
		}
		while (lines.length < rows - 3) lines.push("");
		lines.push(rule(theme, "", width));
		if (this.#pendingDelete) {
			const pending = this.#sessions.find((state) => state.id === this.#pendingDelete);
			lines.push(
				theme.fg(
					"warning",
					fit(`Delete "${pending ? topicLine(pending) : "session"}"? press d again to confirm, esc to cancel.`, width),
				),
			);
		} else {
			lines.push(
				hintLine(
					theme,
					[
						["↑↓", "select"],
						["enter", "open"],
						["f", "fork"],
						["n", "new session"],
						["d", "delete"],
						["q", "quit"],
					],
					width,
				),
			);
		}
		return lines.slice(0, rows);
	}

	invalidate(): void {}
}
