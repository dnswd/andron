import {
	matchesKey,
	theme,
	type Component,
	type TUI,
} from "@oh-my-pi/pi-tui";
import type { Catalog } from "../../adapters/catalog.ts";
import { clampThinkingLevel } from "../../adapters/catalog.ts";
import type { PromptLibrary } from "../../adapters/prompt-library.ts";
import { filterToolNames, type ToolCatalogEntry } from "../../core/tools.ts";
import type { ParticipantConfig, SessionConfig } from "../../core/types.ts";
import { fit, hintLine, rule } from "../components/chrome.ts";
import { AgentForm, type ParticipantDraft } from "./agent-form.ts";
import { SettingsOverlay } from "./settings-overlay.ts";
import { TextOverlay } from "./text-overlay.ts";

export interface SetupCallbacks {
	onConfigChanged: () => void;
	onStart: () => void;
	onQuit: () => void;
}

export class SetupScreen implements Component {
	#ui: TUI;
	#catalog: Catalog;
	#promptLibrary: PromptLibrary;
	#availableTools: readonly ToolCatalogEntry[];
	#config: SessionConfig;
	#callbacks: SetupCallbacks;
	#selected = 0;
	#overlay: Component | null = null;
	#error = "";

	constructor(
		ui: TUI,
		catalog: Catalog,
		promptLibrary: PromptLibrary,
		availableTools: readonly ToolCatalogEntry[],
		config: SessionConfig,
		callbacks: SetupCallbacks,
		initialError = "",
	) {
		this.#ui = ui;
		this.#catalog = catalog;
		this.#promptLibrary = promptLibrary;
		this.#availableTools = availableTools;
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
					tools: filterToolNames(
						existing.tools,
						this.#availableTools.map((tool) => tool.name),
					),
				}
			: {
					name: `Agent ${this.#config.participants.length + 1}`,
					provider: fallback.provider,
					modelId: fallback.id,
					thinking: clampThinkingLevel(this.#catalog.registry, fallback.provider, fallback.id, "medium"),
					systemPrompt: "",
					systemPromptFile: "",
					tools: [],
				};
		this.#overlay = new AgentForm(
			this.#ui,
			this.#catalog,
			this.#promptLibrary,
			this.#availableTools,
			false,
			draft,
			(saved) => {
				const tools = saved.tools.length > 0 ? saved.tools : undefined;
				if (existing) {
					existing.name = saved.name;
					existing.provider = saved.provider;
					existing.modelId = saved.modelId;
					existing.thinking = saved.thinking;
					existing.systemPrompt = saved.systemPrompt || undefined;
					existing.systemPromptFile = saved.systemPromptFile || undefined;
					if (tools) existing.tools = tools;
					else delete existing.tools;
				} else {
					this.#config.participants.push({
						id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
						name: saved.name,
						provider: saved.provider,
						modelId: saved.modelId,
						thinking: saved.thinking,
						systemPrompt: saved.systemPrompt || undefined,
						systemPromptFile: saved.systemPromptFile || undefined,
						...(tools ? { tools } : {}),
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
			tools: filterToolNames(
				current?.tools,
				this.#availableTools.map((tool) => tool.name),
			),
		};
		this.#overlay = new AgentForm(
			this.#ui,
			this.#catalog,
			this.#promptLibrary,
			this.#availableTools,
			true,
			draft,
			(saved) => {
				const tools = saved.tools.length > 0 ? saved.tools : undefined;
				this.#config.mom = {
					name: saved.name,
					provider: saved.provider,
					modelId: saved.modelId,
					systemPrompt: saved.systemPrompt || undefined,
					systemPromptFile: saved.systemPromptFile || undefined,
					...(tools ? { tools } : {}),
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
					`  ${theme.fg("success", mom.name)}${custom} ${theme.fg("muted", `${mom.provider}/${mom.modelId}`)} ${theme.fg("dim", `· no thinking · tools: ${mom.tools?.length ? mom.tools.join(", ") : "none"}`)}`,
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
