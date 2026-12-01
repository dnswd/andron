import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createGlobTool,
	createGrepTool,
	MAX_GREP_MATCHES,
	MAX_MATCH_LINE_CHARS,
	MAX_SEARCH_FILE_BYTES,
	type SearchOptions,
} from "../../src/adapters/tools/search.ts";

const roots: string[] = [];

async function workspace(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "andron-search-"));
	roots.push(root);
	return root;
}

async function write(root: string, path: string, content: string | Uint8Array): Promise<void> {
	const target = join(root, path);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, content);
}

async function runGrep(
	root: string,
	input: unknown,
	signal: AbortSignal = new AbortController().signal,
	options?: SearchOptions,
) {
	return createGrepTool(root, options).execute(input, signal);
}

async function runGlob(
	root: string,
	input: unknown,
	signal: AbortSignal = new AbortController().signal,
	options?: SearchOptions,
) {
	return createGlobTool(root, options).execute(input, signal);
}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("search tool specs", () => {
	test("both tools are read-only and expose workspace-relative schemas", () => {
		const grep = createGrepTool(".");
		expect(grep.name).toBe("grep");
		expect(grep.risk).toBe("read-only");
		expect(grep.parameters.required).toEqual(["pattern"]);

		const glob = createGlobTool(".");
		expect(glob.name).toBe("glob");
		expect(glob.risk).toBe("read-only");
		expect(glob.parameters.required).toEqual(["pattern"]);
	});
});

