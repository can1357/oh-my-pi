import { expect, it, vi } from "bun:test";
import type { Context, Message } from "@oh-my-pi/pi-ai";
import { type Dialect, encodeInbandToolHistory } from "@oh-my-pi/pi-ai/dialect";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as store from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { AgyHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import {
	exceedsReplayTextLimit,
	planTurn,
	transcriptDigest,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { DateCwdReminderInjector } from "../src/session/date-cwd-reminder";
import { convertToLlm, wrapSteeringForModel } from "../src/session/messages";
import { emitTurnEnd, stubTool, userMessage, useSessionHarness } from "./helpers/agent-session-8";
import { assistantMessage } from "./helpers/agent-session-9";
import { toolResult } from "./helpers/tcodingagen25";

const harness = useSessionHarness();

const bundled = getBundledModel("antigravity-cli", "gemini-4-neon");
if (!bundled) throw new Error("Missing bundled Antigravity CLI model");
const model = bundled;

function createReplaySession(
	messages: Message[],
	settings: Record<string, unknown>,
	{
		promptError,
		transformProviderContext,
		dialect,
	}: { promptError?: Error; transformProviderContext?: (context: Context) => Context; dialect?: Dialect } = {},
) {
	harness.authStorage.keys.setRuntime(model.provider, "test-key");
	const prompts: ContentBlock[][] = [];
	const host = new AgyHost({
		startTransport: async options => {
			const exit = Promise.withResolvers<number>();
			return {
				exited: exit.promise,
				close: () => exit.resolve(0),
				connection: {
					signal: new AbortController().signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => ({ sessionId: crypto.randomUUID() }),
					loadSession: async () => ({}),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					cancel: async () => {},
					prompt: async ({ sessionId, prompt }) => {
						prompts.push(prompt);
						if (promptError) throw promptError;
						options.onUpdate({
							sessionId,
							update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued" } },
						});
						return { stopReason: "end_turn" };
					},
				},
			};
		},
	});
	const summary = createMockModel({ handler: { content: ["Log summary"] } });
	const { session, sessionManager } = harness.create({
		model,
		messages,
		tools: dialect ? [stubTool("read")] : undefined,
		settings: { "compaction.enabled": true, ...settings },
		config: { sideStreamFn: summary.stream, transformContext: wrapSteeringForModel },
		agent: {
			dialect,
			transformContext: async messages => wrapSteeringForModel(messages),
			transformProviderContext,
			convertToLlm: messages => convertToLlm(messages, model),
			streamFn: (model, context) => {
				const stream = new AssistantMessageEventStream();
				const writer = new StepWriter(model, stream);
				void host.step(model, context, { geminiDir: harness.cwd }, writer).catch(async error => {
					writer.fail(
						await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id }),
					);
				});
				return stream;
			},
		},
	});
	for (const message of messages) sessionManager.appendMessage(message);
	const compactions: string[] = [];
	const shakeRetries: boolean[] = [];
	const rewriteRetries: boolean[] = [];
	const warnings: string[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_start") compactions.push(event.action);
		if (event.type === "auto_compaction_end" && event.action === "shake" && !event.skipped) {
			shakeRetries.push(event.willRetry);
		}
		if (event.type === "auto_compaction_end" && event.result) rewriteRetries.push(event.willRetry);
		if (event.type === "notice" && event.source === "compaction" && event.level === "warning") {
			warnings.push(event.message);
		}
	});
	return { host, session, prompts, compactions, shakeRetries, rewriteRetries, warnings, summary };
}

function logInspection(tail?: string): Message[] {
	const stopMarked = tail === "stop-marked native call" || tail === "stop-marked GLM call";
	const request = stopMarked || tail === "oversized request and result" ? "x".repeat(60_000) : "Inspect both logs";
	const messages: Message[] = [userMessage(request)];
	for (const id of ["old", "recent"]) {
		const call = assistantMessage(model, [{ type: "toolCall", id, name: "read", arguments: { path: id } }]);
		if (id === "recent" && (stopMarked || tail === "tool result")) call.stopReason = "stop";
		messages.push(call, {
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [
				{
					type: "text",
					text: `${id} log\n`.repeat(id === "recent" && tail === "oversized tool result" ? 15_000 : 9_000),
				},
			],
			isError: false,
			timestamp: Date.now(),
		});
	}
	return messages;
}

