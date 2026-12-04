import {
	fieldError,
	fieldQuestions,
	formContext,
	type HtmlFormData,
	type OptionNote,
} from "@oh-my-pi/pi-tui/html-form/data";
import { parseHtmlForm, spansText, type FormField, type HtmlForm } from "@oh-my-pi/pi-tui/html-form/parse";
import { isRecord } from "../../core/guards.ts";
import type {
	ToolActorRole,
	ToolExecutionContext,
	ToolExecutionResult,
	ToolRisk,
	ToolSpec,
} from "../../core/tools.ts";

export interface AskRequest {
	requester: { id: string; name: string; role: ToolActorRole };
	/** The model-written HTML form, passed through unchanged to the form surface. */
	html: string;
}

export interface AskResult {
	data: HtmlFormData;
	notes?: OptionNote[];
	timedOut?: boolean;
}

export type AskPresenter = (request: AskRequest, signal: AbortSignal) => Promise<AskResult | null>;

export interface AskToolOptions {
	present: AskPresenter;
	/** Publish the answered form to the shared transcript after a successful ask. */
	onAnswered?: (request: AskRequest, result: AskResult, publicContent: string) => void;
	/** How long the form may stay open before the tool times out. Defaults to 30 minutes. */
	askTimeoutMs?: number;
}

const INVALID_ASK_ERROR = "Error: ask takes one `html` string holding a <form>.";
const NO_NAMED_CONTROLS_ERROR =
	"Error: the form has no named controls. Put at least one <input>, <select> or <textarea> with a `name` attribute inside the <form>.";
const ASK_TIMED_OUT_UNANSWERED =
	"The ask timed out before the user answered its required fields; no answer was given.";
const CANCELLED_ANSWER = "Ask input was cancelled; no answer was given.";
/** Default time the ask form may stay open before the tool times out (30 minutes). */
export const DEFAULT_ASK_TIMEOUT_MS = 30 * 60 * 1_000;

const ASK_DESCRIPTION = `Ask the user to fill in one HTML form; blocks until they submit or cancel.

Ask only for materially different tradeoffs the user must decide.
Default: act using code/config/docs/history and conventions.
Several viable choices: pick conservative/standard, proceed, state choice.

<instruction>
- \`html\`: one <form> of plain semantic HTML, rendered natively in the user's terminal.
  - NEVER <script>, <style>, style=, or buttons (<button>, type="submit"): the UI supplies Submit and Cancel.
- Every control needs a name; the submitted form data arrives as JSON \`{"name": value}\`.
- One-of: \`<input type="radio">\`; many-of: type="checkbox"; long lists: \`<select>\`.
  - One question = one \`name\`: every option repeats it with its own \`value\` (\`name="store" value="sqlite"\`, \`name="store" value="redis"\`). A different \`name\` per option makes each option a group of its own and submits two answers; ask refuses a <fieldset> that does that.
- Wrap each control in a <label>; group a question in a <fieldset> with a <legend>, or put it in a <p> right before the group.
- Radio and checkbox groups automatically get an "Other" free-text answer. NEVER add your own "Other" option or a text field for it.
- Preselect your recommendation with checked/selected/value: those values are submitted if the user does not answer in time.
- Context the user needs to decide (findings, tradeoffs, diffs, drafts) goes inside the form: <p>, <ul>, <table>, <pre>.
- Keep forms short: a few questions, 2–5 options each; ask follow-ups in a later call.
- Answer values:
  - radio group or <select> → the chosen value
  - checkbox group (shared name) or <select multiple> → an array
  - lone checkbox or radio group left unchecked → omitted
  - type="number" → a number; text fields → their text
  - automatic "Other" text → the radio's value, or an extra checkbox array entry
- Free input: \`<input type="text|number|date|email|url">\`, <textarea>; placeholder, min/max, pattern, required are enforced.
- Pictures: \`<img src="…" alt="…">\` and inline <svg> diagrams, as their own blocks.
  - \`src\`: an http(s) URL, a data: URI, or a file path relative to the working directory.
  - Inside a <label> an image shows only its alt.
- Example, a choice with context and a number:
\`\`\`html
<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared across instances, needs ops</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>
\`\`\`
</instruction>`;

function recoverAskHtml(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!isRecord(value) || typeof value.html !== "string") return undefined;
	return value.html;
}

/** Fieldsets whose radios each carry a distinct name would submit two answers for one question. */
function splitRadioFieldsets(form: HtmlForm): { legend: string; names: string[] }[] {
	const split: { legend: string; names: string[] }[] = [];
	for (const section of form.sections) {
		if (!section.fieldset) continue;
		const names: string[] = [];
		for (const block of section.blocks) {
			if (block.kind !== "field") continue;
			const field = block.field;
			if (field.kind !== "choice" || field.multi || field.select) continue;
			if (field.name && field.options.length === 1) names.push(field.name);
		}
		if (names.length > 1) split.push({ legend: spansText(section.title), names });
	}
	return split;
}

function splitRadioMessage(groups: { legend: string; names: string[] }[]): string {
	const lines = [
		"Error: a <fieldset> holds radios that each carry a different `name`, so each is a group of its own:",
		"",
	];
	for (const group of groups) {
		lines.push(
			`- ${group.legend ? `<fieldset> "${group.legend}"` : "An untitled <fieldset>"}: ${group.names.join(", ")}`,
		);
	}
	lines.push(
		"",
		"A preselected radio of one group is submitted together with the user's pick in another, so the answer holds two values for one question. Give every option of a question the same `name` with its own `value`:",
		"",
		"```html",
		"<fieldset>",
		"  <legend>Session store</legend>",
		'  <label><input type="radio" name="store" value="sqlite" checked> SQLite</label>',
		'  <label><input type="radio" name="store" value="redis"> Redis</label>',
		"</fieldset>",
		"```",
		"",
		"Questions that really are separate get a <fieldset> each. Then call ask again.",
	);
	return lines.join("\n");
}

