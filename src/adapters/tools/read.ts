import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isRecord } from "../../core/guards.ts";
import type { ToolSpec } from "../../core/tools.ts";

export const MAX_READ_BYTES = 64 * 1024;
export const MAX_READ_LINES = 2000;
export const MAX_DIR_ENTRIES = 200;
export const MAX_LINE_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;

const SKIPPED_DIRS = new Set([".git", "node_modules"]);

interface ReadInput {
	path: string;
	offset: number;
	limit: number;
}

function parseInput(value: unknown): ReadInput | string {
	if (!isRecord(value) || typeof value.path !== "string") return "read requires a string 'path' argument";
	const offset = value.offset === undefined ? 1 : value.offset;
	const limit = value.limit === undefined ? MAX_READ_LINES : value.limit;
	if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1) {
		return "'offset' must be a positive integer line number";
	}
	if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
		return "'limit' must be a positive integer line count";
	}
	return { path: value.path, offset, limit: Math.min(limit, MAX_READ_LINES) };
}

function errorResult(content: string): { content: string; isError: true } {
	return { content, isError: true };
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= maxBytes) return { text, truncated: false };
	let end = maxBytes;
	while (end > 0 && (buffer[end] ?? 0) >= 0x80) end--;
	return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}

async function resolveInside(root: string, requested: string): Promise<string | null> {
	if (requested.includes("\0") || isAbsolute(requested)) return null;
	const target = resolve(root, requested);
	const rel = relative(root, target);
	if (rel.startsWith("..") || isAbsolute(rel)) return null;
	const realRoot = await realpath(root);
	const realTarget = await realpath(target);
	const realRel = relative(realRoot, realTarget);
	if (realRel.startsWith("..") || isAbsolute(realRel)) return null;
	return realTarget;
}

function checkAbort(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("read aborted");
}

async function listDirectory(target: string, requested: string, signal: AbortSignal): Promise<string> {
	const entries = await readdir(target, { withFileTypes: true });
	const visible = entries.filter((entry) => !SKIPPED_DIRS.has(entry.name)).sort((left, right) => left.name.localeCompare(right.name));
	const lines = [`Directory: ${requested}`];
	for (const entry of visible.slice(0, MAX_DIR_ENTRIES)) {
		checkAbort(signal);
		const path = join(target, entry.name);
		if (entry.isDirectory()) {
			lines.push(`d ${entry.name}/`);
		} else if (entry.isSymbolicLink()) {
			lines.push(`l ${entry.name}`);
		} else {
			const info = await lstat(path);
			lines.push(`f ${entry.name} (${info.size} bytes)`);
		}
	}
	if (visible.length > MAX_DIR_ENTRIES) {
		lines.push(`… [truncated: ${visible.length - MAX_DIR_ENTRIES} more entries]`);
	}
	if (visible.length === 0) lines.push("(empty)");
	return lines.join("\n");
}

class ReadToolError extends Error {}

/**
 * Stream lines with bounded memory. A single line is buffered whole but is
 * rejected above MAX_LINE_BYTES; line-based offsets cannot resume inside a line.
 */
async function* fileLines(target: string, requested: string, signal: AbortSignal): AsyncGenerator<string> {
	const stream = createReadStream(target, { highWaterMark: READ_CHUNK_BYTES });
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let carry = "";
	try {
		for await (const chunkValue of stream) {
			if (signal.aborted) throw new ReadToolError("read aborted");
			const chunk = typeof chunkValue === "string" ? Buffer.from(chunkValue) : chunkValue;
			// NUL detection covers chunks read for the requested window; bytes past it are not inspected.
			if (chunk.includes(0)) throw new ReadToolError(`Binary file is not readable as text: ${requested}`);
			let decoded: string;
			try {
				decoded = decoder.decode(chunk, { stream: true });
			} catch {
				throw new ReadToolError(`File is not valid UTF-8 text: ${requested}`);
			}
			carry += decoded;
			let newline = carry.indexOf("\n");
			while (newline >= 0) {
				let line = carry.slice(0, newline);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
					throw new ReadToolError(`Line exceeds ${MAX_LINE_BYTES} bytes; read the file with a smaller range`);
				}
				carry = carry.slice(newline + 1);
				yield line;
				if (signal.aborted) throw new ReadToolError("read aborted");
				newline = carry.indexOf("\n");
			}
			if (Buffer.byteLength(carry, "utf8") > MAX_LINE_BYTES) {
				throw new ReadToolError(`Line exceeds ${MAX_LINE_BYTES} bytes; read the file with a smaller range`);
			}
		}
		if (signal.aborted) throw new ReadToolError("read aborted");
		let flushed: string;
		try {
			flushed = decoder.decode();
		} catch {
			throw new ReadToolError(`File is not valid UTF-8 text: ${requested}`);
		}
		carry += flushed;
		yield carry;
	} finally {
		stream.destroy();
	}
}