it("retries with only the follow-up when shake restores the live conversation", async () => {
	const request = userMessage("x".repeat(90_000));
	const call = assistantMessage(model, [{ type: "toolCall", id: "old", name: "read", arguments: { path: "old" } }]);
	const answer = assistantMessage(model, [{ type: "text", text: "continued" }]);
	const recent = userMessage("more text\n".repeat(9_000));
	const rewritten = toolResult("old", "read", "old log\n".repeat(9_000));
	const { host, session, prompts, compactions, shakeRetries } = createReplaySession(
		[request, call, rewritten, answer, recent, answer],
		{ "compaction.methodOrder": ["shake"] },
	);
	session.providerSessionState.set(`antigravity-acp:${session.sessionId}`, host);
	try {
		const original = [request, call, toolResult("old", "read", "original")];
		for (const messages of [original, [...original, answer, recent]]) {
			await host.step(
				model,
				{ messages },
				{ geminiDir: harness.cwd },
				new StepWriter(model, new AssistantMessageEventStream()),
			);
		}
		const liveId = host.conversationId;
		const followUp = "Check the next file";
		await session.prompt(followUp);
		await session.waitForIdle();
		expect(compactions).toEqual(["shake"]);
		expect(shakeRetries).toEqual([true]);
		expect(host.conversationId).toBe(liveId);
		expect(prompts).toHaveLength(3);
		expect(prompts[2]).toEqual([{ type: "text", text: followUp }]);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	} finally {
		host.close();
	}
});

it("leaves history intact when a pending GLM call and result alone exceed the replay budget", async () => {
	const messages = [
		...logInspection(),
		assistantMessage(model, [
			{ type: "toolCall", id: "pending", name: "read", arguments: { path: "x".repeat(120_000) } },
		]),
		toolResult("pending", "read", "y".repeat(40_000)),
	];
	const { host, session, prompts, compactions } = createReplaySession(
		structuredClone(messages),
		{ "compaction.methodOrder": ["shake"] },
		{ dialect: "glm" },
	);
	try {
		await session.agent.continue();
		await session.waitForIdle();
		expect(compactions).toEqual([]);
		expect(prompts).toHaveLength(0);
		const failure = session.getLastAssistantMessage();
		expect(failure?.errorMessage).toContain("conversation replay");
		expect(failure && AIError.isPayloadRejection(failure)).toBe(false);
		expect(session.agent.state.messages.slice(0, messages.length)).toEqual(messages);
	} finally {
		host.close();
	}
});

it.each(["keeps", "removes"])("restores a GLM checkpoint after shake when the transform %s tools", async action => {
	const inband = action === "keeps";
	const answer = assistantMessage(model, [{ type: "text", text: "Ready" }]);
	const prefix = [
		userMessage("x".repeat(160_000)),
		assistantMessage(model, [{ type: "toolCall", id: "seed", name: "read", arguments: { path: "seed" } }]),
		toolResult("seed", "read", "ok"),
		answer,
	];
	answer.providerPayload = {
		type: "antigravityCli",
		conversationId: crypto.randomUUID(),
		digest: transcriptDigest(inband ? encodeInbandToolHistory(prefix, "glm", [], model) : prefix),
		checkpoint: { steps: 1, generations: 1, executions: 1 },
	};
	const fork = crypto.randomUUID();
	vi.spyOn(store, "locateConversation").mockReturnValue(harness.cwd);
	vi.spyOn(store, "forkConversation").mockReturnValue(fork);
	const { host, session, prompts, compactions, shakeRetries } = createReplaySession(
		[...prefix, ...logInspection()],
		{ "compaction.methodOrder": ["shake"] },
		{
			dialect: "glm",
			transformProviderContext: context => (inband ? context : { ...context, tools: [] }),
		},
	);
	const steps = vi.spyOn(host, "step");
	try {
		await session.agent.continue();
		await session.waitForIdle();
		expect(planTurn(steps.mock.calls[0]![1].messages, undefined).kind).toBe("restore");
		expect(compactions).toEqual(["shake"]);
		expect(shakeRetries).toEqual([true]);
		expect(steps).toHaveBeenCalledTimes(2);
		expect(planTurn(steps.mock.calls[1]![1].messages, undefined).kind).toBe("restore");
		expect(host.conversationId).toBe(fork);
		expect(prompts).toHaveLength(1);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	} finally {
		host.close();
	}
});

