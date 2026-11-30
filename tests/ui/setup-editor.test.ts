import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SPINNER_INTERVAL_MS, initThemeSync, setSpinnerInterval, visibleWidth, type TUI } from "@oh-my-pi/pi-tui";
import { listMentionFiles } from "../../src/adapters/topic-files.ts";
import type { Catalog } from "../../src/adapters/catalog.ts";
import type { PromptLibrary } from "../../src/adapters/prompt-library.ts";
import { AgentForm, type ParticipantDraft } from "../../src/ui/setup/agent-form.ts";
import { MentionAutocompleteProvider } from "../../src/ui/setup/mention-autocomplete.ts";
import { TextOverlay, type ExternalEditor } from "../../src/ui/setup/text-overlay.ts";

/**
 * Golden renders for the setup editor migration live under
 * `tests/ui/golden/setup-editor/`.
 *
 * Normalization: strip ANSI escape sequences (SGR colors, cursor markers,
 * cursor moves) and trailing spaces; every rendered row is serialized exactly,
 * including trailing empty viewport rows. A single `<<<END>>>` line is appended
 * after the last row as serialization framing (so the file does not end with a
 * blank line); it is not part of the layout. Internal layout, wrapping, and
 * leading indentation stay exactly as rendered.
 *
 * Regenerate only after the behavior assertions pass:
 *   UPDATE_GOLDENS=1 bun test tests/ui/setup-editor.test.ts
 */
const GOLDEN_DIR = join(import.meta.dir, "golden", "setup-editor");
const WIDTH = 100;
const ROWS = 24;
const T0 = Date.UTC(2026, 0, 1, 14, 2);
const TZ_ORIGINAL = process.env.TZ;

const FILES = [
	"docs/guide.md",
	"docs/with space.md",
	"src/adapters/topic-files.ts",
	"src/core/engine.ts",
	"src/core/types.ts",
];

const LONG_LINE =
	"Design a zero-downtime multi-region migration plan that keeps every writer available while the schema evolves across regions; the operator must be able to roll back at any point without losing a single acknowledged write, and the rehearsal checklist needs to name the lag measurement, the fence token, and the drain procedure explicitly.";

class FakeTui {
	readonly terminal: { rows: number };
	renders = 0;
	stops = 0;
	starts = 0;

	constructor(rows = ROWS) {
		this.terminal = { rows };
	}

	requestRender(): void {
		this.renders += 1;
	}

	stop(): void {
		this.stops += 1;
	}

	start(): void {
		this.starts += 1;
	}
}

