import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { TopicAttachment } from "./types.ts";

const MAX_FILE_BYTES = 65_536;
const MAX_TOTAL_BYTES = 262_144;
const MAX_FILES = 5_000;
const MAX_DEPTH = 12;
const SKIP_DIRS = new Set([
	".git",
	".hg",
	".svn",
	"node_modules",
	".direnv",
	"dist",
	"build",
	".next",
	".nuxt",
	"target",
	"venv",
	".venv",
	"__pycache__",
]);

const MENTION = /@(?:"([^"\n]+)"|([A-Za-z0-9._/-]+))/g;

async function walk(root: string, dir: string, depth: number, output: string[]): Promise<void> {
	if (depth > MAX_DEPTH || output.length >= MAX_FILES) return;
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (output.length >= MAX_FILES) return;
		if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			await walk(root, full, depth + 1, output);
		} else if (entry.isFile()) {
			output.push(relative(root, full));
		}
	}
}

/** Project files a mention picker can offer, relative to the workspace root. */
export async function listMentionFiles(root: string): Promise<string[]> {
	const output: string[] = [];
	await walk(root, root, 0, output);
	return output.sort((left, right) => left.localeCompare(right));
}

function mentionPaths(topic: string): string[] {
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const match of topic.matchAll(MENTION)) {
		const raw = (match[1] ?? match[2] ?? "").trim();
		if (!raw) continue;
		const candidates = [raw, raw.replace(/[.,;:!?)\]]+$/, "")];
		for (const candidate of candidates) {
			if (!candidate || seen.has(candidate)) continue;
			seen.add(candidate);
			paths.push(candidate);
			break;
		}
	}
	return paths;
}

/**
 * Resolve `@path` mentions in the topic to file contents.
 * Existing-looking paths win; prose-like `@word` tokens that do not exist are ignored.
 */
export async function resolveTopicMentions(topic: string, root: string): Promise<TopicAttachment[]> {
	const attachments: TopicAttachment[] = [];
	let total = 0;
	for (const mention of mentionPaths(topic)) {
		if (isAbsolute(mention)) throw new Error(`@${mention}: absolute paths are not allowed`);
		const absolute = resolve(root, mention);
		const rel = relative(root, absolute);
		if (rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
			throw new Error(`@${mention}: outside the workspace`);
		}
		let info;
		try {
			info = await stat(absolute);
		} catch {
			if (mention.includes("/") || mention.includes(".")) throw new Error(`@${mention}: file not found`);
			continue;
		}
		if (!info.isFile()) {
			if (mention.includes("/") || mention.includes(".")) throw new Error(`@${mention}: not a file`);
			continue;
		}
		if (info.size > MAX_FILE_BYTES) {
			throw new Error(`@${mention}: file exceeds ${MAX_FILE_BYTES} bytes`);
		}
		const content = await readFile(absolute, "utf8");
		if (content.includes("\u0000")) throw new Error(`@${mention}: binary files are not supported`);
		total += content.length;
		if (total > MAX_TOTAL_BYTES) throw new Error(`@mentions exceed ${MAX_TOTAL_BYTES} bytes in total`);
		attachments.push({ path: rel.split(sep).join("/"), content });
	}
	return attachments;
}