async function readTextFile(
	target: string,
	requested: string,
	input: ReadInput,
	signal: AbortSignal,
): Promise<{ content: string } | { content: string; isError: true }> {
	const selected: string[] = [];
	let bytes = 0;
	let lineNo = 0;
	let truncatedBy: "bytes" | "limit" | null = null;
	try {
		for await (const line of fileLines(target, requested, signal)) {
			lineNo++;
			if (lineNo < input.offset) continue;
			if (selected.length >= input.limit) {
				truncatedBy = "limit";
				break;
			}
			const addition = selected.length === 0 ? line : `\n${line}`;
			const additionBytes = Buffer.byteLength(addition, "utf8");
			if (bytes + additionBytes > MAX_READ_BYTES) {
				if (selected.length === 0) {
					const only = truncateUtf8(line, MAX_READ_BYTES);
					selected.push(only.text);
				}
				truncatedBy = "bytes";
				break;
			}
			selected.push(line);
			bytes += additionBytes;
		}
	} catch (error) {
		if (signal.aborted) throw error;
		if (error instanceof ReadToolError) return errorResult(error.message);
		throw error;
	}
	if (lineNo < input.offset) {
		return errorResult(`Offset ${input.offset} is beyond the end of ${requested} (${lineNo} lines)`);
	}
	const nextOffset = input.offset + selected.length;
	if (truncatedBy) {
		const reason = truncatedBy === "bytes" ? MAX_READ_BYTES + " bytes" : `${input.limit} line limit`;
		selected.push(`… [truncated at ${reason}; next offset ${nextOffset}]`);
	}
	return { content: selected.join("\n") };
}

export function createReadTool(cwd: string): ToolSpec {
	const root = resolve(cwd);
	return {
		name: "read",
		description:
			"Read a workspace text file or list a directory. Paths are workspace-relative; offset/limit select lines.",
		risk: "read-only",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Workspace-relative file or directory path" },
				offset: { type: "number", description: "1-based first line (default 1)" },
				limit: { type: "number", description: `Maximum lines to return (default/cap ${MAX_READ_LINES})` },
			},
			required: ["path"],
			additionalProperties: false,
		},
		async execute(input, signal) {
			const parsed = parseInput(input);
			if (typeof parsed === "string") return errorResult(parsed);
			checkAbort(signal);
			let target: string | null;
			try {
				target = await resolveInside(root, parsed.path);
			} catch {
				return errorResult(`Path not found or unreadable: ${parsed.path}`);
			}
			if (!target) return errorResult(`Path is outside the workspace or absolute: ${parsed.path}`);
			const info = await stat(target);
			checkAbort(signal);
			if (info.isDirectory()) {
				try {
					return { content: await listDirectory(target, parsed.path, signal) };
				} catch (error) {
					if (signal.aborted) throw error;
					return errorResult(`Directory could not be listed: ${parsed.path}`);
				}
			}
			if (!info.isFile()) return errorResult(`Not a regular file or directory: ${parsed.path}`);
			try {
				return await readTextFile(target, parsed.path, parsed, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				return errorResult(`File could not be read: ${parsed.path}`);
			}
		},
	};
}