function stripAnsi(value: string): string {
	return value
		.replace(/\x1b_pi:c\x07/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[_^X][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function plain(lines: readonly string[]): string {
	const rows = lines.map((line) => stripAnsi(line).replace(/[ \t]+$/u, ""));
	return [...rows, "<<<END>>>"].join("\n").concat("\n");
}

async function checkGolden(name: string, lines: readonly string[]): Promise<void> {
	const actual = plain(lines);
	const path = join(GOLDEN_DIR, `${name}.txt`);
	if (process.env.UPDATE_GOLDENS === "1") {
		await mkdir(GOLDEN_DIR, { recursive: true });
		await Bun.write(path, actual);
		return;
	}
	const expected = await Bun.file(path).text();
	expect(actual, `golden ${name} (update with UPDATE_GOLDENS=1)`).toBe(expected);
}

async function settle(): Promise<void> {
	// Autocomplete and the external-editor promise have no timers: drain microtasks.
	for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function fixedProvider(): MentionAutocompleteProvider {
	return new MentionAutocompleteProvider(async () => FILES);
}

interface OverlayFixture {
	overlay: TextOverlay;
	fake: FakeTui;
	saved: string[];
	cancelled: number;
}

function makeOverlay(
	value = "",
	options: {
		mentions?: boolean;
		externalEditor?: ExternalEditor;
		provider?: MentionAutocompleteProvider;
		rows?: number;
	} = {},
): OverlayFixture {
	const fake = new FakeTui(options.rows);
	const saved: string[] = [];
	const fixture = { fake, saved, cancelled: 0 } as OverlayFixture;
	fixture.overlay = new TextOverlay(
		fake as unknown as TUI,
		"DISCUSSION TOPIC",
		value,
		(text) => saved.push(text),
		() => {
			fixture.cancelled += 1;
		},
		options.mentions ?? true,
		{ autocompleteProvider: options.provider ?? fixedProvider(), externalEditor: options.externalEditor },
	);
	return fixture;
}

function makeForm(files: readonly string[]): { form: AgentForm; fake: FakeTui; drafts: ParticipantDraft[] } {
	const fake = new FakeTui();
	const drafts: ParticipantDraft[] = [];
	const promptLibrary: PromptLibrary = {
		dir: "~/.andron/prompts",
		list: async () => [...files],
		read: async () => "",
		resolve: async (config) => config,
	};
	const draft: ParticipantDraft = {
		name: "Ada",
		provider: "fixture",
		modelId: "model-1",
		thinking: "low",
		systemPrompt: "",
		systemPromptFile: "",
	};
	const form = new AgentForm(
		fake as unknown as TUI,
		{ registry: {}, options: [] } as unknown as Catalog,
		promptLibrary,
		false,
		draft,
		(save) => drafts.push(save),
		() => {},
	);
	return { form, fake, drafts };
}

function focusPromptField(form: AgentForm): void {
	form.handleInput("\t");
	form.handleInput("\t");
	form.handleInput("\t");
}

beforeAll(() => {
	process.env.TZ = "UTC";
	initThemeSync("unicode", false, "dark", "dark");
	setSpinnerInterval(0);
	setSystemTime(new Date(T0));
});

afterAll(() => {
	setSystemTime();
	setSpinnerInterval(DEFAULT_SPINNER_INTERVAL_MS);
	if (TZ_ORIGINAL === undefined) delete process.env.TZ;
	else process.env.TZ = TZ_ORIGINAL;
});

describe("TextOverlay wrapping", () => {
	test("wraps a long line, keeps the caret visible, and saves logical text", async () => {
		const fixture = makeOverlay(LONG_LINE);
		const rendered = fixture.overlay.render(WIDTH);
		for (const line of rendered) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(WIDTH);
		}
		const text = plain(rendered);
		expect(text).toContain("DISCUSSION TOPIC");
		expect(text).toContain("acknowledged write");
		expect(text).toContain("▏");
		expect(text.split("\n").filter((line) => line.includes("│")).length).toBeGreaterThan(2);
		expect(text).not.toContain("…"); // wrapping, not truncation

		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual([LONG_LINE]);
		fixture.overlay.invalidate();
		await checkGolden("wrapped-long-line", rendered);
	});

	test("wraps at 80 columns and saves wrapped text without inserted newlines", () => {
		const fixture = makeOverlay(LONG_LINE);
		const rendered = fixture.overlay.render(80);
		for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		const text = plain(rendered);
		expect(text).toContain("drain procedure explicitly.");
		expect(text).not.toContain("…");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual([LONG_LINE]);
	});

	test("plain Enter inserts a newline and Escape cancels without saving", () => {
		const fixture = makeOverlay("");
		fixture.overlay.handleInput("a");
		fixture.overlay.handleInput("\r");
		fixture.overlay.handleInput("b");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["a\nb"]);

		fixture.overlay.handleInput("\x1b");
		expect(fixture.cancelled).toBe(1);
		expect(fixture.saved).toHaveLength(1);
	});

	test("a non-mention overlay inserts @ literally and omits the file hint", () => {
		const fixture = makeOverlay("", { mentions: false });
		fixture.overlay.handleInput("@");
		const rendered = plain(fixture.overlay.render(WIDTH));
		expect(rendered).not.toContain("@ file");
		expect(rendered).toContain("@▏");
	});
});

describe("TextOverlay @ completion", () => {
	test("opens inline, filters in place, accepts with Enter, and saves", async () => {
		const fixture = makeOverlay("review ");
		fixture.overlay.handleInput("@");
		await settle();
		const opened = plain(fixture.overlay.render(WIDTH));
		expect(opened).toContain("DISCUSSION TOPIC");
		expect(opened).toContain("src/core/engine.ts");
		expect(opened).not.toContain("REFERENCE FILE");
		await checkGolden("mention-popup-open", fixture.overlay.render(WIDTH));

		for (const key of ["s", "r", "c", "/", "c"]) fixture.overlay.handleInput(key);
		await settle();
		const filtered = plain(fixture.overlay.render(WIDTH));
		expect(filtered).toContain("src/core/engine.ts");
		expect(filtered).toContain("src/core/types.ts");
		expect(filtered).not.toContain("docs/guide.md");
		await checkGolden("mention-popup-filtered", fixture.overlay.render(WIDTH));

		fixture.overlay.handleInput("\r");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["review @src/core/engine.ts "]);
	});

	test("Escape dismisses the popup and preserves the typed token", async () => {
		const fixture = makeOverlay("");
		for (const key of ["@", "s", "r", "c", "/"]) fixture.overlay.handleInput(key);
		await settle();
		expect(plain(fixture.overlay.render(WIDTH))).toContain("src/core/engine.ts");

		fixture.overlay.handleInput("\x1b");
		const dismissed = plain(fixture.overlay.render(WIDTH));
		expect(dismissed).not.toContain("src/core/engine.ts");
		expect(dismissed).not.toContain("❯");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["@src/"]);
		expect(fixture.cancelled).toBe(0);
	});

	test("accepts with Tab as well as Enter", async () => {
		const fixture = makeOverlay("");
		fixture.overlay.handleInput("@");
		await settle();
		fixture.overlay.handleInput("\t");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["@docs/guide.md "]);
	});

	test("keeps the popup inside a short terminal", async () => {
		const fixture = makeOverlay("", { rows: 10 });
		fixture.overlay.handleInput("@");
		await settle();
		const rendered = fixture.overlay.render(80);
		expect(rendered).toHaveLength(10);
		for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		expect(plain(rendered)).toContain("docs/guide.md");
	});

	test("accepts a quoted path with spaces", async () => {
		const fixture = makeOverlay("");
		fixture.overlay.handleInput("@");
		await settle();
		for (const key of ["w", "i", "t", "h"]) fixture.overlay.handleInput(key);
		await settle();
		fixture.overlay.handleInput("\r");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(['@"docs/with space.md" ']);
	});
});

