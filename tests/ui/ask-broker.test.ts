import { describe, expect, test } from "bun:test";
import type { AskRequest } from "../../src/adapters/tools/ask.ts";
import { AskBroker } from "../../src/ui/discussion/ask.ts";

const REQUEST: AskRequest = {
	requester: { id: "ada", name: "Ada", role: "participant" },
	html: '<form><label>Name <input name="name"></label></form>',
};

function signal(): AbortSignal {
	return new AbortController().signal;
}

describe("AskBroker", () => {
	test("shows one request and resolves it with the form data", async () => {
		const broker = new AskBroker();
		let renders = 0;
		broker.subscribe(() => {
			renders++;
		});
		const pending = broker.request(REQUEST, signal());
		expect(broker.pending()).toEqual(REQUEST);
		expect(renders).toBe(1);
		broker.resolve({ data: { name: "Hal" } });
		await expect(pending).resolves.toEqual({ data: { name: "Hal" } });
		expect(broker.pending()).toBeNull();
		expect(renders).toBe(2);
	});

	test("rejects a second concurrent request instead of clobbering the first", async () => {
		const broker = new AskBroker();
		const first = broker.request(REQUEST, signal());
		await expect(broker.request(REQUEST, signal())).resolves.toBeNull();
		broker.resolve({ data: {} });
		await first;
	});

	test("resolves null when the turn aborts", async () => {
		const broker = new AskBroker();
		const controller = new AbortController();
		const pending = broker.request(REQUEST, controller.signal);
		controller.abort();
		await expect(pending).resolves.toBeNull();
		expect(broker.pending()).toBeNull();
	});

	test("resolves null immediately for an already-aborted signal", async () => {
		const broker = new AskBroker();
		const controller = new AbortController();
		controller.abort();
		await expect(broker.request(REQUEST, controller.signal)).resolves.toBeNull();
		expect(broker.pending()).toBeNull();
	});

	test("stops notifying after unsubscribe", () => {
		const broker = new AskBroker();
		let renders = 0;
		const unsubscribe = broker.subscribe(() => {
			renders++;
		});
		unsubscribe();
		broker.resolve({ data: {} });
		expect(renders).toBe(0);
	});
});
