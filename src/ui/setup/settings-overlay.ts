import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import type { SessionConfig } from "../../core/types.ts";
import { hintLine } from "../components/chrome.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";

export class SettingsOverlay implements Component {
	#ui: TUI;
	#config: SessionConfig;
	#field = 0;
	#onClose: () => void;
	#onChanged: () => void;

	constructor(ui: TUI, config: SessionConfig, onClose: () => void, onChanged: () => void) {
		this.#ui = ui;
		this.#config = config;
		this.#onClose = onClose;
		this.#onChanged = onChanged;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+s")) {
			this.#onClose();
			return;
		}
		if (matchesKey(data, "up")) {
			this.#field = Math.max(0, this.#field - 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.#field = Math.min(3, this.#field + 1);
			this.#ui.requestRender();
			return;
		}
		const direction = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : 0;
		if (direction === 0) return;
		const settings = this.#config.settings;
		if (this.#field === 0) settings.maxRounds = Math.max(1, Math.min(50, settings.maxRounds + direction));
		if (this.#field === 1) settings.maxReportPasses = Math.max(1, Math.min(20, settings.maxReportPasses + direction));
		if (this.#field === 2) settings.steerBehavior = settings.steerBehavior === "interrupt" ? "queue" : "interrupt";
		if (this.#field === 3) {
			const next = direction > 0 ? settings.maxOutputTokens * 2 : Math.ceil(settings.maxOutputTokens / 2);
			settings.maxOutputTokens = Math.max(256, Math.min(64000, next));
		}
		this.#onChanged();
		this.#ui.requestRender();
	}

	render(width: number): readonly string[] {
		const rows = Math.max(10, this.#ui.terminal.rows);
		const settings = this.#config.settings;
		const lines: string[] = [];
		const row = (index: number, label: string, value: string): string =>
			`${index === this.#field ? theme.fg("accent", `▸ ${label}`) : theme.fg("muted", `  ${label}`)} ${value}`;
		const active = (index: number, text: string): string =>
			index === this.#field ? theme.fg("accent", text) : text;
		lines.push(row(0, "Discussion round cap ", active(0, `◂ ${settings.maxRounds} ▸`)));
		lines.push(row(1, "Report pass cap     ", active(1, `◂ ${settings.maxReportPasses} ▸`)));
		lines.push(row(2, "Steering            ", active(2, `◂ ${settings.steerBehavior} ▸`)));
		lines.push(row(3, "Output tokens/turn  ", active(3, `◂ ${settings.maxOutputTokens} ▸`)));
		lines.push("");
		lines.push(theme.fg("dim", "Interrupt: abort the current turn and re-run it with your steer."));
		lines.push(theme.fg("dim", "Queue: finish the current turn; the next speaker reads your steer."));
		lines.push("");
		lines.push(hintLine(theme, [["↑↓", "field"], ["←→", "change"], ["esc", "done"]], modalInnerWidth(width)));
		return modalFrame("DISCUSSION SETTINGS", lines, width, rows);
	}

	invalidate(): void {}
}
