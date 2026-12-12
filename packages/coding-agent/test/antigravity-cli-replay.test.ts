import { expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import type { Message } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AgyHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { DEFAULT_COMPACTION_METHOD_ORDER } from "../src/session/compaction";
import { convertToLlm } from "../src/session/messages";
import { emitTurnEnd, userMessage, useSessionHarness } from "./helpers/agent-session-8";
import { assistantMessage } from "./helpers/agent-session-9";

const harness = useSessionHarness();

const bundled = getBundledModel("antigravity-cli", "gemini-4-neon");
if (!bundled) throw new Error("Missing bundled Antigravity CLI model");
const model = bundled;

function createReplaySession(messages: Message[], settings: Record<string, unknown>) {
	harness.authStorage.keys.setRuntime(model.provider, "test-key");
	const prompts: ContentBlock[][] = [];
	const host = new AgyHost(harness.cwd, {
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
	const { session, sessionManager } = harness.create({
		model,
		messages,
		settings: { "compaction.enabled": true, ...settings },
		agent: {
			convertToLlm: messages => convertToLlm(messages, model),
			streamFn: (model, context) => {
				const stream = new AssistantMessageEventStream();
				const writer = new StepWriter(model, stream);
				void host.step(model, context, {}, writer).catch(async error => {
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
	const warnings: string[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_start") compactions.push(event.action);
		if (event.type === "notice" && event.source === "compaction" && event.level === "warning") {
			warnings.push(event.message);
		}
	});
	return { host, session, prompts, compactions, warnings };
}

it.each(["tool result", "follow-up", "oversized tool result", "oversized request and result", "compaction disabled"])(
	"respects the Antigravity CLI replay budget: %s",
	async tail => {
		const request = tail === "oversized request and result" ? "x".repeat(60_000) : "Inspect both logs";
		const messages: Message[] = [userMessage(request)];
		for (const id of ["old", "recent"]) {
			messages.push(assistantMessage(model, [{ type: "toolCall", id, name: "read", arguments: { path: id } }]), {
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
		if (tail === "follow-up") messages.push(assistantMessage(model, [{ type: "text", text: "Logs inspected" }]));
		const { host, session, prompts, compactions, warnings } = createReplaySession(messages, {
			"compaction.enabled": tail !== "compaction disabled",
			"compaction.methodOrder": ["shake"],
		});
		try {
			if (tail === "follow-up") await session.prompt("Report the findings");
			else await session.agent.continue();
			await session.waitForIdle();
			if (tail !== "tool result" && tail !== "follow-up") {
				const failure = session.getLastAssistantMessage();
				expect(failure?.errorMessage).toContain("conversation replay");
				expect(prompts).toHaveLength(0);
				expect(compactions).toEqual([]);
				expect(failure && AIError.isPayloadRejection(failure)).toBe(tail === "compaction disabled");
				if (tail === "compaction disabled") {
					expect(failure?.errorStatus).toBeUndefined();
					expect(warnings).toHaveLength(1);
					expect(warnings[0]).toContain("history");
					expect(warnings[0]).not.toMatch(/proxy|body limit/i);
				}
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
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		} finally {
			host.close();
		}
	},
);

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

it.each<{ order: string[]; actions: string[] }>([
	{ order: DEFAULT_COMPACTION_METHOD_ORDER, actions: ["snapcompact"] },
	{ order: ["remote", "snapcompact", "handoff", "shake", "soft"], actions: ["snapcompact"] },
	{ order: ["snapcompact"], actions: ["snapcompact"] },
	{ order: ["shake", "soft"], actions: ["shake", "context-full"] },
])("recovers large tool calls in one replay retry with $order", async ({ order, actions }) => {
	const summary = vi
		.spyOn(ai, "completeSimple")
		.mockResolvedValue(assistantMessage(model, [{ type: "text", text: "Log summary" }]));
	const { host, session, prompts, compactions } = createReplaySession(largeHistory(), {
		"compaction.methodOrder": order,
	});
	const steps = vi.spyOn(host, "step");
	const shakeRetries: boolean[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end" && event.action === "shake" && !event.skipped) {
			shakeRetries.push(event.willRetry);
		}
	});
	try {
		await session.prompt("Compare the logs");
		await session.waitForIdle();
		expect(compactions).toEqual(actions);
		expect(steps).toHaveBeenCalledTimes(2);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContainEqual({ type: "text", text: "Compare the logs" });
		if (actions[0] === "snapcompact") {
			expect(prompts[0]!.some(block => block.type === "image")).toBe(true);
			expect(summary).not.toHaveBeenCalled();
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
	vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage(model, [{ type: "text", text: "Log summary" }]));
	const { host, session, prompts, warnings, compactions } = createReplaySession(largeHistory(), {
		"compaction.methodOrder": [method],
		"compaction.keepRecentTokens": 65_000,
	});
	const steps = vi.spyOn(host, "step");
	try {
		await session.prompt("Compare the logs");
		await session.waitForIdle();
		expect(compactions).toEqual([method === "soft" ? "context-full" : "snapcompact"]);
		expect(steps).toHaveBeenCalledTimes(1);
		expect(prompts).toHaveLength(0);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("replay");
	} finally {
		host.close();
	}
});
