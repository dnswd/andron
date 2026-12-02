import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "../../src/core/tools.ts";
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
let localEndpoint: string | undefined;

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
document.getElementById("name").addEventListener("input", () => {
  document.getElementById("out").textContent = "INPUT:" + document.getElementById("name").value;
});
</script>
</body>
</html>`;

const FIXTURE_URL = `data:text/html;charset=utf-8,${encodeURIComponent(FIXTURE_HTML)}`;
const ADA_URL = `data:text/html;charset=utf-8,${encodeURIComponent("<title>Ada</title><h1>ADA ONLY</h1>")}`;
const BOB_URL = `data:text/html;charset=utf-8,${encodeURIComponent("<title>Bob</title><h1>BOB ONLY</h1>")}`;

interface PageTarget {
	id: string;
	url: string;
	title: string;
}

type PortWait =
	| { status: "ready"; port: number }
	| { status: "exited"; exitCode: number | null; signalCode: string | number | null }
	| { status: "timeout" };

function parsePageTarget(value: unknown): PageTarget | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if (!("id" in value) || !("type" in value)) return undefined;
	if (value.type !== "page" || typeof value.id !== "string") return undefined;
	const url = "url" in value && typeof value.url === "string" ? value.url : "";
	const title = "title" in value && typeof value.title === "string" ? value.title : "";
	return { id: value.id, url, title };
}

async function listPageTargets(cdpUrl: string): Promise<PageTarget[]> {
	const base = cdpUrl.replace(/\/+$/, "");
	const response = await fetch(`${base}/json/list`);
	if (!response.ok) throw new Error(`CDP /json/list failed: HTTP ${response.status}`);
	const payload: unknown = await response.json();
	if (!Array.isArray(payload)) throw new Error("CDP /json/list returned a non-array payload");
	const entries: unknown[] = payload;
	const targets: PageTarget[] = [];
	for (const entry of entries) {
		const target = parsePageTarget(entry);
		if (target) targets.push(target);
	}
	return targets;
}

// Integration exception: target teardown is browser-process state; poll the real
// CDP endpoint until the old target disappears and a new page target appears.
async function waitForTargetChurn(
	cdpUrl: string,
	beforeIds: ReadonlySet<string>,
	staleId: string,
): Promise<Set<string>> {
	const deadline = Date.now() + 3_000;
	let afterIds = new Set<string>();
	while (Date.now() < deadline) {
		afterIds = new Set((await listPageTargets(cdpUrl)).map((target) => target.id));
		const hasNew = [...afterIds].some((id) => !beforeIds.has(id));
		if (!afterIds.has(staleId) && hasNew) return afterIds;
		await Bun.sleep(50);
	}
	return afterIds;
}

// Integration exception: Chromium startup/exit is external process I/O, so this
// cannot be driven by Bun's fake timers; bounded real-clock polling is intentional.
async function waitForPort(child: Bun.Subprocess, dir: string): Promise<PortWait> {
	const portFile = join(dir, "profile", "DevToolsActivePort");
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) {
			return { status: "exited", exitCode: child.exitCode, signalCode: child.signalCode };
		}
		try {
			const text = await readFile(portFile, "utf8");
			const firstLine = text.split("\n")[0]?.trim() ?? "";
			const port = Number(firstLine);
			if (Number.isSafeInteger(port) && port > 0) return { status: "ready", port };
		} catch {
			// Not written yet.
		}
		await Bun.sleep(100);
	}
	return { status: "timeout" };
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
	const flags = [
		"--headless=new",
		"--remote-debugging-port=0",
		`--user-data-dir=${join(dir, "profile")}`,
		"--disable-gpu",
		"--disable-background-networking",
		"--disable-sync",
		"--disable-component-update",
		"--disable-default-apps",
		"--no-pings",
		"--metrics-recording-only",
		"--disable-breakpad",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-extensions",
	];
	if (process.getuid?.() === 0) flags.push("--no-sandbox");
	const child = Bun.spawn([binary, ...flags, "about:blank"], {
		detached: true,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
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
	const wait = await waitForPort(child, dir);
	if (wait.status !== "ready") {
		const log = stderr.join("").trim();
		await stopBrowser(child, dir, stderrDone);
		if (wait.status === "exited") {
			const detail =
				wait.exitCode !== null ? `exit code ${wait.exitCode}` : `signal ${String(wait.signalCode)}`;
			throw new Error(`local Chromium exited before exposing DevToolsActivePort (${detail})\n${log.slice(-4_000)}`);
		}
		throw new Error(`local Chromium launch timed out after 15s without DevToolsActivePort\n${log.slice(-4_000)}`);
	}
	local = { process: child, dir, stderr, stderrDone };
	return `http://127.0.0.1:${wait.port}`;
}

