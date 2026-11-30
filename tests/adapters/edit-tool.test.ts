import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEditTool,
	createWriteTool,
	MAX_EDIT_BYTES,
	MAX_WRITE_BYTES,
} from "../../src/adapters/tools/edit.ts";

const roots: string[] = [];

async function workspace(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "andron-edit-"));
	roots.push(root);
	return root;
}

function edit(root: string, input: unknown, signal = new AbortController().signal) {
	return createEditTool(root).execute(input, signal);
}

function write(root: string, input: unknown, signal = new AbortController().signal) {
	return createWriteTool(root).execute(input, signal);
}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("edit tool", () => {
	test("replaces a unique string and records a mutation", async () => {
		const root = await workspace();
		await writeFile(join(root, "file.txt"), "one\ntwo\nthree\n");

		const result = await edit(root, { path: "file.txt", old_string: "two", new_string: "TWO" });

		expect(result.isError).toBeUndefined();
		expect(await readFile(join(root, "file.txt"), "utf8")).toBe("one\nTWO\nthree\n");
		expect(result.content).toContain("Edited file.txt (+1/−1 lines)");
		expect(result.mutations?.[0]).toMatchObject({
			path: "file.txt",
			tool: "edit",
			additions: 1,
			deletions: 1,
		});
		expect(result.mutations?.[0]?.at).toBeGreaterThan(0);
		expect(await readdir(root)).toEqual(["file.txt"]);
	});

	test("requires replace_all for multiple matches", async () => {
		const root = await workspace();
		await writeFile(join(root, "file.txt"), "a a a");
		const multiple = await edit(root, { path: "file.txt", old_string: "a", new_string: "b" });
		expect(multiple.isError).toBe(true);
		expect(multiple.content).toContain("matches 3 times");
		expect(await readFile(join(root, "file.txt"), "utf8")).toBe("a a a");

		const all = await edit(root, { path: "file.txt", old_string: "a", new_string: "b", replace_all: true });
		expect(all.isError).toBeUndefined();
		expect(await readFile(join(root, "file.txt"), "utf8")).toBe("b b b");
	});

	test("fails without writing for no match and no-op edits", async () => {
		const root = await workspace();
		await writeFile(join(root, "file.txt"), "alpha");
		const missing = await edit(root, { path: "file.txt", old_string: "beta", new_string: "B" });
		expect(missing.isError).toBe(true);
		expect(missing.content).toContain("not found");

		const noop = await edit(root, { path: "file.txt", old_string: "alpha", new_string: "alpha" });
		expect(noop.isError).toBe(true);
		expect(noop.content).toContain("no change");
		expect(await readFile(join(root, "file.txt"), "utf8")).toBe("alpha");
	});

	test("preserves CRLF and supports unicode, delete, and insert", async () => {
		const root = await workspace();
		const crlf = "one\r\ntwo\r\nthree\r\n";
		await writeFile(join(root, "crlf.txt"), crlf);
		await edit(root, { path: "crlf.txt", old_string: "two", new_string: "TWO" });
		expect(await readFile(join(root, "crlf.txt"), "utf8")).toBe("one\r\nTWO\r\nthree\r\n");

		await writeFile(join(root, "unicode.txt"), "héllo 😀 world");
		await edit(root, { path: "unicode.txt", old_string: "héllo 😀", new_string: "hi" });
		expect(await readFile(join(root, "unicode.txt"), "utf8")).toBe("hi world");

		await writeFile(join(root, "delete.txt"), "a\nb\nc\n");
		await edit(root, { path: "delete.txt", old_string: "b\n", new_string: "" });
		expect(await readFile(join(root, "delete.txt"), "utf8")).toBe("a\nc\n");

		await writeFile(join(root, "insert.txt"), "a\nc\n");
		await edit(root, { path: "insert.txt", old_string: "a\n", new_string: "a\ninserted\n" });
		expect(await readFile(join(root, "insert.txt"), "utf8")).toBe("a\ninserted\nc\n");
	});

	test("serializes concurrent edits to the same path", async () => {
		const root = await workspace();
		await writeFile(join(root, "file.txt"), "start");
		const first = edit(root, { path: "file.txt", old_string: "start", new_string: "one" });
		const second = edit(root, { path: "file.txt", old_string: "one", new_string: "two" });

		const results = await Promise.all([first, second]);

		expect(results.every((result) => result.isError === undefined)).toBe(true);
		expect(await readFile(join(root, "file.txt"), "utf8")).toBe("two");
	});

	test("computes bounded stats for large localized edits", async () => {
		const root = await workspace();
		const original = Array.from({ length: 6_000 }, (_, index) => `line-${index}`);
		await writeFile(join(root, "large.txt"), original.join("\n"));
		const result = await edit(root, { path: "large.txt", old_string: "line-3000", new_string: "LINE-3000" });
		expect(result.isError).toBeUndefined();
		expect(result.mutations?.[0]).toMatchObject({ additions: 1, deletions: 1 });
		const updated = (await readFile(join(root, "large.txt"), "utf8")).split("\n");
		expect(updated[3000]).toBe("LINE-3000");
		expect(updated).toHaveLength(6_000);
	});

	test("rejects binary, invalid UTF-8, and oversized files", async () => {
		const root = await workspace();
		await writeFile(join(root, "binary.bin"), new Uint8Array([65, 0, 66]));
		await writeFile(join(root, "invalid.txt"), new Uint8Array([0xff, 0xfe]));
		await writeFile(join(root, "large.txt"), "x".repeat(MAX_EDIT_BYTES + 1));

		expect((await edit(root, { path: "binary.bin", old_string: "A", new_string: "B" })).isError).toBe(true);
		expect((await edit(root, { path: "invalid.txt", old_string: "a", new_string: "b" })).isError).toBe(true);
		const large = await edit(root, { path: "large.txt", old_string: "x", new_string: "y" });
		expect(large.isError).toBe(true);
		expect(large.content).toContain("exceeds");
	});

	test("rejects traversal, absolute, .git, symlinks, and escaping parents", async () => {
		const root = await workspace();
		const outside = await workspace();
		await writeFile(join(root, "file.txt"), "safe");
		await writeFile(join(outside, "secret.txt"), "SECRET");
		await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
		await symlink(outside, join(root, "outside-dir"));
		await mkdir(join(root, ".git"));
		await writeFile(join(root, ".git", "config"), "git");

		expect((await edit(root, { path: "../secret.txt", old_string: "S", new_string: "X" })).isError).toBe(true);
		expect((await edit(root, { path: join(root, "file.txt"), old_string: "safe", new_string: "X" })).isError).toBe(
			true,
		);
		expect((await edit(root, { path: ".git/config", old_string: "git", new_string: "x" })).isError).toBe(true);
		const linked = await edit(root, { path: "link.txt", old_string: "SECRET", new_string: "X" });
		expect(linked.isError).toBe(true);
		expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("SECRET");
		const escaped = await edit(root, {
			path: "outside-dir/secret.txt",
			old_string: "SECRET",
			new_string: "X",
		});
		expect(escaped.isError).toBe(true);
		expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("SECRET");
	});

	test("validates inputs, missing files, directories, and abort", async () => {
		const root = await workspace();
		await mkdir(join(root, "dir"));
		expect((await edit(root, null)).isError).toBe(true);
		expect((await edit(root, { path: 1, old_string: "a", new_string: "b" })).isError).toBe(true);
		expect((await edit(root, { path: "x", old_string: "", new_string: "b" })).isError).toBe(true);
		expect((await edit(root, { path: "x", old_string: "a", new_string: "b", replace_all: "yes" })).isError).toBe(
			true,
		);
		expect((await edit(root, { path: "missing.txt", old_string: "a", new_string: "b" })).isError).toBe(true);
		expect((await edit(root, { path: "dir", old_string: "a", new_string: "b" })).isError).toBe(true);
		const controller = new AbortController();
		controller.abort();
		await expect(
			edit(root, { path: "missing.txt", old_string: "a", new_string: "b" }, controller.signal),
		).rejects.toThrow("edit aborted");
	});

	test("reports unreadable paths and invalid new-file parents", async () => {
		const root = await workspace();
		await mkdir(join(root, "blocked"));
		await writeFile(join(root, "blocked", "file.txt"), "x");
		await chmod(join(root, "blocked"), 0o000);
		try {
			expect((await edit(root, { path: "blocked/file.txt", old_string: "x", new_string: "y" })).isError).toBe(true);
		} finally {
			await chmod(join(root, "blocked"), 0o700);
		}
		await writeFile(join(root, "file-not-dir"), "x");
		expect((await edit(root, { path: "file-not-dir/child", old_string: "x", new_string: "y" })).isError).toBe(true);
		expect((await edit(root, { path: "missing-dir/child", old_string: "x", new_string: "y" })).isError).toBe(true);
		await writeFile(join(root, "private.txt"), "secret");
		await chmod(join(root, "private.txt"), 0o000);
		try {
			expect((await edit(root, { path: "private.txt", old_string: "secret", new_string: "x" })).isError).toBe(true);
		} finally {
			await chmod(join(root, "private.txt"), 0o600);
		}
	});
});

