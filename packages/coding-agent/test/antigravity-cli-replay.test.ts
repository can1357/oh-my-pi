import { expect, it } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AgyHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { userMessage, useSessionHarness } from "./helpers/agent-session-8";
import { assistantMessage } from "./helpers/agent-session-9";

const harness = useSessionHarness();

it.each(["tool result", "follow-up", "oversized tool result", "oversized request and result", "compaction disabled"])(
	"respects the Antigravity CLI replay budget: %s",
	async tail => {
		const model = getBundledModel("antigravity-cli", "gemini-4-neon");
		if (!model) throw new Error("Missing bundled Antigravity CLI model");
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
		const { session, sessionManager } = harness.create({
			model,
			messages,
			settings: { "compaction.enabled": tail !== "compaction disabled", "compaction.methodOrder": ["shake"] },
			agent: {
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