describe("TextOverlay paste", () => {
	test("inserts a bracketed multiline paste without markers", async () => {
		const fixture = makeOverlay("");
		fixture.overlay.handleInput("\x1b[200~alpha\nbeta\r\ngamma\x1b[201~");
		await settle();
		const rendered = plain(fixture.overlay.render(WIDTH));
		expect(rendered).not.toContain("200~");
		expect(rendered).not.toContain("201~");
		expect(rendered).toContain("alpha");
		expect(rendered).toContain("gamma");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["alpha\nbeta\ngamma"]);
		await checkGolden("paste-multiline", fixture.overlay.render(WIDTH));
	});

	test("pastes at a non-zero cursor and splits the line", async () => {
		const fixture = makeOverlay("ab");
		fixture.overlay.handleInput("\x1b[D");
		fixture.overlay.handleInput("\x1b[200~X\nY\x1b[201~");
		await settle();
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["aX\nYb"]);
	});
});

describe("TextOverlay external editor", () => {
	test("replaces the buffer when the editor saves", async () => {
		const externalEditor: ExternalEditor = {
			getCommand: () => "fake-editor",
			open: async (editor, content) => {
				expect(editor).toBe("fake-editor");
				expect(content).toBe("old");
				return "new text";
			},
		};
		const fixture = makeOverlay("old", { externalEditor });
		fixture.overlay.handleInput("\x0f");
		expect(fixture.fake.stops).toBe(1);
		await settle();
		expect(fixture.fake.starts).toBe(1);
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["new text"]);
	});

	test("leaves the buffer unchanged when the editor is cancelled", async () => {
		const fixture = makeOverlay("unchanged", {
			externalEditor: { getCommand: () => "fake-editor", open: async () => null },
		});
		fixture.overlay.handleInput("\x0f");
		await settle();
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["unchanged"]);
	});

	test("warns when no editor is configured and never stops the UI", () => {
		const fixture = makeOverlay("kept", {
			externalEditor: { getCommand: () => undefined, open: async () => "ignored" },
		});
		fixture.overlay.handleInput("\x0f");
		const rendered = plain(fixture.overlay.render(WIDTH));
		expect(rendered).toContain("No editor configured. Set $VISUAL or $EDITOR environment variable.");
		expect(fixture.fake.stops).toBe(0);
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["kept"]);
	});

	test("restores the UI and warns when the editor fails", async () => {
		const fixture = makeOverlay("kept", {
			externalEditor: {
				getCommand: () => "fake-editor",
				open: async () => {
					throw new Error("boom");
				},
			},
		});
		fixture.overlay.handleInput("\x0f");
		await settle();
		expect(fixture.fake.stops).toBe(1);
		expect(fixture.fake.starts).toBe(1);
		expect(plain(fixture.overlay.render(WIDTH))).toContain("Failed to open external editor: boom");
		fixture.overlay.handleInput("\x13");
		expect(fixture.saved).toEqual(["kept"]);
	});

	test("ignores a second ctrl+o while the editor is open", async () => {
		const gate = Promise.withResolvers<string | null>();
		let opens = 0;
		const fixture = makeOverlay("kept", {
			externalEditor: {
				getCommand: () => "fake-editor",
				open: () => {
					opens += 1;
					return gate.promise;
				},
			},
		});
		fixture.overlay.handleInput("\x0f");
		fixture.overlay.handleInput("\x0f");
		expect(opens).toBe(1);
		expect(fixture.fake.stops).toBe(1);
		gate.resolve(null);
		await settle();
		expect(fixture.fake.starts).toBe(1);
	});
});

