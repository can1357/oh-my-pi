import { expect, it, vi } from "bun:test";
import { type AssistantMessage, Effort, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { InteractionsRequest } from "@oh-my-pi/pi-ai/providers/google-interactions";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

// A stream that died after the reply's text rendered used to end the session on the stall
// error: replay would duplicate the shown text and there was no tool call to resume from.
// The session must keep the partial turn and continue after it.
const h = useSessionHarness({ anthropic: "test-key", "google-ai-ultra": "test-key", openai: "local-test-key" });

it("continues after committed text instead of stopping on a text-only stream stall", async () => {
	const { session, mock } = h.create({
		mock: {
			responses: [
				{
					content: ["Here is the first half of the answ"],
					stopReason: "error",
					// The raw transport diagnostic observed from a websocket that
					// dropped mid-response (e.g. Responses `stream_incomplete`).
					errorMessage: "stream_incomplete",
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
	expect(resumed.at(-1)?.role).toBe("developer");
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
					sendComment = () => controller.enqueue(encoder.encode(": keep-alive\n\n"));
				},
				cancel() {
					bodyCancelled = true;
				},
			}),
			{ headers: responseHeaders },
		);
	};
	let toolExecutions = 0;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"providers.streamFirstEventTimeoutSeconds": 2,
		"providers.streamIdleTimeoutSeconds": 0.1,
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

	await session.prompt("Explain what you found");
	await session.waitForIdle();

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

// Committed-text stream-stall continuations are paced on the real session
// scheduler (2s, 5s, 15s, 30s, 60s per prompt). These tests drive the real
// scheduling owner under a fake clock: each continuation fires only after
// its wait elapses, and abort or conversation reset drops it entirely.
const STALL_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const PUMP_STEP_MS = 25;
// Preserve an event-loop yield before fake timers replace timer functions.
const yieldEventLoop = globalThis.setImmediate;

function streamStallResponse(text: string): MockResponse {
	return { content: [text], stopReason: "error", errorMessage: "stream_incomplete" };
}

async function pumpUntil(check: () => boolean, label: string): Promise<void> {
	for (let i = 0; i < 20_000; i++) {
		if (check()) return;
		vi.advanceTimersByTime(PUMP_STEP_MS);
		const { promise, resolve } = Promise.withResolvers<void>();
		yieldEventLoop(resolve);
		await promise;
	}
	throw new Error(`timed out waiting for ${label}`);
}

function createTrackedSession(responses: MockResponse[]) {
	const mock = createMockModel({ responses });
	const callTimes: number[] = [];
	const created = h.create({
		streamFn: (context, options) => {
			callTimes.push(Date.now());
			return mock.stream(context, options);
		},
		settings: { "compaction.enabled": false, "retry.enabled": true },
	});
	created.session.subscribe(() => {});
	return { session: created.session, callTimes };
}

it("paces successive continuations at 2s, 5s, 15s, 30s, 60s and then stops", async () => {
	vi.useFakeTimers();
	let activeSession: AgentSession | undefined;
	try {
		const { session: created, callTimes } = createTrackedSession([
			streamStallResponse("Here is the first half of the answ"),
			streamStallResponse("Still cut off one"),
			streamStallResponse("Still cut off two"),
			streamStallResponse("Still cut off three"),
			streamStallResponse("Still cut off four"),
			streamStallResponse("Still cut off five"),
		]);
		activeSession = created;
		const retryStarts: Array<{ attempt: number; maxAttempts: number; delayMs: number }> = [];
		const retryEnds: Array<{ attempt: number; success: boolean }> = [];
		created.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retryStarts.push({ attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs });
			} else if (event.type === "auto_retry_end") {
				retryEnds.push({ attempt: event.attempt, success: event.success });
			}
		});

		let settled = false;
		const promptDone = created.prompt("explain it");
		promptDone.then(
			() => (settled = true),
			() => (settled = true),
		);

		await pumpUntil(() => callTimes.length === 1, "first stalled turn");
		for (const [index, delayMs] of STALL_DELAYS_MS.entries()) {
			await pumpUntil(() => callTimes.length === index + 2, `continuation ${index + 2}`);
			const elapsed = callTimes[index + 1]! - callTimes[index]!;
			expect(elapsed).toBeGreaterThanOrEqual(delayMs - PUMP_STEP_MS);
			expect(elapsed).toBeLessThan(delayMs + 2_000);
		}
		// The sixth stall exhausted the per-prompt continuation budget: the
		// turn ends and no seventh attempt is made.
		await pumpUntil(() => settled, "prompt settlement");
		expect(callTimes.length).toBe(6);
		expect(retryStarts).toEqual(
			STALL_DELAYS_MS.map((delayMs, index) => ({ attempt: index + 1, maxAttempts: 5, delayMs })),
		);
		expect(retryEnds).toEqual(STALL_DELAYS_MS.map((_, index) => ({ attempt: index + 1, success: true })));
	} finally {
		await activeSession?.abort();
		vi.useRealTimers();
	}
});

