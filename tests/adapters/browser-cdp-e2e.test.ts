import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BrowserTool,
	UNTRUSTED_CONTENT_END,
	UNTRUSTED_CONTENT_START,
} from "../../src/adapters/tools/browser.ts";

/**
 * Opt-in real-browser smoke test for the CDP tool. Plain `bun test` skips it.
 *
 *   bun run test:e2e:cdp
 *   ANDRON_CDP_E2E=1 ANDRON_CDP_URL=http://127.0.0.1:9222 bun test tests/adapters/browser-cdp-e2e.test.ts
 *
 * Without ANDRON_CDP_URL a local Chromium/Chrome is launched headless on an
 * ephemeral port and always killed/removed afterwards. The fixture is a data:
 * URL, so the test never touches the network.
 */
const E2E = process.env.ANDRON_CDP_E2E === "1";
const EXTERNAL_URL = process.env.ANDRON_CDP_URL?.trim() || undefined;
const BROWSER_CANDIDATES = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"];
const LOCAL_BINARY = BROWSER_CANDIDATES.map((name) => Bun.which(name)).find((path) => typeof path === "string");
const POSIX = process.platform !== "win32";
const ENABLED = E2E && POSIX && Boolean(EXTERNAL_URL ?? LOCAL_BINARY);

if (E2E && !ENABLED) {
	console.warn(
		POSIX
			? "[browser-cdp-e2e] skipped: no Chromium/Chrome binary found and ANDRON_CDP_URL is unset"
			: "[browser-cdp-e2e] skipped: POSIX process-group cleanup is required (win32 unsupported)",
	);
}

interface LocalBrowser {
	process: Bun.Subprocess;
	dir: string;
	stderr: string[];
	stderrDone: Promise<void>;
}

let local: LocalBrowser | undefined;

const FIXTURE_HTML = `<!doctype html>
<html>
<head><title>CDP E2E Fixture</title></head>
<body>
<h1>CDP E2E FIXTURE TEXT</h1>
<button id="go">Go</button>
<input id="name">
<div id="out">idle</div>
<script>
document.getElementById("go").onclick = () => {
  document.getElementById("out").textContent = "CLICKED";
};
</script>
</body>
</html>`;

const FIXTURE_URL = `data:text/html;charset=utf-8,${encodeURIComponent(FIXTURE_HTML)}`;

// Integration exception: Chromium startup/exit is external process I/O, so this
// cannot be driven by Bun's fake timers; bounded real-clock polling is intentional.
async function waitForPort(child: Bun.Subprocess, dir: string): Promise<number | null> {
	const portFile = join(dir, "profile", "DevToolsActivePort");
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) return null;
		try {
			const text = await readFile(portFile, "utf8");
			const firstLine = text.split("\n")[0]?.trim() ?? "";
			const port = Number(firstLine);
			if (Number.isSafeInteger(port) && port > 0) return port;
		} catch {
			// Not written yet.
		}
		await Bun.sleep(100);
	}
	return null;
}

async function stopBrowser(child: Bun.Subprocess, dir: string, stderrDone: Promise<void>): Promise<boolean> {
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {
			// Already gone.
		}
	}
	const exitedGracefully = await Promise.race([
		child.exited.then(() => true),
		Bun.sleep(2_000).then(() => false),
	]);
	if (!exitedGracefully) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		}
		await Promise.race([child.exited, Bun.sleep(2_000)]);
	}
	// Belt-and-braces: any process-group survivor is killed before cleanup.
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// Group is gone.
	}
	await stderrDone;
	await rm(dir, { recursive: true, force: true });
	return child.exitCode !== null;
}

async function launchLocalBrowser(binary: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "andron-cdp-e2e-"));
	const stderr: string[] = [];
	const child = Bun.spawn(
		[
			binary,
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${join(dir, "profile")}`,
			"--disable-gpu",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-extensions",
			"about:blank",
		],
		{ detached: true, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
	);
	const stderrDone = (async () => {
		const stream = child.stderr;
		if (!stream) return;
		const reader = stream.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) stderr.push(Buffer.from(value).toString("utf8"));
			}
		} finally {
			reader.releaseLock();
		}
	})().catch(() => undefined);
	const port = await waitForPort(child, dir);
	if (port === null) {
		const log = stderr.join("").trim();
		await stopBrowser(child, dir, stderrDone);
		throw new Error(`local Chromium launch failed: no DevToolsActivePort within 15s\n${log.slice(-4_000)}`);
	}
	local = { process: child, dir, stderr, stderrDone };
	return `http://127.0.0.1:${port}`;
}

async function resolveEndpoint(): Promise<string> {
	if (EXTERNAL_URL) return EXTERNAL_URL;
	if (!LOCAL_BINARY) throw new Error("no Chromium/Chrome binary discovered");
	return launchLocalBrowser(LOCAL_BINARY);
}

afterAll(async () => {
	const browser = local;
	local = undefined;
	if (!browser) return;
	const exited = await stopBrowser(browser.process, browser.dir, browser.stderrDone);
	expect(exited).toBe(true);
	expect(await stat(browser.dir).catch(() => null)).toBeNull();
});

describe.skipIf(!ENABLED)("browser CDP end-to-end", () => {
	test(
		"drives a real headless browser through navigate/snapshot/click/type/eval/reset",
		async () => {
			const cdpUrl = await resolveEndpoint();
			const tool = new BrowserTool({
				cdpUrl,
				connectTimeoutMs: 30_000,
				commandTimeoutMs: 10_000,
				navigateTimeoutMs: 20_000,
			});
			const signal = new AbortController().signal;
			try {
				const navigated = await tool.execute({ action: "navigate", url: FIXTURE_URL }, signal);
				expect(navigated.isError).toBeUndefined();
				expect(navigated.content).toContain(UNTRUSTED_CONTENT_START);
				expect(navigated.content).toContain(UNTRUSTED_CONTENT_END);
				expect(navigated.content).toContain("CDP E2E FIXTURE TEXT");
				expect(navigated.content).toContain("TITLE: CDP E2E Fixture");

				const clicked = await tool.execute({ action: "click", selector: "#go" }, signal);
				expect(clicked.isError).toBeUndefined();
				const out = await tool.execute(
					{ action: "eval", expression: "document.getElementById('out').textContent" },
					signal,
				);
				expect(out.isError).toBeUndefined();
				expect(out.content).toContain("CLICKED");

				const typed = await tool.execute({ action: "type", selector: "#name", text: "Ada" }, signal);
				expect(typed.isError).toBeUndefined();
				const value = await tool.execute(
					{ action: "eval", expression: "document.getElementById('name').value" },
					signal,
				);
				expect(value.isError).toBeUndefined();
				expect(value.content).toContain("Ada");

				const snapshot = await tool.execute({ action: "snapshot" }, signal);
				expect(snapshot.isError).toBeUndefined();
				expect(snapshot.content).toContain("CLICKED");

				await tool.resetSession();
				const reattached = await tool.execute({ action: "snapshot" }, signal);
				expect(reattached.isError).toBeUndefined();
				expect(reattached.content).toContain(UNTRUSTED_CONTENT_START);
				expect(reattached.content).toContain(UNTRUSTED_CONTENT_END);
			} finally {
				await tool.dispose();
			}
		},
		60_000,
	);
});
