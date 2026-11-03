import { beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMagicKeyword, cfgMagicKeywordsEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession magic keyword settings", () => {
	const harness = useSessionHarness();
	beforeAll(() => {
		harness.authStorage.keys.setRuntime("openai-codex", "test-key");
	});

	/** A session with mock tools named `toolNames` and the agent loop stubbed out. */
	function create(toolNames: readonly string[] = ["task", "eval"], modelId = "claude-sonnet-4-5") {
		const created = harness.create({
			model: getBundledModel("anthropic", modelId),
			config: { thinkingLevel: Effort.High },
			tools: toolNames.map(name => ({
				name,
				label: name,
				description: `Mock ${name} tool`,
				parameters: type({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			})),
		});
		return { ...created, promptSpy: vi.spyOn(created.session.agent, "prompt").mockResolvedValue(undefined) };
	}

	/** Prompts `text`; returns the messages queued for the turn. */
	async function promptMessages(
		text: string,
		toolNames?: readonly string[],
		configure?: (settings: Settings) => void,
	): Promise<AgentMessage[]> {
		const { session, settings, promptSpy } = create(toolNames);
		configure?.(settings);
		await session.prompt(text);
		const [messages] = promptSpy.mock.calls[0]!;
		if (!Array.isArray(messages)) throw new Error("Expected the queued turn messages");
		return messages;
	}
	const noticeTypes = (messages: AgentMessage[]) =>
		messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
	const noticeText = (messages: AgentMessage[], customType: string) =>
		JSON.stringify(messages.flatMap(m => (m.role === "custom" && m.customType === customType ? [m.content] : [])));

	it.each([
		["please orchestrate and workflowz this", ["task", "eval"], ["orchestrate-notice", "workflow-notice"]],
		["please workflowz this", [], []],
		["please orchestrate this", [], []],
		["please workflowz this", ["task"], []],
		["jevify this commit", ["task"], []],
		["jevify this commit", ["eval"], ["jevify-notice"]],
	] as const)("%s with tools %j appends notices %j", async (text, toolNames, expected) => {
		expect(noticeTypes(await promptMessages(text, toolNames))).toEqual([...expected]);
	});

	it("appends no notices when magic keywords or the matching per-keyword toggles are off", async () => {
		const disabled = await promptMessages("please workflowz this and ultrathink through it", undefined, s =>
			cfgMagicKeywordsEnabled.set(s, false),
		);
		expect(noticeTypes(disabled)).toEqual([]);
		const toggledOff = await promptMessages("please orchestrate and workflowz this", undefined, s => {
			cfgMagicKeyword.orchestrate.set(s, false);
			cfgMagicKeyword.workflow.set(s, false);
		});
		expect(noticeTypes(toggledOff)).toEqual([]);
	});

	it("tailors notice content to the session's tools and settings and queues it before the user message", async () => {
		const jevify = await promptMessages("jevify this commit", ["eval"]);
		expect(noticeText(jevify, "jevify-notice")).toContain("judge(state, questions)");

		const workflow = await promptMessages("please workflowz this", undefined, s =>
			cfgTaskDisabledAgents.set(s, ["scout"]),
		);
		const notice = noticeText(workflow, "workflow-notice");
		expect(notice.toLowerCase()).not.toContain("scout");
		expect(notice).toContain("Explore inline FIRST");

		const ultrathink = await promptMessages("ultrathink do the thing");
		const noticeIdx = ultrathink.findIndex(m => m.role === "custom" && m.customType === "ultrathink-notice");
		expect(noticeIdx).toBeGreaterThanOrEqual(0);
		expect(noticeIdx).toBeLessThan(ultrathink.findIndex(m => m.role === "user"));
	});

	it("applies magic keyword notices to user-attributed Collab prompts", async () => {
		const { session, promptSpy } = create();
		await session.promptCustomMessage({
			customType: COLLAB_PROMPT_MESSAGE_TYPE,
			content: "orchestrate workflowz review this",
			display: true,
			details: { sender: "guest-1" },
			attribution: "user",
		});
		const messages = promptSpy.mock.calls[0]![0] as AgentMessage[];
		expect(noticeTypes(messages)).toEqual(["orchestrate-notice", "workflow-notice", COLLAB_PROMPT_MESSAGE_TYPE]);
		expect(messages.at(-1)).toMatchObject({
			content: "orchestrate workflowz review this",
			attribution: "user",
			display: true,
		});
	});

	it("does not apply magic keyword notices to agent-attributed Collab prompts", async () => {
		const created = await createMagicKeywordSession(modelRegistry);
		session = created.session;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);

		await session.promptCustomMessage({
			customType: COLLAB_PROMPT_MESSAGE_TYPE,
			content: "orchestrate workflowz review this",
			display: true,
			attribution: "agent",
		});

		const promptMessages = promptSpy.mock.calls[0]![0] as unknown as Array<{ customType?: string }>;
		expect(promptMessages.map(message => message.customType).filter(Boolean)).toEqual([COLLAB_PROMPT_MESSAGE_TYPE]);
	});

	it("does not apply magic keyword notices to unrelated user-attributed custom messages", async () => {
		const created = await createMagicKeywordSession(modelRegistry);
		session = created.session;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);

		await session.promptCustomMessage({
			customType: "unrelated-message",
			content: "orchestrate workflowz review this",
			display: true,
			attribution: "user",
		});

		const promptMessages = promptSpy.mock.calls[0]![0] as unknown as Array<{ customType?: string }>;
		expect(promptMessages.map(message => message.customType).filter(Boolean)).toEqual(["unrelated-message"]);
	});

	it("queues keyword notices with user-attributed Collab steer prompts", async () => {
		const { session } = create();
		session.agent.state.isStreaming = true;
		await session.promptCustomMessage(
			{
				customType: COLLAB_PROMPT_MESSAGE_TYPE,
				content: "orchestrate finish this",
				display: true,
				attribution: "user",
			},
			{ streamingBehavior: "steer" },
		);
		const queued = session.agent.peekSteeringQueue().map(message =>
			message.role === "custom" ? message.customType : message.role,
		);
		expect(queued).toEqual(["orchestrate-notice", COLLAB_PROMPT_MESSAGE_TYPE]);
	});

	it("applies auto thinking to user-attributed Collab prompts", async () => {
		const { session } = create();
		session.setThinkingLevel(AUTO_THINKING);
		await session.promptCustomMessage({
			customType: COLLAB_PROMPT_MESSAGE_TYPE,
			content: "ultrathink through the unsafe refactor",
			display: true,
			attribution: "user",
		});
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.XHigh);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
	});

	it.each([
		["a disabled ultrathink keyword does not force", "claude-sonnet-4-5", "ultrathink the refactor", Effort.Low, 1],
		[
			"chillax resolves to the model floor without classifying",
			"claude-sonnet-5-5",
			"chillax and rename",
			Effort.High,
			0,
		],
	] as const)("%s auto thinking", async (_label, modelId, text, classified, classifierCalls) => {
		const { session, settings } = create([], modelId);
		cfgMagicKeyword.ultrathink.set(settings, false);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(classified);
		session.setThinkingLevel(AUTO_THINKING);

		await session.prompt(text);

		expect(classifierSpy).toHaveBeenCalledTimes(classifierCalls);
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it.each([
		["takes per-message effort", "anthropic", "claude-sonnet-5-5", Effort.Low],
		["takes configuration updates", "openai-codex", "gpt-6-astra", Effort.Low],
		["needs a stable effort", "anthropic", "claude-sonnet-4-5", Effort.High],
	] as const)(
		"a chillax steer mid-turn on a model that %s sets the next request's effort",
		async (_label, provider, id, next) => {
			const { session, mock } = harness.create({
				mock: { responses: [{ content: ["working"] }, { content: ["relaxed"] }] },
				model: getBundledModel(provider, id),
				agent: { convertToLlm },
			});
			session.setThinkingLevel(Effort.High);
			let steered = false;
			session.agent.setOnBeforeYield(async () => {
				if (steered) return;
				steered = true;
				await session.prompt("chillax, just wrap it up", { streamingBehavior: "steer" });
			});

			await session.prompt("refactor the parser");

			expect(mock.calls.map(call => call.options?.reasoning)).toEqual([Effort.High, next]);
			expect(session.thinkingLevel).toBe(next);
		},
	);
});