it("does not continue when the run is aborted during the pacing wait", async () => {
	vi.useFakeTimers();
	let activeSession: AgentSession | undefined;
	try {
		const { session: created, callTimes } = createTrackedSession([
			streamStallResponse("Here is the first half of the answ"),
			{ content: ["never reached"], stopReason: "stop" },
		]);
		activeSession = created;
		const retryEnds: Array<{ attempt: number; success: boolean }> = [];
		created.subscribe(event => {
			if (event.type === "auto_retry_end") retryEnds.push({ attempt: event.attempt, success: event.success });
		});

		let settled = false;
		const promptDone = created.prompt("explain it");
		promptDone.then(
			() => (settled = true),
			() => (settled = true),
		);
		await pumpUntil(() => callTimes.length === 1 && !created.agent.state.isStreaming, "scheduled continuation");

		let aborted = false;
		created.abort().then(
			() => (aborted = true),
			() => (aborted = true),
		);
		await pumpUntil(() => aborted && settled, "abort settlement");
		vi.advanceTimersByTime(600_000);
		for (let tick = 0; tick < 100; tick++) await Promise.resolve();
		expect(callTimes.length).toBe(1);
		expect(retryEnds).toEqual([{ attempt: 1, success: false }]);
		// The resume reminder is appended only when the continuation starts, so a
		// cancelled wait leaves no stale instruction for the next prompt.
		expect(created.agent.state.messages.some(message => message.role === "developer")).toBe(false);
	} finally {
		await activeSession?.abort();
		vi.useRealTimers();
	}
});

it("drops the pending continuation when the conversation resets mid-wait", async () => {
	vi.useFakeTimers();
	let activeSession: AgentSession | undefined;
	try {
		const { session: created, callTimes } = createTrackedSession([
			streamStallResponse("Here is the first half of the answ"),
			{ content: ["never reached"], stopReason: "stop" },
		]);
		activeSession = created;

		let settled = false;
		// Drive the same core consumer without a logical prompt in flight, so
		// the public conversation reset is admitted during the scheduled wait.
		const promptDone = created.agent.prompt("explain it");
		promptDone.then(
			() => (settled = true),
			() => (settled = true),
		);
		await pumpUntil(() => settled, "scheduled continuation");

		let reset = false;
		created.resetSessionContext().then(
			() => (reset = true),
			() => (reset = true),
		);
		await pumpUntil(() => reset, "reset settlement");
		vi.advanceTimersByTime(600_000);
		for (let tick = 0; tick < 100; tick++) await Promise.resolve();
		expect(callTimes.length).toBe(1);
		// The resume reminder is appended only when the continuation starts, so a
		// cancelled wait leaves no stale instruction for the next prompt.
		expect(created.agent.state.messages.some(message => message.role === "developer")).toBe(false);
	} finally {
		await activeSession?.abort();
		vi.useRealTimers();
	}
});

it("skips beforeContinue without appending a reminder when a busy wait ends skipped", async () => {
	vi.useFakeTimers();
	let activeSession: AgentSession | undefined;
	try {
		const releaseBusy = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				streamStallResponse("Here is the first half of the answ"),
				{ content: ["overlapping run"], stopReason: "stop" },
				{ content: ["never reached"], stopReason: "stop" },
			],
		});
		const callTimes: number[] = [];
		const created = h.create({
			streamFn: (context, options) => {
				const callIndex = callTimes.length;
				callTimes.push(Date.now());
				if (callIndex === 1) {
					const out = createAssistantMessageEventStream();
					void (async () => {
						await releaseBusy.promise;
						for await (const event of mock.stream(context, options)) {
							out.push(event);
						}
						out.end();
					})();
					return out;
				}
				return mock.stream(context, options);
			},
			settings: { "compaction.enabled": false, "retry.enabled": true },
		}).session;
		activeSession = created;
		const retryEnds: Array<{ attempt: number; success: boolean }> = [];
		created.subscribe(event => {
			if (event.type === "auto_retry_end") retryEnds.push({ attempt: event.attempt, success: event.success });
		});

		let firstSettled = false;
		created.agent.prompt("explain it").then(
			() => (firstSettled = true),
			() => (firstSettled = true),
		);
		await pumpUntil(() => firstSettled && callTimes.length === 1, "first stalled turn");

		// Start an overlapping run before the 2s pacing wait fires so the
		// continuation hits AgentBusyError and waits for idle.
		let busySettled = false;
		created.agent.prompt("overlapping").then(
			() => (busySettled = true),
			() => (busySettled = true),
		);
		await pumpUntil(() => callTimes.length === 2 && created.agent.state.isStreaming, "busy run started");

		// Let the 2s pacing delay expire while the overlapping run still holds the agent.
		vi.advanceTimersByTime(2_100);
		for (let tick = 0; tick < 50; tick++) await Promise.resolve();
		expect(created.agent.state.messages.some(message => message.role === "developer")).toBe(false);

		// Abort while the overlapping run finishes so the busy-wait revalidation skips.
		releaseBusy.resolve();
		let aborted = false;
		created.abort().then(
			() => (aborted = true),
			() => (aborted = true),
		);
		await pumpUntil(() => aborted && busySettled, "busy abort settlement");
		vi.advanceTimersByTime(60_000);
		for (let tick = 0; tick < 50; tick++) await Promise.resolve();
		expect(callTimes.length).toBe(2);
		expect(created.agent.state.messages.some(message => message.role === "developer")).toBe(false);
		expect(retryEnds).toEqual([{ attempt: 1, success: false }]);
	} finally {
		await activeSession?.abort();
		vi.useRealTimers();
	}
});

