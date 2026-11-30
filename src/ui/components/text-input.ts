import { matchesKey, type Theme } from "@oh-my-pi/pi-tui";
import { padRight } from "./chrome.ts";

/** Single-line editable buffer with cursor movement and reverse-video caret. */
export class LineEditorState {
	value = "";
	cursor = 0;

	set(value: string): void {
		this.value = value;
		this.cursor = value.length;
	}

	handle(data: string): boolean {
		if (matchesKey(data, "left")) {
			this.cursor = Math.max(0, this.cursor - 1);
			return true;
		}
		if (matchesKey(data, "right")) {
			this.cursor = Math.min(this.value.length, this.cursor + 1);
			return true;
		}
		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
			this.cursor = 0;
			return true;
		}
		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
			this.cursor = this.value.length;
			return true;
		}
		if (matchesKey(data, "backspace")) {
			if (this.cursor > 0) {
				this.value = this.value.slice(0, this.cursor - 1) + this.value.slice(this.cursor);
				this.cursor--;
			}
			return true;
		}
		if (matchesKey(data, "delete")) {
			this.value = this.value.slice(0, this.cursor) + this.value.slice(this.cursor + 1);
			return true;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.value = this.value.slice(this.cursor);
			this.cursor = 0;
			return true;
		}
		if (data.length === 0 || data.startsWith("\x1b") || /[\x00-\x1f\x7f]/.test(data)) return false;
		this.value = this.value.slice(0, this.cursor) + data + this.value.slice(this.cursor);
		this.cursor += data.length;
		return true;
	}

	render(theme: Theme, width: number, placeholder = ""): string {
		const body = this.value || theme.fg("dim", placeholder);
		if (this.value.length === 0) {
			return theme.fg("muted", "▏") + padRight(body, Math.max(0, width - 1));
		}
		const before = this.value.slice(0, this.cursor);
		const at = this.value.slice(this.cursor, this.cursor + 1) || " ";
		const after = this.value.slice(this.cursor + 1);
		const caret = `\x1b[7m${at}\x1b[27m`;
		return padRight(`${before}${caret}${after}`, width);
	}
}
