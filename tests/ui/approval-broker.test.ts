import { describe, expect, test } from "bun:test";
import { ApprovalBroker } from "../../src/ui/discussion/approval.ts";

const REQUEST = { command: "bun test", cwd: "sub", timeoutMs: 30_000 };

describe("ApprovalBroker", () => {
	test("publishes one pending request and resolves the caller's decision", async () => {
		const broker = new ApprovalBroker();
		const controller = new AbortController();
		let changes = 0;
		const unsubscribe = broker.subscribe(() => {
			changes++;
		});
		const pending = broker.request(REQUEST, controller.signal);

		expect(broker.pending()).toEqual(REQUEST);
		expect(changes).toBe(1);
		const snapshot = broker.pending();
		if (snapshot) snapshot.command = "mutated";
		expect(broker.pending()?.command).toBe("bun test");
		broker.resolve("once");
		expect(await pending).toBe("once");
		expect(broker.pending()).toBeNull();
		expect(changes).toBe(2);

		unsubscribe();
		broker.resolve("session");
		expect(changes).toBe(2);
	});

	test("passes through session and deny decisions", async () => {
		const broker = new ApprovalBroker();
		const session = broker.request(REQUEST, new AbortController().signal);
		broker.resolve("session");
		expect(await session).toBe("session");

		const denied = broker.request(REQUEST, new AbortController().signal);
		broker.resolve("deny");
		expect(await denied).toBe("deny");
	});

	test("resolves deny when the request signal aborts", async () => {
		const broker = new ApprovalBroker();
		const controller = new AbortController();
		const pending = broker.request(REQUEST, controller.signal);
		controller.abort();

		expect(await pending).toBe("deny");
		expect(broker.pending()).toBeNull();
		broker.resolve("once");
		expect(broker.pending()).toBeNull();
	});

	test("denies concurrent requests instead of replacing the pending one", async () => {
		const broker = new ApprovalBroker();
		const first = broker.request(REQUEST, new AbortController().signal);
		const second = await broker.request({ ...REQUEST, command: "other" }, new AbortController().signal);

		expect(second).toBe("deny");
		expect(broker.pending()?.command).toBe("bun test");
		broker.resolve("once");
		expect(await first).toBe("once");
	});

	test("denies immediately when the signal is already aborted", async () => {
		const broker = new ApprovalBroker();
		const controller = new AbortController();
		controller.abort();
		let changes = 0;
		broker.subscribe(() => {
			changes++;
		});

		expect(await broker.request(REQUEST, controller.signal)).toBe("deny");
		expect(broker.pending()).toBeNull();
		expect(changes).toBe(0);
	});

	test("resolve without a pending request is a no-op", () => {
		const broker = new ApprovalBroker();
		broker.resolve("deny");
		expect(broker.pending()).toBeNull();
	});
});
