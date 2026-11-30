import { lstat, mkdir, open, readFile, realpath, rename, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isRecord } from "../../core/guards.ts";
import type { FileMutation, ToolExecutionResult, ToolSpec } from "../../core/tools.ts";

export const MAX_EDIT_BYTES = 2 * 1024 * 1024;
export const MAX_WRITE_BYTES = 512 * 1024;
const MAX_SUMMARY_CHARS = 200;

interface ResolvedPath {
	root: string;
	absolute: string;
	relative: string;
	exists: boolean;
}

function errorResult(content: string): ToolExecutionResult {
	return { content, isError: true };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function hasGitSegment(path: string): boolean {
	return path.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
}

function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function decodeText(buffer: Buffer): string | null {
	if (buffer.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		return null;
	}
}

async function resolveWorkspacePath(root: string, requested: string): Promise<ResolvedPath | string> {
	if (!requested || requested.includes("\0") || isAbsolute(requested)) {
		return "Path must be workspace-relative";
	}
	if (hasGitSegment(requested)) return "Refusing to modify .git internals";
	const rootReal = await realpath(root);
	const lexical = resolve(rootReal, requested);
	if (!inside(rootReal, lexical) || lexical === rootReal) return "Path is outside the workspace";
	try {
		const info = await lstat(lexical);
		if (info.isSymbolicLink()) return "Refusing to modify a symlink";
		if (info.isDirectory()) return "Path is a directory";
		const absolute = await realpath(lexical);
		if (!inside(rootReal, absolute) || hasGitSegment(relative(rootReal, absolute))) {
			return "Path escapes the workspace";
		}
		return { root: rootReal, absolute, relative: relative(rootReal, absolute), exists: true };
	} catch (error) {
		if (!isMissing(error)) return `Path is unreadable: ${requested}`;
		const parent = dirname(lexical);
		let parentReal: string;
		try {
			parentReal = await realpath(parent);
			const parentInfo = await stat(parentReal);
			if (!parentInfo.isDirectory()) return "Parent path is not a directory";
		} catch {
			return "Parent directory does not exist";
		}
		if (!inside(rootReal, parentReal) || hasGitSegment(relative(rootReal, parentReal))) {
			return "Path escapes the workspace";
		}
		const absolute = join(parentReal, basename(lexical));
		return { root: rootReal, absolute, relative: relative(rootReal, absolute), exists: false };
	}
}

function countOccurrences(text: string, needle: string): number {
	let count = 0;
	let index = text.indexOf(needle);
	while (index !== -1) {
		count++;
		index = text.indexOf(needle, index + needle.length);
	}
	return count;
}

function lines(text: string): string[] {
	if (!text) return [];
	return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Exact LCS stats for small files; large files use a bounded prefix/suffix diff
 * so a huge edit cannot allocate an O(n×m) DP table or block the tool timeout.
 */
function lineDiffStats(before: string, after: string): { additions: number; deletions: number } {
	const previous = lines(before);
	const next = lines(after);
	const LCS_CELL_LIMIT = 4_000_000;
	if (previous.length * next.length <= LCS_CELL_LIMIT) {
		let previousRow = new Array<number>(next.length + 1).fill(0);
		for (const beforeLine of previous) {
			const currentRow = new Array<number>(next.length + 1).fill(0);
			for (let index = 0; index < next.length; index++) {
				currentRow[index + 1] =
					beforeLine === next[index]
						? (previousRow[index] ?? 0) + 1
						: Math.max(previousRow[index + 1] ?? 0, currentRow[index] ?? 0);
			}
			previousRow = currentRow;
		}
		const common = previousRow[next.length] ?? 0;
		return { additions: next.length - common, deletions: previous.length - common };
	}
	let prefix = 0;
	const shortest = Math.min(previous.length, next.length);
	while (prefix < shortest && previous[prefix] === next[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < shortest - prefix &&
		previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
	) {
		suffix++;
	}
	return {
		additions: next.length - prefix - suffix,
		deletions: previous.length - prefix - suffix,
	};
}

function preview(value: string): string {
	const oneLine = value.replace(/\s+/g, " ").trim();
	return oneLine.length > MAX_SUMMARY_CHARS ? `${oneLine.slice(0, MAX_SUMMARY_CHARS)}…` : oneLine;
}

let tempCounter = 0;

async function writeAtomic(target: string, content: string, signal: AbortSignal): Promise<void> {
	if (signal.aborted) throw new Error("write aborted");
	await mkdir(dirname(target), { recursive: true });
	const temp = `${target}.${process.pid}.${tempCounter++}.tmp`;
	const handle = await open(temp, "w", 0o600);
	try {
		await handle.writeFile(content);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(temp, target);
}

const queues = new Map<string, Promise<void>>();

function withPathQueue<T>(key: string, task: () => Promise<T>): Promise<T> {
	const previous = queues.get(key) ?? Promise.resolve();
	const run = previous.then(task, task);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	queues.set(key, tail);
	void tail.then(() => {
		if (queues.get(key) === tail) queues.delete(key);
	});
	return run;
}

function mutation(path: string, tool: string, before: string, after: string): FileMutation {
	const stats = lineDiffStats(before, after);
	return {
		path,
		tool,
		at: Date.now(),
		additions: stats.additions,
		deletions: stats.deletions,
	};
}

export function createEditTool(cwd: string): ToolSpec {
	const root = resolve(cwd);
	return {
		name: "edit",
		description: "Replace one exact string in a workspace text file. Fails on zero or multiple matches unless replace_all.",
		risk: "mutating",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Workspace-relative file path" },
				old_string: { type: "string", description: "Exact text to replace" },
				new_string: { type: "string", description: "Replacement text" },
				replace_all: { type: "boolean", description: "Replace every exact occurrence" },
			},
			required: ["path", "old_string", "new_string"],
			additionalProperties: false,
		},
		async execute(input, signal) {
			if (!isRecord(input)) return errorResult("edit requires path, old_string, and new_string");
			const { path, old_string, new_string, replace_all } = input;
			if (typeof path !== "string" || typeof old_string !== "string" || typeof new_string !== "string") {
				return errorResult("edit requires string path, old_string, and new_string");
			}
			if (replace_all !== undefined && typeof replace_all !== "boolean") {
				return errorResult("replace_all must be a boolean");
			}
			if (!old_string) return errorResult("old_string must not be empty");
			const queueKey = resolve(root, path);
			return withPathQueue(queueKey, async () => {
				if (signal.aborted) throw new Error("edit aborted");
				const resolved = await resolveWorkspacePath(root, path);
				if (typeof resolved === "string") return errorResult(resolved);
				if (!resolved.exists) return errorResult(`File not found: ${resolved.relative}`);
				let buffer: Buffer;
				try {
					const info = await stat(resolved.absolute);
					if (info.size > MAX_EDIT_BYTES) {
						return errorResult(`File exceeds ${MAX_EDIT_BYTES} bytes: ${resolved.relative}`);
					}
					buffer = await readFile(resolved.absolute);
				} catch (error) {
					return errorResult(`File could not be read: ${errorMessage(error)}`);
				}
				if (signal.aborted) throw new Error("edit aborted");
				const text = decodeText(buffer);
				if (text === null) return errorResult(`Refusing to edit binary or non-UTF-8 file: ${resolved.relative}`);
				const matches = countOccurrences(text, old_string);
				if (matches === 0) return errorResult(`old_string was not found in ${resolved.relative}`);
				if (matches > 1 && replace_all !== true) {
					return errorResult(
						`old_string matches ${matches} times in ${resolved.relative}; set replace_all or provide more context`,
					);
				}
				const updated =
					replace_all === true ? text.split(old_string).join(new_string) : text.replace(old_string, new_string);
				if (updated === text) return errorResult(`Edit produced no change in ${resolved.relative}`);
				await writeAtomic(resolved.absolute, updated, signal);
				const record = mutation(resolved.relative, "edit", text, updated);
				return {
					content: `Edited ${resolved.relative} (+${record.additions}/−${record.deletions} lines)\n- ${preview(old_string)}\n+ ${preview(new_string)}`,
					mutations: [record],
				};
			});
		},
	};
}

export function createWriteTool(cwd: string): ToolSpec {
	const root = resolve(cwd);
	return {
		name: "write",
		description: "Create or overwrite a workspace text file with exact content.",
		risk: "mutating",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Workspace-relative file path" },
				content: { type: "string", description: "Exact file content" },
			},
			required: ["path", "content"],
			additionalProperties: false,
		},
		async execute(input, signal) {
			if (!isRecord(input) || typeof input.path !== "string" || typeof input.content !== "string") {
				return errorResult("write requires string path and content");
			}
			const requested = input.path;
			const content = input.content;
			if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
				return errorResult(`Content exceeds ${MAX_WRITE_BYTES} bytes`);
			}
			const queueKey = resolve(root, requested);
			return withPathQueue(queueKey, async () => {
				if (signal.aborted) throw new Error("write aborted");
				const resolved = await resolveWorkspacePath(root, requested);
				if (typeof resolved === "string") return errorResult(resolved);
				let before = "";
				if (resolved.exists) {
					try {
						const info = await stat(resolved.absolute);
						if (info.size > MAX_EDIT_BYTES) {
							return errorResult(`Existing file exceeds ${MAX_EDIT_BYTES} bytes: ${resolved.relative}`);
						}
						const existing = decodeText(await readFile(resolved.absolute));
						if (existing === null) {
							return errorResult(`Refusing to overwrite binary or non-UTF-8 file: ${resolved.relative}`);
						}
						before = existing;
					} catch (error) {
						return errorResult(`File could not be read: ${errorMessage(error)}`);
					}
				}
				await writeAtomic(resolved.absolute, content, signal);
				const record = mutation(resolved.relative, "write", before, content);
				return {
					content: `Wrote ${resolved.relative} (+${record.additions}/−${record.deletions} lines)`,
					mutations: [record],
				};
			});
		},
	};
}