async function resolveEndpoint(): Promise<string> {
	if (EXTERNAL_URL) return EXTERNAL_URL;
	if (localEndpoint) return localEndpoint;
	if (!LOCAL_BINARY) throw new Error("no Chromium/Chrome binary discovered");
	localEndpoint = await launchLocalBrowser(LOCAL_BINARY);
	return localEndpoint;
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
				const outAfterType = await tool.execute(
					{ action: "eval", expression: "document.getElementById('out').textContent" },
					signal,
				);
				expect(outAfterType.isError).toBeUndefined();
				expect(outAfterType.content).toContain("INPUT:Ada");

				const snapshot = await tool.execute({ action: "snapshot" }, signal);
				expect(snapshot.isError).toBeUndefined();
				expect(snapshot.content).toContain("INPUT:Ada");

				const pagesBefore = await listPageTargets(cdpUrl);
				const beforeIds = new Set(pagesBefore.map((target) => target.id));
				const staleTargets = pagesBefore.filter(
					(target) =>
						target.title === "CDP E2E Fixture" || target.url.includes("CDP%20E2E%20FIXTURE%20TEXT"),
				);
				expect(staleTargets).toHaveLength(1);
				const staleTarget = staleTargets[0];
				if (!staleTarget) throw new Error("fixture target missing from CDP /json/list");
				await tool.resetSession();
				const reattached = await tool.execute({ action: "snapshot" }, signal);
				expect(reattached.isError).toBeUndefined();
				expect(reattached.content).toContain(UNTRUSTED_CONTENT_START);
				expect(reattached.content).toContain(UNTRUSTED_CONTENT_END);

				const afterIds = await waitForTargetChurn(cdpUrl, beforeIds, staleTarget.id);
				expect(afterIds.has(staleTarget.id)).toBe(false);
				expect([...afterIds].some((id) => !beforeIds.has(id))).toBe(true);

				await tool.dispose();
				const disposed = await tool.execute({ action: "snapshot" }, new AbortController().signal);
				expect(disposed.isError).toBe(true);
				expect(disposed.content).toContain("browser tool is disposed");
			} finally {
				await tool.dispose();
			}
		},
		90_000,
	);

	test(
		"keeps each agent's tab isolated",
		async () => {
			const cdpUrl = await resolveEndpoint();
			const tool = new BrowserTool({
				cdpUrl,
				connectTimeoutMs: 30_000,
				commandTimeoutMs: 10_000,
				navigateTimeoutMs: 20_000,
			});
			const signal = new AbortController().signal;
			const ada = { actor: { id: "ada", name: "Ada", role: "participant" } } satisfies ToolExecutionContext;
			const bob = { actor: { id: "bob", name: "Bob", role: "participant" } } satisfies ToolExecutionContext;
			try {
				const adaNavigate = await tool.execute({ action: "navigate", url: ADA_URL }, signal, ada);
				expect(adaNavigate.isError).toBeUndefined();
				const bobNavigate = await tool.execute({ action: "navigate", url: BOB_URL }, signal, bob);
				expect(bobNavigate.isError).toBeUndefined();

				const adaSnapshot = await tool.execute({ action: "snapshot" }, signal, ada);
				expect(adaSnapshot.isError).toBeUndefined();
				expect(adaSnapshot.content).toContain("ADA ONLY");
				expect(adaSnapshot.content).not.toContain("BOB ONLY");

				const bobSnapshot = await tool.execute({ action: "snapshot" }, signal, bob);
				expect(bobSnapshot.isError).toBeUndefined();
				expect(bobSnapshot.content).toContain("BOB ONLY");
				expect(bobSnapshot.content).not.toContain("ADA ONLY");

				const titles = (await listPageTargets(cdpUrl))
					.map((target) => target.title)
					.filter((title) => title === "Ada" || title === "Bob")
					.sort();
				expect(titles).toEqual(["Ada", "Bob"]);
			} finally {
				await tool.dispose();
			}
		},
		90_000,
	);
});
