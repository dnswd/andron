#!/usr/bin/env bun
import { initTheme, ProcessTerminal, TUI } from "@oh-my-pi/pi-tui";
import { loadConfig } from "./config-store.ts";
import { loadCatalog } from "./models.ts";
import { flushSession, listSessions, migrateLegacySession } from "./session-store.ts";
import { App } from "./ui/app.ts";

async function main(): Promise<void> {
	process.stdout.write("Loading models…\n");
	const cwd = process.cwd();
	await migrateLegacySession(cwd);
	const [catalog, stored, sessions] = await Promise.all([loadCatalog(), loadConfig(), listSessions(cwd)]);
	if (catalog.options.length === 0) {
		process.stderr.write(
			"No authenticated chat models found. Configure credentials for OMP (for example with `omp /login`) and retry.\n",
		);
		process.exitCode = 1;
		return;
	}
	await initTheme();
	const ui = new TUI(new ProcessTerminal());
	const app = new App(ui, catalog, stored, sessions);
	const overlay = ui.showOverlay(app, {
		fullscreen: true,
		anchor: "top-left",
		width: "100%",
		maxHeight: "100%",
		margin: 0,
		mouseTracking: false,
	});
	ui.setFocus(app);
	ui.start();
	try {
		await app.run();
	} finally {
		await flushSession();
		overlay.hide();
		ui.stop();
	}
}

main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exit(1);
});