describe("grep tool", () => {
	test("finds matches, skips ignored and hidden entries, and reports counts", async () => {
		const root = await workspace();
		await write(root, ".env.example", "TODO env\n");
		await write(root, ".hidden/secret.ts", "TODO hidden\n");
		await write(root, ".git/config", "TODO git\n");
		await write(root, "node_modules/pkg/index.ts", "TODO node\n");
		await write(root, "build/out.ts", "TODO build\n");
		await write(root, "docs/d.md", "TODO md\n");
		await write(root, "src/a.ts", 'export const TODO = 1;\nconst βeta = "TODO";\n');
		await write(root, "src/b.ts", "todo lowercase\n");
		await write(root, "src/c.js", "TODO js\n");

		const result = await runGrep(root, { pattern: "TODO" });

		expect(result.isError).toBeUndefined();
		expect(result.content).toContain(".env.example:1: TODO env");
		expect(result.content).toContain("docs/d.md:1: TODO md");
		expect(result.content).toContain("src/a.ts:1: export const TODO = 1;");
		expect(result.content).toContain('src/a.ts:2: const βeta = "TODO";');
		expect(result.content).toContain("src/c.js:1: TODO js");
		expect(result.content).not.toContain("hidden");
		expect(result.content).not.toContain("node");
		expect(result.content).not.toContain("build");
		expect(result.content).toContain("… [5 matches · 5 files scanned]");

		const insensitive = await runGrep(root, { pattern: "TODO", case_sensitive: false });
		expect(insensitive.content).toContain("src/b.ts:1: todo lowercase");
		expect(insensitive.content).toContain("… [6 matches · 5 files scanned]");

		const filtered = await runGrep(root, { pattern: "TODO", glob: "src/**/*.ts" });
		expect(filtered.content).toContain("src/a.ts:1:");
		expect(filtered.content).not.toContain("src/c.js");
		expect(filtered.content).not.toContain("docs/d.md");
		expect(filtered.content).toContain("… [2 matches · 2 files scanned]");
	});

	test("supports literal matching and CRLF lines", async () => {
		const root = await workspace();
		await write(root, "literal.txt", "a+b\naab\n");
		await write(root, "crlf.txt", "first\r\nβeta TODO\r\n");

		const literal = await runGrep(root, { pattern: "a+b", literal: true });
		expect(literal.content).toContain("literal.txt:1: a+b");
		expect(literal.content).not.toContain("literal.txt:2");

		const escaped = await runGrep(root, { pattern: "a+b" });
		expect(escaped.content).toContain("literal.txt:2: aab");

		const crlf = await runGrep(root, { pattern: "TODO", path: "crlf.txt" });
		expect(crlf.content).toBe("crlf.txt:2: βeta TODO\n… [1 matches · 1 files scanned]");
	});

	test("caps per-file and global matches and clips long lines", async () => {
		const root = await workspace();
		await write(root, "many.txt", Array.from({ length: 25 }, () => "match").join("\n"));
		const perFile = await runGrep(root, { pattern: "match" });
		const matchLines = perFile.content.split("\n").filter((line) => line.startsWith("many.txt:"));
		expect(matchLines).toHaveLength(20);
		expect(perFile.content).toContain("… [20 matches · 1 files scanned · truncated]");

		const limited = await runGrep(root, { pattern: "match", limit: 2 });
		expect(limited.content.split("\n").filter((line) => line.startsWith("many.txt:"))).toHaveLength(2);
		expect(limited.content).toContain("truncated");

		const longRoot = await workspace();
		const long = `TODO ${"x".repeat(MAX_MATCH_LINE_CHARS + 50)}`;
		await write(longRoot, "long.txt", `${long}\n`);
		const clipped = await runGrep(longRoot, { pattern: "TODO" });
		const clippedLine = clipped.content.split("\n")[0] ?? "";
		expect(clippedLine.endsWith("…")).toBe(true);

		const cappedRoot = await workspace();
		for (let file = 0; file < 11; file += 1) {
			await write(cappedRoot, `cap-${String(file).padStart(2, "0")}.txt`, Array.from({ length: 20 }, () => "match").join("\n"));
		}
		const capped = await runGrep(cappedRoot, { pattern: "match", limit: 1000 });
		expect(capped.content.split("\n").filter((line) => line.startsWith("cap-")).length).toBe(MAX_GREP_MATCHES);
		expect(capped.content).toContain(`… [${MAX_GREP_MATCHES} matches · 10 files scanned · truncated]`);
	});

	test("returns descriptive errors for invalid input and unsafe paths", async () => {
		const root = await workspace();
		await write(root, "one.txt", "TODO\n");
		const outside = await workspace();
		await write(outside, "secret.txt", "TODO SECRET\n");
		await symlink(join(outside, "secret.txt"), join(root, "escape.txt"));

		expect((await runGrep(root, null)).isError).toBe(true);
		expect((await runGrep(root, {})).isError).toBe(true);
		expect((await runGrep(root, { pattern: 5 })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", path: 5 })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", glob: 5 })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", case_sensitive: "yes" })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", literal: "yes" })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", limit: 0 })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", limit: "all" })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "x", glob: "../*" })).isError).toBe(true);

		const invalid = await runGrep(root, { pattern: "[" });
		expect(invalid.isError).toBe(true);
		expect(invalid.content).toContain("Invalid regular expression");

		expect((await runGrep(root, { pattern: "TODO", path: "../secret.txt" })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "TODO", path: join(outside, "secret.txt") })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "TODO", path: "bad\0path" })).isError).toBe(true);
		expect((await runGrep(root, { pattern: "TODO", path: "missing.txt" })).isError).toBe(true);
		const escaped = await runGrep(root, { pattern: "TODO", path: "escape.txt" });
		expect(escaped.isError).toBe(true);
		expect(escaped.content).not.toContain("SECRET");

		const fifoRoot = await workspace();
		const fifo = join(fifoRoot, "pipe");
		const created = Bun.spawnSync(["mkfifo", fifo]);
		if (created.exitCode === 0) {
			const notRegular = await runGrep(fifoRoot, { pattern: "x", path: "pipe" });
			expect(notRegular.isError).toBe(true);
			expect(notRegular.content).toContain("Not a regular file or directory");
		}
	});

	test("rejects explicit hidden or ignored roots but allows .env.example", async () => {
		const root = await workspace();
		await write(root, ".git/config", "TODO git\n");
		await write(root, "node_modules/pkg/index.ts", "TODO dep\n");
		await write(root, ".hidden/file.ts", "TODO hidden\n");
		await write(root, ".env.example", "env TODO\n");
		await write(root, "src/a.ts", "TODO src\n");

		for (const path of [".git", ".git/config", "node_modules", "node_modules/pkg", ".hidden", ".hidden/file.ts"]) {
			const grep = await runGrep(root, { pattern: "TODO", path });
			expect(grep.isError).toBe(true);
			expect(grep.content).not.toContain("TODO");
			const glob = await runGlob(root, { pattern: "*", path });
			expect(glob.isError).toBe(true);
			expect(glob.content).not.toContain("\n");
		}

		const env = await runGrep(root, { pattern: "TODO", path: ".env.example" });
		expect(env.isError).toBeUndefined();
		expect(env.content).toContain(".env.example:1: env TODO");

		const src = await runGrep(root, { pattern: "TODO", path: "src" });
		expect(src.content).toContain("src/a.ts:1: TODO src");

		const envGlob = await runGlob(root, { pattern: "*", path: ".env.example" });
		expect(envGlob.isError).toBe(true);
		expect(envGlob.content).toContain("Not a directory");

		const srcGlob = await runGlob(root, { pattern: "**/*.ts", path: "src" });
		expect(srcGlob.content).toContain("src/a.ts");
	});

	test("counts a file that disappears before stat as unreadable", async () => {
		const root = await workspace();
		const victim = join(root, "vanish.txt");
		await write(root, "vanish.txt", "TODO gone\n");
		let calls = 0;
		const result = await runGrep(root, { pattern: "TODO" }, undefined, {
			now: () => {
				calls += 1;
				if (calls === 2) rmSync(victim, { force: true });
				return 0;
			},
		});
		expect(result.content).toContain("No matches.");
		expect(result.content).toContain("1 unreadable skipped");
		expect(result.content).toContain("0 files scanned");
	});

	test("skips binary, invalid UTF-8, large, and unreadable files", async () => {
		const root = await workspace();
		await write(root, "binary.bin", Buffer.from([0x54, 0x4f, 0x44, 0x4f, 0x00]));
		await write(root, "invalid.bin", Buffer.from([0x54, 0x4f, 0x44, 0x4f, 0xff]));
		await write(root, "large.txt", `TODO${"x".repeat(MAX_SEARCH_FILE_BYTES)}`);
		await write(root, "plain.txt", "TODO plain\n");
		await write(root, "private.txt", "TODO private\n");
		await chmod(join(root, "private.txt"), 0o000);
		try {
			const result = await runGrep(root, { pattern: "TODO" });
			expect(result.content).toContain("plain.txt:1: TODO plain");
			expect(result.content).not.toContain("private");
			expect(result.content).toContain("2 binary skipped");
			expect(result.content).toContain("1 large skipped");
			expect(result.content).toContain("1 unreadable skipped");
			expect(result.content).toContain("1 files scanned");
		} finally {
			await chmod(join(root, "private.txt"), 0o600);
		}
	});

	test("skips a symlinked tree and an unreadable directory", async () => {
		const root = await workspace();
		const outside = await workspace();
		await write(outside, "secret.txt", "TODO SECRET\n");
		await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
		await symlink(outside, join(root, "linked-dir"));
		await write(root, "visible.txt", "TODO visible\n");
		await mkdir(join(root, "locked"));
		await write(root, "locked/hidden.txt", "TODO locked\n");
		await chmod(join(root, "locked"), 0o000);
		try {
			const result = await runGrep(root, { pattern: "TODO" });
			expect(result.content).toContain("visible.txt:1: TODO visible");
			expect(result.content).not.toContain("SECRET");
			expect(result.content).not.toContain("locked");
		} finally {
			await chmod(join(root, "locked"), 0o700);
		}
	});

	test("honors abort signals during resolution and walking", async () => {
		const root = await workspace();
		await write(root, "a.txt", "TODO\n");
		const pre = new AbortController();
		pre.abort();
		await expect(runGrep(root, { pattern: "TODO" }, pre.signal)).rejects.toThrow("search aborted");

		const during = new AbortController();
		const pending = runGrep(root, { pattern: "TODO" }, during.signal);
		during.abort();
		await expect(pending).rejects.toThrow("search aborted");
	});

	test("returns partial matches with a timeout footer", async () => {
		const root = await workspace();
		await write(root, "a.txt", "TODO\n");
		await write(root, "b.txt", "TODO\n");

		let clock = 0;
		const earlyTimes = [0, 5, 100];
		const early = await runGrep(root, { pattern: "TODO" }, undefined, {
			now: () => {
				const value = earlyTimes[clock] ?? 100;
				clock += 1;
				return value;
			},
			timeoutMs: 10,
		});
		expect(early.content).toContain("No matches.");
		expect(early.content).toContain("timed out");
		expect(early.content).toContain("truncated");

		let lineClock = 0;
		const lineTimes = [0, 5, 5, 100];
		const inLines = await runGrep(root, { pattern: "TODO" }, undefined, {
			now: () => {
				const value = lineTimes[lineClock] ?? 100;
				lineClock += 1;
				return value;
			},
			timeoutMs: 10,
		});
		expect(inLines.content).toContain("timed out");
		expect(inLines.content).toContain("truncated");
	});
});

