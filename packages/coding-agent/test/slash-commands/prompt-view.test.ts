import { describe, expect, it } from "bun:test";
import {
	formatPromptView,
	summarizeToolDescription,
	type PromptViewInput,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/prompt-view";

const BASE: PromptViewInput = {
	modelLabel: "acme/gpt-test",
	contextLabel: "1,234 / 200,000 tokens used (1%)",
	systemPrompt: ["You are an AI agent in a harness called oh-my-pi.", "<skills>\nread\nwrite\n</skills>"],
	systemTokens: 4_812,
	tools: [
		{ name: "read", description: "Read a file from disk." },
		{ name: "bash", description: "Run a shell command.\n\nLonger guidance on the next paragraph." },
	],
	historyCount: 42,
	hiddenSkills: [],
};

describe("/prompt view formatter", () => {
	it("prints the system prompt blocks exactly, then tools, history placeholder and the input slot", () => {
		const text = formatPromptView(BASE);
		expect(text).toContain(
			"What the model reads on its next request — model acme/gpt-test · 1,234 / 200,000 tokens used (1%)",
		);
		expect(text).toContain("── SYSTEM PROMPT ─ 2 blocks · ~4,812 tokens ──");
		expect(text).toContain("<skills>\nread\nwrite\n</skills>");
		expect(text).toContain("── TOOLS ─ 2 active · schemas are sent as native tool definitions ──");
		expect(text).toContain("  bash — Run a shell command. Longer guidance on the next paragraph.");
		expect(text).toContain("── CHAT HISTORY ─ 42 messages ──");
		expect(text).toContain("Chat history goes here");
		expect(text).toContain("Inspect them with /context");
		expect(text).toContain("── USER INPUT ──");
		// Section order: system prompt before tools before history before the input slot.
		expect(text.indexOf("SYSTEM PROMPT")).toBeLessThan(text.indexOf("TOOLS"));
		expect(text.indexOf("TOOLS")).toBeLessThan(text.indexOf("CHAT HISTORY"));
		expect(text.indexOf("CHAT HISTORY")).toBeLessThan(text.indexOf("USER INPUT"));
		// The hidden-skills section only appears when something is hidden.
		expect(text).not.toContain("NOT IN THE MODEL'S CONTEXT");
	});

	it("says so when the session has no history yet", () => {
		const text = formatPromptView({ ...BASE, historyCount: 0 });
		expect(text).toContain("── CHAT HISTORY ─ empty ──");
		expect(text).toContain("first request of the session");
	});

	it("lists hidden skills with their reason", () => {
		const text = formatPromptView({
			...BASE,
			hiddenSkills: [
				{ name: "deep-research", reason: "hidden by skills.manualSkills" },
				{ name: "scratch-notes", reason: "hidden for this session" },
			],
		});
		expect(text).toContain("── NOT IN THE MODEL'S CONTEXT ─ 2 hidden skills ──");
		expect(text).toContain("  deep-research (hidden by skills.manualSkills)");
		expect(text).toContain("  scratch-notes (hidden for this session)");
	});

	it("handles a session with no active tools or system prompt", () => {
		const text = formatPromptView({ ...BASE, systemPrompt: [], systemTokens: undefined, tools: [] });
		expect(text).toContain("(The system prompt is empty.)");
		expect(text).toContain("── TOOLS ─ none active ──");
		expect(text).toContain("(No tools are active, so the model cannot call any.)");
		expect(text).not.toContain("~");
	});

	it("collapses whitespace and truncates long tool descriptions", () => {
		expect(summarizeToolDescription("  a\n\n  b  ")).toBe("a b");
		const long = "word ".repeat(40).trim();
		const summary = summarizeToolDescription(long, 40);
		expect(summary.length).toBeLessThanOrEqual(40);
		expect(summary.endsWith("…")).toBe(true);
	});
});
