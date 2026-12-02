import { describe, expect, test } from "bun:test";
import {
	approvalRevisionPrompt,
	discussantPrompt,
	notesPrompt,
	parseApproval,
	parseQuorum,
	reportDraftPrompt,
	reviewPrompt,
	revisionPrompt,
} from "../../src/core/prompts.ts";
import type { ParticipantConfig, TranscriptMessage } from "../../src/core/types.ts";

const ada: ParticipantConfig = {
	id: "ada",
	name: "Ada",
	provider: "p",
	modelId: "m",
	thinking: "low",
	systemPrompt: "PERSONA_MARKER",
};
const bob: ParticipantConfig = {
	id: "bob",
	name: "Bob",
	provider: "p",
	modelId: "m",
	thinking: "off",
};

const transcript: TranscriptMessage[] = [
	{
		id: 1,
		role: "user",
		authorId: null,
		authorName: "You",
		kind: "discussion",
		content: "PUBLIC_TOPIC",
		timestamp: 1,
	},
	{
		id: 2,
		role: "agent",
		authorId: "bob",
		authorName: "Bob",
		kind: "discussion",
		content: "PUBLIC_ANSWER",
		thinking: "SECRET_REASONING",
		timestamp: 2,
	},
];

describe("tag parsing", () => {
	test("parses and strips a final-line quorum vote", () => {
		expect(parseQuorum("answer\n<QUORUM>TRUE</QUORUM>")).toEqual({ text: "answer", vote: true });
		expect(parseQuorum("answer\n<QUORUM>false</QUORUM>")).toEqual({ text: "answer", vote: false });
	});

	test("parses a plain quorum line", () => {
		expect(parseQuorum("answer\nQUORUM: TRUE")).toEqual({ text: "answer", vote: true });
		expect(parseQuorum("answer\nQUORUM: FALSE  ")).toEqual({ text: "answer", vote: false });
	});

	test("returns null when no vote is present", () => {
		expect(parseQuorum("just text")).toEqual({ text: "just text", vote: null });
		expect(parseQuorum("answer\nQUORUM: TRUE\n\n")).toEqual({ text: "answer", vote: true });
		expect(parseQuorum("")).toEqual({ text: "", vote: null });
	});

	test("ignores quorum tags that are not on the final line", () => {
		expect(parseQuorum("Example: <QUORUM>FALSE</QUORUM> is how you vote.")).toEqual({
			text: "Example: <QUORUM>FALSE</QUORUM> is how you vote.",
			vote: null,
		});
		expect(parseQuorum("answer\n<QUORUM>TRUE</QUORUM>\nmore prose")).toEqual({
			text: "answer\n<QUORUM>TRUE</QUORUM>\nmore prose",
			vote: null,
		});
	});

	test("uses the last tag/final protocol line when several are present", () => {
		expect(
			parseQuorum("Example: <QUORUM>FALSE</QUORUM> is how you vote.\nReal answer\n<QUORUM>TRUE</QUORUM>"),
		).toEqual({
			text: "Example: <QUORUM>FALSE</QUORUM> is how you vote.\nReal answer",
			vote: true,
		});
		expect(parseQuorum("answer\n<QUORUM>TRUE</QUORUM>\n<QUORUM>FALSE</QUORUM>")).toEqual({
			text: "answer\n<QUORUM>TRUE</QUORUM>",
			vote: false,
		});
	});

	test("detects approval when the response is exactly the token", () => {
		expect(parseApproval("<APPROVED>")).toEqual({ text: "", approved: true });
		expect(parseApproval("  <APPROVED>  ")).toEqual({ text: "", approved: true });
		expect(parseApproval("<approved>\n")).toEqual({ text: "", approved: true });
		expect(parseApproval("<APPROVED>.")).toEqual({ text: ".", approved: true });
	});

	test("rejects negated, quoted, explanatory, and accompanied approval mentions", () => {
		expect(parseApproval("The report is wrong; I cannot write <APPROVED> here.").approved).toBe(false);
		expect(parseApproval("`<APPROVED>`").approved).toBe(false);
		expect(parseApproval('Reply "<APPROVED>"').approved).toBe(false);
		expect(parseApproval("I would say <APPROVED>, but section 2 is wrong.").approved).toBe(false);
		expect(parseApproval("Report is accurate.\n<APPROVED>").approved).toBe(false);
		expect(parseApproval("missing detail")).toEqual({ text: "missing detail", approved: false });
		expect(parseApproval("")).toEqual({ text: "", approved: false });
	});
});

