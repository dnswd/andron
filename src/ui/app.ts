import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Component, TUI } from "@oh-my-pi/pi-tui";
import type { PromptLibrary } from "../adapters/prompt-library.ts";
import { PiTurnRunner } from "../adapters/pi-turn-runner.ts";
import { DebugJournal, DebugTurnRunner } from "../adapters/debug-journal.ts";
import type { TurnRunner } from "../core/turn-runner.ts";
import { resolveTopicMentions } from "../adapters/topic-files.ts";
import { createReadTool } from "../adapters/tools/read.ts";
import { createEditTool, createWriteTool } from "../adapters/tools/edit.ts";
import { createGlobTool, createGrepTool } from "../adapters/tools/search.ts";
import { createShellTool } from "../adapters/tools/shell.ts";
import { createBrowserTool } from "../adapters/tools/browser.ts";
import { createAskTool } from "../adapters/tools/ask.ts";
import { createReopenDiscussionTool } from "../adapters/tools/reopen.ts";
import { createEditReportTool } from "../adapters/tools/edit-report.ts";
import { ApprovalBroker } from "./discussion/approval.ts";
import { AskBroker } from "./discussion/ask.ts";
import type { ConfigStore, StoredConfig } from "../adapters/config-store.ts";
import { buildToolCatalog, filterToolNames, type ToolCatalogEntry, type ToolSpec } from "../core/tools.ts";
import { DiscussionEngine } from "../core/engine.ts";
import type { Catalog, ModelOption } from "../adapters/catalog.ts";
import type { SessionStore } from "../adapters/session-store.ts";
import {
	createSessionPersistence,
	deleteSessionArtifacts,
	syncSessionArtifacts,
	type SessionPersistence,
} from "../adapters/session-persistence.ts";
import type { SessionArtifacts } from "../adapters/session-artifacts.ts";
import {
	DEFAULT_SETTINGS,
	type Diagnostics,
	type ParticipantConfig,
	type PersistedSessionState,
	type SessionConfig,
	type ThinkingLevel,
} from "../core/types.ts";
import { DiscussionScreen } from "./discussion/screen.ts";
import { SessionsScreen } from "./sessions/screen.ts";
import { SetupScreen } from "./setup/screen.ts";

function seedParticipants(options: readonly ModelOption[]): SessionConfig["participants"] {
	const picks = options.slice(0, 2);
	const seed: ParticipantConfig[] = [];
	const names = ["Architect", "Pragmatist"];
	const thinking: ThinkingLevel[] = ["high", "medium"];
	for (let index = 0; index < picks.length; index++) {
		const option = picks[index];
		if (!option) continue;
		seed.push({
			id: `seed-${index}`,
			name: names[index] ?? `Agent ${index + 1}`,
			provider: option.provider,
			modelId: option.id,
			thinking: thinking[index] ?? "medium",
		});
	}
	return seed;
}

/** Drop tool names this build does not expose; an empty result is omitted from the participant. */
export function filterConfigTools(config: SessionConfig, availableTools: readonly string[]): SessionConfig {
	return {
		...config,
		participants: config.participants.map((participant) => {
			const tools = filterToolNames(participant.tools, availableTools);
			if (tools.length === 0) {
				const { tools: _discarded, ...rest } = participant;
				return rest;
			}
			return { ...participant, tools };
		}),
	};
}

export function configFromStored(
	stored: StoredConfig | null,
	catalog: Catalog,
	availableTools: readonly string[],
): SessionConfig {
	if (stored && stored.participants.length > 0) {
		return filterConfigTools(
			{
				topic: stored.lastTopic,
				participants: stored.participants,
				mom: stored.mom,
				settings: stored.settings,
			},
			availableTools,
		);
	}
	const participants = seedParticipants(catalog.options);
	const first = catalog.options[0];
	return {
		topic: "",
		participants,
		mom: first ? { name: "Minutes", provider: first.provider, modelId: first.id } : null,
		settings: { ...DEFAULT_SETTINGS },
	};
}

export interface AppStores {
	config: ConfigStore;
	sessions: SessionStore;
	prompts: PromptLibrary;
	artifacts: SessionArtifacts;
}

