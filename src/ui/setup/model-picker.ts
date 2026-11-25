import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import type { ModelOption } from "../../adapters/catalog.ts";
import { fit, hintLine } from "../components/chrome.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";
import { LineEditorState } from "../components/text-input.ts";

function filterModels(options: readonly ModelOption[], query: string): ModelOption[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return options.slice();
	return options.filter((option) => {
		const haystack = `${option.key} ${option.name}`.toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	});
}

export class ModelPicker implements Component {
	#ui: TUI;
	#options: readonly ModelOption[];
	#onSelect: (option: ModelOption) => void;
	#onCancel: () => void;
	#query = new LineEditorState();
	#filtered: ModelOption[];
	#selected = 0;
	#scroll = 0;

	constructor(
		ui: TUI,
		options: readonly ModelOption[],
		initialKey: string,
		onSelect: (option: ModelOption) => void,
		onCancel: () => void,
	) {
		this.#ui = ui;
		this.#options = options;
		this.#onSelect = onSelect;
		this.#onCancel = onCancel;
		this.#filtered = filterModels(options, "");
		const initialIndex = this.#filtered.findIndex((option) => option.key === initialKey);
		this.#selected = initialIndex >= 0 ? initialIndex : 0;
		this.#scrollToSelection();
	}

	#scrollToSelection(): void {
		const visible = this.#visibleRows();
		if (this.#selected < this.#scroll) this.#scroll = this.#selected;
		if (this.#selected >= this.#scroll + visible) this.#scroll = this.#selected - visible + 1;
	}

	#visibleRows(): number {
		return Math.max(3, Math.min(16, this.#ui.terminal.rows - 10));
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
			this.#selected = Math.min(this.#filtered.length - 1, this.#selected + 1);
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
			this.#selected = Math.min(this.#filtered.length - 1, this.#selected + this.#visibleRows());
			this.#scrollToSelection();
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const option = this.#filtered[this.#selected];
			if (option) this.#onSelect(option);
			return;
		}
		const previous = this.#query.value;
		if (this.#query.handle(data)) {
			if (this.#query.value !== previous) {
				this.#filtered = filterModels(this.#options, this.#query.value);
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
		lines.push(`${theme.fg("muted", "filter")} ${this.#query.render(theme, Math.max(8, inner - 12), "type to filter")}`);
		lines.push(theme.fg("dim", `${this.#filtered.length} of ${this.#options.length} models`));
		lines.push("");
		const end = Math.min(this.#filtered.length, this.#scroll + visible);
		for (let index = this.#scroll; index < end; index++) {
			const option = this.#filtered[index];
			if (!option) continue;
			const selected = index === this.#selected;
			const marker = selected ? theme.fg("accent", "▸ ") : "  ";
			const title = selected ? theme.fg("accent", theme.bold(option.key)) : option.key;
			const meta = theme.fg("dim", `  ${option.name}`);
			lines.push(fit(`${marker}${title}${meta}`, inner));
		}
		if (this.#filtered.length === 0) lines.push(theme.fg("warning", "  no matching models"));
		while (lines.length < visible + 3) lines.push("");
		lines.push("");
		lines.push(hintLine(theme, [["↑↓", "move"], ["enter", "select"], ["esc", "cancel"]], inner));
		return modalFrame("SELECT MODEL", lines, width, rows);
	}

	invalidate(): void {}
}
