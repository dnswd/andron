import {
	matchesKey,
	theme,
	type Component,
	type TUI,
} from "@oh-my-pi/pi-tui";
import type { Catalog, ModelOption } from "../models.ts";
import { clampThinkingLevel, modelKey, supportedThinkingLevels } from "../models.ts";
import { listPromptFiles, promptsDir, readPromptFile } from "../prompt-files.ts";
import { listMentionFiles } from "../file-mentions.ts";
import type { ParticipantConfig, SessionConfig, ThinkingLevel } from "../types.ts";
import { fit, hintLine, rule } from "./chrome.ts";
import { FileMentionPicker } from "./file-mention-picker.ts";
import { modalFrame, modalInnerWidth } from "./modal.ts";
import { LineEditorState, TextAreaState } from "./text-input.ts";

export interface SetupCallbacks {
	onConfigChanged: () => void;
	onStart: () => void;
	onQuit: () => void;
}

interface ParticipantDraft {
	name: string;
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	systemPrompt: string;
	systemPromptFile: string;
}

function filterModels(options: readonly ModelOption[], query: string): ModelOption[] {
	const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return options.slice();
	return options.filter((option) => {
		const haystack = `${option.key} ${option.name}`.toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	});
}

class ModelPicker implements Component {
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

class AgentForm implements Component {
	#ui: TUI;
	#catalog: Catalog;
	#mom: boolean;
	#draft: ParticipantDraft;
	#name = new LineEditorState();
	#field = 0;
	#picker: ModelPicker | null = null;
	#filePicker: PromptFilePicker | null = null;
	#promptEditor: TextOverlay | null = null;
	#onSave: (draft: ParticipantDraft) => void;
	#onCancel: () => void;
	#error = "";

	constructor(
		ui: TUI,
		catalog: Catalog,
		mom: boolean,
		draft: ParticipantDraft,
		onSave: (draft: ParticipantDraft) => void,
		onCancel: () => void,
	) {
		this.#ui = ui;
		this.#catalog = catalog;
		this.#mom = mom;
		this.#draft = { ...draft };
		this.#name.set(draft.name);
		this.#onSave = onSave;
		this.#onCancel = onCancel;
	}

	#fields(): number {
		return this.#mom ? 3 : 4;
	}

