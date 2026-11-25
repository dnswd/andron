import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import { fit, hintLine } from "./chrome.ts";
import { modalFrame, modalInnerWidth } from "./modal.ts";
import { LineEditorState } from "./text-input.ts";

function filterFiles(files: readonly string[], query: string): string[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return files.slice();
	return files.filter((file) => {
		const haystack = file.toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	});
}

export class FileMentionPicker implements Component {
	#ui: TUI;
	#files: readonly string[];
	#onSelect: (path: string) => void;
	#onCancel: () => void;
	#query = new LineEditorState();
	#filtered: string[];
	#selected = 0;
	#scroll = 0;

	constructor(ui: TUI, files: readonly string[], onSelect: (path: string) => void, onCancel: () => void) {
		this.#ui = ui;
		this.#files = files;
		this.#onSelect = onSelect;
		this.#onCancel = onCancel;
		this.#filtered = files.slice();
	}

	#visibleRows(): number {
		return Math.max(3, Math.min(16, this.#ui.terminal.rows - 10));
	}

	#scrollToSelection(): void {
		const visible = this.#visibleRows();
		if (this.#selected < this.#scroll) this.#scroll = this.#selected;
		if (this.#selected >= this.#scroll + visible) this.#scroll = this.#selected - visible + 1;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.#onCancel();
			return;
		}
		if (matchesKey(data, "up")) {
			this.#selected = Math.max(0, this.#selected - 1);
			this.#scrollToSelection();
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.#selected = Math.min(Math.max(0, this.#filtered.length - 1), this.#selected + 1);
			this.#scrollToSelection();
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.#selected = Math.max(0, this.#selected - this.#visibleRows());
			this.#scrollToSelection();
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.#selected = Math.min(Math.max(0, this.#filtered.length - 1), this.#selected + this.#visibleRows());
			this.#scrollToSelection();
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const file = this.#filtered[this.#selected];
			if (file) this.#onSelect(file);
			return;
		}
		const previous = this.#query.value;
		if (this.#query.handle(data)) {
			if (this.#query.value !== previous) {
				this.#filtered = filterFiles(this.#files, this.#query.value);
				this.#selected = 0;
				this.#scroll = 0;
			}
			this.#ui.requestRender();
		}
	}

	render(width: number): readonly string[] {
		const rows = Math.max(10, this.#ui.terminal.rows);
		const inner = modalInnerWidth(width);
		const visible = this.#visibleRows();
		const lines: string[] = [];
		lines.push(`${theme.fg("muted", "filter")} ${this.#query.render(theme, Math.max(8, inner - 12), "type a path")}`);
		lines.push(theme.fg("dim", `${this.#filtered.length} of ${this.#files.length} files`));
		lines.push("");
		const start = Math.max(0, Math.min(this.#scroll, Math.max(0, this.#filtered.length - visible)));
		for (let index = start; index < Math.min(this.#filtered.length, start + visible); index++) {
			const file = this.#filtered[index];
			if (!file) continue;
			const selected = index === this.#selected;
			const marker = selected ? theme.fg("accent", "▸ ") : "  ";
			lines.push(fit(`${marker}${selected ? theme.fg("accent", theme.bold(file)) : file}`, inner));
		}
		if (this.#filtered.length === 0) lines.push(theme.fg("warning", "  no matching files"));
		while (lines.length < visible + 3) lines.push("");
		lines.push("");
		lines.push(hintLine(theme, [["↑↓", "move"], ["enter", "insert"], ["esc", "cancel"]], inner));
		return modalFrame("REFERENCE FILE", lines, width, rows);
	}

	invalidate(): void {}
}
