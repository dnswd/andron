import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import { boxed, hintLine } from "../components/chrome.ts";

const MAX_VISIBLE_FILES = 8;

/**
 * Prompt-library picker rendered as a floating panel. The participant form
 * stays drawn underneath; this component only supplies the panel rows.
 */
export class PromptFilePicker implements Component {
	#ui: TUI;
	#dir: string;
	#files: readonly string[];
	#selected = 0;
	#onSelect: (name: string) => void;
	#onCancel: () => void;

	constructor(
		ui: TUI,
		dir: string,
		files: readonly string[],
		onSelect: (name: string) => void,
		onCancel: () => void,
	) {
		this.#ui = ui;
		this.#dir = dir;
		this.#files = files;
		this.#onSelect = onSelect;
		this.#onCancel = onCancel;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.#onCancel();
			return;
		}
		if (matchesKey(data, "up")) {
			this.#selected = Math.max(0, this.#selected - 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.#selected = Math.min(Math.max(0, this.#files.length - 1), this.#selected + 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const file = this.#files[this.#selected];
			if (file) this.#onSelect(file);
		}
	}

	render(width: number): readonly string[] {
		const panelWidth = Math.min(width, Math.max(24, Math.min(68, width - 4)));
		const lines: string[] = [];
		lines.push(theme.fg("dim", this.#dir));
		lines.push("");
		if (this.#files.length === 0) {
			lines.push(theme.fg("warning", "No prompt files found."));
			lines.push("");
			lines.push(theme.fg("dim", "Create .md or .txt files in the directory above,"));
			lines.push(theme.fg("dim", "then reopen this picker."));
		} else {
			const visible = Math.max(3, Math.min(this.#files.length, MAX_VISIBLE_FILES));
			const start = Math.max(0, Math.min(this.#selected - visible + 1, this.#files.length - visible));
			for (let index = start; index < Math.min(this.#files.length, start + visible); index++) {
				const file = this.#files[index];
				if (!file) continue;
				const marker = index === this.#selected ? theme.fg("accent", "▸ ") : "  ";
				lines.push(marker + (index === this.#selected ? theme.fg("accent", theme.bold(file)) : file));
			}
		}
		lines.push("");
		lines.push(hintLine(theme, [["↑↓", "select"], ["enter", "link"], ["esc", "cancel"]], panelWidth - 4));
		return boxed(theme, "LOAD PROMPT FILE", lines, panelWidth);
	}

	invalidate(): void {}
}