it("keeps the committed-text sequence across a generic empty-stream retry", async () => {
	vi.useFakeTimers();
	let activeSession: AgentSession | undefined;
	try {
		const { session: created, callTimes } = createTrackedSession([
			streamStallResponse("Committed partial answer"),
			{ content: [], stopReason: "error", errorMessage: "stream_incomplete" },
			streamStallResponse("More committed partial answer"),
			{ content: ["Completed answer"], stopReason: "stop" },
		]);
		activeSession = created;
		let genericRetries = 0;
		const pacedDelays: number[] = [];
		const retryEnds: Array<{ attempt: number; success: boolean }> = [];
		created.subscribe(event => {
			if (event.type === "auto_retry_start") {
				if (STALL_DELAYS_MS.includes(event.delayMs)) pacedDelays.push(event.delayMs);
				else genericRetries++;
			} else if (event.type === "auto_retry_end") {
				retryEnds.push({ attempt: event.attempt, success: event.success });
			}
		});
		let settled = false;
		const promptDone = created.prompt("explain it");
		promptDone.then(() => {
			settled = true;
		});
		await pumpUntil(() => callTimes.length === 4 && settled, "alternating recovery settlement");
		expect(genericRetries).toBe(1);
		expect(pacedDelays).toEqual([2_000, 5_000]);
		// Both paced waits and the generic empty-stream retry close cleanly.
		expect(retryEnds).toEqual([
			{ attempt: 1, success: true },
			{ attempt: 2, success: true },
			{ attempt: 1, success: true },
		]);
		expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(2_000 - PUMP_STEP_MS);
		expect(callTimes[3]! - callTimes[2]!).toBeGreaterThanOrEqual(5_000 - PUMP_STEP_MS);
		expect(callTimes[3]! - callTimes[2]!).toBeLessThan(7_000);
	} finally {
		await activeSession?.abort();
		vi.useRealTimers();
	}
});

it("recovers committed text from a structured local Responses stream_incomplete event", async () => {
	const requests: string[] = [];
	const requestTimes: number[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			requests.push(await request.text());
			requestTimes.push(Date.now());
			const first = requests.length === 1;
			const events = [
				{ type: "response.created", response: { id: `resp_${requests.length}`, status: "in_progress" } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "message", id: "msg_local", role: "assistant", status: "in_progress", content: [] },
				},
				{
					type: "response.output_text.delta",
					output_index: 0,
					item_id: "msg_local",
					delta: first ? "Partial answer" : "Completed answer",
				},
				...(first
					? [{ type: "error", code: "stream_incomplete", message: "Upstream connection ended" }]
					: [
							{
								type: "response.output_item.done",
								output_index: 0,
								item: {
									type: "message",
									id: "msg_local",
									role: "assistant",
									status: "completed",
									content: [{ type: "output_text", text: "Completed answer" }],
								},
							},
							{
								type: "response.completed",
								response: {
									id: "resp_2",
									status: "completed",
									usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
								},
							},
						]),
			];
			return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	vi.useFakeTimers();
	let activeSession: AgentSession | undefined;
	try {
		const model = buildModel({
			api: "openai-responses",
			provider: "openai",
			id: "local-responses-test",
			name: "Local Responses Test",
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			contextWindow: 200_000,
			maxTokens: 8192,
			input: ["text"],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const { session: created, agent } = h.create({
			model,
			streamFn: streamSimple,
			agent: { getApiKey: () => "local-test-key" },
			settings: { "compaction.enabled": false, "retry.enabled": true },
		});
		activeSession = created;
		let settled = false;
		const promptDone = created.prompt("explain it");
		promptDone.then(() => {
			settled = true;
		});
		await pumpUntil(() => settled, "local SSE recovery");
		await promptDone;
		expect(requests).toHaveLength(2);
		expect(requestTimes[1]! - requestTimes[0]!).toBeGreaterThanOrEqual(2_000 - PUMP_STEP_MS);
		const assistants = agent.state.messages.filter(message => message.role === "assistant") as AssistantMessage[];
		expect(assistants[0]?.content).toContainEqual(expect.objectContaining({ type: "text", text: "Partial answer" }));
		expect(AIError.retriable(AIError.classifyMessage(assistants[0]!))).toBe(true);
		expect(assistants.at(-1)?.stopReason).toBe("stop");
		expect(requests[1]).toContain("Partial answer");
	} finally {
		await activeSession?.abort();
		vi.useRealTimers();
		server.stop(true);
	}
});