export class App implements Component {
	#ui: TUI;
	#catalog: Catalog;
	#runner: TurnRunner;
	#stores: AppStores;
	#persistence: SessionPersistence;
	#artifactWarning = "";
	#config: SessionConfig;
	#sessions: PersistedSessionState[];
	#toolCatalog: readonly ToolCatalogEntry[];
	#availableToolNames: readonly string[];
	#tools: readonly ToolSpec[];
	#approval: ApprovalBroker;
	#ask: AskBroker;
	#activeEngine: DiscussionEngine | undefined;
	#screen: Component & { dispose?(): void };
	#done = Promise.withResolvers<void>();
	#setupError = "";
	#diagnostics: Diagnostics | undefined;
	#debugJournal: DebugJournal | null = null;

	constructor(
		ui: TUI,
		catalog: Catalog,
		stores: AppStores,
		stored: StoredConfig | null,
		sessions: readonly PersistedSessionState[],
		browserCdpUrl?: string,
		diagnostics?: Diagnostics,
	) {
		this.#ui = ui;
		this.#catalog = catalog;
		this.#stores = stores;
		this.#diagnostics = diagnostics;
		this.#persistence = createSessionPersistence(
			stores.sessions,
			stores.artifacts,
			(error) => {
				this.#artifactWarning = error ?? "";
				this.#ui.requestRender();
			},
			this.#diagnostics,
		);
		const tools = [
			createReadTool(process.cwd()),
			createEditTool(process.cwd()),
			createWriteTool(process.cwd()),
			createGrepTool(process.cwd()),
			createGlobTool(process.cwd()),
		];
		this.#approval = new ApprovalBroker();
		this.#ask = new AskBroker();
		tools.push(
			createShellTool(process.cwd(), {
				approve: (request, signal) => this.#approval.request(request, signal),
			}),
			createAskTool({
				present: (request, signal) => this.#ask.request(request, signal),
				onAnswered: (_request, _result, content) => this.#activeEngine?.publishUserAnswer(content),
			}),
			createReopenDiscussionTool(),
			createEditReportTool(),
		);
		if (browserCdpUrl) tools.push(createBrowserTool({ cdpUrl: browserCdpUrl }));
		// edit-report is built into the Minutes writer, not a per-speaker tool.
		this.#toolCatalog = buildToolCatalog(tools.filter((tool) => tool.name !== "edit-report"));
		this.#availableToolNames = this.#toolCatalog.map((entry) => entry.name);
		this.#tools = tools;
		const innerRunner = new PiTurnRunner(catalog.registry, { tools, diagnostics: this.#diagnostics });
		this.#runner = new DebugTurnRunner(innerRunner, () => this.#debugJournal);
		this.#config = configFromStored(stored, catalog, this.#availableToolNames);
		this.#sessions = sessions.slice();
		this.#screen = this.#sessions.length > 0 ? this.#makeSessions() : this.#makeSetup();
	}

	run(): Promise<void> {
		return this.#done.promise;
	}

	#replaceScreen(screen: Component & { dispose?(): void }): void {
		this.#screen.dispose?.();
		this.#screen = screen;
		this.#ui.setFocus(this);
		this.#ui.requestRender();
	}

