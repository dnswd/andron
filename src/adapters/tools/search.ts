import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord } from "../../core/guards.ts";
import type { ToolExecutionResult, ToolSpec } from "../../core/tools.ts";

export const MAX_GREP_MATCHES = 200;
export const MAX_MATCHES_PER_FILE = 20;
export const MAX_GLOB_RESULTS = 200;
export const MAX_SEARCH_FILES = 5_000;
export const MAX_SEARCH_DEPTH = 12;
export const MAX_SEARCH_FILE_BYTES = 1_000_000;
export const SEARCH_TIMEOUT_MS = 5_000;
export const MAX_MATCH_LINE_CHARS = 400;

const SKIP_DIRS: Record<string, true> = {
	".git": true,
	".hg": true,
	".svn": true,
	node_modules: true,
	".direnv": true,
	dist: true,
	build: true,
	".next": true,
	".nuxt": true,
	target: true,
	venv: true,
	".venv": true,
	__pycache__: true,
};

export interface SearchOptions {
	now?: () => number;
	timeoutMs?: number;
	maxFiles?: number;
	maxDepth?: number;
}

interface ResolvedOptions {
	now: () => number;
	timeoutMs: number;
	maxFiles: number;
	maxDepth: number;
}

interface GrepInput {
	pattern: string;
	path: string;
	glob: string | undefined;
	caseSensitive: boolean;
	limit: number;
	literal: boolean;
}

interface GlobInput {
	pattern: string;
	path: string;
}

interface SearchState {
	walked: number;
	files: number;
	binarySkipped: number;
	largeSkipped: number;
	unreadableSkipped: number;
	timedOut: boolean;
	fileCapReached: boolean;
}

interface WalkFile {
	absolute: string;
	relativePath: string;
}

interface WalkConfig {
	root: string;
	signal: AbortSignal;
	now: () => number;
	startedAt: number;
	timeoutMs: number;
	maxFiles: number;
	maxDepth: number;
	state: SearchState;
}

function resolveOptions(options: SearchOptions): ResolvedOptions {
	return {
		now: options.now ?? Date.now,
		timeoutMs: options.timeoutMs ?? SEARCH_TIMEOUT_MS,
		maxFiles: options.maxFiles ?? MAX_SEARCH_FILES,
		maxDepth: options.maxDepth ?? MAX_SEARCH_DEPTH,
	};
}

function checkAbort(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("search aborted");
}

function checkContinue(config: WalkConfig): boolean {
	checkAbort(config.signal);
	if (config.now() - config.startedAt > config.timeoutMs) {
		config.state.timedOut = true;
		return false;
	}
	return true;
}

function parseGrepInput(value: unknown): GrepInput | string {
	if (!isRecord(value) || typeof value.pattern !== "string") return "grep requires a string 'pattern' argument";
	const path = value.path === undefined ? "." : value.path;
	if (typeof path !== "string") return "'path' must be a string";
	const glob = value.glob;
	if (glob !== undefined && typeof glob !== "string") return "'glob' must be a string";
	const caseSensitive = value.case_sensitive === undefined ? true : value.case_sensitive;
	if (typeof caseSensitive !== "boolean") return "'case_sensitive' must be a boolean";
	const literal = value.literal === undefined ? false : value.literal;
	if (typeof literal !== "boolean") return "'literal' must be a boolean";
	const rawLimit = value.limit === undefined ? MAX_GREP_MATCHES : value.limit;
	if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
		return "'limit' must be a positive integer";
	}
	return { pattern: value.pattern, path, glob, caseSensitive, literal, limit: Math.min(rawLimit, MAX_GREP_MATCHES) };
}

function parseGlobInput(value: unknown): GlobInput | string {
	if (!isRecord(value) || typeof value.pattern !== "string") return "glob requires a string 'pattern' argument";
	const path = value.path === undefined ? "." : value.path;
	if (typeof path !== "string") return "'path' must be a string";
	return { pattern: value.pattern, path };
}

function invalidGlobPattern(pattern: string): boolean {
	return pattern.includes("\0") || isAbsolute(pattern) || pattern.split("/").includes("..");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Resolve a workspace-relative path and reject absolute, traversal, and symlink escapes. */
async function resolveInside(root: string, requested: string): Promise<{ root: string; target: string } | null> {
	if (requested.includes("\0") || isAbsolute(requested)) return null;
	const target = resolve(root, requested);
	const rel = relative(root, target);
	if (rel.startsWith("..") || isAbsolute(rel)) return null;
	try {
		const realRoot = await realpath(root);
		const realTarget = await realpath(target);
		const realRel = relative(realRoot, realTarget);
		if (realRel.startsWith("..") || isAbsolute(realRel)) return null;
		return { root: realRoot, target: realTarget };
	} catch {
		return null;
	}
}

/** Explicit roots must obey the same hidden/ignored rules as the walker, except `.env.example`. */
function ignoredLocation(root: string, target: string): boolean {
	const rel = relative(root, target);
	if (rel === "") return false;
	const segments = rel.split(sep);
	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index] ?? "";
		if (segment === "") continue;
		if (SKIP_DIRS[segment] === true) return true;
		if (segment.startsWith(".") && !(index === segments.length - 1 && segment === ".env.example")) return true;
	}
	return false;
}

