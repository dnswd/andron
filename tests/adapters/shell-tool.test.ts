import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createShellTool,
	MAX_SHELL_OUTPUT_BYTES,
	type ShellApprovalDecision,
	type ShellApprovalRequest,
	type ShellToolOptions,
} from "../../src/adapters/tools/shell.ts";
import type { ToolActor, ToolExecutionContext, ToolExecutionResult, ToolSpec } from "../../src/core/tools.ts";

const ADA: ToolActor = { id: "ada", name: "Ada", role: "participant" };
const BOB: ToolActor = { id: "bob", name: "Bob", role: "participant" };
const WRITER: ToolActor = { id: "ada", name: "Ada Writer", role: "writer" };
const ADA_CONTEXT: ToolExecutionContext = { actor: ADA };
const BOB_CONTEXT: ToolExecutionContext = { actor: BOB };
const WRITER_CONTEXT: ToolExecutionContext = { actor: WRITER };

const roots: string[] = [];
const originalEnv = process.env.ANDRON_SHELL_TEST;

async function workspace(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "andron-shell-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	if (originalEnv === undefined) delete process.env.ANDRON_SHELL_TEST;
	else process.env.ANDRON_SHELL_TEST = originalEnv;
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function tool(root: string, options?: ShellToolOptions): ToolSpec {
	return createShellTool(root, options);
}

async function run(
	spec: ToolSpec,
	value: unknown,
	signal: AbortSignal = new AbortController().signal,
	context: ToolExecutionContext = ADA_CONTEXT,
): Promise<ToolExecutionResult> {
	return spec.execute(value, signal, context);
}

function stdoutOf(content: string): string {
	const start = content.indexOf("stdout:\n");
	const end = content.indexOf("\nstderr:\n");
	return start < 0 || end < 0 ? "" : content.slice(start + "stdout:\n".length, end);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		try {
			const text = await readFile(path, "utf8");
			if (text.trim()) return;
		} catch {
			// not written yet
		}
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${path}`);
}

async function waitForGone(pid: number): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await sleep(20);
	}
	throw new Error(`process ${pid} is still alive`);
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

describe("shell tool", () => {
	test("runs a command and returns stdout, exit code, signal, and duration", async () => {
		const root = await workspace();
		const result = await run(tool(root), { command: "printf 'hello\\n'" });

		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("exit_code: 0");
		expect(result.content).toContain("signal: none");
		expect(result.content).toMatch(/duration_ms: \d+/u);
		expect(stdoutOf(result.content)).toBe("hello\n");
		expect(result.content).toContain("stderr:\n(empty)");
	});

	test("inherits the environment and does not add a TTY", async () => {
		const root = await workspace();
		process.env.ANDRON_SHELL_TEST = "inherited";
		const result = await run(tool(root), {
			command: "printf '%s\\n' \"$ANDRON_SHELL_TEST\"; if [ -t 1 ]; then echo TTY; else echo NOTTY; fi",
		});

		expect(stdoutOf(result.content)).toBe("inherited\nNOTTY\n");
	});

	test("returns non-zero exits and stderr as a normal result", async () => {
		const root = await workspace();
		const result = await run(tool(root), { command: "printf out; printf err >&2; exit 7" });

		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("exit_code: 7");
		expect(stdoutOf(result.content)).toBe("out");
		expect(result.content).toContain("stderr:\nerr");
	});

	test("runs in the session cwd and a confined workspace-relative cwd", async () => {
		const root = await workspace();
		await mkdir(join(root, "sub"));
		const spec = tool(root);
		const defaultCwd = await run(spec, { command: "pwd" });
		const subCwd = await run(spec, { command: "pwd", cwd: "sub" });

		expect(stdoutOf(defaultCwd.content).trim()).toBe(await realpath(root));
		expect(stdoutOf(subCwd.content).trim()).toBe(await realpath(join(root, "sub")));
	});

	test("rejects cwd traversal, absolute paths, missing dirs, files, and symlink escapes", async () => {
		const root = await workspace();
		const outside = await workspace();
		await mkdir(join(root, "file-dir", "nested"), { recursive: true });
		await writeFile(join(root, "file"), "x");
		await symlink(outside, join(root, "link"));
		const approvals: ShellApprovalRequest[] = [];
		const spec = tool(root, {
			approve: async (request) => {
				approvals.push(request);
				return "deny";
			},
		});

		for (const cwd of ["..", outside, "missing", "file", "link", ""]) {
			const result = await run(spec, { command: "pwd", cwd });
			expect(result.isError).toBe(true);
		}

		expect(approvals).toHaveLength(0);
	});

	test("reports an unavailable workspace root", async () => {
		const root = await workspace();
		const spec = tool(root);
		await rm(root, { recursive: true, force: true });
		const result = await run(spec, { command: "pwd" });

		expect(result.isError).toBe(true);
		expect(result.content).toContain("workspace is unavailable");
	});

	test("validates command, cwd, and timeout inputs before approval", async () => {
		const root = await workspace();
		let approvals = 0;
		const spec = tool(root, {
			approve: async () => {
				approvals++;
				return "deny";
			},
		});

		for (const value of [
			null,
			{},
			{ command: 5 },
			{ command: "  " },
			{ command: "pwd\0x" },
			{ command: "pwd", cwd: 5 },
			{ command: "pwd", cwd: "" },
			{ command: "pwd", timeout_ms: "100" },
			{ command: "pwd", timeout_ms: Number.POSITIVE_INFINITY },
		]) {
			expect((await run(spec, value)).isError).toBe(true);
		}
		expect(approvals).toBe(0);
	});

	test("clamps timeout_ms to the supported range", async () => {
		const root = await workspace();
		const requests: ShellApprovalRequest[] = [];
		const spec = tool(root, {
			approve: async (request) => {
				requests.push(request);
				return "deny";
			},
		});

		await run(spec, { command: "one", timeout_ms: 1 });
		await run(spec, { command: "two", timeout_ms: 999_999 });

		expect(requests[0]?.timeoutMs).toBe(100);
		expect(requests[1]?.timeoutMs).toBe(300_000);
	});

	test("asks for approval once, session, or deny and caches per requester", async () => {
		const root = await workspace();
		const requests: ShellApprovalRequest[] = [];
		const decisions: ShellApprovalDecision[] = ["once", "once"];
		const onceSpec = tool(root, {
			approve: async (request) => {
				requests.push(request);
				return decisions.shift() ?? "deny";
			},
		});
		expect(stdoutOf((await run(onceSpec, { command: "printf one" })).content)).toBe("one");
		expect(stdoutOf((await run(onceSpec, { command: "printf two" })).content)).toBe("two");
		expect(requests).toHaveLength(2);
		expect(requests[0]).toEqual({
			command: "printf one",
			cwd: ".",
			timeoutMs: 30_000,
			requester: ADA,
		});

		const sessionRequests: ShellApprovalRequest[] = [];
		const sessionSpec = tool(root, {
			approve: async (request) => {
				sessionRequests.push(request);
				return "session";
			},
		});
		await mkdir(join(root, "sub"));
		await run(sessionSpec, { command: "printf cached" });
		await run(sessionSpec, { command: "printf cached" });
		await run(sessionSpec, { command: "printf other" });
		await run(sessionSpec, { command: "printf cached", cwd: "sub" });
		expect(sessionRequests.map((request) => `${request.requester.id}:${request.cwd}:${request.command}`)).toEqual([
			"ada:.:printf cached",
			"ada:.:printf other",
			"ada:sub:printf cached",
		]);
		await run(sessionSpec, { command: "printf cached" }, undefined, {
			actor: { ...ADA, name: "Ada Renamed" },
		});
		await run(sessionSpec, { command: "printf cached" }, undefined, BOB_CONTEXT);
		await run(sessionSpec, { command: "printf cached" }, undefined, WRITER_CONTEXT);
		expect(sessionRequests.map((request) => `${request.requester.role}:${request.requester.id}:${request.cwd}:${request.command}`)).toEqual([
			"participant:ada:.:printf cached",
			"participant:ada:.:printf other",
			"participant:ada:sub:printf cached",
			"participant:bob:.:printf cached",
			"writer:ada:.:printf cached",
		]);
		sessionSpec.resetSession?.();
		await run(sessionSpec, { command: "printf cached" });
		expect(sessionRequests.map((request) => `${request.requester.id}:${request.cwd}:${request.command}`)).toEqual([
			"ada:.:printf cached",
			"ada:.:printf other",
			"ada:sub:printf cached",
			"bob:.:printf cached",
			"ada:.:printf cached",
			"ada:.:printf cached",
		]);

		const deniedSpec = tool(root, {
			approve: async () => "deny",
		});
		const denied = await run(deniedSpec, { command: "printf x > denied.txt" });
		expect(denied.isError).toBe(true);
		expect(denied.content).toContain("denied");
		expect(await fileExists(join(root, "denied.txt"))).toBe(false);
	});

	test("fails closed when approval is configured without actor context", async () => {
		const root = await workspace();
		let approvals = 0;
		const spec = tool(root, {
			approve: async () => {
				approvals++;
				return "once";
			},
		});
		const result = await spec.execute({ command: "printf x > unattributed.txt" }, new AbortController().signal);

		expect(result.isError).toBe(true);
		expect(result.content).toContain("requires a requesting agent");
		expect(approvals).toBe(0);
		expect(await fileExists(join(root, "unattributed.txt"))).toBe(false);
	});

	test("allows direct execution without an approval hook and context", async () => {
		const root = await workspace();
		const spec = tool(root);
		const result = await spec.execute({ command: "printf direct" }, new AbortController().signal);

		expect(result.isError).toBeUndefined();
		expect(stdoutOf(result.content)).toBe("direct");
	});

	test("resolves a pending approval as deny on abort and never spawns", async () => {
		const root = await workspace();
		const started = Promise.withResolvers<void>();
		const controller = new AbortController();
		const spec = tool(root, {
			approve: async () => {
				started.resolve();
				return new Promise<ShellApprovalDecision>(() => {});
			},
		});

		const pending = run(spec, { command: "printf x > aborted.txt" }, controller.signal);
		await started.promise;
		controller.abort();
		const result = await pending;

		expect(result.isError).toBe(true);
		expect(result.content).toContain("aborted");
		expect(await fileExists(join(root, "aborted.txt"))).toBe(false);
	});

	test("denies before approval when the signal is already aborted", async () => {
		const root = await workspace();
		let approvals = 0;
		const spec = tool(root, {
			approve: async () => {
				approvals++;
				return "once";
			},
		});
		const controller = new AbortController();
		controller.abort();
		const result = await run(spec, { command: "pwd" }, controller.signal);

		expect(result.isError).toBe(true);
		expect(result.content).toContain("aborted");
		expect(approvals).toBe(0);
	});

	test("turns approval callback failures into errors", async () => {
		const root = await workspace();
		const throwing = tool(root, {
			approve: async () => {
				throw new Error("no UI");
			},
		});

		expect((await run(throwing, { command: "pwd" })).content).toContain("approval failed: no UI");
	});

	test("kills the process group and leaves no orphan after timeout", async () => {
		const root = await workspace();
		const result = await run(tool(root), {
			command: "trap '' TERM; echo $$; sleep 5 & echo $!; wait",
			timeout_ms: 100,
		});

		expect(result.isError).toBe(true);
		expect(result.content).toContain("timed out after 100ms");
		const pids = stdoutOf(result.content)
			.split("\n")
			.map(Number)
			.filter((pid) => Number.isInteger(pid) && pid > 0);
		expect(pids).toHaveLength(2);
		for (const pid of pids) await waitForGone(pid);
	});

	test("kills the process group and leaves no orphan after abort", async () => {
		const root = await workspace();
		const pidFile = join(root, "pid");
		const controller = new AbortController();
		const pending = run(tool(root), { command: `sleep 5 & echo $$ $! > pid; wait` }, controller.signal);
		await waitForFile(pidFile);
		controller.abort();
		const result = await pending;

		expect(result.isError).toBe(true);
		expect(result.content).toContain("aborted");
		const pids = (await readFile(pidFile, "utf8")).trim().split(" ").map(Number);
		expect(pids).toHaveLength(2);
		for (const pid of pids) await waitForGone(pid);
	});

	test("aborts an exec-replaced command cleanly", async () => {
		const root = await workspace();
		const controller = new AbortController();
		const pending = run(tool(root), { command: "exec sleep 5" }, controller.signal);
		await sleep(50);
		controller.abort();
		const result = await pending;

		expect(result.isError).toBe(true);
		expect(result.content).toContain("aborted");
	});

	test("caps stdout and stderr with explicit truncation markers", async () => {
		const root = await workspace();
		const spec = tool(root);
		const stdout = await run(spec, { command: "yes x | head -c 70000" });
		const stderr = await run(spec, { command: "yes x | head -c 70000 >&2" });

		expect(stdout.content).toContain(`stdout truncated:`);
		expect(stdout.content).toContain("bytes omitted");
		expect(stdoutOf(stdout.content).length).toBeLessThan(MAX_SHELL_OUTPUT_BYTES + 200);
		expect(stderr.content).toContain(`stderr truncated:`);
		expect(stderr.content).toContain("bytes omitted");
	});

	test("reports spawn failures descriptively", async () => {
		const root = await workspace();
		const spec = tool(root, { shellPath: join(root, "missing-sh") });
		const result = await run(spec, { command: "pwd" });

		expect(result.isError).toBe(true);
		expect(result.content).toContain("failed to start");
	});

	test("reports cwd stat errors without spawning", async () => {
		const root = await workspace();
		await mkdir(join(root, "blocked", "sub"), { recursive: true });
		await chmod(join(root, "blocked"), 0o000);
		const marker = join(root, "spawn-marker");
		try {
			const result = await run(tool(root), { command: `touch '${marker}'`, cwd: "blocked/sub" });
			expect(result.isError).toBe(true);
			expect(result.content).toContain("Shell cwd is unavailable");
			expect(await fileExists(marker)).toBe(false);
		} finally {
			await chmod(join(root, "blocked"), 0o700);
		}
	});
});