it.each(["restore", "over limit"])("sizes a shake retry with the SDK date/cwd reminder: %s", async outcome => {
	const restore = outcome === "restore";
	const fork = crypto.randomUUID();
	const injector = new DateCwdReminderInjector();
	// A long working directory puts the shaken history just over the cap only after injection.
	const cwd = restore ? "/work" : "/work".repeat(600);
	const transformProviderContext = (context: Context) => injector.transform(context, "2026-12-15", cwd);
	const answer = assistantMessage(model, [{ type: "text", text: "Ready" }]);
	const messages = [userMessage("x".repeat(restore ? 60_000 : 49_000)), answer];
	if (restore) {
		const prefix = transformProviderContext({ systemPrompt: ["Test"], messages });
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: crypto.randomUUID(),
			digest: transcriptDigest(prefix.messages),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		vi.spyOn(store, "locateConversation").mockReturnValue(harness.cwd);
		vi.spyOn(store, "forkConversation").mockReturnValue(fork);
	}
	const { host, session, prompts, compactions, shakeRetries } = createReplaySession(
		[...messages, ...logInspection()],
		{ "compaction.methodOrder": ["shake"] },
		{ transformProviderContext },
	);
	const steps = vi.spyOn(host, "step");
	try {
		await session.agent.continue();
		await session.waitForIdle();
		expect(compactions).toEqual(["shake"]);
		expect(shakeRetries).toEqual([restore]);
		if (restore) {
			expect(steps).toHaveBeenCalledTimes(2);
			const retry = steps.mock.calls[1]![1];
			expect(planTurn(retry.messages, undefined).kind).toBe("restore");
			expect(host.conversationId).toBe(fork);
			expect(prompts).toHaveLength(1);
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		} else {
			const raw = await session.convertMessagesToLlm(session.agent.state.messages);
			expect(exceedsReplayTextLimit(raw, model)).toBe(false);
			expect(
				exceedsReplayTextLimit(transformProviderContext({ systemPrompt: ["Test"], messages: raw }).messages, model),
			).toBe(true);
			expect(steps).toHaveBeenCalledTimes(1);
			expect(prompts).toHaveLength(0);
		}
	} finally {
		host.close();
	}
});

it.each([
	"tool result",
	"follow-up",
	"wrapped steering checkpoint",
	"oversized tool result",
	"oversized request and result",
	"stop-marked native call",
	"stop-marked GLM call",
	"compaction disabled",
])("respects the Antigravity CLI replay budget: %s", async tail => {
	const messages: Message[] = [];
	const fork = tail === "wrapped steering checkpoint" ? crypto.randomUUID() : undefined;
	if (fork) {
		const answer = assistantMessage(model, [{ type: "text", text: "Ready" }]);
		messages.push({ ...userMessage("prior context ".repeat(5_000)), steering: true }, answer);
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: crypto.randomUUID(),
			digest: transcriptDigest(convertToLlm(wrapSteeringForModel(messages), model)),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		vi.spyOn(store, "locateConversation").mockReturnValue(harness.cwd);
		vi.spyOn(store, "forkConversation").mockReturnValue(fork);
	}
	messages.push(...logInspection(tail));
	if (tail === "follow-up") messages.push(assistantMessage(model, [{ type: "text", text: "Logs inspected" }]));
	const { host, session, prompts, compactions, warnings } = createReplaySession(
		messages,
		{ "compaction.enabled": tail !== "compaction disabled", "compaction.methodOrder": ["shake"] },
		{ dialect: tail === "stop-marked GLM call" ? "glm" : undefined },
	);
	try {
		if (tail === "follow-up") await session.prompt("Report the findings");
		else await session.agent.continue();
		await session.waitForIdle();
		if (tail !== "tool result" && tail !== "follow-up" && !fork) {
			const failure = session.getLastAssistantMessage();
			expect(failure?.errorMessage).toContain("conversation replay");
			expect(prompts).toHaveLength(0);
			expect(compactions).toEqual([]);
			expect(failure && AIError.isContextOverflow(failure)).toBe(true);
			expect(failure && AIError.isPayloadRejection(failure)).toBe(false);
			expect(failure?.errorStatus).toBeUndefined();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(tail === "compaction disabled" ? "history" : "current request");
			expect(warnings[0]).not.toMatch(/proxy|body limit/i);
			const old = session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "old",
			);
			expect(old?.role === "toolResult" && old.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("old log\n"),
			});
			return;
		}
		expect(compactions).toEqual(["shake"]);
		expect(prompts).toHaveLength(1);
		const text = prompts[0]!.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("Inspect both logs");
		expect(text).not.toContain("old log\n");
		expect(text).toContain("recent log\n");
		if (tail === "follow-up") expect(text).toContain("Report the findings");
		if (fork) {
			expect(host.conversationId).toBe(fork);
			expect(text).not.toContain("prior context");
		}
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	} finally {
		host.close();
	}
});

it("blocks a local replay when shake has no eligible results and keeps the failure out of the next prompt", async () => {
	const { host, session, prompts, compactions, warnings } = createReplaySession(
		[userMessage("Review"), assistantMessage(model, [{ type: "text", text: "x".repeat(160_000) }])],
		{ "compaction.methodOrder": ["shake"] },
	);
	try {
		await session.prompt("Compare");
		await session.waitForIdle();
		expect(compactions).toEqual(["shake"]);
		expect(prompts).toHaveLength(0);
		expect(session.getLastAssistantMessage()?.errorMessage).toContain("conversation replay");
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("replay");
	} finally {
		host.close();
	}
});

