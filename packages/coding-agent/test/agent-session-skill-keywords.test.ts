import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import { buildInitialMessage } from "@oh-my-pi/pi-coding-agent/cli/initial-message";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { renderWorkflowNotice } from "@oh-my-pi/pi-coding-agent/modes/magic-keywords";
import { submitCliPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "@oh-my-pi/pi-coding-agent/session/messages";
import { refuseFirstPreparation } from "../../agent/test/helpers";
import { recordedUserMessages } from "./helpers/queued-message-fixtures";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

afterEach(() => {
	vi.restoreAllMocks();
});

const h = useSessionHarness();

/** A skill on disk whose body is `body`, as a `/skill:<name>` command. */
async function skillCommand(name: string, body: string, hide = false): Promise<[string, Skill]> {
	const filePath = h.dir.join(name, "SKILL.md");
	await Bun.write(filePath, `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`);
	return [`skill:${name}`, { name, description: name, filePath, baseDir: h.dir.join(name), source: "test", hide }];
}

const cliArgs = (messages: string[]): Args => ({
	messages,
	fileArgs: [],
	unknownFlags: new Map(),
	unrecognizedFlags: [],
	invalidFlagValues: [],
});

// #16506: a CLI prompt's `/skill:<name>` reached the model as literal text.
it("runs a positional CLI /skill:<name> as the skill, even one hidden from the model", async () => {
	const { session, mock } = h.create({ settings: { "compaction.enabled": false } });
	const host = { skillCommands: new Map([await skillCommand("implement", "SKILL BODY 16506", true)]), session };

	await submitCliPrompt(host, "/skill:implement fix HWINFCI-10640");

	const request = JSON.stringify(mock.calls[0].context.messages);
	expect(request).toContain("SKILL BODY 16506");
	expect(request).toContain("fix HWINFCI-10640");
	expect(request).not.toContain("/skill:implement");
	expect(
		session.sessionManager
			.getEntries()
			.some(entry => entry.type === "custom_message" && entry.customType === SKILL_PROMPT_MESSAGE_TYPE),
	).toBe(true);
});

// #22543: first-turn memory recall searched the injected skill body, not what the user asked.
it("recalls memory for a /skill:<name> prompt with the user's args, not the skill body", async () => {
	const queries: string[] = [];
	vi.spyOn(memoryBackend, "resolveMemoryBackend").mockResolvedValue({
		id: "hindsight",
		async start() {},
		async buildDeveloperInstructions() {
			return undefined;
		},
		async clear() {},
		async enqueue() {},
		async beforeAgentStartPrompt(_session, promptText) {
			queries.push(promptText);
			return undefined;
		},
	});
	const { session, mock } = h.create({ settings: { "compaction.enabled": false } });
	const host = { skillCommands: new Map([await skillCommand("triage", "SKILL BODY 22543")]), session };

	await submitCliPrompt(host, "/skill:triage what did we decide about X?");

	expect(JSON.stringify(mock.calls[0].context.messages)).toContain("SKILL BODY 22543");
	expect(queries).toEqual(["/skill:triage what did we decide about X?"]);
});

it("selects a skill only from positional text, passing stdin and @file text to it as context", async () => {
	const { session, mock } = h.create({ settings: { "compaction.enabled": false } });
	const host = {
		skillCommands: new Map([
			await skillCommand("implement", "IMPLEMENT BODY"),
			await skillCommand("review", "REVIEW BODY"),
		]),
		session,
	};
	const fileText = '<file name="notes.md">\nExample: /skill:implement is documented here.\n</file>\n';

	const attached = buildInitialMessage({ parsed: cliArgs(["summarize this"]), fileText });
	await submitCliPrompt(host, attached.initialMessage!, { commandStart: attached.commandStart });
	expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain("IMPLEMENT BODY");

	const explicit = buildInitialMessage({
		parsed: cliArgs(["/skill:review check this"]),
		fileText,
		stdinContent: "Quoted /skill:implement from stdin",
	});
	await submitCliPrompt(host, explicit.initialMessage!, { commandStart: explicit.commandStart });
	const request = JSON.stringify(mock.calls[1].context.messages);
	expect(request).toContain("REVIEW BODY");
	expect(request).toContain("Quoted /skill:implement from stdin");
	expect(request).toContain("check this");
	expect(request).not.toContain("IMPLEMENT BODY");
});

it("authorizes a CLI skill's named secret without persisting its value or wire placeholder", async () => {
	const settings = Settings.isolated({ "compaction.enabled": false, "secrets.enabled": "auto" });
	const dir = h.dir.path();
	const { session, mock } = h.create({ settings, secrets: new SessionSecrets(settings, dir, () => dir, dir) });
	const host = { skillCommands: new Map([await skillCommand("review", "Review the supplied context.")]), session };
	const id = "deploy-key";
	const value = "synthetic-private-deploy-value-71";
	const { placeholder } = await session.registerNamedSecret(id, value);
	const context = "Context from standard input.\n";

	await submitCliPrompt(host, `${context}/skill:review check @s:${id}`, { commandStart: context.length });

	const request = JSON.stringify(mock.calls[0].context.messages);
	expect(request).toContain(context.trim());
	expect(request).toContain(`check ${placeholder}`);
	expect(request).not.toContain(value);
	const entry = session.sessionManager
		.getEntries()
		.find(entry => entry.type === "custom_message" && entry.customType === SKILL_PROMPT_MESSAGE_TYPE);
	expect(entry).toMatchObject({
		details: {
			richText: [{ type: "skill", name: "review" }, " check ", { type: "secret", id }],
			argsRichText: [`${context.trim()}\ncheck `, { type: "secret", id }],
		},
	});
	const stored = JSON.stringify(entry);
	expect(stored).not.toContain(value);
	expect(stored).not.toContain(placeholder);
});

it("injects magic keyword notices and turn budgets from user-authored skill args", async () => {
	const { session, mock } = h.create({
		// Workflowz requires active `task` and `eval` tools.
		tools: [stubTool("task"), stubTool("eval")],
		settings: {
			"compaction.enabled": false,
			"eval.py": false,
			"eval.js": true,
			"eval.workpool.freshAgents": true,
			"eval.tools.enabled": true,
		},
	});
	const skillPath = h.dir.join("deep-research.md");
	const details: SkillPromptDetails = {
		name: "deep-research",
		path: skillPath,
		args: "workflowz +500k! compare these approaches",
		lineCount: 1,
	};
	const content = `Skill body\n\n---\n\nSkill: ${skillPath}\nUser: ${details.args}`;
	await session.promptCustomMessage({
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content,
		display: true,
		details,
		attribution: "user",
	});

	expect(mock.calls).toHaveLength(1);
	const request = JSON.stringify(mock.calls[0].context.messages);
	expect(request).toContain(JSON.stringify(content));
	const notice = renderWorkflowNotice({
		tools: ["task", "eval"],
		scoutAvailable: true,
		evalTools: true,
		py: false,
		js: true,
		freshAgents: true,
		perCallModel: false,
	});
	expect(request).toContain(JSON.stringify(notice).slice(1, -1));
	expect(session.sessionManager.getTurnBudget()).toEqual({ total: 500_000, spent: 0, hard: true });
});

describe("CLI skill origin release authority", () => {
	afterEach(() => vi.restoreAllMocks());

	it("releases a refused cohort once through the CLI custom skill branch", async () => {
		const retained = "retained before CLI skill";
		const marker = "CLI-ORIGIN-SKILL-BODY";
		const { session, mock } = h.create({
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		const host = { skillCommands: new Map([await skillCommand("origin", marker)]), session };
		await session.prompt("seed");
		refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
		await session.followUp(retained);
		await session.waitForIdle();
		expect(recordedUserMessages(session.messages, retained)).toBe(0);

		await submitCliPrompt(host, "/skill:origin inspect");
		await session.waitForIdle();

		expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(marker))).toBe(true);
		expect(recordedUserMessages(session.messages, retained)).toBe(1);
		await session.followUp("later explicit request");
		await session.waitForIdle();
		expect(recordedUserMessages(session.messages, retained)).toBe(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});
});
