import { matchesKey, theme, visibleWidth, type Component, type TUI } from "@oh-my-pi/pi-tui";
import type { Catalog } from "../../adapters/catalog.ts";
import { clampThinkingLevel, modelKey, supportedThinkingLevels } from "../../adapters/catalog.ts";
import type { PromptLibrary } from "../../adapters/prompt-library.ts";
import { filterToolNames, type ToolCatalogEntry } from "../../core/tools.ts";
import type { ThinkingLevel } from "../../core/types.ts";
import { fit, hintLine, padRight } from "../components/chrome.ts";
import { modalFrame, modalInnerWidth } from "../components/modal.ts";
import { LineEditorState } from "../components/text-input.ts";
import { ModelPicker } from "./model-picker.ts";
import { PromptFilePicker } from "./prompt-file-picker.ts";
import { TextOverlay } from "./text-overlay.ts";
import { ToolPicker } from "./tool-picker.ts";

function floatOver(base: readonly string[], panel: readonly string[], width: number, top: number): string[] {
	const out = [...base];
	const panelWidth = panel[0] ? visibleWidth(panel[0]) : 0;
	const left = Math.max(0, Math.floor((width - panelWidth) / 2));
	for (let index = 0; index < panel.length; index++) {
		const row = top + index;
		if (row < 0 || row >= out.length) continue;
		out[row] = padRight(padRight(fit(out[row] ?? "", left), left) + (panel[index] ?? ""), width);
	}
	return out;
}

export interface ParticipantDraft {
	name: string;
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	systemPrompt: string;
	systemPromptFile: string;
	tools: string[];
}

export class AgentForm implements Component {
	#ui: TUI;
	#catalog: Catalog;
	#promptLibrary: PromptLibrary;
	#availableTools: readonly ToolCatalogEntry[];
	#mom: boolean;
	#draft: ParticipantDraft;
	#name = new LineEditorState();
	#field = 0;
	#picker: ModelPicker | null = null;
	#filePicker: PromptFilePicker | null = null;
	#toolPicker: ToolPicker | null = null;
	#promptEditor: TextOverlay | null = null;
	#onSave: (draft: ParticipantDraft) => void;
	#onCancel: () => void;
	#error = "";

	constructor(
		ui: TUI,
		catalog: Catalog,
		promptLibrary: PromptLibrary,
		availableTools: readonly ToolCatalogEntry[],
		mom: boolean,
		draft: ParticipantDraft,
		onSave: (draft: ParticipantDraft) => void,
		onCancel: () => void,
	) {
		this.#ui = ui;
		this.#catalog = catalog;
		this.#promptLibrary = promptLibrary;
		this.#availableTools = availableTools;
		this.#mom = mom;
		this.#draft = { ...draft, tools: [...draft.tools] };
		this.#name.set(draft.name);
		this.#onSave = onSave;
		this.#onCancel = onCancel;
	}

	#fields(): number {
		return this.#mom ? 4 : 5;
	}

	#toolsField(): number {
		return this.#mom ? 2 : 3;
	}

	#promptField(): number {
		return this.#mom ? 3 : 4;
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
		this.#draft.tools = filterToolNames(
			this.#draft.tools,
			this.#availableTools.map((tool) => tool.name),
		);
		this.#onSave({ ...this.#draft });
	}

	handleInput(data: string): void {
		if (this.#toolPicker) {
			this.#toolPicker.handleInput(data);
			this.#ui.requestRender();
			return;
		}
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
						this.#field = 2;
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
				this.#field = 3;
				this.#ui.requestRender();
			}
			return;
		}
		if (this.#field === this.#toolsField()) {
			if (matchesKey(data, "enter")) this.#openToolPicker();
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

	#openToolPicker(): void {
		this.#toolPicker = new ToolPicker(
			this.#ui,
			this.#availableTools,
			this.#draft.tools,
			(names) => {
				this.#draft.tools = names;
				this.#toolPicker = null;
				this.#field = this.#promptField();
				this.#ui.requestRender();
			},
			() => {
				this.#toolPicker = null;
				this.#ui.requestRender();
			},
		);
		this.#ui.requestRender();
	}

	#openFilePicker(): void {
		void this.#promptLibrary
			.list()
			.then((files) => {
				this.#filePicker = new PromptFilePicker(
					this.#ui,
					this.#promptLibrary.dir,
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
			void this.#promptLibrary
				.read(file)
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
		if (this.#toolPicker) return this.#toolPicker.render(width);
		if (this.#promptEditor) return this.#promptEditor.render(width);
		if (this.#picker) return this.#picker.render(width);
		const rows = Math.max(10, this.#ui.terminal.rows);
		const base = this.#renderForm(width, rows);
		if (!this.#filePicker) return base;
		const panel = this.#filePicker.render(width);
		const top = Math.max(1, Math.floor((rows - panel.length) / 2));
		return floatOver(base, panel, width, top);
	}

	#renderForm(width: number, rows: number): string[] {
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
		const toolsField = this.#toolsField();
		const toolText = this.#draft.tools.length > 0 ? this.#draft.tools.join(", ") : "none";
		lines.push(
			`${label(toolsField, "Tools   ")} ${
				this.#field === toolsField
					? theme.fg("accent", toolText)
					: toolText === "none"
						? theme.fg("dim", toolText)
						: toolText
			}`,
		);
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
