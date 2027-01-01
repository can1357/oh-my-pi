import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSessionPromptView,
	formatPromptView,
	type PromptViewInput,
	type PromptViewStyle,
	summarizeToolDescription,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/prompt-view";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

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
	it("prints the current effective prompt, its blocks, tools, history placeholder and input slot in order", () => {
		const text = formatPromptView(BASE);
		expect(text).toContain("Current effective prompt — model acme/gpt-test · 1,234 / 200,000 tokens used (1%)");
		expect(text).toContain("per-turn hooks (before_agent_start) and provider transforms");
		expect(text).toContain("── SYSTEM PROMPT ─ 2 blocks · ~4,812 tokens ──");
		expect(text).toContain("<skills>\nread\nwrite\n</skills>");
		expect(text).toContain(
			"── TOOLS ─ 2 active · schemas are sent as native tool definitions (descriptions shown as one-line summaries) ──",
		);
		expect(text).toContain("  bash — Run a shell command. Longer guidance on the next paragraph.");
		expect(text).toContain("── CHAT HISTORY ─ 42 messages ──");
		expect(text).toContain("Chat history goes here");
		expect(text).toContain("Inspect them with /context");
		expect(text).toContain("── USER INPUT ──");
		expect(text.indexOf("SYSTEM PROMPT")).toBeLessThan(text.indexOf("── TOOLS"));
		expect(text.indexOf("── TOOLS")).toBeLessThan(text.indexOf("CHAT HISTORY"));
		expect(text.indexOf("CHAT HISTORY")).toBeLessThan(text.indexOf("USER INPUT"));
		expect(text).not.toContain("NOT IN THE MODEL'S CONTEXT");
	});

	it("says so when the session has no history yet", () => {
		const text = formatPromptView({ ...BASE, historyCount: 0 });
		expect(text).toContain("── CHAT HISTORY ─ empty ──");
		expect(text).toContain("first request of the session");
	});

	it("lists skills the prompt does not list with their reason", () => {
		const text = formatPromptView({
			...BASE,
			hiddenSkills: [
				{ name: "deep-research", reason: "hidden by skills.manualSkills" },
				{ name: "scratch-notes", reason: "hidden for this session" },
			],
		});
		expect(text).toContain("── NOT IN THE MODEL'S CONTEXT ─ 2 not listed ──");
		expect(text).toContain("Not listed in the system prompt above; still callable with /skill:<name>:");
		expect(text).toContain("  deep-research (hidden by skills.manualSkills)");
		expect(text).toContain("  scratch-notes (hidden for this session)");
	});

	it("handles a session with no active tools or system prompt", () => {
		const text = formatPromptView({ ...BASE, systemPrompt: [], systemTokens: undefined, tools: [] });
		expect(text).toContain("(The system prompt is empty.)");
		expect(text).toContain("── TOOLS ─ none active ──");
		expect(text).toContain("(No tools are active, so the model cannot call any.)");
	});

	it("describes stripped, in-band and server-managed tool schemas without claiming native descriptions", () => {
		const stripped = formatPromptView({ ...BASE, toolSchemas: "stripped" });
		expect(stripped).toContain("descriptions ride in the system prompt; wire specs are sent without them");
		expect(stripped).toContain("  bash");
		expect(stripped).not.toContain("Run a shell command");

		const inBand = formatPromptView({ ...BASE, toolSchemas: "in-band" });
		expect(inBand).toContain("definitions are rendered in-band in the system prompt above");
		expect(inBand).not.toContain("native tool definitions");
		expect(inBand).not.toContain("Run a shell command");

		const managed = formatPromptView({ ...BASE, toolSchemas: "server-managed" });
		expect(managed).toContain("tool schemas are managed by the provider, not carried as prompt context");
		expect(managed).not.toContain("Run a shell command");
	});

	it("shows the converted-history role breakdown when provided", () => {
		const text = formatPromptView({ ...BASE, historyBreakdown: "18 user · 20 assistant · 4 tool results" });
		expect(text).toContain("── CHAT HISTORY ─ 42 messages (18 user · 20 assistant · 4 tool results) ──");
	});

	it("applies the style only to framing, leaving sanitized prompt text unstyled", () => {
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
		expect(text).toContain("You are an AI agent in a harness called oh-my-pi.");
		expect(text).not.toContain("<N>You are an AI agent");
		expect(text).not.toContain("<H>  read");
		expect(text).toContain("<H>Current effective prompt — model acme/gpt-test");
		expect(text).toContain("<N>[Current effective prompt;");
		expect(text).toContain("<H>── SYSTEM PROMPT ─ 2 blocks · ~4,812 tokens ──</H>");
		expect(text).toContain("<N>[Chat history goes here");
		expect(text).toContain("<N>[Your next message goes here");
		expect(text).toContain("<X>  deep-research (hidden by skills.manualSkills)</X>");
		expect(text).toContain("<H>── NOT IN THE MODEL'S CONTEXT ─ 1 not listed ──</H>");
	});

	it("sanitizes control escapes and tabs in prompt-derived text before styling", () => {
		const text = formatPromptView({
			...BASE,
			systemPrompt: ["hello\tworld\x1b[31mred\x1b[2J end"],
			tools: [{ name: "ba\td", description: "de\x1b[31msc\twith tab" }],
			hiddenSkills: [{ name: "sk\x1b[31mill", reason: "reason\twith tab" }],
		});
		expect(text).not.toContain("\x1b");
		expect(text).not.toContain("\t");
		expect(text).toContain("hello");
		expect(text).toContain("world");
		expect(text).toContain("end");
		expect(text).toContain("desc");
		expect(text).toContain("with tab");
	});

	it("collapses whitespace and truncates long tool descriptions", () => {
		expect(summarizeToolDescription("  a\n\n  b  ")).toBe("a b");
		const long = "word ".repeat(40).trim();
		const summary = summarizeToolDescription(long, 40);
		expect(summary.length).toBeLessThanOrEqual(40);
		expect(summary.endsWith("…")).toBe(true);
	});
});

