import { afterEach, describe, expect, it } from "bun:test";
import { type AgentMessage, agentLoop } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	type CustomMessage,
	convertToLlm,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	sonnet,
	type TestSession,
} from "./helpers/t-agent-session-7";

const REASONING_TEXT = "I have partly reasoned through the implementation and should preserve this.";
// Mechanism tests default to a non-anthropic model: Claude's classifier
// refuses quoted reasoning, so it skips the hidden continuity quote entirely.
const GPT = getBundledModel("openai", "gpt-5.2");

afterEach(disposeTestSessions);

function interrupted(content: AssistantMessage["content"], errorMessage = USER_INTERRUPT_LABEL, model: Model = GPT) {
	const message: AssistantMessage = { ...createAssistantMessage(""), content, stopReason: "aborted", errorMessage };
	return { ...message, api: model.api, provider: model.provider, model: model.id };
}

const thinking = (reasoning = REASONING_TEXT, errorMessage?: string, model?: Model) =>
	interrupted([{ type: "thinking", thinking: reasoning }], errorMessage, model);

const isHidden = (message: AgentMessage): message is CustomMessage =>
	message.role === "custom" && message.customType === INTERRUPTED_THINKING_MESSAGE_TYPE;
const isHiddenEntry = (entry: SessionEntry) =>
	entry.type === "custom_message" && entry.customType === INTERRUPTED_THINKING_MESSAGE_TYPE;
const isAssistantEntry = (entry: SessionEntry) => entry.type === "message" && entry.message.role === "assistant";

describe("convertToLlm empty user-interrupted assistant", () => {
	const empty = interrupted([], USER_INTERRUPT_LABEL, sonnet());
	const requestControls: AssistantMessage["requestControls"] = {
		messageIndex: 0,
		tools: { declared: ["read", "grep"], deferred: [], active: ["read"] },
	};

	it("keeps it with its request controls so the tool control that request sent is replayed", () => {
		expect(convertToLlm([{ ...empty, requestControls }])).toMatchObject([{ role: "assistant", requestControls }]);
	});

	it("still drops it when its request declared no controls", () => {
		expect(convertToLlm([empty])).toEqual([]);
	});
});

