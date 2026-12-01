import { spawn } from "node:child_process";
import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { isRecord } from "../../core/guards.ts";
import type { ToolActor, ToolExecutionResult, ToolSpec } from "../../core/tools.ts";

export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MIN_SHELL_TIMEOUT_MS = 100;
export const MAX_SHELL_TIMEOUT_MS = 300_000;
export const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 200;
const SHELL_TOOL_TIMEOUT_MS = MAX_SHELL_TIMEOUT_MS + 5_000;

export type ShellApprovalDecision = "once" | "session" | "deny";

export interface ShellApprovalRequest {
	/** Exact command requested by the model. */
	command: string;
	/** Workspace-relative real cwd; "." means the session root. */
	cwd: string;
	timeoutMs: number;
	/** Host-supplied requesting agent; never derived from model input. */
	requester: ToolActor;
}

export type ShellApprovalHandler = (
	request: ShellApprovalRequest,
	signal: AbortSignal,
) => Promise<ShellApprovalDecision>;

export interface ShellToolOptions {
	/** Interactive approval hook; absent means allow once (used by direct tooling/tests). */
	approve?: ShellApprovalHandler;
	/** Shell binary; defaults to /bin/sh. POSIX shells only. */
	shellPath?: string;
}

interface ShellInput {
	command: string;
	cwd: string | undefined;
	timeoutMs: number;
}

interface ResolvedCwd {
	absolute: string;
	display: string;
}

type ApprovalOutcome = { decision: ShellApprovalDecision } | { error: string };

function parseInput(value: unknown): ShellInput | string {
	if (!isRecord(value) || typeof value.command !== "string") {
		return "shell requires a string 'command' argument";
	}
	if (!value.command.trim()) return "'command' must not be empty";
	if (value.command.includes("\0")) return "'command' must not contain NUL bytes";
	if (value.cwd !== undefined && typeof value.cwd !== "string") return "'cwd' must be a string";
	if (value.cwd !== undefined && !value.cwd) return "'cwd' must not be empty";
	const timeout = value.timeout_ms;
	if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout))) {
		return "'timeout_ms' must be a finite number";
	}
	const timeoutMs = Math.min(
		MAX_SHELL_TIMEOUT_MS,
		Math.max(MIN_SHELL_TIMEOUT_MS, Math.trunc(timeout ?? DEFAULT_SHELL_TIMEOUT_MS)),
	);
	return { command: value.command, cwd: value.cwd, timeoutMs };
}

function errorResult(content: string): ToolExecutionResult {
	return { content, isError: true };
}

async function resolveCwd(root: string, requested: string | undefined): Promise<ResolvedCwd | string> {
	if (requested !== undefined && (requested.includes("\0") || isAbsolute(requested))) {
		return "Shell cwd must be workspace-relative";
	}
	let rootReal: string;
	try {
		rootReal = await realpath(root);
	} catch (error) {
		return `Shell workspace is unavailable: ${errorMessage(error)}`;
	}
	const lexical = resolve(rootReal, requested ?? ".");
	const lexicalRelative = relative(rootReal, lexical);
	if (lexicalRelative.startsWith("..") || isAbsolute(lexicalRelative)) {
		return "Shell cwd is outside the workspace";
	}
	let target: string;
	let info: Stats;
	try {
		target = await realpath(lexical);
		info = await stat(target);
	} catch (error) {
		return `Shell cwd is unavailable: ${errorMessage(error)}`;
	}
	const targetRelative = relative(rootReal, target);
	if (targetRelative.startsWith("..") || isAbsolute(targetRelative)) {
		return "Shell cwd is outside the workspace";
	}
	if (!info.isDirectory()) return `Shell cwd is not a directory: ${requested ?? "."}`;
	return { absolute: target, display: targetRelative || "." };
}

async function awaitApproval(
	approve: ShellApprovalHandler | undefined,
	request: ShellApprovalRequest,
	signal: AbortSignal,
): Promise<ApprovalOutcome> {
	if (!approve) return { decision: "once" };
	if (signal.aborted) return { decision: "deny" };
	const outcome = Promise.withResolvers<ApprovalOutcome>();
	let settled = false;
	const finish = (value: ApprovalOutcome) => {
		if (settled) return;
		settled = true;
		signal.removeEventListener("abort", onAbort);
		outcome.resolve(value);
	};
	const onAbort = () => finish({ decision: "deny" });
	signal.addEventListener("abort", onAbort, { once: true });
	Promise.resolve()
		.then(() => approve(request, signal))
		.then(
			(decision) => {
				if (decision === "once" || decision === "session") finish({ decision });
				else finish({ decision: "deny" });
			},
			(error: unknown) => finish({ error: `Shell approval failed: ${errorMessage(error)}` }),
		);
	return outcome.promise;
}

class OutputCapture {
	#chunks: Buffer[] = [];
	#bytes = 0;
	#omitted = 0;

	push(chunk: Buffer): void {
		const remaining = MAX_SHELL_OUTPUT_BYTES - this.#bytes;
		if (remaining > 0) {
			const slice = chunk.subarray(0, remaining);
			this.#chunks.push(slice);
			this.#bytes += slice.length;
			this.#omitted += chunk.length - slice.length;
		} else {
			this.#omitted += chunk.length;
		}
	}

