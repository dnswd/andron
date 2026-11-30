import {
	type AutocompleteItem,
	type AutocompleteProvider,
	extractAtFilePrefix,
	subsequenceScore,
} from "@oh-my-pi/pi-tui";
import { sep } from "node:path";
import { listMentionFiles } from "../../adapters/topic-files.ts";

/** Cap the ranked list the editor receives; the popup itself shows fewer. */
const MAX_SUGGESTIONS = 50;

/**
 * Inline `@file` completion backed by the workspace walker used for mention
 * resolution. The file list is loaded once per editor session and ranked with
 * pi-tui's subsequence score, so typing narrows the existing popup instead of
 * opening a separate picker.
 */
export class MentionAutocompleteProvider implements AutocompleteProvider {
	#files: Promise<string[]> | undefined;
	#loadFiles: () => Promise<string[]>;

	constructor(loadFiles: () => Promise<string[]> = () => listMentionFiles(process.cwd())) {
		this.#loadFiles = loadFiles;
	}

	#load(): Promise<string[]> {
		this.#files ??= this.#loadFiles().catch((error: unknown) => {
			this.#files = undefined;
			throw error;
		});
		return this.#files;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const prefix = extractAtFilePrefix(before);
		if (prefix === null) return null;
		const query = (prefix.startsWith('@"') ? prefix.slice(2) : prefix.slice(1)).toLowerCase();
		let files: string[];
		try {
			files = await this.#load();
		} catch {
			return null;
		}
		if (signal?.aborted) return null;
		const ranked = files
			.map((raw) => {
				const file = raw.split(sep).join("/");
				return { file, score: subsequenceScore(query, file.toLowerCase()) };
			})
			.filter((entry) => entry.score > 0)
			.sort((left, right) => right.score - left.score || left.file.localeCompare(right.file))
			.slice(0, MAX_SUGGESTIONS);
		return {
			items: ranked.map((entry) => ({
				value: /\s/.test(entry.file) ? `@"${entry.file}"` : `@${entry.file}`,
				label: entry.file,
			})),
			prefix,
		};
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const line = lines[cursorLine] ?? "";
		const start = Math.max(0, cursorCol - prefix.length);
		const after = line.slice(cursorCol);
		const suffix = after.startsWith(" ") || after.startsWith("\t") ? "" : " ";
		const replacement = `${item.value}${suffix}`;
		const next = lines.slice();
		next[cursorLine] = line.slice(0, start) + replacement + after;
		return { lines: next, cursorLine, cursorCol: start + replacement.length };
	}
}
