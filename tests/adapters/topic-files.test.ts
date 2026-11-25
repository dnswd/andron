import { describe, expect, test } from "bun:test";
import { mentionPaths, renderTopicWithAttachments } from "../../src/core/mentions.ts";
import { listMentionFiles, resolveTopicMentions } from "../../src/adapters/topic-files.ts";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("mention syntax", () => {
	test("extracts quoted and bare paths, deduplicated", () => {
		expect(mentionPaths('use @src/a.ts and @"docs/my file.md" and @src/a.ts')).toEqual([
			"src/a.ts",
			"docs/my file.md",
		]);
	});

	test("strips sentence punctuation", () => {
		expect(mentionPaths("read @README.md.")).toEqual(["README.md"]);
	});

	test("renders attachments as file blocks", () => {
		const rendered = renderTopicWithAttachments("TOPIC", [{ path: "a.ts", content: "CODE" }]);
		expect(rendered).toContain("TOPIC");
		expect(rendered).toContain('<file path="a.ts">');
		expect(rendered).toContain("CODE");
		expect(renderTopicWithAttachments("TOPIC", [])).toBe("TOPIC");
	});
});

describe("topic file adapter", () => {
	test("resolves workspace files and ignores prose mentions", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-topic-"));
		await writeFile(join(root, "notes.md"), "FACT");
		const attachments = await resolveTopicMentions("Use @notes.md then @mention", root);
		expect(attachments).toEqual([{ path: "notes.md", content: "FACT" }]);
	});

	test("rejects traversal, absolute paths, and missing paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-topic-"));
		await expect(resolveTopicMentions("@../x.md", root)).rejects.toThrow("outside the workspace");
		await expect(resolveTopicMentions("@/etc/passwd", root)).rejects.toThrow("absolute");
		await expect(resolveTopicMentions("@missing.md", root)).rejects.toThrow("not found");
	});

	test("lists project files while skipping hidden and dependency directories", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-topic-"));
		await mkdir(join(root, "src"), { recursive: true });
		await mkdir(join(root, "node_modules"), { recursive: true });
		await writeFile(join(root, "a.ts"), "A");
		await writeFile(join(root, "src", "b.ts"), "B");
		await writeFile(join(root, "node_modules", "skip.js"), "X");
		await writeFile(join(root, ".hidden"), "H");
		await writeFile(join(root, ".env.example"), "E");
		await writeFile(join(root, "docs with space.md"), "S");

		expect(await listMentionFiles(root)).toEqual(["a.ts", "docs with space.md", "src/b.ts", ".env.example"].sort());
	});

	test("resolves quoted paths with spaces", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-topic-"));
		await writeFile(join(root, "my file.md"), "SPACED");
		const attachments = await resolveTopicMentions('read @"my file.md"', root);
		expect(attachments).toEqual([{ path: "my file.md", content: "SPACED" }]);
	});

	test("rejects oversized, binary, and directory mentions", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-topic-"));
		await writeFile(join(root, "large.md"), "x".repeat(70_000));
		await writeFile(join(root, "binary.md"), "abc\u0000def");
		await mkdir(join(root, "folder.md"));

		await expect(resolveTopicMentions("@large.md", root)).rejects.toThrow("exceeds");
		await expect(resolveTopicMentions("@binary.md", root)).rejects.toThrow("binary");
		await expect(resolveTopicMentions("@folder.md", root)).rejects.toThrow("not a file");
	});

	test("enforces the total attachment budget", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-topic-"));
		for (let index = 0; index < 5; index++) {
			await writeFile(join(root, `part-${index}.md`), "y".repeat(60_000));
		}
		const topic = Array.from({ length: 5 }, (_, index) => `@part-${index}.md`).join(" ");
		await expect(resolveTopicMentions(topic, root)).rejects.toThrow("in total");
	});
});
