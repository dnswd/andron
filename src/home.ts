import { homedir } from "node:os";
import { join } from "node:path";

/** Base directory for config, sessions, and prompt files. */
export function andronDir(): string {
	return process.env.ANDRON_HOME ? join(process.env.ANDRON_HOME) : join(homedir(), ".andron");
}