	text(label: string): string {
		const text = Buffer.concat(this.#chunks, this.#bytes).toString("utf8");
		if (this.#omitted === 0) return text;
		return `${text}\n… [${label} truncated: ${this.#omitted} bytes omitted]`;
	}
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// The process group is already gone.
	}
}

function formatOutput(stdout: string, stderr: string): string {
	return `stdout:\n${stdout || "(empty)"}\nstderr:\n${stderr || "(empty)"}`;
}

interface CommandExit {
	code: number | null;
	signal: NodeJS.Signals | null;
}

async function runCommand(
	shellPath: string,
	command: string,
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<ToolExecutionResult> {
	const started = Date.now();
	const child = spawn(shellPath, ["-c", command], {
		cwd,
		env: process.env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const stdout = new OutputCapture();
	const stderr = new OutputCapture();
	child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
	const exit = Promise.withResolvers<CommandExit>();
	let timedOut = false;
	let aborted = false;
	let killTimer: NodeJS.Timeout | undefined;
	const terminate = () => {
		if (child.pid === undefined) return;
		killGroup(child.pid, "SIGTERM");
		killTimer ??= setTimeout(() => {
			if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
		}, KILL_GRACE_MS);
	};
	const onAbort = () => {
		aborted = true;
		terminate();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const timeout = setTimeout(() => {
		timedOut = true;
		terminate();
	}, timeoutMs);
	child.once("error", (error) => exit.reject(error));
	child.once("close", (code, closeSignal) => exit.resolve({ code, signal: closeSignal }));
	try {
		let result: CommandExit;
		try {
			result = await exit.promise;
		} catch (error) {
			return errorResult(`Shell failed to start: ${errorMessage(error)}`);
		}
		const durationMs = Date.now() - started;
		if (timedOut || aborted) {
			if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
		}
		const output = formatOutput(stdout.text("stdout"), stderr.text("stderr"));
		if (timedOut) return errorResult(`Shell command timed out after ${timeoutMs}ms\n${output}`);
		if (aborted) return errorResult(`Shell command aborted\n${output}`);
		return {
			content: `exit_code: ${result.code ?? "null"}\nsignal: ${result.signal ?? "none"}\nduration_ms: ${durationMs}\n${output}`,
		};
	} finally {
		clearTimeout(timeout);
		clearTimeout(killTimer);
		signal.removeEventListener("abort", onAbort);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Host shell runner. Commands execute under `/bin/sh -c` in a confined workspace
 * cwd, inherit the user's environment, and are not sandboxed. Output is capped
 * per stream; timeout/abort kills the whole detached process group.
 */
export function createShellTool(cwd: string, options: ShellToolOptions = {}): ToolSpec {
	const approvedCommands = new Set<string>();
	const shellPath = options.shellPath ?? "/bin/sh";
	return {
		name: "shell",
		description: "Run a non-interactive POSIX shell command on the host in the workspace. Host execution; no sandbox.",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string", description: "Command passed to /bin/sh -c." },
				timeout_ms: {
					type: "number",
					description: `Command timeout in ms (${MIN_SHELL_TIMEOUT_MS}-${MAX_SHELL_TIMEOUT_MS}, default ${DEFAULT_SHELL_TIMEOUT_MS}).`,
				},
				cwd: { type: "string", description: "Workspace-relative working directory; defaults to the session cwd." },
			},
			required: ["command"],
			additionalProperties: false,
		},
		risk: "host",
		timeoutMs: SHELL_TOOL_TIMEOUT_MS,
		resetSession(): void {
			approvedCommands.clear();
		},
		async execute(value, signal, context) {
			const parsed = parseInput(value);
			if (typeof parsed === "string") return errorResult(parsed);
			if (signal.aborted) return errorResult("Shell command aborted");
			if (options.approve && !context?.actor) {
				return errorResult("Shell approval requires a requesting agent");
			}
			const requester: ToolActor = context?.actor ?? {
				id: "direct",
				name: "Direct caller",
				role: "participant",
			};
			const resolved = await resolveCwd(cwd, parsed.cwd);
			if (typeof resolved === "string") return errorResult(resolved);
			const request: ShellApprovalRequest = {
				command: parsed.command,
				cwd: resolved.display,
				timeoutMs: parsed.timeoutMs,
				requester: { ...requester },
			};
			const approvalKey = `${requester.role}\0${requester.id}\0${resolved.display}\0${parsed.command}`;
			if (!approvedCommands.has(approvalKey)) {
				const approval = await awaitApproval(options.approve, request, signal);
				if ("error" in approval) return errorResult(approval.error);
				if (signal.aborted) return errorResult("Shell command aborted");
				if (approval.decision === "deny") return errorResult("Shell command denied.");
				if (approval.decision === "session") approvedCommands.add(approvalKey);
			}
			if (signal.aborted) return errorResult("Shell command aborted");
			return runCommand(shellPath, parsed.command, resolved.absolute, parsed.timeoutMs, signal);
		},
	};
}
