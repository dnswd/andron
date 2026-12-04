import { describe, expect, test } from "bun:test";
import {
	createAskTool,
	DEFAULT_ASK_TIMEOUT_MS,
	type AskRequest,
	type AskResult,
} from "../../src/adapters/tools/ask.ts";
import type { ToolExecutionContext } from "../../src/core/tools.ts";

const ada = { actor: { id: "ada", name: "Ada", role: "participant" } } satisfies ToolExecutionContext;

function signal(): AbortSignal {
	return new AbortController().signal;
}

const FORM = `<form>
<p>Sessions live in memory and are lost on restart.</p>
<fieldset>
  <legend>Session store</legend>
  <label><input type="radio" name="store" value="sqlite" checked> SQLite</label>
  <label><input type="radio" name="store" value="redis"> Redis</label>
</fieldset>
<label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>`;

describe("ask tool", () => {
	test("defaults to a 30-minute timeout so the user has time to answer", () => {
		const tool = createAskTool({ present: async () => null });
		expect(tool.timeoutMs).toBe(DEFAULT_ASK_TIMEOUT_MS);
		expect(DEFAULT_ASK_TIMEOUT_MS).toBe(30 * 60 * 1000);
	});

	test("accepts an askTimeoutMs override", () => {
		const tool = createAskTool({ present: async () => null, askTimeoutMs: 5_000 });
		expect(tool.timeoutMs).toBe(5_000);
	});

	test("presents the raw HTML form and publishes the submitted answer", async () => {
		let request: AskRequest | undefined;
		const published: string[] = [];
		const tool = createAskTool({
			present: async (next): Promise<AskResult> => {
				request = next;
				return { data: { store: "sqlite", ttl_days: 30 } };
			},
			onAnswered: (_request, _result, content) => {
				published.push(content);
			},
		});

		const result = await tool.execute({ html: FORM }, signal(), ada);

		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("User answers:");
		expect(result.content).toContain('"store": "sqlite"');
		expect(result.content).toContain('"ttl_days": 30');
		expect(request?.requester).toEqual(ada.actor);
		expect(request?.html).toBe(FORM);
		expect(published).toHaveLength(1);
		const publishedText = published[0] ?? "";
		expect(publishedText).toContain("Question from Ada");
		expect(publishedText).toContain("Sessions live in memory");
		expect(publishedText).toContain("Session store");
		expect(publishedText).toContain("[x] SQLite");
		expect(publishedText).toContain("[ ] Redis");
		expect(publishedText).toContain("[ ] Other (type your own)");
		expect(publishedText).toContain("Session lifetime (days): 30");
		expect(publishedText.split("Session store").length - 1).toBe(1);
		expect(publishedText.split("SQLite").length - 1).toBe(1);
		expect(publishedText.split("Redis").length - 1).toBe(1);
	});

	test("returns a cancelled result without publishing when the user cancels", async () => {
		const published: string[] = [];
		const tool = createAskTool({
			present: async () => null,
			onAnswered: (_request, _result, content) => {
				published.push(content);
			},
		});

		const result = await tool.execute({ html: FORM }, signal(), ada);

		expect(result.isError).toBe(true);
		expect(result.content).toContain("cancelled");
		expect(published).toHaveLength(0);
	});

	test("refuses a form without named controls", async () => {
		const tool = createAskTool({ present: async () => null });
		const result = await tool.execute({ html: "<form><p>No controls</p></form>" }, signal(), ada);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("no named controls");
	});

	test("refuses split radio groups in one fieldset", async () => {
		const tool = createAskTool({ present: async () => null });
		const result = await tool.execute(
			{
				html: `<form><fieldset><legend>Store</legend>
					<label><input type="radio" name="a" value="1"> A</label>
					<label><input type="radio" name="b" value="2"> B</label>
				</fieldset></form>`,
			},
			signal(),
			ada,
		);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("different `name`");
	});

	test("reports an unanswered required field after a timeout", async () => {
		const tool = createAskTool({
			present: async () => ({ data: {}, timedOut: true }),
		});
		const result = await tool.execute(
			{ html: `<form><label>Name <input name="name" required></label></form>` },
			signal(),
			ada,
		);
		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("timed out before the user answered");
	});

	test("turns an aborted presentation into a cancelled tool result", async () => {
		const controller = new AbortController();
		const tool = createAskTool({
			present: async (_request, next): Promise<AskResult | null> => {
				await new Promise<void>((resolve) => {
					if (next.aborted) resolve();
					else next.addEventListener("abort", () => resolve(), { once: true });
				});
				return null;
			},
		});
		const running = tool.execute({ html: FORM }, controller.signal, ada);
		await Promise.resolve();
		controller.abort();
		const result = await running;
		expect(result.isError).toBe(true);
		expect(result.content).toContain("cancelled");
	});

	test("requires an actor context so answers are attributed", async () => {
		const tool = createAskTool({ present: async () => null });
		const result = await tool.execute({ html: FORM }, signal());
		expect(result.isError).toBe(true);
		expect(result.content).toContain("actor context");
	});
});
