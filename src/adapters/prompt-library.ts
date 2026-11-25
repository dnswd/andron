import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionConfig } from "../core/types.ts";

const MAX_PROMPT_BYTES = 16_384;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(md|txt)$/;

export interface PromptLibrary {
	readonly dir: string;
	list(): Promise<string[]>;
	read(name: string): Promise<string>;
	resolve(config: SessionConfig): Promise<SessionConfig>;
}

/**
 * Prompt-library adapter: names are basenames inside a fixed directory.
 * Resolution clones the config so the editable config keeps its file links.
 */
export function createPromptLibrary(homeDir: string): PromptLibrary {
	const dir = join(homeDir, "prompts");

	async function read(name: string): Promise<string> {
		if (!FILE_NAME.test(name)) throw new Error(`Invalid prompt file name: ${name}`);
		try {
			const text = await readFile(join(dir, name), "utf8");
			return text.slice(0, MAX_PROMPT_BYTES);
		} catch (error) {
			throw new Error(
				`Prompt file "${name}" could not be read: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	return {
		dir,
		async list() {
			try {
				await mkdir(dir, { recursive: true });
				const entries = await readdir(dir, { withFileTypes: true });
				return entries
					.filter((entry) => entry.isFile() && FILE_NAME.test(entry.name))
					.map((entry) => entry.name)
					.sort((left, right) => left.localeCompare(right));
			} catch {
				return [];
			}
		},
		read,
		async resolve(config) {
			const participants = [];
			for (const participant of config.participants) {
				const resolved = { ...participant };
				if (participant.systemPromptFile) {
					resolved.systemPrompt = await read(participant.systemPromptFile);
				}
				participants.push(resolved);
			}
			let mom = config.mom;
			if (mom?.systemPromptFile) {
				mom = { ...mom, systemPrompt: await read(mom.systemPromptFile) };
			}
			return { ...config, participants, mom };
		},
	};
}
