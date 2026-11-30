import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const CORE_DIR = join(import.meta.dir, "../../src/core");

describe("core purity", () => {
	test("core sources use no host modules or process globals", async () => {
		const files = (await readdir(CORE_DIR, { recursive: true })).filter((file) => file.endsWith(".ts"));

		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const source = await readFile(join(CORE_DIR, file), "utf8");
			expect(source, `${file} imports node`).not.toMatch(/\bnode:/u);
			expect(source, `${file} reads process`).not.toMatch(/\bprocess\./u);
			expect(source, `${file} imports pi`).not.toMatch(/@oh-my-pi\//u);
			expect(source, `${file} imports an adapter`).not.toMatch(/adapters\//u);
		}
	});
});