async function* walkFiles(base: string, depth: number, config: WalkConfig): AsyncGenerator<WalkFile> {
	if (depth > config.maxDepth) return;
	let entries;
	try {
		entries = await readdir(base, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((left, right) => left.name.localeCompare(right.name));
	for (const entry of entries) {
		if (!checkContinue(config)) return;
		if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
		const absolute = join(base, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS[entry.name] === true) continue;
			yield* walkFiles(absolute, depth + 1, config);
			continue;
		}
		if (!entry.isFile()) continue;
		if (config.state.walked >= config.maxFiles) {
			config.state.fileCapReached = true;
			return;
		}
		config.state.walked += 1;
		yield { absolute, relativePath: relative(config.root, absolute).split(sep).join("/") };
	}
}

async function* onlyFile(file: WalkFile): AsyncGenerator<WalkFile> {
	yield file;
}

async function grepFiles(
	files: AsyncGenerator<WalkFile>,
	regex: RegExp,
	matcher: Bun.Glob | undefined,
	input: GrepInput,
	config: WalkConfig,
): Promise<{ lines: string[]; truncated: boolean }> {
	const lines: string[] = [];
	let truncated = false;
	for await (const file of files) {
		if (!checkContinue(config)) {
			truncated = true;
			break;
		}
		if (lines.length >= input.limit) {
			truncated = true;
			break;
		}
		if (matcher && !matcher.match(file.relativePath)) continue;
		let buffer: Buffer;
		try {
			const info = await stat(file.absolute);
			if (info.size > MAX_SEARCH_FILE_BYTES) {
				config.state.largeSkipped += 1;
				continue;
			}
			buffer = await readFile(file.absolute);
		} catch {
			config.state.unreadableSkipped += 1;
			continue;
		}
		if (buffer.includes(0)) {
			config.state.binarySkipped += 1;
			continue;
		}
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
		} catch {
			config.state.binarySkipped += 1;
			continue;
		}
		config.state.files += 1;
		const rawLines = text.split("\n");
		let perFile = 0;
		for (let index = 0; index < rawLines.length; index++) {
			if (!checkContinue(config)) {
				truncated = true;
				break;
			}
			const raw = rawLines[index] ?? "";
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (!regex.test(line)) continue;
			if (lines.length >= input.limit) {
				truncated = true;
				break;
			}
			if (perFile >= MAX_MATCHES_PER_FILE) {
				truncated = true;
				break;
			}
			const clipped = line.length > MAX_MATCH_LINE_CHARS ? `${line.slice(0, MAX_MATCH_LINE_CHARS)}…` : line;
			lines.push(`${file.relativePath}:${index + 1}: ${clipped}`);
			perFile += 1;
		}
		if (config.state.timedOut) break;
	}
	return { lines, truncated };
}

function summary(state: SearchState, matched: string, scanned: number, truncated: boolean): string {
	const parts = [matched, `${scanned} files scanned`];
	if (state.binarySkipped > 0) parts.push(`${state.binarySkipped} binary skipped`);
	if (state.largeSkipped > 0) parts.push(`${state.largeSkipped} large skipped`);
	if (state.unreadableSkipped > 0) parts.push(`${state.unreadableSkipped} unreadable skipped`);
	if (state.fileCapReached) parts.push("file limit reached");
	if (state.timedOut) parts.push("timed out");
	if (truncated) parts.push("truncated");
	return `… [${parts.join(" · ")}]`;
}

function newState(): SearchState {
	return { walked: 0, files: 0, binarySkipped: 0, largeSkipped: 0, unreadableSkipped: 0, timedOut: false, fileCapReached: false };
}

