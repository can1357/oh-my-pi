import { describe, expect, it } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	buildSessionPromptView,
	formatPromptView,
	summarizeToolDescription,
	type PromptViewInput,
	type PromptViewStyle,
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

	it("applies the style only to framing, leaving prompt text unstyled", () => {
		const style: PromptViewStyle = {
			heading: text => `<H>${text}</H>`,
			note: text => `<N>${text}</N>`,
			hidden: text => `<X>${text}</X>`,
		};
		const text = formatPromptView(
			{
				...BASE,
				hiddenSkills: [{ name: "deep-research", reason: "hidden by skills.manualSkills" }],
			},
			style,
		);
		// Real prompt content stays plain.
		expect(text).toContain("You are an AI agent in a harness called oh-my-pi.");
		expect(text).not.toContain("<N>You are an AI agent");
		expect(text).not.toContain("<H>  read");
		// Framing is styled: headings, placeholders, hidden-skills section.
		expect(text).toContain("<H>── SYSTEM PROMPT ─ 2 blocks · ~4,812 tokens ──</H>");
		expect(text).toContain("<N>[Chat history goes here");
		expect(text).toContain("<N>[Your next message goes here");
		expect(text).toContain("<X>  deep-research (hidden by skills.manualSkills)</X>");
		expect(text).toContain("<H>── NOT IN THE MODEL'S CONTEXT");
	});

	it("shows the converted-history role breakdown when provided", () => {
		const text = formatPromptView({ ...BASE, historyBreakdown: "18 user · 20 assistant · 4 tool results" });
		expect(text).toContain("── CHAT HISTORY ─ 42 messages (18 user · 20 assistant · 4 tool results) ──");
	});

	it("describes stripped and server-managed tool schemas without claiming native descriptions", () => {
		const stripped = formatPromptView({ ...BASE, toolSchemas: "stripped" });
		expect(stripped).toContain("descriptions ride in the system prompt; wire specs are sent without them");
		expect(stripped).toContain("  bash");
		expect(stripped).not.toContain("Run a shell command");

		const managed = formatPromptView({ ...BASE, toolSchemas: "server-managed" });
		expect(managed).toContain("tool schemas are managed by the provider, not carried as prompt context");
		expect(managed).not.toContain("Run a shell command");
	});
});

describe("/prompt session builder accuracy", () => {
	function fakeSession(overrides: {
		model?: Record<string, unknown>;
		prunesToolDescriptions?: boolean;
		llmMessages?: Array<{ role: string }>;
	}) {
		return {
			systemPrompt: ["SYS PROMPT"],
			messages: Array.from({ length: 9 }, () => ({ role: "user" })),
			skills: [],
			hiddenSkillNames: new Set<string>(),
			skillsSettings: undefined,
			getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
			convertMessagesToLlm: async () => overrides.llmMessages ?? [],
			model: { provider: "acme", id: "m", ...overrides.model },
			agent: {
				tokenizer: { countTokens: () => 12 },
				state: { tools: [{ name: "read", description: "Read files" }] },
				prunesToolDescriptions: () => overrides.prunesToolDescriptions ?? false,
			},
		} as unknown as AgentSession;
	}

	it("counts the converted LLM messages, not the stored transcript", async () => {
		const session = fakeSession({
			llmMessages: [{ role: "user" }, { role: "assistant" }, { role: "toolResult" }, { role: "toolResult" }],
		});
		const text = await buildSessionPromptView(session);
		expect(text).toContain("── CHAT HISTORY ─ 4 messages (1 user · 1 assistant · 2 tool results) ──");
		expect(text).not.toContain("9 messages");
	});

	it("uses the model's tool schema mode", async () => {
		const stripped = await buildSessionPromptView(
			fakeSession({ prunesToolDescriptions: true, llmMessages: [{ role: "user" }] }),
		);
		expect(stripped).toContain("wire specs are sent without them");
		expect(stripped).not.toContain("Read files");

		const managed = await buildSessionPromptView(
			fakeSession({ model: { toolSchemasInContext: false }, llmMessages: [{ role: "user" }] }),
		);
		expect(managed).toContain("managed by the provider");
		expect(managed).not.toContain("Read files");

		const native = await buildSessionPromptView(fakeSession({ llmMessages: [{ role: "user" }] }));
		expect(native).toContain("schemas are sent as native tool definitions");
		expect(native).toContain("  read — Read files");
	});
});
