import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import type { ToolCatalogEntry } from "../../core/tools.ts";
import { fit, hintLine } from "../components/chrome.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";

/**
 * Deterministic multi-select checklist for a participant's tool allowlist.
 * Space toggles the highlighted row, Enter confirms, Escape discards changes.
 */
export class ToolPicker implements Component {
	#ui: TUI;
	#tools: readonly ToolCatalogEntry[];
	#selected: Set<string>;
	#cursor = 0;
	#onConfirm: (names: string[]) => void;
	#onCancel: () => void;

	constructor(
		ui: TUI,
		tools: readonly ToolCatalogEntry[],
		selected: readonly string[],
		onConfirm: (names: string[]) => void,
		onCancel: () => void,
	) {
		this.#ui = ui;
		this.#tools = tools;
		this.#selected = new Set(selected.filter((name) => tools.some((tool) => tool.name === name)));
		this.#onConfirm = onConfirm;
		this.#onCancel = onCancel;
		this.#cursor = Math.max(
			0,
			tools.findIndex((tool) => this.#selected.has(tool.name)),
		);
	}

	#visibleRows(rows: number): number {
		return Math.max(3, Math.min(Math.max(1, this.#tools.length), rows - 12));
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.#onCancel();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.#onConfirm(this.#tools.filter((tool) => this.#selected.has(tool.name)).map((tool) => tool.name));
			return;
		}
		if (matchesKey(data, "space")) {
			const tool = this.#tools[this.#cursor];
			if (tool) {
				if (this.#selected.has(tool.name)) this.#selected.delete(tool.name);
				else this.#selected.add(tool.name);
				this.#ui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "up")) {
			this.#cursor = Math.max(0, this.#cursor - 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.#cursor = Math.min(Math.max(0, this.#tools.length - 1), this.#cursor + 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.#cursor = Math.max(0, this.#cursor - this.#visibleRows(this.#ui.terminal.rows));
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.#cursor = Math.min(
				Math.max(0, this.#tools.length - 1),
				this.#cursor + this.#visibleRows(this.#ui.terminal.rows),
			);
			this.#ui.requestRender();
		}
	}

	render(width: number): readonly string[] {
		const rows = Math.max(10, this.#ui.terminal.rows);
		const inner = modalInnerWidth(width);
		const visible = this.#visibleRows(rows);
		const lines: string[] = [];
		lines.push(theme.fg("muted", `${this.#selected.size} of ${this.#tools.length} enabled`));
		lines.push("");
		if (this.#tools.length === 0) {
			lines.push(theme.fg("warning", "No tools are available in this build."));
		} else {
			const start = Math.max(0, Math.min(this.#cursor - visible + 1, this.#tools.length - visible));
			for (let index = start; index < Math.min(this.#tools.length, start + visible); index++) {
				const tool = this.#tools[index];
				if (!tool) continue;
				const selected = this.#selected.has(tool.name);
				const marker = index === this.#cursor ? theme.fg("accent", "▸ ") : "  ";
				const box = selected ? theme.fg("accent", "[x]") : theme.fg("dim", "[ ]");
				const name = selected ? theme.fg("accent", theme.bold(tool.name)) : theme.fg("text", tool.name);
				const risk = tool.readOnly ? theme.fg("success", tool.risk) : theme.fg("warning", tool.risk);
				lines.push(
					fit(
						`${marker}${box} ${name} ${theme.fg("dim", "·")} ${risk} ${theme.fg("dim", `— ${tool.description}`)}`,
						inner,
					),
				);
			}
		}
		lines.push("");
		lines.push(hintLine(theme, [["↑↓", "move"], ["space", "toggle"], ["enter", "confirm"], ["esc", "cancel"]], inner));
		return modalFrame("TOOLS", lines, width, rows);
	}

	invalidate(): void {}
}
