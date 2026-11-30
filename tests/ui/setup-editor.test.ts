import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SPINNER_INTERVAL_MS, initThemeSync, setSpinnerInterval, visibleWidth, type TUI } from "@oh-my-pi/pi-tui";
import { listMentionFiles } from "../../src/adapters/topic-files.ts";
import type { Catalog } from "../../src/adapters/catalog.ts";
import type { PromptLibrary } from "../../src/adapters/prompt-library.ts";
import type { ToolCatalogEntry } from "../../src/core/tools.ts";
import { DEFAULT_SETTINGS, type SessionConfig } from "../../src/core/types.ts";
import { AgentForm, type ParticipantDraft } from "../../src/ui/setup/agent-form.ts";
import { MentionAutocompleteProvider } from "../../src/ui/setup/mention-autocomplete.ts";
import { SetupScreen } from "../../src/ui/setup/screen.ts";
import { TextOverlay, type ExternalEditor } from "../../src/ui/setup/text-overlay.ts";
import { ToolPicker } from "../../src/ui/setup/tool-picker.ts";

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

const TOOL_CATALOG: readonly ToolCatalogEntry[] = [
	{
		name: "read",
		description: "Read a workspace text file or list a directory.",
		risk: "read-only",
		readOnly: true,
	},
];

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

function makeForm(
	files: readonly string[],
	options: {
		tools?: string[];
		mom?: boolean;
		availableTools?: readonly ToolCatalogEntry[];
		catalog?: Catalog;
	} = {},
): { form: AgentForm; fake: FakeTui; drafts: ParticipantDraft[] } {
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
		tools: options.tools ?? [],
	};
	const form = new AgentForm(
		fake as unknown as TUI,
		options.catalog ??
			({ registry: { find: () => undefined, getAll: () => [] }, options: [] } as unknown as Catalog),
		promptLibrary,
		options.availableTools ?? TOOL_CATALOG,
		options.mom ?? false,
		draft,
		(save) => drafts.push(save),
		() => {},
	);
	return { form, fake, drafts };
}

function focusToolsField(form: { handleInput(data: string): void }): void {
	form.handleInput("\t");
	form.handleInput("\t");
	form.handleInput("\t");
}

function focusWriterToolsField(form: { handleInput(data: string): void }): void {
	form.handleInput("\t");
	form.handleInput("\t");
}

function focusPromptField(form: { handleInput(data: string): void }): void {
	form.handleInput("\t");
	form.handleInput("\t");
	form.handleInput("\t");
	form.handleInput("\t");
}

