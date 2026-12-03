#!/usr/bin/env bun
import { join } from "node:path";
import { initTheme, ProcessTerminal, TUI } from "@oh-my-pi/pi-tui";
import { createPromptLibrary } from "./adapters/prompt-library.ts";
import { createConfigStore } from "./adapters/config-store.ts";
import { createConcurrencyMonitor } from "./adapters/concurrency-monitor.ts";
import { andronDir } from "./home.ts";
import { loadCatalog } from "./adapters/catalog.ts";
import { createSessionStore } from "./adapters/session-store.ts";
import { createSessionArtifacts } from "./adapters/session-artifacts.ts";
import { App } from "./ui/app.ts";

async function main(): Promise<void> {
	process.stdout.write("Loading models…\n");
	const cwd = process.cwd();
	const home = andronDir();
	const diagnostics = createConcurrencyMonitor(join(home, "logs"));
	process.on("uncaughtExceptionMonitor", (error) => {
		diagnostics.record("uncaught_exception", {
			message: error.message,
			...(error.stack ? { stack: error.stack } : {}),
		});
	});
	process.on("unhandledRejection", (reason) => {
		diagnostics.record("unhandled_rejection", {
			message: reason instanceof Error ? reason.message : String(reason),
			...(reason instanceof Error && reason.stack ? { stack: reason.stack } : {}),
		});
	});
	const stores = {
		config: createConfigStore(home),
		sessions: createSessionStore(home, diagnostics),
		prompts: createPromptLibrary(home),
		artifacts: createSessionArtifacts(home, diagnostics),
	};
	await stores.sessions.migrateLegacy(cwd);
	const [catalog, stored, sessions] = await Promise.all([
		loadCatalog(),
		stores.config.load(),
		stores.sessions.list(cwd),
	]);
	if (catalog.options.length === 0) {
		process.stderr.write(
			"No authenticated chat models found. Configure credentials for OMP (for example with `omp /login`) and retry.\n",
		);
		process.exitCode = 1;
		return;
	}
	await initTheme();
	const ui = new TUI(new ProcessTerminal());
	const app = new App(ui, catalog, stores, stored, sessions, process.env.ANDRON_CDP_URL?.trim(), diagnostics);
	const overlay = ui.showOverlay(app, {
		fullscreen: true,
		anchor: "top-left",
		width: "100%",
		maxHeight: "100%",
		margin: 0,
		// Wheel scrolling needs mouse reports; shift+drag still selects text natively.
		mouseTracking: true,
	});
	ui.setFocus(app);
	ui.start();
	try {
		await app.run();
	} finally {
		await app.flush();
		await diagnostics.flush();
		overlay.hide();
		ui.stop();
	}
}

main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exit(1);
});