describe("Prompt library picker", () => {
	test("floats over the participant form instead of replacing it", async () => {
		const { form } = makeForm(["architect.md", "concise.md", "reviewer.txt"]);
		focusPromptField(form);
		form.handleInput("f");
		await settle();
		const rendered = plain(form.render(WIDTH));
		expect(rendered).toContain("PARTICIPANT");
		expect(rendered).toContain("LOAD PROMPT FILE");
		expect(rendered).toContain("architect.md");
		await checkGolden("prompt-library-floating", form.render(WIDTH));
	});

	test("links the selected prompt file", async () => {
		const { form, drafts } = makeForm(["architect.md", "reviewer.txt"]);
		focusPromptField(form);
		form.handleInput("f");
		await settle();
		form.handleInput("\x1b[B");
		form.handleInput("\r");
		form.handleInput("\x13");
		expect(drafts).toHaveLength(1);
		expect(drafts[0]?.systemPromptFile).toBe("reviewer.txt");
	});

	test("Escape returns to the form with the picker closed", async () => {
		const { form } = makeForm(["architect.md"]);
		focusPromptField(form);
		form.handleInput("f");
		await settle();
		form.handleInput("\x1b");
		const rendered = plain(form.render(WIDTH));
		expect(rendered).not.toContain("LOAD PROMPT FILE");
		expect(rendered).toContain("PARTICIPANT");
	});

	test("shows an empty-library hint and ignores navigation", async () => {
		const { form, drafts } = makeForm([]);
		focusPromptField(form);
		form.handleInput("f");
		await settle();
		form.handleInput("\x1b[A");
		form.handleInput("\x1b[B");
		form.handleInput("\r");
		expect(plain(form.render(WIDTH))).toContain("No prompt files found.");
		form.handleInput("\x1b");
		form.handleInput("\x13");
		expect(drafts[0]?.systemPromptFile).toBe("");
	});
});

