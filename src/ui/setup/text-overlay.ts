import { matchesKey, theme, type Component, type TUI } from "@oh-my-pi/pi-tui";
import { listMentionFiles } from "../../adapters/topic-files.ts";
import { hintLine } from "../components/chrome.ts";
import { FileMentionPicker } from "../components/file-mention-picker.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";
import { TextAreaState } from "../components/text-input.ts";

export class TextOverlay implements Component {
	#ui: TUI;
	#title: string;
	#mentions: boolean;
	#area = new TextAreaState();
	#filePicker: FileMentionPicker | null = null;
	#onSave: (text: string) => void;
	#onCancel: () => void;
	#scroll = 0;

	constructor(
		ui: TUI,
		title: string,
		value: string,
		onSave: (text: string) => void,
		onCancel: () => void,
		mentions = false,
	) {
		this.#ui = ui;
		this.#title = title;
		this.#area.set(value);
		this.#onSave = onSave;
		this.#onCancel = onCancel;
		this.#mentions = mentions;
	}

	handleInput(data: string): void {
		if (this.#filePicker) {
			this.#filePicker.handleInput(data);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.#onCancel();
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			this.#onSave(this.#area.text);
			return;
		}
		if (this.#mentions && data === "@") {
			void listMentionFiles(process.cwd())
				.then((files) => {
					this.#filePicker = new FileMentionPicker(
						this.#ui,
						files,
						(path) => {
							const token = /\s/.test(path) ? `@"${path}"` : `@${path}`;
							this.#area.insert(`${token} `);
							this.#filePicker = null;
							this.#ui.requestRender();
						},
						() => {
							this.#filePicker = null;
							this.#ui.requestRender();
						},
					);
					this.#ui.requestRender();
				})
				.catch(() => {
					this.#area.insert("@");
					this.#ui.requestRender();
				});
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.#scroll = Math.max(0, this.#scroll - 5);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.#scroll += 5;
			this.#ui.requestRender();
			return;
		}
		if (this.#area.handle(data)) {
			if (this.#area.line < this.#scroll) this.#scroll = this.#area.line;
			if (this.#area.line >= this.#scroll + this.#areaHeight()) this.#scroll = this.#area.line - this.#areaHeight() + 1;
			this.#ui.requestRender();
		}
	}

	#areaHeight(): number {
		return Math.max(4, this.#ui.terminal.rows - 12);
	}

	render(width: number): readonly string[] {
		if (this.#filePicker) return this.#filePicker.render(width);
		const rows = Math.max(10, this.#ui.terminal.rows);
		const bodyWidth = Math.max(20, modalInnerWidth(width) - 2);
		const lines = this.#area.render(theme, bodyWidth, this.#areaHeight(), this.#scroll);
		lines.push(`${theme.fg("dim", `${this.#area.text.length} chars · ${this.#area.lines.length} lines`)}`);
		lines.push(
			hintLine(
				theme,
				this.#mentions
					? [["@", "file"], ["enter", "newline"], ["ctrl+s", "save"], ["esc", "cancel"]]
					: [["enter", "newline"], ["ctrl+s", "save"], ["esc", "cancel"]],
				bodyWidth,
			),
		);
		return modalFrame(this.#title, lines, width, rows);
	}

	invalidate(): void {}
}