function makeSetup(config: SessionConfig): { setup: SetupScreen; fake: FakeTui } {
	const fake = new FakeTui();
	const promptLibrary: PromptLibrary = {
		dir: "~/.andron/prompts",
		list: async () => [],
		read: async () => "",
		resolve: async (value) => value,
	};
	const catalog = {
		registry: { find: () => undefined, getAll: () => [] },
		options: [
			{
				key: "fixture/model-1",
				provider: "fixture",
				id: "model-1",
				name: "Model",
				contextWindow: null,
				maxTokens: null,
			},
		],
	} as unknown as Catalog;
	const setup = new SetupScreen(
		fake as unknown as TUI,
		catalog,
		promptLibrary,
		TOOL_CATALOG,
		config,
		{ onConfigChanged: () => {}, onStart: () => {}, onQuit: () => {} },
	);
	return { setup, fake };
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

describe("Participant tools", () => {
	test("renders the tools field and selector and saves an emptied allowlist", async () => {
		const { form, drafts } = makeForm([], { tools: ["read"] });
		focusToolsField(form);
		const field = form.render(WIDTH);
		expect(plain(field)).toContain("Tools");
		expect(plain(field)).toContain("read");
		await checkGolden("participant-tools-field", field);

		form.handleInput("\r");
		const selector = form.render(WIDTH);
		expect(plain(selector)).toContain("[x] read");
		expect(plain(selector)).toContain("read-only");
		await checkGolden("participant-tools-selector", selector);

		form.handleInput(" ");
		form.handleInput("\r");
		form.handleInput("\x13");
		expect(drafts[0]?.tools).toEqual([]);
	});

	test("Enter on the thinking field advances to tools", () => {
		const { form } = makeForm([]);
		form.handleInput("\t");
		form.handleInput("\t");
		form.handleInput("\r");
		expect(plain(form.render(WIDTH))).toContain("▸ Tools");
		form.handleInput("\r");
		expect(plain(form.render(WIDTH))).toContain("TOOLS");
	});

	test("toggles a tool on and saves it", () => {
		const { form, drafts } = makeForm([]);
		focusToolsField(form);
		form.handleInput("\r");
		form.handleInput(" ");
		form.handleInput("\r");
		form.handleInput("\x13");
		expect(drafts[0]?.tools).toEqual(["read"]);
	});

	test("Escape cancels tool edits", () => {
		const { form, drafts } = makeForm([], { tools: ["read"] });
		focusToolsField(form);
		form.handleInput("\r");
		form.handleInput(" ");
		form.handleInput("\x1b");
		form.handleInput("\x13");
		expect(drafts[0]?.tools).toEqual(["read"]);
	});

	test("drops unknown and duplicate tools on save", () => {
		const { form, drafts } = makeForm([], { tools: ["ghost", "read", "read"] });
		focusToolsField(form);
		form.handleInput("\x13");
		expect(drafts[0]?.tools).toEqual(["read"]);
	});

	test("the Minutes writer has a tools field and can enable tools", async () => {
		const { form, drafts } = makeForm([], { mom: true });
		const initial = plain(form.render(WIDTH));
		expect(initial).toContain("MINUTES WRITER");
		expect(initial).toContain("Tools");
		expect(initial).toContain("none");

		focusWriterToolsField(form);
		const field = form.render(WIDTH);
		expect(plain(field)).toContain("▸ Tools");
		await checkGolden("writer-tools-field", field);

		form.handleInput("\r");
		const selector = form.render(WIDTH);
		expect(plain(selector)).toContain("TOOLS");
		expect(plain(selector)).toContain("[ ] read");
		await checkGolden("writer-tools-selector", selector);

		form.handleInput(" ");
		form.handleInput("\r");
		form.handleInput("\x13");
		expect(drafts[0]?.tools).toEqual(["read"]);
	});

	test("selecting a writer model advances to the tools field", () => {
		const catalog = {
			registry: { find: () => undefined, getAll: () => [] },
			options: [
				{
					key: "fixture/model-1",
					provider: "fixture",
					id: "model-1",
					name: "Model",
					contextWindow: null,
					maxTokens: null,
				},
			],
		} as unknown as Catalog;
		const { form } = makeForm([], { mom: true, catalog });
		form.handleInput("\t");
		form.handleInput("\r");
		expect(plain(form.render(WIDTH))).toContain("SELECT MODEL");
		form.handleInput("\r");
		const rendered = plain(form.render(WIDTH));
		expect(rendered).toContain("MINUTES WRITER");
		expect(rendered).toContain("▸ Tools");
	});

	test("the setup screen passes its catalog into the participant form", () => {
		const config: SessionConfig = {
			topic: "TOPIC",
			participants: [
				{ id: "ada", name: "Ada", provider: "fixture", modelId: "model-1", thinking: "low" },
			],
			mom: null,
			settings: { ...DEFAULT_SETTINGS },
		};
		const { setup } = makeSetup(config);
		setup.handleInput("e");
		const formText = plain(setup.render(WIDTH));
		expect(formText).toContain("PARTICIPANT");
		expect(formText).toContain("Tools");
		focusToolsField(setup);
		setup.handleInput("\r");
		const rendered = plain(setup.render(WIDTH));
		expect(rendered).toContain("[ ] read");
		expect(rendered).toContain("read-only");
		setup.handleInput(" ");
		setup.handleInput("\r");
		setup.handleInput("\x13");
		expect(config.participants[0]?.tools).toEqual(["read"]);
	});

	test("adding a participant persists the selected tools", () => {
		const config: SessionConfig = {
			topic: "TOPIC",
			participants: [],
			mom: null,
			settings: { ...DEFAULT_SETTINGS },
		};
		const { setup } = makeSetup(config);
		setup.handleInput("a");
		focusToolsField(setup);
		setup.handleInput("\r");
		setup.handleInput(" ");
		setup.handleInput("\r");
		setup.handleInput("\x13");
		expect(config.participants).toHaveLength(1);
		expect(config.participants[0]?.tools).toEqual(["read"]);
	});

	test("editing preserves existing tools and clears them when toggled off", () => {
		const config: SessionConfig = {
			topic: "TOPIC",
			participants: [
				{
					id: "ada",
					name: "Ada",
					provider: "fixture",
					modelId: "model-1",
					thinking: "low",
					tools: ["read"],
				},
			],
			mom: null,
			settings: { ...DEFAULT_SETTINGS },
		};
		const { setup } = makeSetup(config);
		setup.handleInput("e");
		expect(plain(setup.render(WIDTH))).toContain("read");
		focusToolsField(setup);
		setup.handleInput("\r");
		expect(plain(setup.render(WIDTH))).toContain("[x] read");
		setup.handleInput(" ");
		setup.handleInput("\r");
		setup.handleInput("\x13");
		expect(config.participants[0]).not.toHaveProperty("tools");
	});

	test("opening and saving the writer defaults to no tools", () => {
		const config: SessionConfig = {
			topic: "TOPIC",
			participants: [],
			mom: { name: "Minutes", provider: "fixture", modelId: "model-1" },
			settings: { ...DEFAULT_SETTINGS },
		};
		const { setup } = makeSetup(config);
		setup.handleInput("m");
		const writerForm = plain(setup.render(WIDTH));
		expect(writerForm).toContain("MINUTES WRITER");
		expect(writerForm).toContain("Tools");
		expect(writerForm).toContain("none");
		setup.handleInput("\x13");
		expect(config.mom).toBeDefined();
		expect(config.mom).not.toHaveProperty("tools");
	});

	test("setup summary shows the writer tools policy", () => {
		const config: SessionConfig = {
			topic: "TOPIC",
			participants: [],
			mom: { name: "Minutes", provider: "fixture", modelId: "model-1", tools: ["read"] },
			settings: { ...DEFAULT_SETTINGS },
		};
		const { setup } = makeSetup(config);
		const rendered = plain(setup.render(WIDTH));

		expect(rendered).toContain("tools: read");
	});

	test("editing the writer preserves its configured tools", () => {
		const config: SessionConfig = {
			topic: "TOPIC",
			participants: [],
			mom: { name: "Minutes", provider: "fixture", modelId: "model-1", tools: ["read"] },
			settings: { ...DEFAULT_SETTINGS },
		};
		const { setup } = makeSetup(config);
		setup.handleInput("m");
		expect(plain(setup.render(WIDTH))).toContain("read");
		focusWriterToolsField(setup);
		setup.handleInput("\r");
		expect(plain(setup.render(WIDTH))).toContain("[x] read");
		setup.handleInput("\r");
		setup.handleInput("\x13");
		expect(config.mom?.tools).toEqual(["read"]);
	});
});

describe("ToolPicker", () => {
	const many: readonly ToolCatalogEntry[] = Array.from({ length: 14 }, (_, index) => ({
		name: `tool${index}`,
		description: `Tool number ${index}`,
		risk: "mutating",
		readOnly: false,
	}));

	test("navigates rows and pages, toggles, and confirms in catalog order", () => {
		const fake = new FakeTui();
		let confirmed: string[] | undefined;
		const picker = new ToolPicker(
			fake as unknown as TUI,
			many,
			["tool0"],
			(names) => {
				confirmed = names;
			},
			() => {},
		);
		expect(plain(picker.render(WIDTH))).toContain("1 of 14 enabled");
		picker.handleInput("\x1b[B");
		picker.handleInput("\x1b[6~");
		expect(plain(picker.render(WIDTH))).toContain("▸ [ ] tool13");
		picker.handleInput("\x1b[5~");
		picker.handleInput("\x1b[A");
		picker.handleInput(" ");
		picker.handleInput("\r");
		picker.invalidate();
		expect(confirmed).toEqual([]);
	});

	test("confirms an empty catalog and ignores navigation", () => {
		const fake = new FakeTui();
		let confirmed: string[] | undefined;
		const picker = new ToolPicker(
			fake as unknown as TUI,
			[],
			["ghost"],
			(names) => {
				confirmed = names;
			},
			() => {},
		);
		expect(plain(picker.render(WIDTH))).toContain("No tools are available in this build.");
		picker.handleInput("\x1b[B");
		picker.handleInput(" ");
		picker.handleInput("\r");
		expect(confirmed).toEqual([]);
	});

	test("Escape cancels without confirming", () => {
		const fake = new FakeTui();
		let confirmed = false;
		let cancelled = 0;
		const picker = new ToolPicker(
			fake as unknown as TUI,
			many,
			[],
			() => {
				confirmed = true;
			},
			() => {
				cancelled += 1;
			},
		);
		picker.handleInput("\x1b");
		expect(confirmed).toBe(false);
		expect(cancelled).toBe(1);
	});

	test("renders the network tier for browser", () => {
		const fake = new FakeTui();
		const network: readonly ToolCatalogEntry[] = [
			{ name: "browser", description: "Drive CDP", risk: "network", readOnly: false },
		];
		const picker = new ToolPicker(fake as unknown as TUI, network, [], () => {}, () => {});
		const rendered = plain(picker.render(WIDTH));
		expect(rendered).toContain("browser");
		expect(rendered).toContain("network");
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