describe("write tool", () => {
	test("creates and overwrites files with mutation records", async () => {
		const root = await workspace();
		const created = await write(root, { path: "new.txt", content: "first\n" });
		expect(created.isError).toBeUndefined();
		expect(await readFile(join(root, "new.txt"), "utf8")).toBe("first\n");
		expect(created.mutations?.[0]).toMatchObject({ path: "new.txt", tool: "write", additions: 2, deletions: 0 });

		const overwritten = await write(root, { path: "new.txt", content: "second\n" });
		expect(overwritten.isError).toBeUndefined();
		expect(await readFile(join(root, "new.txt"), "utf8")).toBe("second\n");
		expect(overwritten.mutations?.[0]).toMatchObject({ additions: 1, deletions: 1 });
		expect(await readdir(root)).toEqual(["new.txt"]);
	});

	test("computes bounded stats when overwriting a large file", async () => {
		const root = await workspace();
		const original = Array.from({ length: 6_000 }, (_, index) => `line-${index}`);
		await writeFile(join(root, "large.txt"), original.join("\n"));
		const updated = original.slice();
		updated[3000] = "CHANGED";
		const result = await write(root, { path: "large.txt", content: updated.join("\n") });
		expect(result.isError).toBeUndefined();
		expect(result.mutations?.[0]).toMatchObject({ additions: 1, deletions: 1 });
		const content = (await readFile(join(root, "large.txt"), "utf8")).split("\n");
		expect(content[3000]).toBe("CHANGED");
		expect(content).toHaveLength(6_000);
	});

	test("rejects oversized content, binary/oversized targets, and invalid inputs", async () => {
		const root = await workspace();
		expect((await write(root, { path: "large.txt", content: "x".repeat(MAX_WRITE_BYTES + 1) })).isError).toBe(true);
		await writeFile(join(root, "binary.bin"), new Uint8Array([65, 0, 66]));
		expect((await write(root, { path: "binary.bin", content: "text" })).isError).toBe(true);
		await writeFile(join(root, "large-existing.txt"), "x".repeat(MAX_EDIT_BYTES + 1));
		expect((await write(root, { path: "large-existing.txt", content: "small" })).isError).toBe(true);
		expect((await write(root, null)).isError).toBe(true);
		expect((await write(root, { path: "x", content: 5 })).isError).toBe(true);
	});

	test("rejects path escapes and missing or escaping parents", async () => {
		const root = await workspace();
		const outside = await workspace();
		await mkdir(join(root, ".git"));
		await symlink(outside, join(root, "outside-dir"));
		expect((await write(root, { path: "../escape.txt", content: "x" })).isError).toBe(true);
		expect((await write(root, { path: join(root, "abs.txt"), content: "x" })).isError).toBe(true);
		expect((await write(root, { path: ".git/evil", content: "x" })).isError).toBe(true);
		expect((await write(root, { path: "missing/child.txt", content: "x" })).isError).toBe(true);
		await writeFile(join(root, "blocker"), "x");
		expect((await write(root, { path: "blocker/child.txt", content: "x" })).isError).toBe(true);
		const escaped = await write(root, { path: "outside-dir/escape.txt", content: "x" });
		expect(escaped.isError).toBe(true);
		expect(await lstat(join(outside, "escape.txt")).catch(() => null)).toBeNull();
	});

	test("rejects symlink targets, unreadable targets, and aborts", async () => {
		const root = await workspace();
		const outside = await workspace();
		await writeFile(join(outside, "target.txt"), "outside");
		await symlink(join(outside, "target.txt"), join(root, "link.txt"));
		expect((await write(root, { path: "link.txt", content: "new" })).isError).toBe(true);
		expect(await readFile(join(outside, "target.txt"), "utf8")).toBe("outside");

		await writeFile(join(root, "private.txt"), "old");
		await chmod(join(root, "private.txt"), 0o000);
		try {
			expect((await write(root, { path: "private.txt", content: "new" })).isError).toBe(true);
		} finally {
			await chmod(join(root, "private.txt"), 0o600);
		}

		const controller = new AbortController();
		controller.abort();
		await expect(write(root, { path: "aborted.txt", content: "x" }, controller.signal)).rejects.toThrow(
			"write aborted",
		);
	});
});