export function createGrepTool(cwd: string, options: SearchOptions = {}): ToolSpec {
	const root = resolve(cwd);
	const limits = resolveOptions(options);
	return {
		name: "grep",
		description:
			"Search workspace file contents with a JavaScript regular expression. Paths are workspace-relative; hidden and ignored directories are skipped.",
		risk: "read-only",
		parameters: {
			type: "object",
			properties: {
				pattern: { type: "string", description: "JavaScript regular expression to match per line" },
				path: { type: "string", description: "Workspace-relative file or directory (default .)" },
				glob: { type: "string", description: "Optional glob filter for workspace-relative paths, e.g. src/**/*.ts" },
				case_sensitive: { type: "boolean", description: "Match case-sensitively (default true)" },
				literal: { type: "boolean", description: "Treat pattern as literal text instead of a regex (default false)" },
				limit: { type: "number", description: `Maximum matches returned (default/cap ${MAX_GREP_MATCHES})` },
			},
			required: ["pattern"],
			additionalProperties: false,
		},
		async execute(input, signal): Promise<ToolExecutionResult> {
			const parsed = parseGrepInput(input);
			if (typeof parsed === "string") return { content: parsed, isError: true };
			checkAbort(signal);
			if (parsed.glob !== undefined && invalidGlobPattern(parsed.glob)) {
				return { content: `Invalid glob filter: ${parsed.glob}`, isError: true };
			}
			const source = parsed.literal ? escapeRegExp(parsed.pattern) : parsed.pattern;
			let regex: RegExp;
			try {
				regex = new RegExp(source, parsed.caseSensitive ? "" : "i");
			} catch {
				return { content: `Invalid regular expression: ${parsed.pattern}`, isError: true };
			}
			const resolved = await resolveInside(root, parsed.path);
			if (!resolved) return { content: `Path not found or outside the workspace: ${parsed.path}`, isError: true };
			if (ignoredLocation(resolved.root, resolved.target)) {
				return { content: `Path is hidden or ignored: ${parsed.path}`, isError: true };
			}
			const info = await stat(resolved.target);
			const state = newState();
			const config: WalkConfig = {
				root: resolved.root,
				signal,
				now: limits.now,
				startedAt: limits.now(),
				timeoutMs: limits.timeoutMs,
				maxFiles: limits.maxFiles,
				maxDepth: limits.maxDepth,
				state,
			};
			let files: AsyncGenerator<WalkFile>;
			if (info.isDirectory()) {
				files = walkFiles(resolved.target, 0, config);
			} else if (info.isFile()) {
				files = onlyFile({ absolute: resolved.target, relativePath: relative(resolved.root, resolved.target).split(sep).join("/") });
			} else {
				return { content: `Not a regular file or directory: ${parsed.path}`, isError: true };
			}
			const matcher = parsed.glob === undefined ? undefined : new Bun.Glob(parsed.glob);
			const result = await grepFiles(files, regex, matcher, parsed, config);
			const matched = result.lines.length;
			if (matched === 0) result.lines.push("No matches.");
			result.lines.push(summary(state, `${matched} matches`, state.files, result.truncated));
			return { content: result.lines.join("\n") };
		},
	};
}

export function createGlobTool(cwd: string, options: SearchOptions = {}): ToolSpec {
	const root = resolve(cwd);
	const limits = resolveOptions(options);
	return {
		name: "glob",
		description:
			"Find workspace files by glob pattern. Paths are workspace-relative; hidden and ignored directories are skipped.",
		risk: "read-only",
		parameters: {
			type: "object",
			properties: {
				pattern: { type: "string", description: "Glob pattern matched against workspace-relative paths, e.g. **/*.test.ts" },
				path: { type: "string", description: "Workspace-relative directory to search (default .)" },
			},
			required: ["pattern"],
			additionalProperties: false,
		},
		async execute(input, signal): Promise<ToolExecutionResult> {
			const parsed = parseGlobInput(input);
			if (typeof parsed === "string") return { content: parsed, isError: true };
			if (invalidGlobPattern(parsed.pattern)) {
				return { content: `Invalid glob pattern (absolute or traversal): ${parsed.pattern}`, isError: true };
			}
			checkAbort(signal);
			const resolved = await resolveInside(root, parsed.path);
			if (!resolved) return { content: `Path not found or outside the workspace: ${parsed.path}`, isError: true };
			if (ignoredLocation(resolved.root, resolved.target)) {
				return { content: `Path is hidden or ignored: ${parsed.path}`, isError: true };
			}
			const info = await stat(resolved.target);
			if (!info.isDirectory()) return { content: `Not a directory: ${parsed.path}`, isError: true };
			const state = newState();
			const config: WalkConfig = {
				root: resolved.root,
				signal,
				now: limits.now,
				startedAt: limits.now(),
				timeoutMs: limits.timeoutMs,
				maxFiles: limits.maxFiles,
				maxDepth: limits.maxDepth,
				state,
			};
			const matcher = new Bun.Glob(parsed.pattern);
			const matches: string[] = [];
			for await (const file of walkFiles(resolved.target, 0, config)) {
				if (matcher.match(file.relativePath)) matches.push(file.relativePath);
			}
			matches.sort((left, right) => left.localeCompare(right));
			let truncated = false;
			if (matches.length > MAX_GLOB_RESULTS) {
				matches.length = MAX_GLOB_RESULTS;
				truncated = true;
			}
			const matched = matches.length;
			if (matched === 0) matches.push("No files matched.");
			matches.push(summary(state, `${matched} files`, state.walked, truncated));
			return { content: matches.join("\n") };
		},
	};
}