	#makeSetup(): Component {
		return new SetupScreen(
			this.#ui,
			this.#catalog,
			this.#stores.prompts,
			this.#toolCatalog,
			this.#config,
			{
				onConfigChanged: () => void this.#persist(),
				onStart: () => void this.#startSession(),
				onQuit: () => this.#finish(),
			},
			this.#setupError,
		);
	}

	#makeSessions(): Component {
		return new SessionsScreen(this.#ui, process.cwd(), this.#sessions, {
			onOpen: (state) => void this.#openSession(state),
			onFork: (state) => void this.#forkSession(state),
			onNew: () => {
				this.#setupError = "";
				this.#showSetup();
			},
			onDelete: (state) => this.#removeSession(state),
			onQuit: () => this.#finish(),
		});
	}

	#showSetup(): void {
		this.#replaceScreen(this.#makeSetup());
	}

	#showSessions(): void {
		this.#setupError = "";
		void this.#stores.sessions
			.list(process.cwd())
			.then((sessions) => {
				this.#sessions = sessions;
				this.#replaceScreen(sessions.length > 0 ? this.#makeSessions() : this.#makeSetup());
			})
			.catch(() => this.#showSetup());
	}

	#removeSession(state: PersistedSessionState): void {
		deleteSessionArtifacts(this.#stores.sessions, this.#stores.artifacts, state);
		this.#sessions = this.#sessions.filter((entry) => entry.id !== state.id);
		this.#replaceScreen(this.#sessions.length > 0 ? this.#makeSessions() : this.#makeSetup());
	}

	/** Branch a session into a new resumable one (same history, fresh id) and continue it. */
	async #forkSession(state: PersistedSessionState): Promise<void> {
		const forked = this.#stores.sessions.fork(state);
		this.#stores.sessions.save(forked);
		await this.#stores.sessions.flush();
		this.#sessions = [forked, ...this.#sessions];
		await this.#openSession(forked);
	}

	#persist(): void {
		void this.#stores.config
			.save({
				participants: this.#config.participants,
				mom: this.#config.mom,
				settings: this.#config.settings,
				lastTopic: this.#config.topic,
			})
			.catch(() => undefined);
	}

	async #startSession(): Promise<void> {
		this.#persist();
		this.#artifactWarning = "";
		let sessionConfig: SessionConfig;
		try {
			sessionConfig = await this.#stores.prompts.resolve(this.#config);
			const attachments = await resolveTopicMentions(sessionConfig.topic, process.cwd());
			if (attachments.length > 0) sessionConfig = { ...sessionConfig, attachments };
		} catch (error) {
			this.#setupError = error instanceof Error ? error.message : String(error);
			this.#showSetup();
			return;
		}
		await this.#resetTools();
		const engine = new DiscussionEngine(
			sessionConfig,
			this.#runner,
			undefined,
			{
				sessionId: randomUUID(),
				cwd: process.cwd(),
			},
			this.#diagnostics,
		);
		this.#setupError = "";
		this.#attach(engine, () => engine.start(), sessionConfig);
	}

	async #openSession(state: PersistedSessionState): Promise<void> {
		this.#config = state.config;
		await this.#resetTools();
		this.#diagnostics?.setSession?.(state.id);
		this.#artifactWarning = (await syncSessionArtifacts(this.#stores.artifacts, state)) ?? "";
		const engine = new DiscussionEngine(this.#config, this.#runner, state, undefined, this.#diagnostics);
		const active = state.phase === "discussion" || state.phase === "reporting";
		this.#attach(engine, active ? () => engine.resume() : () => Promise.resolve(), state.config);
	}

	async #resetTools(): Promise<void> {
		this.#approval.setGuard(true);
		this.#diagnostics?.setSession?.(null);
		this.#debugJournal?.session("close");
		await this.#debugJournal?.flush();
		this.#debugJournal?.close();
		this.#debugJournal = null;
		await this.#diagnostics?.flush?.();
		await Promise.all(this.#tools.map((tool) => tool.resetSession?.()));
	}

	async #returnToSessions(): Promise<void> {
		await this.#resetTools();
		this.#activeEngine = undefined;
		this.#showSessions();
	}

	#attach(engine: DiscussionEngine, run: () => Promise<void>, sessionConfig: SessionConfig): void {
		this.#activeEngine = engine;
		engine.onStateChange = () => {
			void this.#persistence.record(engine.snapshot());
		};
		const artifactDir = this.#stores.artifacts.dirFor(engine.snapshot());
		this.#debugJournal = artifactDir ? new DebugJournal(join(artifactDir, "debug")) : null;
		this.#debugJournal?.session("open", {
			sessionId: engine.sessionId,
			phase: engine.phase,
			cwd: engine.cwd,
			config: sessionConfig,
		});
		this.#diagnostics?.setSession?.(engine.sessionId);
		const debugJournal = this.#debugJournal;
		engine.subscribe((event) => debugJournal?.event(event));
		const screen = new DiscussionScreen(
			this.#ui,
			engine,
			sessionConfig,
			{
				onReturnToSetup: () => void this.#returnToSessions(),
				onQuit: () => this.#finish(),
			},
			{ dir: artifactDir, warning: () => this.#artifactWarning || null },
			this.#approval,
			this.#ask,
		);
		this.#replaceScreen(screen);
		void run().catch((error) => {
			this.#setupError = error instanceof Error ? error.message : String(error);
			this.#screen.dispose?.();
			this.#screen = this.#makeSetup();
			this.#ui.setFocus(this);
			this.#ui.requestRender();
		});
	}

	#finish(): void {
		this.#screen.dispose?.();
		this.#done.resolve();
	}

	async flush(): Promise<void> {
		await this.#resetTools();
		await this.#persistence.flush();
		await this.#stores.artifacts.flush();
		await this.#stores.sessions.flush();
	}

	render(width: number): readonly string[] {
		return this.#screen.render(width);
	}

	handleInput(data: string): void {
		this.#screen.handleInput?.(data);
	}

	invalidate(): void {
		this.#screen.invalidate?.();
	}
}