	#promptField(): number {
		return this.#mom ? 2 : 3;
	}

	#thinkingOptions(): readonly ThinkingLevel[] {
		return supportedThinkingLevels(this.#catalog.registry, this.#draft.provider, this.#draft.modelId);
	}

	#save(): void {
		this.#draft.name = this.#name.value.trim();
		if (!this.#draft.name) {
			this.#error = "Name is required";
			this.#ui.requestRender();
			return;
		}
		if (!this.#draft.modelId) {
			this.#error = "Choose a model";
			this.#ui.requestRender();
			return;
		}
		this.#draft.systemPrompt = this.#draft.systemPrompt.trim();
		this.#onSave({ ...this.#draft });
	}

	handleInput(data: string): void {
		if (this.#filePicker) {
			this.#filePicker.handleInput(data);
			this.#ui.requestRender();
			return;
		}
		if (this.#promptEditor) {
			this.#promptEditor.handleInput(data);
			this.#ui.requestRender();
			return;
		}
		if (this.#picker) {
			this.#picker.handleInput(data);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.#onCancel();
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			this.#save();
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "down")) {
			this.#field = Math.min(this.#fields() - 1, this.#field + 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
			this.#field = Math.max(0, this.#field - 1);
			this.#ui.requestRender();
			return;
		}
		if (this.#field === 0) {
			if (matchesKey(data, "enter")) {
				this.#field = 1;
				this.#ui.requestRender();
				return;
			}
			if (this.#name.handle(data)) this.#ui.requestRender();
			return;
		}
		if (this.#field === 1) {
			if (matchesKey(data, "enter")) {
				this.#picker = new ModelPicker(
					this.#ui,
					this.#catalog.options,
					modelKey(this.#draft.provider, this.#draft.modelId),
					(option) => {
						this.#draft.provider = option.provider;
						this.#draft.modelId = option.id;
						this.#draft.thinking = clampThinkingLevel(
							this.#catalog.registry,
							option.provider,
							option.id,
							this.#draft.thinking,
						);
						this.#picker = null;
						this.#field = this.#mom ? 1 : 2;
						this.#ui.requestRender();
					},
					() => {
						this.#picker = null;
						this.#ui.requestRender();
					},
				);
				this.#ui.requestRender();
			}
			return;
		}
		if (!this.#mom && this.#field === 2) {
			const options = this.#thinkingOptions();
			const index = Math.max(0, options.indexOf(this.#draft.thinking));
			if (matchesKey(data, "left")) {
				this.#draft.thinking = options[(index - 1 + options.length) % options.length] ?? "off";
				this.#ui.requestRender();
				return;
			}
			if (matchesKey(data, "right")) {
				this.#draft.thinking = options[(index + 1) % options.length] ?? "off";
				this.#ui.requestRender();
				return;
			}
			if (matchesKey(data, "enter")) {
				this.#field = this.#promptField();
				this.#ui.requestRender();
			}
			return;
		}
		if (this.#field === this.#promptField()) {
			if (matchesKey(data, "enter")) {
				this.#editPrompt();
				return;
			}
			if (data === "f") {
				this.#openFilePicker();
				return;
			}
			if (data === "x" && this.#draft.systemPromptFile) {
				this.#draft.systemPromptFile = "";
				this.#ui.requestRender();
			}
		}
	}

	#openFilePicker(): void {
		void listPromptFiles()
			.then((files) => {
				this.#filePicker = new PromptFilePicker(
					this.#ui,
					promptsDir(),
					files,
					(name) => {
						this.#draft.systemPromptFile = name;
						this.#draft.systemPrompt = "";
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
			.catch((error) => {
				this.#error = error instanceof Error ? error.message : String(error);
				this.#ui.requestRender();
			});
	}

	#editPrompt(): void {
		const file = this.#draft.systemPromptFile;
		if (file) {
			void readPromptFile(file)
				.then((content) => this.#openPromptEditor(content, true))
				.catch((error) => {
					this.#error = error instanceof Error ? error.message : String(error);
					this.#ui.requestRender();
				});
			return;
		}
		this.#openPromptEditor(this.#draft.systemPrompt, false);
	}

	#openPromptEditor(value: string, detachFile: boolean): void {
		this.#promptEditor = new TextOverlay(
			this.#ui,
			`SYSTEM PROMPT · ${this.#name.value.trim() || (this.#mom ? "MINUTES WRITER" : "PARTICIPANT")}`,
			value,
			(text) => {
				this.#draft.systemPrompt = text;
				if (detachFile) this.#draft.systemPromptFile = "";
				this.#promptEditor = null;
				this.#ui.requestRender();
			},
			() => {
				this.#promptEditor = null;
				this.#ui.requestRender();
			},
		);
		this.#ui.requestRender();
	}

	render(width: number): readonly string[] {
		if (this.#filePicker) return this.#filePicker.render(width);
		if (this.#promptEditor) return this.#promptEditor.render(width);
		if (this.#picker) return this.#picker.render(width);
		const rows = Math.max(10, this.#ui.terminal.rows);
		const inner = modalInnerWidth(width);
		const lines: string[] = [];
		const fieldWidth = Math.max(10, inner - 12);
		const label = (field: number, text: string): string =>
			field === this.#field ? theme.fg("accent", `▸ ${text}`) : theme.fg("muted", `  ${text}`);
		lines.push(`${label(0, "Name    ")} ${this.#name.render(theme, fieldWidth, "e.g. Architect")}`);
		lines.push("");
		const modelText = this.#draft.modelId
			? `${this.#draft.provider}/${this.#draft.modelId}`
			: theme.fg("dim", "not selected — press enter");
		lines.push(`${label(1, "Model   ")} ${this.#field === 1 ? theme.fg("accent", modelText) : modelText}`);
		if (!this.#mom) {
			lines.push("");
			const thinking =
				this.#field === 2 ? theme.fg("accent", `◂ ${this.#draft.thinking} ▸`) : this.#draft.thinking;
			lines.push(`${label(2, "Thinking")} ${thinking}`);
		}
		lines.push("");
		const promptField = this.#promptField();
		const custom = this.#draft.systemPrompt.trim();
		const linkedFile = this.#draft.systemPromptFile;
		const promptText = linkedFile
			? `file: ${linkedFile} · reloaded for each new session`
			: custom
				? `custom · ${custom.length} chars · ${custom.split("\n")[0]?.slice(0, 48) ?? ""}`
				: "default rules — enter to edit or f to load a file";
		lines.push(
			`${label(promptField, "Prompt  ")} ${this.#field === promptField ? theme.fg("accent", promptText) : linkedFile ? theme.fg("success", promptText) : theme.fg("dim", promptText)}`,
		);
		lines.push("");
		if (this.#error) lines.push(theme.fg("error", `  ${this.#error}`));
		lines.push("");
		lines.push(
			hintLine(
				theme,
				[
					["tab", "next"],
					["←→", this.#mom ? "field" : "thinking"],
					["enter", "open"],
					["f", "load file"],
					["x", "unlink"],
					["ctrl+s", "save"],
					["esc", "cancel"],
				],
				inner,
			),
		);
		return modalFrame(this.#mom ? "MINUTES WRITER" : "PARTICIPANT", lines, width, rows);
	}

	invalidate(): void {}
}

class PromptFilePicker implements Component {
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
		const rows = Math.max(10, this.#ui.terminal.rows);
		const lines: string[] = [];
		lines.push(theme.fg("dim", this.#dir));
		lines.push("");
		if (this.#files.length === 0) {
			lines.push(theme.fg("warning", "No prompt files found."));
			lines.push("");
			lines.push(theme.fg("dim", "Create .md or .txt files in the directory above,"));
			lines.push(theme.fg("dim", "then reopen this picker."));
		} else {
			const visible = Math.max(3, Math.min(this.#files.length, rows - 12));
			const start = Math.max(0, Math.min(this.#selected - visible + 1, this.#files.length - visible));
			for (let index = start; index < Math.min(this.#files.length, start + visible); index++) {
				const file = this.#files[index];
				if (!file) continue;
				const marker = index === this.#selected ? theme.fg("accent", "▸ ") : "  ";
				lines.push(marker + (index === this.#selected ? theme.fg("accent", theme.bold(file)) : file));
			}
		}
		lines.push("");
		lines.push(hintLine(theme, [["↑↓", "select"], ["enter", "link"], ["esc", "cancel"]], modalInnerWidth(width)));
		return modalFrame("LOAD PROMPT FILE", lines, width, rows);
	}

	invalidate(): void {}
}

class TextOverlay implements Component {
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

class SettingsOverlay implements Component {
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

export class SetupScreen implements Component {
	#ui: TUI;
	#catalog: Catalog;
	#config: SessionConfig;
	#callbacks: SetupCallbacks;
	#selected = 0;
	#overlay: Component | null = null;
	#error = "";

	constructor(ui: TUI, catalog: Catalog, config: SessionConfig, callbacks: SetupCallbacks, initialError = "") {
		this.#ui = ui;
		this.#catalog = catalog;
		this.#config = config;
		this.#callbacks = callbacks;
		this.#error = initialError;
	}

	handleInput(data: string): void {
		if (this.#overlay) {
			if (matchesKey(data, "ctrl+c")) {
				this.#callbacks.onQuit();
				return;
			}
			this.#overlay.handleInput?.(data);
			return;
		}
		if (matchesKey(data, "ctrl+c") || data === "q") {
			this.#callbacks.onQuit();
			return;
		}
		if (matchesKey(data, "up")) {
			this.#selected = Math.max(0, this.#selected - 1);
			this.#ui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.#selected = Math.min(this.#config.participants.length - 1, this.#selected + 1);
			this.#ui.requestRender();
			return;
		}
		if (data === "a") {
			this.#openAgentForm(null);
			return;
		}
		if (data === "e" || matchesKey(data, "enter")) {
			const participant = this.#config.participants[this.#selected];
			if (participant) this.#openAgentForm(participant);
			else this.#openAgentForm(null);
			return;
		}
		if (data === "d") {
			const participant = this.#config.participants[this.#selected];
			if (!participant) return;
			this.#config.participants = this.#config.participants.filter((p) => p !== participant);
			this.#selected = Math.max(0, Math.min(this.#selected, this.#config.participants.length - 1));
			this.#callbacks.onConfigChanged();
			this.#ui.requestRender();
			return;
		}
		if (data === "m") {
			this.#openMomForm();
			return;
		}
		if (data === "t") {
			this.#error = "";
			this.#overlay = new TextOverlay(
				this.#ui,
				"DISCUSSION TOPIC",
				this.#config.topic,
				(value) => {
					this.#config.topic = value.trim();
					this.#overlay = null;
					this.#callbacks.onConfigChanged();
					this.#ui.requestRender();
				},
				() => {
					this.#overlay = null;
					this.#ui.requestRender();
				},
				true,
			);
			this.#ui.requestRender();
			return;
		}
		if (data === "s") {
			this.#overlay = new SettingsOverlay(
				this.#ui,
				this.#config,
				() => {
					this.#overlay = null;
					this.#ui.requestRender();
				},
				() => this.#callbacks.onConfigChanged(),
			);
			this.#ui.requestRender();
			return;
		}
		if (data === "r") {
			this.#start();
		}
	}

	#start(): void {
		if (this.#config.participants.length < 2) {
			this.#error = "Add at least two participants (a).";
			this.#ui.requestRender();
			return;
		}
		if (!this.#config.mom) {
			this.#error = "Assign a Minutes writer (m).";
			this.#ui.requestRender();
			return;
		}
		if (!this.#config.topic.trim()) {
			this.#error = "Set the discussion topic (t).";
			this.#ui.requestRender();
			return;
		}
		if (this.#catalog.options.length === 0) {
			this.#error = "No authenticated models available.";
			this.#ui.requestRender();
			return;
		}
		this.#error = "";
		this.#callbacks.onStart();
	}

	#openAgentForm(existing: ParticipantConfig | null): void {
		this.#error = "";
		const fallback = this.#catalog.options[0];
		if (!fallback) {
			this.#error = "No authenticated models available.";
			this.#ui.requestRender();
			return;
		}
		const draft: ParticipantDraft = existing
			? {
					name: existing.name,
					provider: existing.provider,
					modelId: existing.modelId,
					thinking: clampThinkingLevel(
						this.#catalog.registry,
						existing.provider,
						existing.modelId,
						existing.thinking,
					),
					systemPrompt: existing.systemPrompt ?? "",
					systemPromptFile: existing.systemPromptFile ?? "",
				}
			: {
					name: `Agent ${this.#config.participants.length + 1}`,
					provider: fallback.provider,
					modelId: fallback.id,
					thinking: clampThinkingLevel(this.#catalog.registry, fallback.provider, fallback.id, "medium"),
					systemPrompt: "",
					systemPromptFile: "",
				};
		this.#overlay = new AgentForm(
			this.#ui,
			this.#catalog,
			false,
			draft,
			(saved) => {
				if (existing) {
					existing.name = saved.name;
					existing.provider = saved.provider;
					existing.modelId = saved.modelId;
					existing.thinking = saved.thinking;
					existing.systemPrompt = saved.systemPrompt || undefined;
					existing.systemPromptFile = saved.systemPromptFile || undefined;
				} else {
					this.#config.participants.push({
						id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
						name: saved.name,
						provider: saved.provider,
						modelId: saved.modelId,
						thinking: saved.thinking,
						systemPrompt: saved.systemPrompt || undefined,
						systemPromptFile: saved.systemPromptFile || undefined,
					});
					this.#selected = this.#config.participants.length - 1;
				}
				this.#overlay = null;
				this.#callbacks.onConfigChanged();
				this.#ui.requestRender();
			},
			() => {
				this.#overlay = null;
				this.#ui.requestRender();
			},
		);
		this.#ui.requestRender();
	}

	#openMomForm(): void {
		const fallback = this.#catalog.options[0];
		if (!fallback) {
			this.#error = "No authenticated models available.";
			this.#ui.requestRender();
			return;
		}
		const current = this.#config.mom;
		const draft: ParticipantDraft = {
			name: current?.name ?? "Minutes",
			provider: current?.provider ?? fallback.provider,
			modelId: current?.modelId ?? fallback.id,
			thinking: "off",
			systemPrompt: current?.systemPrompt ?? "",
			systemPromptFile: current?.systemPromptFile ?? "",
		};
		this.#overlay = new AgentForm(
			this.#ui,
			this.#catalog,
			true,
			draft,
			(saved) => {
				this.#config.mom = {
					name: saved.name,
					provider: saved.provider,
					modelId: saved.modelId,
					systemPrompt: saved.systemPrompt || undefined,
					systemPromptFile: saved.systemPromptFile || undefined,
				};
				this.#overlay = null;
				this.#callbacks.onConfigChanged();
				this.#ui.requestRender();
			},
			() => {
				this.#overlay = null;
				this.#ui.requestRender();
			},
		);
		this.#ui.requestRender();
	}

	render(width: number): readonly string[] {
		const rows = Math.max(10, this.#ui.terminal.rows);
		if (this.#overlay) return this.#overlay.render(width);
		const lines: string[] = [];
		lines.push(
			`${theme.fg("accent", theme.bold("◈ ANDRON"))} ${theme.fg("muted", "setup")} ${theme.fg("dim", "· multi-agent discussion harness")}`,
		);
		lines.push(rule(theme, "TOPIC", width));
		const topicLines = this.#config.topic.trim()
			? this.#config.topic.trim().split("\n").slice(0, 3)
			: [theme.fg("dim", "(no topic yet — press t to write the opening prompt)")];
		for (const line of topicLines) lines.push(`  ${fit(line, width - 2)}`);
		lines.push("");
		lines.push(rule(theme, "PARTICIPANTS", width));
		if (this.#config.participants.length === 0) {
			lines.push(theme.fg("dim", "  none yet — press a to add the first participant"));
		} else {
			for (let index = 0; index < this.#config.participants.length; index++) {
				const participant = this.#config.participants[index];
				if (!participant) continue;
				const selected = index === this.#selected;
				const marker = selected ? theme.fg("accent", "▸ ") : "  ";
				const name = selected ? theme.fg("accent", theme.bold(participant.name)) : theme.fg("text", participant.name);
				const model = theme.fg("muted", `${participant.provider}/${participant.modelId}`);
				const effective = clampThinkingLevel(
					this.#catalog.registry,
					participant.provider,
					participant.modelId,
					participant.thinking,
				);
				const thinking = theme.fg("dim", `· ${effective}`);
				const hasPrompt = Boolean(participant.systemPrompt?.trim() || participant.systemPromptFile);
				const custom = hasPrompt ? theme.fg("accent", participant.systemPromptFile ? " ⎘" : " ✎") : "";
				lines.push(fit(`${marker}${name}${custom} ${model} ${thinking}`, width));
			}
		}
		lines.push("");
		lines.push(rule(theme, "MINUTES WRITER", width));
		if (this.#config.mom) {
			const mom = this.#config.mom;
			const custom = mom.systemPrompt?.trim() || mom.systemPromptFile
				? theme.fg("accent", mom.systemPromptFile ? " ⎘" : " ✎")
				: "";
			lines.push(
				fit(
					`  ${theme.fg("success", mom.name)}${custom} ${theme.fg("muted", `${mom.provider}/${mom.modelId}`)} ${theme.fg("dim", "· no thinking")}`,
					width,
				),
			);
		} else {
			lines.push(theme.fg("dim", "  not assigned — press m"));
		}
		lines.push("");
		lines.push(rule(theme, "SETTINGS", width));
		const settings = this.#config.settings;
		lines.push(
			fit(
				theme.fg(
					"muted",
					`  rounds ${settings.maxRounds} · report passes ${settings.maxReportPasses} · steering ${settings.steerBehavior} · ${settings.maxOutputTokens} tokens/turn · ${this.#catalog.options.length} models`,
				),
				width,
			),
		);
		while (lines.length < rows - 3) lines.push("");
		lines.push(rule(theme, "", width));
		lines.push(
			hintLine(
				theme,
				[
					["↑↓", "select"],
					["enter/e", "edit"],
					["a", "add"],
					["d", "delete"],
					["m", "minutes"],
					["t", "topic"],
					["s", "settings"],
					["r", "run"],
					["q", "quit"],
				],
				width,
			),
		);
		lines.push(this.#error ? theme.fg("error", fit(this.#error, width)) : "");
		return lines.slice(0, rows);
	}

	invalidate(): void {
		this.#overlay?.invalidate?.();
	}
}
