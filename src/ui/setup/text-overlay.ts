import {
	type AutocompleteProvider,
	Editor,
	getEditorTheme,
	matchesKey,
	theme,
	type Component,
	type TUI,
} from "@oh-my-pi/pi-tui";
import { getEditorCommand, openInEditor } from "@oh-my-pi/pi-coding-agent/utils/external-editor";
import { hintLine } from "../components/chrome.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";
import { MentionAutocompleteProvider } from "./mention-autocomplete.ts";

/** Indirection for `$VISUAL`/`$EDITOR` so tests can exercise save/cancel without spawning. */
export interface ExternalEditor {
	getCommand(): string | undefined;
	open(command: string, content: string): Promise<string | null>;
}

export interface TextOverlayOptions {
	/** Override the file-completion source (tests use a fixed list). */
	autocompleteProvider?: AutocompleteProvider;
	externalEditor?: ExternalEditor;
}

const DEFAULT_EXTERNAL_EDITOR: ExternalEditor = {
	getCommand: getEditorCommand,
	open: (command, content) => openInEditor(command, content, { extension: ".andron.md" }),
};

/**
 * Multi-line setup editor built on pi-tui's `Editor`: soft wrap, bracketed
 * paste, inline `@file` completion, and an external-editor escape hatch.
 */
export class TextOverlay implements Component {
	#ui: TUI;
	#title: string;
	#mentions: boolean;
	#editor: Editor;
	#onSave: (text: string) => void;
	#onCancel: () => void;
	#externalEditor: ExternalEditor;
	#externalEditorRunning = false;
	#notice = "";

	constructor(
		ui: TUI,
		title: string,
		value: string,
		onSave: (text: string) => void,
		onCancel: () => void,
		mentions = false,
		options: TextOverlayOptions = {},
	) {
		this.#ui = ui;
		this.#title = title;
		this.#onSave = onSave;
		this.#onCancel = onCancel;
		this.#mentions = mentions;
		this.#externalEditor = options.externalEditor ?? DEFAULT_EXTERNAL_EDITOR;
		this.#editor = new Editor(getEditorTheme());
		this.#editor.focused = true;
		this.#editor.disableSubmit = true;
		this.#editor.setBorderVisible(false);
		this.#editor.setPaddingX(0);
		this.#editor.viewportRowsProvider = () => this.#ui.terminal.rows;
		this.#editor.onAutocompleteUpdate = () => this.#ui.requestRender();
		this.#editor.onChange = () => this.#ui.requestRender();
		if (mentions) {
			this.#editor.setAutocompleteProvider(options.autocompleteProvider ?? new MentionAutocompleteProvider());
		}
		this.#editor.setText(value);
	}

	handleInput(data: string): void {
		if (matchesKey(data, "ctrl+o")) {
			void this.#openExternalEditor();
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			this.#onSave(this.#editor.getText());
			return;
		}
		if (matchesKey(data, "escape")) {
			if (this.#editor.isShowingAutocomplete()) {
				this.#editor.handleInput(data);
				this.#ui.requestRender();
				return;
			}
			this.#onCancel();
			return;
		}
		if (this.#editor.isShowingAutocomplete() && (matchesKey(data, "enter") || matchesKey(data, "tab"))) {
			this.#editor.handleInput(data);
			this.#ui.requestRender();
			return;
		}
		// Plain Enter inserts a newline; submit is ctrl+s, not Enter.
		if (matchesKey(data, "enter")) {
			this.#editor.insertText("\n");
			this.#ui.requestRender();
			return;
		}
		this.#editor.handleInput(data);
		this.#ui.requestRender();
	}

	async #openExternalEditor(): Promise<void> {
		if (this.#externalEditorRunning) return;
		const command = this.#externalEditor.getCommand();
		if (!command) {
			this.#notice = "No editor configured. Set $VISUAL or $EDITOR environment variable.";
			this.#ui.requestRender();
			return;
		}
		this.#externalEditorRunning = true;
		try {
			this.#ui.stop();
			const result = await this.#externalEditor.open(command, this.#editor.getText());
			if (result !== null) {
				this.#editor.setText(result);
				this.#notice = "";
			}
		} catch (error) {
			this.#notice = `Failed to open external editor: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			this.#externalEditorRunning = false;
			this.#ui.start();
			this.#ui.requestRender();
		}
	}

	render(width: number): readonly string[] {
		const rows = Math.max(10, this.#ui.terminal.rows);
		const bodyWidth = Math.max(20, modalInnerWidth(width) - 2);
		const autocompleteActive = this.#editor.isShowingAutocomplete();
		const popupReserve = autocompleteActive ? Math.max(3, Math.min(8, rows - 10)) : 0;
		this.#editor.setAutocompleteMaxVisible(Math.max(3, Math.min(8, rows - 10)));
		this.#editor.setMaxHeight(Math.max(3, rows - 7 - popupReserve));
		const text = this.#editor.getText();
		const lines: string[] = [""];
		lines.push(...this.#editor.render(bodyWidth));
		if (rows >= 14) {
			lines.push(
				theme.fg("dim", `${text.length} chars · ${text.split("\n").length} lines · paste keeps line breaks`),
			);
		}
		if (this.#notice) lines.push(theme.fg("warning", this.#notice));
		lines.push(
			hintLine(
				theme,
				this.#mentions
					? [
							["@", "file"],
							["enter", "newline"],
							["ctrl+o", "editor"],
							["ctrl+s", "save"],
							["esc", "cancel"],
						]
					: [
							["enter", "newline"],
							["ctrl+o", "editor"],
							["ctrl+s", "save"],
							["esc", "cancel"],
						],
				bodyWidth,
			),
		);
		return modalFrame(this.#title, lines, width, rows);
	}

	invalidate(): void {
		this.#editor.invalidate();
	}
}
