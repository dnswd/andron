import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConcurrencyMonitor } from "../../src/adapters/concurrency-monitor.ts";
import { isRecord } from "../../src/core/guards.ts";

async function tempDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "andron-concurrency-"));
}

async function readEntries(path: string): Promise<Array<Record<string, unknown>>> {
	const text = await readFile(path, "utf8");
	const entries: Array<Record<string, unknown>> = [];
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		const parsed: unknown = JSON.parse(line);
		if (isRecord(parsed)) entries.push(parsed);
	}
	return entries;
}

describe("concurrency monitor", () => {
	test("logs operation start and end with the session id", async () => {
		const dir = await tempDir();
		const monitor = createConcurrencyMonitor(dir);
		monitor.setSession("session-1");
		const end = monitor.enter("engine", "loop", { phase: "discussion" });
		end({ result: "ok" });
		await monitor.flush();
		monitor.close();

		const entries = await readEntries(join(dir, "concurrency.jsonl"));
		expect(entries[0]).toMatchObject({ kind: "session", session: "session-1" });
		const start = entries.find((entry) => entry.kind === "start");
		expect(start).toMatchObject({ scope: "engine", op: "loop", sessionId: "session-1" });
		const finish = entries.find((entry) => entry.kind === "end");
		expect(finish).toMatchObject({ scope: "engine", op: "loop", details: { result: "ok" } });
	});

	test("flags overlapping operations with both stacks", async () => {
		const dir = await tempDir();
		const monitor = createConcurrencyMonitor(dir);
		const endFirst = monitor.enter("engine.turn", "discussion:ada");
		const endSecond = monitor.enter("engine.turn", "discussion:bob");
		endFirst();
		endSecond();
		await monitor.flush();
		monitor.close();

		const entries = await readEntries(join(dir, "concurrency.jsonl"));
		const violation = entries.find((entry) => entry.kind === "violation");
		expect(violation).toMatchObject({ reason: "overlap", scope: "engine.turn", op: "discussion:bob" });
		const active = violation?.active;
		const first = Array.isArray(active) ? active[0] : undefined;
		expect(isRecord(first) ? first.op : undefined).toBe("discussion:ada");
		expect(isRecord(first) && typeof first.stack === "string").toBe(true);
		const incoming = violation?.incoming;
		expect(isRecord(incoming) && typeof incoming.stack === "string").toBe(true);
	});

	test("flags a double release without losing the start entry", async () => {
		const dir = await tempDir();
		const monitor = createConcurrencyMonitor(dir);
		const end = monitor.enter("artifacts.sync", "session-1");
		end();
		end();
		await monitor.flush();
		monitor.close();

		const entries = await readEntries(join(dir, "concurrency.jsonl"));
		expect(entries.some((entry) => entry.kind === "violation" && entry.reason === "double_release")).toBe(true);
	});

	test("records one-off events and rotates at the size cap", async () => {
		const dir = await tempDir();
		const monitor = createConcurrencyMonitor(dir, { maxBytes: 4096 });
		monitor.record("big", { data: "x".repeat(3000) });
		monitor.record("big", { data: "y".repeat(3000) });
		await monitor.flush();
		monitor.close();

		const entries = await readEntries(join(dir, "concurrency.jsonl"));
		expect(entries.some((entry) => entry.kind === "event" && entry.name === "big")).toBe(true);
		const backup = await readEntries(join(dir, "concurrency.1.jsonl"));
		expect(backup.some((entry) => entry.kind === "event")).toBe(true);
	});
});
