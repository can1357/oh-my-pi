import { expect, it, vi } from "bun:test";
import { type AssistantMessage, Effort, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { InteractionsRequest } from "@oh-my-pi/pi-ai/providers/google-interactions";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { until } from "./helpers/fake-clock";

// A stream that died after the reply's text rendered used to end the session on the stall
// error: replay would duplicate the shown text and there was no tool call to resume from.
// The session must keep the partial turn and continue after it.
const h = useSessionHarness({ anthropic: "test-key", "google-ai-ultra": "test-key" });

it("continues after committed text instead of stopping on a text-only stream stall", async () => {
	const { session, mock } = h.create({
		mock: {
			responses: [
				{
					content: ["Here is the first half of the answ"],
					stopReason: "error",
					errorMessage: "Anthropic stream stalled while waiting for the next event",
				},
				{ content: ["er, and the second half."], stopReason: "stop" },
			],
		},
		settings: { "compaction.enabled": false, "retry.enabled": true },
	});
	session.subscribe(() => {});

	await session.prompt("explain it");
	await session.waitForIdle();

	expect(mock.calls.length).toBe(2);
	const resumed = mock.calls[1]!.context.messages;
	const partial = resumed.findLast(message => message.role === "assistant") as AssistantMessage;
	expect(partial.content).toContainEqual({ type: "text", text: "Here is the first half of the answ" });
	expect(JSON.stringify(resumed.at(-1))).toContain("Continue exactly where it stopped");
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		stopReason: "stop",
		content: expect.arrayContaining([{ type: "text", text: "er, and the second half." }]),
	});
});

it("continues after a quiet Google AI Ultra response without replaying streamed text or unfinished tools", async () => {
	const model = getBundledModel("google-ai-ultra", "gemini-4-neon");
	if (!model) throw new Error("Expected bundled Google AI Ultra Gemini 4 Neon");
	const frame = (eventType: string, payload: Record<string, unknown>) =>
		`event: ${eventType}\ndata: ${JSON.stringify({ ...payload, event_type: eventType })}\n\n`;
	const textDelta = (text: string) => frame("step.delta", { index: 0, delta: { type: "text", text } });
	const partialText = "I found the file.";
	const responseHeaders = { "content-type": "text/event-stream" };
	const requests: InteractionsRequest[] = [];
	let bodyCancelled = false;
	let sendComment: (() => void) | undefined;
	let commentSent = false;
	let quiet = false;
	const fetch: FetchImpl = async (_input, init) => {
		requests.push(JSON.parse(String(init?.body)));
		if (requests.length > 1) {
			return new Response(
				textDelta("Here is the rest.") + frame("interaction.completed", { interaction: { status: "completed" } }),
				{ headers: responseHeaders },
			);
		}
		const encoder = new TextEncoder();
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(
							textDelta(partialText) +
								frame("step.stop", { index: 0 }) +
								frame("step.start", {
									index: 1,
									step: { type: "function_call", id: "pending", name: "write" },
								}) +
								frame("step.delta", {
									index: 1,
									delta: { type: "arguments_delta", arguments: '{"path":"src/' },
								}),
						),
					);
					sendComment = () => {
						commentSent = true;
						controller.enqueue(encoder.encode(": keep-alive\n\n"));
					};
				},
				// Asked for more after the comment: the client has read everything this response will ever send.
				pull() {
					quiet = commentSent;
				},
				cancel() {
					bodyCancelled = true;
				},
			}),
			{ headers: responseHeaders },
		);
	};
	let toolExecutions = 0;
	const idleTimeoutSeconds = 60;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"providers.streamFirstEventTimeoutSeconds": 120,
		"providers.streamIdleTimeoutSeconds": idleTimeoutSeconds,
		"retry.baseDelayMs": 1,
	});
	const { session } = h.create({
		model,
		tools: [
			stubTool("write", async () => {
				toolExecutions++;
				return { content: [{ type: "text", text: "wrote" }] };
			}),
		],
		streamFn: createSettingsAwareStreamFn(settings, (selectedModel, context, options) =>
			streamSimple(selectedModel, context, {
				...options,
				apiKey: "test-key",
				fetch,
			}),
		),
		settings,
	});
	session.setThinkingLevel(Effort.XHigh);
	const failures: AssistantMessage[] = [];
	session.subscribe(event => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta") sendComment?.();
		if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
			failures.push(event.message);
		}
	});

	vi.useFakeTimers();
	try {
		let settled = false;
		const turn = session
			.prompt("Explain what you found")
			.then(() => session.waitForIdle())
			.finally(() => {
				settled = true;
			});
		// The clock stands still except for the one quiet stretch, so no watchdog can cut the healthy continuation.
		// Advancing by zero only releases the agent's zero-delay sleep before each request.
		const untilFrozen = (condition: () => boolean, what: string) =>
			until(() => {
				vi.advanceTimersByTime(0);
				return condition();
			}, what);
		await untilFrozen(() => quiet || settled, "the first response going quiet");
		expect(settled).toBe(false);
		vi.advanceTimersByTime(idleTimeoutSeconds * 1000);
		await untilFrozen(() => settled, "the continued turn");
		await turn;
	} finally {
		vi.useRealTimers();
	}

	expect(bodyCancelled).toBe(true);
	expect(failures).toHaveLength(1);
	expect(failures[0]?.errorMessage).toContain("stalled while waiting for the next event");
	expect(AIError.retriable(failures[0]?.errorId)).toBe(true);
	expect(toolExecutions).toBe(0);
	expect(requests).toHaveLength(2);
	const continuation = requests[1]!.input;
	expect(continuation.slice(-2)).toEqual([
		{ type: "model_output", content: [{ type: "text", text: partialText }] },
		expect.objectContaining({
			type: "user_input",
			content: expect.arrayContaining([{ type: "text", text: expect.stringMatching(/\S/) }]),
		}),
	]);
	expect(continuation.some(step => step.type === "function_call" || step.type === "function_result")).toBe(false);
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		stopReason: "stop",
		content: expect.arrayContaining([{ type: "text", text: "Here is the rest." }]),
	});
});