describe("glob tool", () => {
	test("returns sorted workspace-relative paths with ignore rules", async () => {
		const root = await workspace();
		await write(root, "b.ts", "");
		await write(root, "a/z.ts", "");
		await write(root, "a/b.ts", "");
		await write(root, "docs/readme.md", "");
		await write(root, "node_modules/x.ts", "");
		await write(root, "build/y.ts", "");
		await write(root, ".hidden/h.ts", "");
		await write(root, ".env.example", "");
		const outside = await workspace();
		await write(outside, "escape.ts", "");
		await symlink(join(outside, "escape.ts"), join(root, "link.ts"));

		const all = await runGlob(root, { pattern: "**/*.ts" });
		expect(all.content).toBe("a/b.ts\na/z.ts\nb.ts\n… [3 files · 5 files scanned]");

		const nested = await runGlob(root, { pattern: "**/*.ts", path: "a" });
		expect(nested.content).toBe("a/b.ts\na/z.ts\n… [2 files · 2 files scanned]");

		const none = await runGlob(root, { pattern: "*.none" });
		expect(none.content).toBe("No files matched.\n… [0 files · 5 files scanned]");
	});

	test("caps results, file walks, and depth", async () => {
		const root = await workspace();
		for (let index = 0; index < 201; index += 1) {
			await write(root, `f-${String(index).padStart(3, "0")}.txt`, "");
		}
		const capped = await runGlob(root, { pattern: "*.txt" });
		const lines = capped.content.split("\n");
		expect(lines).toHaveLength(201);
		expect(lines[0]).toBe("f-000.txt");
		expect(lines[199]).toBe("f-199.txt");
		expect(lines).not.toContain("f-200.txt");
		expect(lines[200]).toBe("… [200 files · 201 files scanned · truncated]");

		const walkRoot = await workspace();
		await write(walkRoot, "a.txt", "");
		await write(walkRoot, "b.txt", "");
		await write(walkRoot, "c.txt", "");
		const fileCapped = await runGlob(walkRoot, { pattern: "*.txt" }, undefined, { maxFiles: 2 });
		expect(fileCapped.content).toBe("a.txt\nb.txt\n… [2 files · 2 files scanned · file limit reached]");

		const depthRoot = await workspace();
		await write(depthRoot, "top.txt", "");
		await write(depthRoot, "nested/deep.txt", "");
		const shallow = await runGlob(depthRoot, { pattern: "**/*.txt" }, undefined, { maxDepth: 0 });
		expect(shallow.content).toBe("top.txt\n… [1 files · 1 files scanned]");
	});

	test("returns descriptive errors for invalid patterns and unsafe paths", async () => {
		const root = await workspace();
		await write(root, "one.txt", "");
		const outside = await workspace();
		await write(outside, "secret.txt", "");

		expect((await runGlob(root, null)).isError).toBe(true);
		expect((await runGlob(root, {})).isError).toBe(true);
		expect((await runGlob(root, { pattern: 5 })).isError).toBe(true);
		expect((await runGlob(root, { pattern: "*.txt", path: 5 })).isError).toBe(true);
		expect((await runGlob(root, { pattern: "../*" })).isError).toBe(true);
		expect((await runGlob(root, { pattern: join(outside, "*.txt") })).isError).toBe(true);
		expect((await runGlob(root, { pattern: "bad\0*.txt" })).isError).toBe(true);

		expect((await runGlob(root, { pattern: "*.txt", path: "../" })).isError).toBe(true);
		expect((await runGlob(root, { pattern: "*.txt", path: "missing" })).isError).toBe(true);
		const notDirectory = await runGlob(root, { pattern: "*.txt", path: "one.txt" });
		expect(notDirectory.isError).toBe(true);
		expect(notDirectory.content).toContain("Not a directory");
	});

	test("honors abort signals and timeouts", async () => {
		const root = await workspace();
		await write(root, "a.txt", "");
		const pre = new AbortController();
		pre.abort();
		await expect(runGlob(root, { pattern: "*.txt" }, pre.signal)).rejects.toThrow("search aborted");

		const during = new AbortController();
		const pending = runGlob(root, { pattern: "*.txt" }, during.signal);
		during.abort();
		await expect(pending).rejects.toThrow("search aborted");

		let clock = 0;
		const timed = await runGlob(root, { pattern: "*.txt" }, undefined, {
			now: () => {
				const value = clock;
				clock += 100;
				return value;
			},
			timeoutMs: 10,
		});
		expect(timed.content).toBe("No files matched.\n… [0 files · 0 files scanned · timed out]");
	});

	test("reports a missing workspace root", async () => {
		const root = await workspace();
		const missing = join(root, "gone");
		const grep = await runGrep(missing, { pattern: "x" });
		const glob = await runGlob(missing, { pattern: "*" });
		expect(grep.isError).toBe(true);
		expect(grep.content).toBe("Path not found or outside the workspace: .");
		expect(glob.isError).toBe(true);
		expect(glob.content).toBe("Path not found or outside the workspace: .");
	});
});