it.each([
	{ kind: "ACP body limit", error: new Error("request_too_large: request body exceeds limit") },
	{ kind: "HTTP 413", error: Object.assign(new Error("413 status code (no body)"), { status: 413 }) },
])("does not add frames after an upstream Antigravity $kind with token headroom", async ({ error }) => {
	const messages = [
		userMessage("Review the logs"),
		assistantMessage(model, [{ type: "text", text: "Report: ".repeat(10_000) }]),
		userMessage("What changed?"),
		assistantMessage(model, [{ type: "text", text: "Nothing changed." }]),
	];
	const { host, session, prompts, compactions, warnings } = createReplaySession(
		messages,
		{ "compaction.methodOrder": ["snapcompact"], "compaction.keepRecentTokens": 1_000 },
		{ promptError: error },
	);
	try {
		await session.prompt("Compare the logs");
		await session.waitForIdle();
		expect(compactions).toEqual([]);
		expect(prompts).toHaveLength(1);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("413");
	} finally {
		host.close();
	}
});

function largeHistory(): Message[] {
	const messages: Message[] = [];
	for (const id of ["old", "middle", "recent"]) {
		// Match the 734,819-byte incident and leave enough prose for snapcompact to render frames.
		const report = id === "old" ? "Findings: ".padEnd(85_827, "All checks passed. ") : "";
		messages.push(
			userMessage(`Review ${id} log`),
			assistantMessage(model, [
				{
					type: "toolCall",
					id,
					name: "read",
					arguments: { paths: Array(800).fill(`${id}/${"segment/".repeat(12)}`) },
				},
			]),
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: `${id} line\n`.repeat(12_000) }],
				isError: false,
				timestamp: Date.now(),
			},
			assistantMessage(model, [{ type: "text", text: `${report}Reviewed ${id} log` }]),
		);
	}
	return messages;
}

it.each<{ order: "default" | string[]; actions: string[] }>([
	{ order: "default", actions: ["snapcompact"] },
	{ order: ["snapcompact"], actions: ["snapcompact"] },
	{ order: ["shake", "soft"], actions: ["shake", "context-full"] },
])("recovers large tool calls in one replay retry with $order", async ({ order, actions }) => {
	const { host, session, prompts, compactions, summary, shakeRetries } = createReplaySession(
		largeHistory(),
		order === "default" ? {} : { "compaction.methodOrder": order },
	);
	const steps = vi.spyOn(host, "step");
	try {
		await session.prompt("Compare the logs");
		await session.waitForIdle();
		expect(compactions).toEqual(actions);
		expect(steps).toHaveBeenCalledTimes(2);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContainEqual({ type: "text", text: "Compare the logs" });
		if (actions[0] === "snapcompact") {
			expect(prompts[0]!.some(block => block.type === "image")).toBe(true);
			expect(summary.calls).toHaveLength(0);
		} else {
			expect(shakeRetries).toEqual([false]);
			expect(prompts[0]!.some(block => block.type === "text" && block.text.includes("Log summary"))).toBe(true);
		}
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	} finally {
		host.close();
	}
});

it("does not add frames when Antigravity reports too many images alongside a token overflow", async () => {
	const { host, session, compactions, warnings } = createReplaySession(largeHistory(), {
		"compaction.methodOrder": ["snapcompact"],
	});
	try {
		const failure = assistantMessage(model, [], {
			stopReason: "error",
			errorMessage: "request_too_large: too many images",
		});
		failure.usage = { ...failure.usage, input: model.contextWindow! + 1 };
		failure.errorId = AIError.classifyMessage(failure);
		emitTurnEnd(session.agent, failure);
		await session.waitForIdle();
		expect(compactions).toEqual([]);
		expect(warnings).toHaveLength(1);
	} finally {
		host.close();
	}
});

it.each(["soft", "snapcompact"])("pauses when %s keeps a turn larger than the replay budget", async method => {
	const { host, session, prompts, warnings, compactions, rewriteRetries } = createReplaySession(largeHistory(), {
		"compaction.methodOrder": [method],
		"compaction.keepRecentTokens": 65_000,
	});
	const steps = vi.spyOn(host, "step");
	try {
		await session.prompt("Compare the logs");
		await session.waitForIdle();
		expect(compactions).toEqual([method === "soft" ? "context-full" : "snapcompact"]);
		expect(rewriteRetries).toEqual([false]);
		expect(steps).toHaveBeenCalledTimes(1);
		expect(prompts).toHaveLength(0);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("replay");
	} finally {
		host.close();
	}
});
