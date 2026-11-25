import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { andronDir } from "./config-store.ts";
import type { SessionConfig } from "./types.ts";

const MAX_PROMPT_BYTES = 16_384;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(md|txt)$/;

export function promptsDir(): string {
	return join(andronDir(), "prompts");
}

export async function listPromptFiles(): Promise<string[]> {
	try {
		await mkdir(promptsDir(), { recursive: true });
		const entries = await readdir(promptsDir(), { withFileTypes: true });
		return entries
			.filter((entry) => entry.isFile() && FILE_NAME.test(entry.name))
			.map((entry) => entry.name)
			.sort((left, right) => left.localeCompare(right));
	} catch {
		return [];
	}
}

export async function readPromptFile(name: string): Promise<string> {
	if (!FILE_NAME.test(name)) throw new Error(`Invalid prompt file name: ${name}`);
	try {
		const text = await readFile(join(promptsDir(), name), "utf8");
		return text.slice(0, MAX_PROMPT_BYTES);
	} catch (error) {
		throw new Error(`Prompt file "${name}" could not be read: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Clone the config with linked prompt files resolved to their current contents.
 * The editable config keeps its file links; only the session snapshot gets text.
 */
export async function resolvePromptFiles(config: SessionConfig): Promise<SessionConfig> {
	const participants = [];
	for (const participant of config.participants) {
		const resolved = { ...participant };
		if (participant.systemPromptFile) {
			resolved.systemPrompt = await readPromptFile(participant.systemPromptFile);
		}
		participants.push(resolved);
	}
	let mom = config.mom;
	if (mom?.systemPromptFile) {
		mom = { ...mom, systemPrompt: await readPromptFile(mom.systemPromptFile) };
	}
	return { ...config, participants, mom };
}