const ISOLATED_SKILL_SETTINGS = {
	"skills.enabled": true,
	"skills.enableClaudeProject": false,
	"skills.enablePiUser": false,
	"skills.enablePiProject": true,
	"skills.enableAgentsUser": false,
	"skills.enableAgentsProject": false,
} as const;

function skillSettings(extra: Record<string, unknown> = {}): Settings {
	return Settings.isolated({ ...ISOLATED_SKILL_SETTINGS, ...extra });
}

function writeSkill(kit: LeanSessionKit, name = "probe-skill"): void {
	const dir = path.join(kit.dir.path(), ".omp", "skills", name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} test skill\n---\nbody\n`);
}

const promptOf = (session: { systemPrompt: readonly string[] }) => session.systemPrompt.join("\n");

describe("/prompt session view", () => {
	it("does not run extension context hooks and counts the hook-free converted history", async () => {
		await using kit = new LeanSessionKit("pi-prompt-view-", { keys: ["openai"] });
		let contextCalls = 0;
		const session = await kit.start({
			settings: skillSettings(),
			extensions: [
				pi => {
					pi.on("context", () => {
						contextCalls++;
						return undefined;
					});
				},
			],
		});
		session.agent.streamFn = createMockModel({ handler: { content: ["Done"] } }).stream;
		await session.prompt("hello");
		// The hook is live on the request path; /prompt's view must not invoke it again.
		await session.convertMessagesToLlm(session.messages);
		const callsBeforeView = contextCalls;
		expect(callsBeforeView).toBeGreaterThan(0);

		const text = await buildSessionPromptView(session);
		expect(contextCalls).toBe(callsBeforeView);
		expect(text).toContain("── CHAT HISTORY ─ 2 messages (1 user · 1 assistant) ──");
	});

	it("derives not-listed skills from the rendered prompt, not from live hide flags", async () => {
		await using kit = new LeanSessionKit("pi-prompt-view-", { keys: ["openai"] });
		writeSkill(kit);
		const session = await kit.start({ settings: skillSettings(), skills: undefined });
		session.agent.streamFn = createMockModel({
			handler: {
				content: ["Done"],
				usage: { input: 10, output: 5, cacheRead: 1000, cacheWrite: 500, totalTokens: 1515 },
			},
		}).stream;
		await session.prompt("hello");
		expect(promptOf(session)).toContain("- probe-skill:");

		// Hidden after the prompt was rendered and sent, then folded: the listing drops it and the
		// view reports it as not listed instead of showing it in both places.
		await session.setSkillHidden("probe-skill", true);
		await session.forceHeadFold();
		expect(promptOf(session)).not.toContain("- probe-skill:");
		const text = await buildSessionPromptView(session);
		expect(text).not.toContain("- probe-skill:");
		expect(text).toContain("── NOT IN THE MODEL'S CONTEXT ─ 1 not listed ──");
		expect(text).toContain("  probe-skill (hidden for this session)");
	});

	it("lists every discovered skill when the prompt has no skills listing (no skill:// reader)", async () => {
		await using kit = new LeanSessionKit("pi-prompt-view-", { keys: ["openai"] });
		writeSkill(kit);
		const session = await kit.start({
			settings: skillSettings(),
			skills: undefined,
			toolNames: ["todo"],
		});
		expect(promptOf(session)).not.toContain("- probe-skill:");
		expect(session.skills.some(skill => skill.name === "probe-skill")).toBe(true);

		const text = await buildSessionPromptView(session);
		expect(text).toContain("── NOT IN THE MODEL'S CONTEXT ─ 1 not listed ──");
		expect(text).toContain("  probe-skill (no skills listing in this prompt (skillful off, or no active skill:// reader))");
	});

	it("reports the in-band tool mode under an owned text-call dialect", async () => {
		await using kit = new LeanSessionKit("pi-prompt-view-", { keys: ["openai"] });
		const base = getBundledModel("openai", "gpt-4o-mini");
		const model = { ...base, provider: "test-provider", id: "glm-dialect-test" };
		const session = await kit.start({
			model,
			settings: skillSettings({ "tools.format": "glm", "tools.textToolCalls": true }),
		});
		expect(session.agent.prunesToolDescriptions(model)).toBe(false);
		expect(session.agent.normalizedTools()).toHaveLength(0);

		const text = await buildSessionPromptView(session);
		expect(text).toContain("definitions are rendered in-band in the system prompt above");
		expect(text).not.toContain("native tool definitions");
	});

	it("shows the active tools of a default native-tool session", async () => {
		await using kit = new LeanSessionKit("pi-prompt-view-", { keys: ["openai"] });
		const session = await kit.start({ settings: skillSettings() });
		const text = await buildSessionPromptView(session);
		expect(text).toContain("schemas are sent as native tool definitions");
		expect(text).toContain("  read — ");
	});
});
