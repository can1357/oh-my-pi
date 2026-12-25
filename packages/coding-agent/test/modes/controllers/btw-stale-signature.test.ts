/**
 * Signed thinking from an earlier aside is bound to the conversation it was written after. Once main
 * advances, replaying it behind the new main messages makes a prefix-binding Claude reject the request
 * (can1357/oh-my-pi#24109).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { btwPromptMessage, runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../../helpers/agent-session-setup";

const TRANSPORTS: Array<{ label: string; api: Api; provider: string; baseUrl: string }> = [
	{
		label: "anthropic-messages",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
	},
	{
		label: "openai-completions gateway",
		api: "openai-completions",
		provider: "litellm",
		baseUrl: "https://gateway.example.com/v1",
	},
];

function claudeModel({ api, provider, baseUrl }: (typeof TRANSPORTS)[number]): Model<Api> {
	return buildModel({
		id: "claude-opus-5-6",
		name: "Claude Opus 5.6",
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	} as ModelSpec<Api>) as Model<Api>;
}

function reply(model: Model<Api>, text: string, signature?: string): AssistantMessage {
	return {
		...createAssistantMessage(text),
		content: [
			...(signature
				? [{ type: "thinking" as const, thinking: `reasoning for ${text}`, thinkingSignature: signature }]
				: []),
			{ type: "text", text },
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
	};
}

const ASIDES = [1, 2, 3].map(n => ({
	question: `Aside question ${n}`,
	answer: `Aside answer ${n}.`,
	signature: `sig-of-aside-${n}-c2lnbmVk`,
}));

describe.each(TRANSPORTS)("/btw replay of signed thinking over $label", transport => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of sessions.splice(0)) await session.dispose();
	});

	/** An aside topic on a live session, keeping its replay the way `BtwController` does. */
	function asideTopic() {
		const model = claudeModel(transport);
		/** Provider request bodies, as the real encoder built them. */
		const bodies: string[] = [];
		let turn = 0;
		const sideStreamFn: StreamFn = async (target, context, options) => {
			// Encode for real and fail the HTTP call, then answer the turn with a signed reply.
			await streamSimple(target, context, {
				...options,
				apiKey: "test-key",
				fetch: async (_url, init) => {
					bodies.push(requestBodyText(init) ?? "");
					return new Response(JSON.stringify({ error: { message: "Request captured" } }), { status: 400 });
				},
			}).result();
			const aside = ASIDES[turn++]!;
			const message = reply(model, aside.answer, aside.signature);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "text_delta", contentIndex: 1, delta: aside.answer, partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["system prompt"],
					tools: [],
					thinkingLevel: ThinkingLevel.High,
					messages: [
						{ role: "user", content: "Main question", timestamp: Date.now() },
						reply(model, "Main answer."),
					],
				},
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.idleEnabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
				authStorage: { usage: { ingestHeaders: () => {} }, oauth: { identity: () => {} } },
				hasLazyRuntimeMetadata: () => false,
				find: () => undefined,
			} as never,
			sideStreamFn,
		});
		sessions.push(session);

		const replay: Message[] = [];
		return {
			/** Ask the next aside and return the request it sent. */
			async ask(): Promise<string> {
				// Keep main messages and asides on distinct milliseconds, as they are in real use.
				await Bun.sleep(2);
				const { question } = ASIDES[turn]!;
				const startedAt = Date.now();
				const { messages } = await runBtwTurn(session, {
					question,
					...(replay.length ? { replay: [...replay] } : {}),
					working: true,
					conversationKey: "btw:topic:0",
					onTextDelta: () => {},
					signal: new AbortController().signal,
				});
				replay.push(btwPromptMessage(question, undefined, { working: true }, startedAt), ...messages);
				return bodies.at(-1)!;
			},
			async advanceMain(): Promise<void> {
				await Bun.sleep(2);
				session.agent.appendMessage({ role: "user", content: "Main moved on", timestamp: Date.now() });
				session.agent.appendMessage(reply(model, "Main moved on indeed."));
			},
		};
	}

	it("drops an earlier aside's signature once main has advanced, keeping its answer", async () => {
		const topic = asideTopic();
		await topic.ask();
		await topic.advanceMain();
		const request = await topic.ask();

		expect(request).toContain("Main moved on");
		expect(request).toContain(ASIDES[0]!.answer);
		expect(request).not.toContain(ASIDES[0]!.signature);
	});

	it("replays an earlier aside's signature while main has not advanced", async () => {
		const topic = asideTopic();
		await topic.ask();
		const request = await topic.ask();

		expect(request).toContain(ASIDES[0]!.signature);
	});

	it("drops only the signatures written before main advanced", async () => {
		const topic = asideTopic();
		await topic.ask();
		await topic.advanceMain();
		await topic.ask();
		const request = await topic.ask();

		expect(request).toContain(ASIDES[0]!.answer);
		expect(request).not.toContain(ASIDES[0]!.signature);
		expect(request).toContain(ASIDES[1]!.signature);
	});
});
