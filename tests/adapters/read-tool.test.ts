import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createReadTool,
	MAX_DIR_ENTRIES,
	MAX_LINE_BYTES,
	MAX_READ_BYTES,
} from "../../src/adapters/tools/read.ts";

const roots: string[] = [];

async function workspace(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "andron-read-"));
	roots.push(root);
	return root;
}

function runRead(root: string, input: unknown, signal = new AbortController().signal) {
	return createReadTool(root).execute(input, signal);
}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("read tool", () => {
	test("reads text with offset and limit", async () => {
		const root = await workspace();
		await writeFile(join(root, "lines.txt"), "a\nb\nc\nd\n");

		const result = await runRead(root, { path: "lines.txt", offset: 2, limit: 2 });

		expect(result.isError).toBeUndefined();
		expect(result.content).toBe("b\nc\n… [truncated at 2 line limit; next offset 4]");

		const whole = await runRead(root, { path: "lines.txt", limit: 100 });
		expect(whole.content).toBe("a\nb\nc\nd\n");
	});

	test("returns empty content for an empty file", async () => {
		const root = await workspace();
		await writeFile(join(root, "empty.txt"), "");
		expect((await runRead(root, { path: "empty.txt" })).content).toBe("");
	});

	test("caps bytes and reports the next offset", async () => {
		const root = await workspace();
		const line = "x".repeat(MAX_READ_BYTES + 100);
		await writeFile(join(root, "huge.txt"), `${line}\nsecond\n`);

		const result = await runRead(root, { path: "huge.txt" });

		expect(result.content.startsWith("x".repeat(MAX_READ_BYTES))).toBe(true);
		expect(result.content).toContain(`truncated at ${MAX_READ_BYTES} bytes; next offset 2`);
	});

	test("caps a later line at the byte limit", async () => {
		const root = await workspace();
		await writeFile(join(root, "later.txt"), `short\n${"y".repeat(MAX_READ_BYTES)}`);
		const result = await runRead(root, { path: "later.txt" });
		expect(result.content).toBe(`short\n… [truncated at ${MAX_READ_BYTES} bytes; next offset 2]`);
	});

	test("lists directories with types, sizes, skips, and caps", async () => {
		const root = await workspace();
		await mkdir(join(root, "dir"));
		await mkdir(join(root, "dir", "sub"));
		await mkdir(join(root, "dir", "node_modules"));
		await mkdir(join(root, "dir", ".git"));
		await writeFile(join(root, "dir", "file.txt"), "abc");
		await writeFile(join(root, "outside.txt"), "outside");
		await symlink(join(root, "outside.txt"), join(root, "dir", "link"));

		const text = (await runRead(root, { path: "dir" })).content;

		expect(text).toContain("Directory: dir");
		expect(text).toContain("d sub/");
		expect(text).toContain("f file.txt (3 bytes)");
		expect(text).toContain("l link");
		expect(text).not.toContain("node_modules");
		expect(text).not.toContain(".git");

		const emptyRoot = await workspace();
		expect((await runRead(emptyRoot, { path: "." })).content).toContain("(empty)");

		const manyRoot = await workspace();
		for (let index = 0; index < MAX_DIR_ENTRIES + 2; index++) {
			await writeFile(join(manyRoot, `file-${String(index).padStart(3, "0")}.txt`), "");
		}
		const capped = (await runRead(manyRoot, { path: "." })).content;
		expect(capped).toContain("… [truncated: 2 more entries]");
	});

	test("rejects traversal, absolutes, and symlink escapes", async () => {
		const root = await workspace();
		const outside = await workspace();
		await writeFile(join(outside, "secret.txt"), "SECRET");
		await symlink(join(outside, "secret.txt"), join(root, "escape.txt"));

		expect((await runRead(root, { path: "../secret.txt" })).isError).toBe(true);
		expect((await runRead(root, { path: "/etc/passwd" })).isError).toBe(true);
		const escaped = await runRead(root, { path: "escape.txt" });
		expect(escaped.isError).toBe(true);
		expect(escaped.content).not.toContain("SECRET");
		expect((await runRead(root, { path: "missing.txt" })).isError).toBe(true);
		expect((await runRead(root, { path: "bad\0path" })).isError).toBe(true);
	});

	test("rejects binary and non-UTF-8 content", async () => {
		const root = await workspace();
		await writeFile(join(root, "binary.bin"), new Uint8Array([65, 0, 66]));
		await writeFile(join(root, "invalid.txt"), new Uint8Array([0xff, 0xfe]));
		await writeFile(join(root, "truncated.txt"), new Uint8Array([0x61, 0xc3]));
		expect((await runRead(root, { path: "binary.bin" })).isError).toBe(true);
		expect((await runRead(root, { path: "invalid.txt" })).isError).toBe(true);
		expect((await runRead(root, { path: "truncated.txt" })).isError).toBe(true);
	});

	test("validates arguments and offsets", async () => {
		const root = await workspace();
		await writeFile(join(root, "one.txt"), "one");
		expect((await runRead(root, null)).isError).toBe(true);
		expect((await runRead(root, { path: 5 })).isError).toBe(true);
		expect((await runRead(root, { path: "one.txt", offset: 0 })).isError).toBe(true);
		expect((await runRead(root, { path: "one.txt", limit: 0 })).isError).toBe(true);
		expect((await runRead(root, { path: "one.txt", offset: 99 })).isError).toBe(true);
	});

	test("rejects a single line above the memory guard", async () => {
		const root = await workspace();
		await writeFile(join(root, "line.txt"), "x".repeat(MAX_LINE_BYTES + 1));
		const result = await runRead(root, { path: "line.txt" });
		expect(result.isError).toBe(true);
		expect(result.content).toContain(`Line exceeds ${MAX_LINE_BYTES} bytes`);

		await writeFile(join(root, "line-newline.txt"), `${"x".repeat(MAX_LINE_BYTES + 1)}\n`);
		const newlineResult = await runRead(root, { path: "line-newline.txt" });
		expect(newlineResult.isError).toBe(true);
		expect(newlineResult.content).toContain(`Line exceeds ${MAX_LINE_BYTES} bytes`);
	});

	test("decodes a multi-byte character straddling a read chunk", async () => {
		const root = await workspace();
		await writeFile(join(root, "straddle.txt"), `${"a".repeat(16_383)}é\nDONE`);
		const result = await runRead(root, { path: "straddle.txt" });
		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("é");
		expect(result.content).toContain("DONE");
	});

	test("pages into a file larger than 8 MiB with offset", async () => {
		const root = await workspace();
		const lines = Array.from(
			{ length: 100_000 },
			(_, index) => `${String(index).padStart(6, "0")}${"x".repeat(88)}`,
		);
		await writeFile(join(root, "large.txt"), lines.join("\n"));

		const result = await runRead(root, { path: "large.txt", offset: 99_998, limit: 2 });

		expect(result.isError).toBeUndefined();
		expect(result.content).toContain(lines[99_997] ?? "");
		expect(result.content).toContain(lines[99_998] ?? "");
		expect(result.content).toContain("next offset 100000");
	});

	test("detects NUL bytes across read chunks", async () => {
		const root = await workspace();
		await writeFile(join(root, "deep.bin"), `${"a".repeat(9000)}\0tail`);
		const result = await runRead(root, { path: "deep.bin" });
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Binary file is not readable as text");
		expect(result.content).not.toContain("\0");
	});

	test("cancels an aborted read", async () => {
		const root = await workspace();
		await writeFile(join(root, "one.txt"), "one");
		const controller = new AbortController();
		controller.abort();
		await expect(runRead(root, { path: "one.txt" }, controller.signal)).rejects.toThrow("read aborted");
	});

	test("reports an unreadable file and an unreadable directory", async () => {
		const root = await workspace();
		await writeFile(join(root, "private.txt"), "secret");
		await chmod(join(root, "private.txt"), 0o000);
		await mkdir(join(root, "private-dir"));
		await chmod(join(root, "private-dir"), 0o000);
		try {
			const file = await runRead(root, { path: "private.txt" });
			const dir = await runRead(root, { path: "private-dir" });
			expect(file.isError).toBe(true);
			expect(dir.isError).toBe(true);
		} finally {
			await chmod(join(root, "private.txt"), 0o600);
			await chmod(join(root, "private-dir"), 0o700);
		}
	});

	test("reports a missing workspace root", async () => {
		const root = await workspace();
		const missing = join(root, "gone");
		const result = await createReadTool(missing).execute({ path: "file.txt" }, new AbortController().signal);
		expect(result.isError).toBe(true);
		expect(result.content).toBe("Path not found or unreadable: file.txt");
	});
});