describe("prompt isolation", () => {
	const builders = [
		["discussant", () => discussantPrompt(ada, [ada, bob], transcript, "TOPIC")],
		["review", () => reviewPrompt(ada, transcript, "TOPIC", "REPORT", 1)],
		["notes", () => notesPrompt("Minutes", transcript, "TOPIC", "", 1, "WRITER_MARKER")],
		["report", () => reportDraftPrompt("Minutes", transcript, "TOPIC", "NOTES", true, "WRITER_MARKER")],
		["revision", () => revisionPrompt("Minutes", transcript, "TOPIC", "REPORT", 1, "Ada", "FIX", "WRITER_MARKER")],
		[
			"approval revision",
			() => approvalRevisionPrompt("Minutes", transcript, "TOPIC", "REPORT", 1, "Ada", "WRITER_MARKER"),
		],
	] as const;

	test.each(builders)("%s prompt never contains another agent's reasoning", (_name, build) => {
		const pair = build();
		const serialized = `${pair.system}\n${pair.prompt}`;
		expect(serialized).toContain("PUBLIC_ANSWER");
		expect(serialized).not.toContain("SECRET_REASONING");
	});

	test("custom participant instructions and writer instructions are included", () => {
		expect(discussantPrompt(ada, [ada, bob], transcript, "TOPIC").system).toContain("PERSONA_MARKER");
		expect(notesPrompt("Minutes", transcript, "TOPIC", "", 1, "WRITER_MARKER").system).toContain("WRITER_MARKER");
	});

	test("canonical protocol rules survive custom instructions", () => {
		const pair = discussantPrompt(ada, [ada, bob], transcript, "TOPIC");
		expect(pair.system).toContain("<QUORUM>TRUE</QUORUM>");
		expect(reviewPrompt(ada, transcript, "TOPIC", "REPORT", 1).system).toContain("<APPROVED>");
	});

	test("report prompt distinguishes quorum from a forced round cap", () => {
		const quorum = reportDraftPrompt("Minutes", transcript, "TOPIC", "NOTES", true);
		const forced = reportDraftPrompt("Minutes", transcript, "TOPIC", "NOTES", false);

		expect(quorum.system).not.toBe(forced.system);
		expect(quorum.system).not.toContain("round cap");
		expect(forced.system).toContain("round cap");
	});

	test("review prompt includes the current report and user steering", () => {
		const messages: TranscriptMessage[] = [
			...transcript,
			{
				id: 3,
				role: "user",
				authorId: null,
				authorName: "You",
				kind: "steer",
				content: "STEER_DIRECTIVE",
				timestamp: 3,
			},
		];
		const pair = reviewPrompt(ada, messages, "TOPIC", "REPORT_BODY", 2);

		expect(pair.prompt).toContain("REPORT_BODY");
		expect(pair.prompt).toContain("USER STEERING");
		expect(pair.prompt).toContain("STEER_DIRECTIVE");
		expect(pair.prompt).toContain("draft v2");
	});

	test("labels a public user answer for every participant", () => {
		const answered: TranscriptMessage[] = [
			...transcript,
			{
				id: 3,
				role: "user",
				authorId: null,
				authorName: "You",
				kind: "answer",
				content: "Question from Ada:\n- Session store: SQLite",
				timestamp: 3,
			},
		];
		const pair = discussantPrompt(ada, [ada, bob], answered, "TOPIC");
		expect(pair.prompt).toContain("[USER ANSWER]");
		expect(pair.prompt).toContain("Question from Ada");
		expect(pair.prompt).toContain("Session store: SQLite");
	});

	test("approval revision prompt asks for a verbatim no-op and omits corrections", () => {
		const pair = approvalRevisionPrompt("Minutes", transcript, "TOPIC", "REPORT_BODY", 2, "Ada", "WRITER_MARKER");

		expect(pair.system).toContain("WRITER_MARKER");
		expect(pair.system).toContain("verbatim");
		expect(pair.system).toContain("strictly necessary");
		expect(pair.prompt).toContain("approved by Ada");
		expect(pair.prompt).toContain("REPORT_BODY");
		expect(pair.prompt).toContain("verbatim");
		expect(pair.prompt).not.toContain("FEEDBACK FROM");
	});

	test("feedback revision prompt keeps the reviewer corrections", () => {
		const pair = revisionPrompt("Minutes", transcript, "TOPIC", "REPORT_BODY", 2, "Ada", "FIX_SECTION_TWO");

		expect(pair.prompt).toContain("FEEDBACK FROM Ada");
		expect(pair.prompt).toContain("FIX_SECTION_TWO");
		expect(pair.system).not.toContain("verbatim");
	});
});
