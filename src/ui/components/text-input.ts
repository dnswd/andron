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

/** Multi-line text buffer used for the discussion topic. */
export class TextAreaState {
	lines: string[] = [""];
	line = 0;
	col = 0;

	set(value: string): void {
		this.lines = value.split("\n");
		if (this.lines.length === 0) this.lines = [""];
		this.line = this.lines.length - 1;
		this.col = this.lines[this.line]?.length ?? 0;
	}

	get text(): string {
		return this.lines.join("\n");
	}

	insert(text: string): void {
		if (!text) return;
		const parts = text.split("\n");
		const line = this.lines[this.line] ?? "";
		if (parts.length === 1) {
			this.lines[this.line] = line.slice(0, this.col) + text + line.slice(this.col);
			this.col += text.length;
			return;
		}
		const head = line.slice(0, this.col);
		const tail = line.slice(this.col);
		const last = parts[parts.length - 1] ?? "";
		this.lines[this.line] = head + (parts[0] ?? "");
		this.lines.splice(this.line + 1, 0, ...parts.slice(1, -1), last + tail);
		this.line += parts.length - 1;
		this.col = last.length;
	}

	#clamp(): void {
		this.line = Math.max(0, Math.min(this.lines.length - 1, this.line));
		this.col = Math.max(0, Math.min(this.lines[this.line]?.length ?? 0, this.col));
	}

	handle(data: string): boolean {
		const current = this.lines[this.line] ?? "";
		if (matchesKey(data, "up")) {
			this.line--;
			this.#clamp();
			return true;
		}
		if (matchesKey(data, "down")) {
			this.line++;
			this.#clamp();
			return true;
		}
		if (matchesKey(data, "left")) {
			if (this.col === 0 && this.line > 0) {
				this.line--;
				this.col = this.lines[this.line]?.length ?? 0;
			} else {
				this.col--;
			}
			this.#clamp();
			return true;
		}
		if (matchesKey(data, "right")) {
			if (this.col >= current.length && this.line < this.lines.length - 1) {
				this.line++;
				this.col = 0;
			} else {
				this.col++;
			}
			this.#clamp();
			return true;
		}
		if (matchesKey(data, "home")) {
			this.col = 0;
			return true;
		}
		if (matchesKey(data, "end")) {
			this.col = current.length;
			return true;
		}
		if (matchesKey(data, "backspace")) {
			if (this.col > 0) {
				this.lines[this.line] = current.slice(0, this.col - 1) + current.slice(this.col);
				this.col--;
			} else if (this.line > 0) {
				const previous = this.lines[this.line - 1] ?? "";
				this.lines[this.line - 1] = previous + current;
				this.lines.splice(this.line, 1);
				this.line--;
				this.col = previous.length;
			}
			return true;
		}
		if (matchesKey(data, "delete")) {
			if (this.col < current.length) {
				this.lines[this.line] = current.slice(0, this.col) + current.slice(this.col + 1);
			} else if (this.line < this.lines.length - 1) {
				this.lines[this.line] = current + (this.lines[this.line + 1] ?? "");
				this.lines.splice(this.line + 1, 1);
			}
			return true;
		}
		if (matchesKey(data, "enter") || data === "\n") {
			this.lines[this.line] = current.slice(0, this.col);
			this.lines.splice(this.line + 1, 0, current.slice(this.col));
			this.line++;
			this.col = 0;
			return true;
		}
		if (data.length === 0 || data.startsWith("\x1b") || /[\x00-\x1f\x7f]/.test(data)) return false;
		this.lines[this.line] = current.slice(0, this.col) + data + current.slice(this.col);
		this.col += data.length;
		return true;
	}

	render(theme: Theme, width: number, maxHeight: number, scrollTop: number): string[] {
		const out: string[] = [];
		const visible = Math.max(1, maxHeight);
		const start = Math.max(0, Math.min(scrollTop, Math.max(0, this.lines.length - visible)));
		for (let index = start; index < Math.min(this.lines.length, start + visible); index++) {
			const raw = this.lines[index] ?? "";
			if (index !== this.line) {
				out.push(padRight(theme.fg("text", raw), width));
				continue;
			}
			const before = raw.slice(0, this.col);
			const at = raw.slice(this.col, this.col + 1) || " ";
			const after = raw.slice(this.col + 1);
			out.push(padRight(`${theme.fg("text", before)}\x1b[7m${at}\x1b[27m${theme.fg("text", after)}`, width));
		}
		while (out.length < visible) out.push(" ".repeat(width));
		return out;
	}
}