describe("MentionAutocompleteProvider", () => {
	test("returns the whole list for a bare @ and filters by subsequence", async () => {
		const provider = fixedProvider();
		expect(await provider.getSuggestions(["@"], 0, 1)).toEqual({
			items: FILES.map((file) => ({
				value: /\s/.test(file) ? `@"${file}"` : `@${file}`,
				label: file,
			})),
			prefix: "@",
		});
		const filtered = await provider.getSuggestions(["see @src/co"], 0, 11);
		expect(filtered?.prefix).toBe("@src/co");
		expect(filtered?.items.map((item) => item.label)).toEqual(["src/core/engine.ts", "src/core/types.ts"]);
	});

	test("returns no items for unmatched queries and null outside a token", async () => {
		const provider = fixedProvider();
		expect(await provider.getSuggestions(["@zzz"], 0, 4)).toEqual({ items: [], prefix: "@zzz" });
		expect(await provider.getSuggestions(["no token"], 0, 8)).toBeNull();
	});

	test("quotes paths with spaces and completes mid-line", async () => {
		const provider = fixedProvider();
		const quoted = await provider.getSuggestions([`@"wi`], 0, 4);
		expect(quoted?.items).toEqual([{ value: '@"docs/with space.md"', label: "docs/with space.md" }]);
		const applied = provider.applyCompletion(
			["see @src/co tail"],
			0,
			11,
			{ value: "@src/core/engine.ts", label: "src/core/engine.ts" },
			"@src/co",
		);
		expect(applied).toEqual({ lines: ["see @src/core/engine.ts tail"], cursorLine: 0, cursorCol: 23 });
	});

	test("appends a space when accepting at end of line", () => {
		const provider = fixedProvider();
		expect(provider.applyCompletion(["@"], 0, 1, { value: "@a.ts", label: "a.ts" }, "@")).toEqual({
			lines: ["@a.ts "],
			cursorLine: 0,
			cursorCol: 6,
		});
	});

	test("loads the workspace walk once and ignores hidden/dependency files", async () => {
		const root = await mkdtemp(join(tmpdir(), "andron-mention-"));
		await mkdir(join(root, "src"), { recursive: true });
		await mkdir(join(root, "node_modules"), { recursive: true });
		await writeFile(join(root, "a.ts"), "A");
		await writeFile(join(root, "src", "b.ts"), "B");
		await writeFile(join(root, "node_modules", "skip.js"), "X");
		await writeFile(join(root, ".hidden"), "H");
		await writeFile(join(root, "docs with space.md"), "S");
		let loads = 0;
		const provider = new MentionAutocompleteProvider(async () => {
			loads += 1;
			return listMentionFiles(root);
		});
		const first = await provider.getSuggestions(["@"], 0, 1);
		const second = await provider.getSuggestions(["@s"], 0, 2);
		expect(loads).toBe(1);
		expect(first?.items.map((item) => item.label)).toEqual(["a.ts", "docs with space.md", "src/b.ts"]);
		expect(second?.items.map((item) => item.label)).toEqual(["src/b.ts", "a.ts", "docs with space.md"]);
	});

	test("returns null when the request is aborted or the walk fails", async () => {
		const aborted = new AbortController();
		aborted.abort();
		expect(await fixedProvider().getSuggestions(["@"], 0, 1, aborted.signal)).toBeNull();

		let attempts = 0;
		const provider = new MentionAutocompleteProvider(async () => {
			attempts += 1;
			if (attempts === 1) throw new Error("walk failed");
			return ["retry.ts"];
		});
		expect(await provider.getSuggestions(["@"], 0, 1)).toBeNull();
		expect((await provider.getSuggestions(["@"], 0, 1))?.items).toEqual([
			{ value: "@retry.ts", label: "retry.ts" },
		]);
		expect(attempts).toBe(2);
	});
});