function noteLines(notes: readonly OptionNote[] | undefined): string[] {
	if (!notes?.length) return [];
	const lines = ["", "Option notes:"];
	for (const note of notes) {
		const text = note.text.replace(/\s+/g, " ").trim();
		lines.push(`- ${note.question}: ${note.option} [${note.name}=${JSON.stringify(note.value)}] — ${text}`);
	}
	return lines;
}

/** The answer as every other agent reads it in the public transcript. */
function publicAnswer(request: AskRequest, form: HtmlForm, result: AskResult): string {
	const lines = [`Question from ${request.requester.name}:`];
	const context = formContext(form).join("\n\n").trim();
	if (context) lines.push("", context);
	const questions = fieldQuestions(form);
	const blocks: string[] = [];
	for (const field of form.fields) {
		if (!field.name) continue;
		const question = questions.get(field) ?? field.name;
		if (field.kind === "text") {
			const raw = result.data[field.name];
			const text = raw === undefined ? "" : String(raw);
			blocks.push(`${question}: ${text.trim() || "(no answer)"}`);
			continue;
		}
		const raw = result.data[field.name];
		const selected: string[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)];
		const unmatched = selected.filter((value) => !field.options.some((option) => option.value === value));
		const block = [question];
		for (const option of field.options) {
			const label = spansText(option.label).replace(/\s+/g, " ").trim() || option.value;
			block.push(`  ${selected.includes(option.value) ? "[x]" : "[ ]"} ${label}`);
		}
		if (field.other) {
			if (unmatched.length > 0) {
				for (const value of unmatched) block.push(`  [x] Other: ${value}`);
			} else {
				block.push("  [ ] Other (type your own)");
			}
		} else {
			for (const value of unmatched) block.push(`  [x] ${value}`);
		}
		blocks.push(block.join("\n"));
	}
	if (blocks.length > 0) lines.push("", blocks.join("\n\n"));
	lines.push(...noteLines(result.notes));
	return lines.join("\n");
}

function resultContent(result: AskResult, form: HtmlForm): string {
	const named = form.fields.filter((field) => field.name);
	if (result.timedOut && named.some((field) => fieldError(field, result.data[field.name]) !== undefined)) {
		return ASK_TIMED_OUT_UNANSWERED;
	}
	const heading = result.timedOut
		? "No answer before the timeout; submitted the form's current values:"
		: "User answers:";
	return [heading, JSON.stringify(result.data, null, 2), ...noteLines(result.notes)].join("\n");
}

/** Ask the user to fill in one HTML form and return the submitted values. */
export class AskTool implements ToolSpec {
	readonly name = "ask";
	readonly description = ASK_DESCRIPTION;
	readonly risk: ToolRisk = "interactive";
	readonly parameters: Record<string, unknown> = {
		type: "object",
		properties: {
			html: {
				type: "string",
				description: "One HTML <form> rendered natively in the user's terminal.",
			},
		},
		required: ["html"],
		additionalProperties: false,
	};

	readonly timeoutMs: number;

	#options: AskToolOptions;
	#pending: AbortController | undefined;
	#disposed = false;

	constructor(options: AskToolOptions) {
		this.#options = options;
		this.timeoutMs = Math.max(1, Math.trunc(options.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS));
	}

	async execute(
		input: unknown,
		signal: AbortSignal,
		context?: ToolExecutionContext,
	): Promise<ToolExecutionResult> {
		if (this.#disposed) return { content: "Ask tool is disposed.", isError: true };
		if (!context) return { content: "ask requires an actor context to attribute the answer.", isError: true };
		const html = recoverAskHtml(input);
		if (html === undefined) return { content: INVALID_ASK_ERROR, isError: true };

		let form: HtmlForm;
		try {
			form = parseHtmlForm(html);
		} catch (error) {
			return {
				content: `Error: the form could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
		const named: FormField[] = form.fields.filter((field) => field.name);
		if (named.length === 0) return { content: NO_NAMED_CONTROLS_ERROR, isError: true };
		const split = splitRadioFieldsets(form);
		if (split.length > 0) return { content: splitRadioMessage(split), isError: true };

		const controller = new AbortController();
		this.#pending = controller;
		const onAbort = () => controller.abort();
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", onAbort, { once: true });
		let result: AskResult | null;
		try {
			result = await this.#options.present({ requester: context.actor, html }, controller.signal);
		} catch (error) {
			return {
				content: `Ask failed: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		} finally {
			signal.removeEventListener("abort", onAbort);
			if (this.#pending === controller) this.#pending = undefined;
		}
		if (!result) return { content: CANCELLED_ANSWER, isError: true };

		const content = resultContent(result, form);
		const publicText = publicAnswer({ requester: context.actor, html }, form, result);
		this.#options.onAnswered?.({ requester: context.actor, html }, result, publicText);
		return { content };
	}

	/** Cancel a pending ask before a new/resumed session. */
	resetSession(): void {
		this.#pending?.abort();
		this.#pending = undefined;
		this.#disposed = false;
	}

	dispose(): void {
		this.#disposed = true;
		this.#pending?.abort();
		this.#pending = undefined;
	}
}

export function createAskTool(options: AskToolOptions): AskTool {
	return new AskTool(options);
}