describe("AgentSession interrupted thinking persistence", () => {
	async function createSession(model: Model = GPT, extension?: ExtensionFactory): Promise<TestSession> {
		const options = { model, agent: { convertToLlm }, settings: { "advisor.enabled": false, "todo.enabled": false } };
		const harness = extension ? await createExtensionSession(extension, options) : createTestSession(options);
		harness.settings.setModelRole("default", `${model.provider}/${model.id}`);
		return harness;
	}

	/** Resolve once an entry matching `waitFor` is appended to the session branch. */
	function entryAppended(sessionManager: SessionManager, waitFor: (entry: SessionEntry) => boolean): Promise<void> {
		const appended = Promise.withResolvers<void>();
		const previous = sessionManager.onEntryAppended;
		sessionManager.onEntryAppended = entry => {
			previous?.(entry);
			if (!waitFor(entry)) return;
			sessionManager.onEntryAppended = previous;
			appended.resolve();
		};
		return appended.promise;
	}

	function emit({ session }: TestSession, message: AssistantMessage): void {
		session.agent.emitExternalEvent({ type: "message_start", message });
		session.agent.emitExternalEvent({ type: "message_end", message });
	}

	/** Emit `message` and resolve with the agent messages once a `waitFor` entry is persisted. */
	async function emitAssistantEnd(harness: TestSession, message: AssistantMessage, waitFor = isAssistantEntry) {
		const appended = entryAppended(harness.sessionManager, waitFor);
		emit(harness, message);
		await appended;
		return harness.session.agent.state.messages;
	}

	it("retains native thinking on a user-interrupted assistant for replay and demotes a copy into hidden context", async () => {
		const harness = await createSession();
		const message = thinking();
		const messages = await emitAssistantEnd(harness, message, isHiddenEntry);

		expect(messages.find(m => m.role === "assistant")?.content).toEqual(message.content);
		const hidden = messages.find(isHidden);
		const expected = { customType: INTERRUPTED_THINKING_MESSAGE_TYPE, display: false, attribution: "agent" };
		expect(hidden).toMatchObject(expected);
		expect(hidden?.content).toBe(`You were saying this but I interrupted you:\n\`\`\`\n${REASONING_TEXT}\n\`\`\``);
		expect(hidden?.details).toMatchObject({ provider: GPT.provider, model: GPT.id, blockCount: 1 });
		expect(typeof (hidden?.details as { interruptedAt?: unknown } | undefined)?.interruptedAt).toBe("number");

		// Persisted in order: the assistant with its thinking, then the hidden continuity entry.
		const branch = harness.sessionManager.getBranch();
		const [assistantEntry, hiddenEntry] = branch.slice(branch.findIndex(isAssistantEntry));
		expect(assistantEntry).toMatchObject({ message: { content: message.content } });
		expect(hiddenEntry).toMatchObject(expected);
		expect(JSON.stringify(hiddenEntry)).toContain(REASONING_TEXT);

		// The thinking is stripped from the provider request only: the LLM sees the
		// assistant turn without the demoted run, plus the reasoning as a hidden
		// developer continuity turn.
		const llm = convertToLlm(messages, GPT);
		expect(JSON.stringify(llm.find(entry => entry.role === "assistant"))).not.toContain('"thinking"');
		expect(JSON.stringify(llm.filter(entry => entry.role === "developer"))).toContain(REASONING_TEXT);
	});

	it("gates saved continuity by the receiving model, without rewriting warm history", async () => {
		const harness = await createSession();
		const messages = await emitAssistantEnd(harness, thinking(), isHiddenEntry);
		const mock = createMockModel({ handler: { content: ["done"] } });
		for (const reader of [GPT, sonnet(), GPT]) {
			const expected = reader === GPT;
			// Side requests can override the session's model even when its history and caches are unchanged.
			const side = await harness.session.convertMessagesToLlm(messages, undefined, reader);
			expect(JSON.stringify(side).includes(REASONING_TEXT)).toBe(expected);
			// The primary loop can likewise resolve a different model at the request boundary.
			await agentLoop(
				[{ role: "user", content: "continue", timestamp: 3 }],
				{ systemPrompt: [], messages, tools: [] },
				{ model: GPT, getModel: () => reader, convertToLlm },
				undefined,
				mock.stream,
			).result();
			expect(JSON.stringify(mock.calls.at(-1)!.context.messages).includes(REASONING_TEXT)).toBe(expected);
		}
		expect(messages.some(isHidden)).toBe(true);
		expect(harness.sessionManager.getBranch().some(isHiddenEntry)).toBe(true);
	});

	it("skips hidden continuity for a Claude target — reasoning never replays as text", async () => {
		const harness = await createSession(sonnet());
		const message = thinking(REASONING_TEXT, undefined, sonnet());
		const messages = await emitAssistantEnd(harness, message);

		// Thinking stays on the assistant for display/reload; the provider transform
		// drops the unsigned run from replay (pi-ai anthropic-prior-turn-thinking suite).
		expect(messages.find(m => m.role === "assistant")?.content).toEqual(message.content);
		expect(messages.some(isHidden)).toBe(false);
		expect(harness.sessionManager.getBranch().some(isHiddenEntry)).toBe(false);
		// Session-level LLM view carries no text-form echo of the reasoning.
		const echoes = convertToLlm(messages).filter(entry => entry.role !== "assistant");
		expect(JSON.stringify(echoes)).not.toContain(REASONING_TEXT);
	});

	it.each([
		[59, false],
		[60, true],
	])("gates hidden continuity on at least 60 characters of reasoning (%i: %p)", async (length, kept) => {
		const reasoning = "x".repeat(length);
		const harness = await createSession();
		const messages = await emitAssistantEnd(harness, thinking(reasoning), kept ? isHiddenEntry : isAssistantEntry);

		expect(messages.some(isHidden)).toBe(kept);
		// Without continuity nothing replays the reasoning: the thinking-only assistant drops out of the request.
		expect(JSON.stringify(convertToLlm(messages, GPT)).includes(reasoning)).toBe(kept);
	});

	it("makes hidden continuity available in agent state before awaited message_end delivery finishes", async () => {
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const harness = await createSession(GPT, pi => {
			pi.on("message_end", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		const persisted = entryAppended(harness.sessionManager, isHiddenEntry);
		emit(harness, thinking());
		await entered.promise;

		expect(harness.session.agent.state.messages.some(isHidden)).toBe(true);
		release.resolve();
		await persisted;
	});

	it.each([
		["native thinking on non-user aborts", thinking(REASONING_TEXT, "Request was aborted")],
		["user-interrupted text-only assistant content", interrupted([{ type: "text", text: "visible text" }])],
	])("leaves %s unchanged without hidden context", async (_, message) => {
		const harness = await createSession();
		const messages = await emitAssistantEnd(harness, message);

		expect(messages.find(m => m.role === "assistant")?.content).toEqual(message.content);
		expect(messages.some(isHidden)).toBe(false);
		expect(harness.sessionManager.getBranch().some(isHiddenEntry)).toBe(false);
	});
});
