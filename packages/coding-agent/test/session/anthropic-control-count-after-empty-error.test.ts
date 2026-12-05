import { expect, it } from "bun:test";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { isEmptyErrorTurn } from "@oh-my-pi/pi-coding-agent/session/messages";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import {
	answer,
	continuesCachedPrompt,
	expectContinues,
	type MessagesRequest,
	PROBE,
	probeAnswer,
	prunedToolResultCount,
	streamedAnswer,
	textOf,
	toolResultOf,
	withMaintenanceSession,
	withoutCacheControl,
} from "../helpers/anthropic-maintenance";

function emptyRateLimit(): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "Rate limited before sending output" } },
		{ status: 429, headers: { "x-should-retry": "false" } },
	);
}

async function runWarmResumeCase(prune: boolean): Promise<void> {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "compaction.dropUseless": prune },
		"Large consumed probe result.\n".repeat(1000),
		turn => {
			if (turn <= 2) return emptyRateLimit();
			if (turn === 4) return probeAnswer(turn);
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			let empty429s = 0;
			const unsubscribe = session.subscribe(event => {
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.errorStatus === 429 &&
					event.message.content.length === 0 &&
					isEmptyErrorTurn(event.message)
				) {
					empty429s++;
				}
			});
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Refused prompt one");
			await session.prompt("Refused prompt two");
			unsubscribe();
			expect(empty429s).toBe(2);
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Run the probe at low effort");
			await session.waitForIdle();
			expect(prunedToolResultCount(session)).toBe(prune ? 1 : 0);
			expect(session.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			await session.prompt("Continue in the same process");
			expect(requests).toHaveLength(6);
			const latest = requests[5]!;
			expect(textOf(toolResultOf(latest, "toolu_4")).trim()).toBe(
				prune ? USELESS_NOTICE : textOf(toolResultOf(requests[4]!, "toolu_4")).trim(),
			);
			expect(latest.messages).toContainEqual(
				expect.objectContaining({ role: "system", output_config: { effort: "low" } }),
			);
			// The only assistant messages on the wire are two real replies and the tool call.
			expect(latest.messages.filter(message => message.role === "assistant")).toHaveLength(3);
		},
		{
			resume: async (session, requests) => {
				expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
				const before = requests.at(-1)!;
				await session.prompt("Continue in the resumed process");
				expect(requests).toHaveLength(7);
				const after = requests[6]!;
				expectContinues(before, after);
				expect({ ...after, messages: [] }).toEqual({ ...before, messages: [] });
			},
		},
	);
}

it.each([
	["after a prune", true],
	["without a prune", false],
] as const)(
	"replays the effort change on warm resume after empty errors %s",
	async (_name, prune) => {
		await runWarmResumeCase(prune);
	},
	60_000,
);

it("moves an effort control stored with the old count on the first warm resume only", async () => {
	const lowControl = { role: "system", output_config: { effort: "low" } };
	const expectLowBefore = (request: MessagesRequest, prompt: string) => {
		expect(request.messages.filter(message => message.role === "system")).toEqual([
			expect.objectContaining(lowControl),
		]);
		expect(request.messages.at(-2)).toMatchObject(lowControl);
		expect(textOf(request.messages.at(-1)?.content)).toContain(prompt);
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Unused tool result",
		turn => (turn === 1 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Refused prompt");
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Answer at low effort");
			expect(requests).toHaveLength(3);
			expectLowBefore(requests[2]!, "Answer at low effort");

			// Simulate the old index, which counted the error not present in restored context.
			const stored = session.sessionManager.getBranch().findLast(entry => entry.type === "message");
			if (stored?.message.role !== "assistant" || !stored.message.requestControls) {
				throw new Error("Expected a stored assistant control record");
			}
			const messageIndex = session.agent.state.messages.length - 1;
			expect(messageIndex).toBe(5);
			stored.message.requestControls = { ...stored.message.requestControls, messageIndex };
			await session.sessionManager.rewriteEntries();
		},
		{
			resume: async (session, requests) => {
				expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
				expect(session.agent.state.messages).toHaveLength(5);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					requestControls: { messageIndex: 5, effort: { topLevel: "high", tail: "low" } },
				});
				await session.prompt("Continue after the warm resume");
				expect(requests).toHaveLength(4);
				const resumed = requests[3]!;
				expectLowBefore(resumed, "Continue after the warm resume");
				expect(continuesCachedPrompt(requests[2]!, resumed)).toBe(false);

				await session.prompt("Continue again");
				expect(requests).toHaveLength(5);
				expectContinues(resumed, requests[4]!);
				expect(requests[4]!.messages.filter(message => message.role === "system")).toEqual([
					expect.objectContaining(lowControl),
				]);
			},
		},
	);
}, 60_000);

async function promptWithEmptyRateLimit(session: AgentSession): Promise<void> {
	await session.prompt("Refused prompt");
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		role: "assistant",
		content: [],
		errorStatus: 429,
		stopReason: "error",
	});
}

it.each(["native compaction", "handoff", "/btw"] as const)(
	"replays the effort change after an empty error in %s",
	async side => {
		const nativeCompaction = side === "native compaction";
		await withMaintenanceSession(
			{
				"compaction.enabled": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
			},
			"Probe result.",
			turn => {
				if (turn === 1) return emptyRateLimit();
				if (nativeCompaction && turn === 5) {
					return streamedAnswer(
						turn,
						{ type: "compaction", content: "Summary", signature: "sig" },
						[],
						"compaction",
					);
				}
				if (side === "handoff" && turn === 5) {
					return streamedAnswer(
						turn,
						{ type: "text", text: "" },
						[{ type: "text_delta", text: "## Goal\nAnswer using the conversation." }],
						"end_turn",
					);
				}
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				session.setThinkingLevel(ThinkingLevel.High);
				await promptWithEmptyRateLimit(session);
				await session.prompt("Answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Answer at low effort");
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					requestControls: { effort: { topLevel: "high", tail: "low" } },
				});
				await session.prompt("Continue in the same process");
				expect(requests).toHaveLength(4);
				const live = requests[3]!;
				const lowControl = { role: "system", output_config: { effort: "low" } };
				expect(live.messages[3]).toMatchObject(lowControl);

				switch (side) {
					case "native compaction":
						await session.compact(undefined, { suppressContinuation: true });
						break;
					case "handoff":
						await session.compact(undefined, { mode: "handoff", suppressContinuation: true });
						break;
					case "/btw":
						await runBtwTurn(session, {
							question: "What was the last answer?",
							conversationKey: "btw:effort",
							onTextDelta: () => {},
							signal: new AbortController().signal,
						});
						break;
				}
				expect(requests).toHaveLength(5);
				const request = requests[4]!;
				if (nativeCompaction) {
					expect(request).toMatchObject({ compaction: { type: "summarize" } });
					expect(textOf(request.messages.map(message => message.content))).toContain("seen 3");
				}

				expect(request.messages.filter(message => message.role === "system")).toEqual([live.messages[3]]);
				const common = nativeCompaction ? live.messages.slice(0, -1) : live.messages;
				expect(withoutCacheControl(request.messages.slice(0, common.length))).toBe(withoutCacheControl(common));
			},
			{ nativeCompaction },
		);
	},
	60_000,
);

it("keeps the failed request's top-level effort when effort changes after an empty error", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
		async (session, requests) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await promptWithEmptyRateLimit(session);
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("Answer at low effort");

			expect(requests).toHaveLength(2);
			const [failed, next] = requests;
			expect(failed).toHaveProperty("output_config.effort", "high");
			expect(next).toHaveProperty("output_config.effort", "high");
			expect(next.messages.map(message => message.role)).toEqual(["user", "system", "user"]);
			const lowControl = { role: "system", content: [], output_config: { effort: "low" } };
			expect(next.messages[1]).toEqual(lowControl);
			expect(textOf(next.messages[0].content)).toContain("Refused prompt");
			expect(textOf(next.messages[2].content)).toContain("Answer at low effort");
		},
	);
}, 60_000);

it("keeps the failed request's tool declaration when tools change after an empty error", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "goal.enabled": false, "dev.autoqa": false },
		"Probe result.",
		turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
		async (session, requests) => {
			await promptWithEmptyRateLimit(session);
			await session.setActiveToolsByName([PROBE]);
			await session.prompt("Answer without read");

			expect(requests).toHaveLength(2);
			const [failed, next] = requests;
			expect(failed.tools?.map(tool => tool.name).sort()).toEqual([PROBE, "read"]);
			expect(next.tools).toEqual(failed.tools);
			expect(next.messages.map(message => message.role)).toEqual(["user", "user", "system"]);
			expect(next.messages[2]).toEqual({
				role: "system",
				content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "read" } }],
			});
		},
		{ toolNames: [PROBE, "read"] },
	);
}, 60_000);

// A pass-through `context` handler causes `ExtensionRunner.emitContext` to run `structuredClone(messages)`,
// which drops symbol-keyed properties. Restored failed turns must survive it.
const passThroughContext: ExtensionFactory = pi => {
	pi.on("context", event => ({ messages: event.messages }));
};

// The failed request at low effort stays in the live context, so the next request sends its low control before the
// failed prompt and a high one before its own. The rebuild leaves the empty error turn out: the resumed request must
// still send both controls where the live request sent them, including when a pass-through `context` hook runs.
it.each([
	["", undefined],
	[" with a pass-through context handler", [passThroughContext]],
] as const)(
	"keeps the controls the live requests sent on a warm resume after an empty 429 at another effort%s",
	async (_label, extensions) => {
		const controls = (request: MessagesRequest) =>
			request.messages.flatMap((message, index) => (message.role === "system" ? [{ index, message }] : []));
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await promptWithEmptyRateLimit(session);
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort again");

				expect(requests).toHaveLength(3);
				const live = requests[2]!;
				const lowControl = { role: "system", content: [], output_config: { effort: "low" } };
				const highControl = { role: "system", content: [], output_config: { effort: "high" } };
				expect(controls(live)).toEqual([
					{ index: 2, message: lowControl },
					{ index: 4, message: highControl },
				]);
				expect(textOf(live.messages[3]?.content)).toContain("Refused prompt");
				expect(textOf(live.messages[5]?.content)).toContain("Answer at high effort again");
			},
			{
				extensions,
				resume: async (session, requests) => {
					expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
					const before = requests.at(-1)!;
					await session.prompt("Continue in the resumed process");

					expect(requests).toHaveLength(4);
					const after = requests[3]!;
					expectContinues(before, after);
					expect(controls(after)).toEqual(controls(before));
					expect({ ...after, messages: [] }).toEqual({ ...before, messages: [] });
				},
			},
		);
	},
	60_000,
);

// Bare Resume after two empty 429s separated by a `triggerTurn: true` custom message and followed by a
// `triggerTurn: false` note: live bare Resume drops only the second empty 429 and keeps the first (so its effort
// control stays). A reopened bare Resume must remove only that same second empty 429 and send the same controls.
it("reopen and bare Resume after two empty 429s and a trailing triggerTurn: false note matches live bare Resume", async () => {
	const controls = (request: MessagesRequest) =>
		request.messages.flatMap((message, index) => (message.role === "system" ? [{ index, message }] : []));
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 || turn === 3 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Seed answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Prompt refused at low effort");
				session.setThinkingLevel(ThinkingLevel.Medium);
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a turn at medium effort.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				await session.sendCustomMessage(
					{
						customType: "non-turn-note",
						content: "Trailing note without a turn.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: false },
				);
				expect(requests).toHaveLength(3);
				if (!reopenBeforeResume) {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(4);
					resumedRequest = requests[3];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							session.setThinkingLevel(ThinkingLevel.High);
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(4);
							resumedRequest = requests[3];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(controls(reopened.request)).toEqual(controls(live.request));
	expect(JSON.stringify(controls(reopened.request))).toContain('"effort":"low"');
	expect(JSON.stringify(controls(reopened.request))).not.toContain('"effort":"medium"');
}, 60_000);

// An empty 429 at the tail, then bare Resume (live vs reopened) drops the empty 429 and sends the same request.
it("reopen and bare Resume after an empty 429 at the tail matches live bare Resume", async () => {
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? emptyRateLimit() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Seed answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Prompt refused at low effort");
				expect(requests).toHaveLength(2);
				if (!reopenBeforeResume) {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(3);
					resumedRequest = requests[2];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							session.setThinkingLevel(ThinkingLevel.High);
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(3);
							resumedRequest = requests[2];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(JSON.stringify(reopened.request.messages)).not.toContain('"effort":"low"');
}, 60_000);

/** The text the reply below streams before it fails. */
const PARTIAL_ANSWER = "Partial answer before the stream failed";

/** A streamed reply, the gateway's `turn`th, that sends {@link PARTIAL_ANSWER} and then fails as overloaded. */
function failsAfterPartialAnswer(turn: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function messageStart(turn: number) {
	return {
		type: "message_start",
		message: {
			id: `msg_${turn}`,
			type: "message",
			role: "assistant",
			content: [],
			model: "claude-opus-5-5",
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
		},
	};
}

function eventStream(events: { type: string; [key: string]: unknown }[]): Response {
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A reply with a text block and one finished `tool_use` block, left open so that only an abort ends it. */
function openToolUseStream(turn: number, toolName: string, toolCallId: string, text: string): Response {
	const events = [
		messageStart(turn),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{
			type: "content_block_start",
			index: 1,
			content_block: { type: "tool_use", id: toolCallId, name: toolName, input: {} },
		},
		{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
		{ type: "content_block_stop", index: 1 },
	];
	const chunk = new TextEncoder().encode(
		events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(chunk);
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// The second reply streams some text and fails. The live context keeps that error turn, so the next request sends its
// text, and places the low effort control with the turn counted. The rebuild of a resumed process leaves the turn out
// of its context: its first request must still send the turn and the control where the live request sent them,
// including when a pass-through `context` hook runs.
it.each([
	["", undefined],
	[" with a pass-through context handler", [passThroughContext]],
] as const)(
	"keeps the live requests' bytes on a warm resume after a non-empty error turn%s",
	async (_label, extensions) => {
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort");
				await session.prompt("Prompt whose answer fails");
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					content: [{ type: "text", text: PARTIAL_ANSWER }],
				});
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Answer at low effort");

				expect(requests).toHaveLength(3);
				const live = requests[2]!;
				// Precondition: the live request sends the failed turn's text, then the low effort control and its prompt.
				expect(live.messages.map(message => message.role)).toEqual([
					"user",
					"assistant",
					"user",
					"assistant",
					"system",
					"user",
				]);
				expect(textOf(live.messages[3]?.content)).toContain(PARTIAL_ANSWER);
				const lowControl = { role: "system", content: [], output_config: { effort: "low" } };
				expect(live.messages[4]).toEqual(lowControl);
			},
			{
				extensions,
				resume: async (session, requests) => {
					expect(session.getPromptCacheStatus()).toMatchObject({ state: "warm", inferred: true });
					const before = requests.at(-1)!;
					await session.prompt("Continue in the resumed process");

					expect(requests).toHaveLength(4);
					expectContinues(before, requests[3]!);
				},
			},
		);
	},
	60_000,
);

// The first request declares the probe alone. The second also declares `read`, and its reply streams some text and
// fails, so only that failed request declared `read`. The process stops there. The rebuild of the resumed process
// leaves the failed turn out of its context: its first request must still declare `read` as the failed request did,
// including when a pass-through `context` hook runs.
it.each([
	["", undefined],
	[" with a pass-through context handler", [passThroughContext]],
] as const)(
	"keeps the declaration of a tool only a failed request declared on a warm resume%s",
	async (_label, extensions) => {
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 2 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				await session.setActiveToolsByName([PROBE]);
				await session.prompt("Answer with the probe");
				await session.setActiveToolsByName([PROBE, "read"]);
				await session.prompt("Prompt whose answer fails");
				expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });

				expect(requests).toHaveLength(2);
				const [first, failed] = requests;
				expect(first.tools?.map(tool => tool.name)).not.toContain("read");
				expect(failed.tools?.map(tool => tool.name)).toContain("read");
			},
			{
				toolNames: [PROBE, "read"],
				extensions,
				resume: async (session, requests) => {
					await session.prompt("Continue in the resumed process");

					expect(requests).toHaveLength(3);
					const [, failed, resumed] = requests;
					// The system prompt is left out: a resumed process rebuilds it, and the failed turn does not change it.
					const length = failed!.messages.length;
					const declaration = (request: MessagesRequest) =>
						JSON.parse(withoutCacheControl([request.tools, request.messages.slice(0, length)]));
					expect(declaration(resumed!)).toEqual(declaration(failed!));
				},
			},
		);
	},
	60_000,
);

// A display-only `excludeFromContext` custom row after a failed reply with partial text is outside the conversation:
// on reopen + Retry it must not revive the failed partial reply, matching a live Retry.
it("reopen and Retry after a partial error turn and an excludeFromContext row matches live Retry", async () => {
	const captureRetry = async (
		reopenBeforeRetry: boolean,
	): Promise<{ messages: MessagesRequest["messages"]; cwd: string }> => {
		let retried: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("Prompt whose answer fails");
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					content: [{ type: "text", text: PARTIAL_ANSWER }],
				});
				await session.sendCustomMessage({
					customType: "display-status",
					content: "Display-only note after failure.",
					display: true,
					excludeFromContext: true,
				});
				if (!reopenBeforeRetry) {
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					retried = requests[1];
				}
			},
			reopenBeforeRetry
				? {
						resume: async (session, requests) => {
							expect(await session.retry()).toBe(true);
							await session.waitForIdle();
							expect(requests).toHaveLength(2);
							retried = requests[1];
						},
					}
				: undefined,
		);
		if (!retried) throw new Error("Expected a retried request");
		return { messages: retried.messages, cwd };
	};

	const live = await captureRetry(false);
	const resumed = await captureRetry(true);
	const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(resumed)).toEqual(normalize(live));
	expect(textOf(resumed.messages)).not.toContain(PARTIAL_ANSWER);
}, 60_000);

// Two partial failures separated by a `triggerTurn: true` custom message: live Retry removes only the second failure
// and keeps the first. A reopened Retry must remove only the selected second failure too, keeping the first reply.
it("reopen and Retry after a second failure behind a triggerTurn custom message keeps the first failed reply", async () => {
	const FIRST_PARTIAL = "First partial reply before custom turn";
	const SECOND_PARTIAL = "Second partial reply to retry";
	const failsWithText = (turn: number, text: string): Response => {
		const events = [
			{
				type: "message_start",
				message: {
					id: `msg_${turn}`,
					type: "message",
					role: "assistant",
					content: [],
					model: "claude-opus-5-5",
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 100,
					},
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
		];
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	const captureRetry = async (
		reopenBeforeRetry: boolean,
	): Promise<{ messages: MessagesRequest["messages"]; cwd: string }> => {
		let retried: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => {
				if (turn === 1) return failsWithText(turn, FIRST_PARTIAL);
				if (turn === 2) return failsWithText(turn, SECOND_PARTIAL);
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("First prompt whose answer fails");
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a second turn.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeRetry) {
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
					expect(requests).toHaveLength(3);
					retried = requests[2];
				}
			},
			reopenBeforeRetry
				? {
						resume: async (session, requests) => {
							expect(await session.retry()).toBe(true);
							await session.waitForIdle();
							expect(requests).toHaveLength(3);
							retried = requests[2];
						},
					}
				: undefined,
		);
		if (!retried) throw new Error("Expected a retried request");
		return { messages: retried.messages, cwd };
	};

	const live = await captureRetry(false);
	const resumed = await captureRetry(true);
	const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(resumed)).toEqual(normalize(live));
	expect(textOf(resumed.messages)).toContain(FIRST_PARTIAL);
	expect(textOf(resumed.messages)).not.toContain(SECOND_PARTIAL);
}, 60_000);

// After a partial failure, a model-facing custom message with `triggerTurn: false`, and a Retry that succeeds:
// live Retry drops the partial reply while keeping the custom message. On reopen, the rebuild must read the durable
// retry-replaced record rather than treating the intervening custom message as a continuation that resurrects it.
it("reopen after a Retry past a triggerTurn: false custom message does not resurrect the replaced partial reply", async () => {
	const NOTE = "Model-facing note appended without starting a turn.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				content: [{ type: "text", text: PARTIAL_ANSWER }],
			});
			await session.sendCustomMessage(
				{ customType: "non-turn-note", content: NOTE, display: false, attribution: "agent" },
				{ triggerTurn: false },
			);
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(NOTE);
			expect(textOf(requests[1]!.messages)).not.toContain(PARTIAL_ANSWER);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(NOTE);
				expect(textOf(after.messages)).not.toContain(PARTIAL_ANSWER);
			},
		},
	);
}, 60_000);

// `/context` renders a restored partial-error reply with its own sourceMessage (its own timestamp and assistant
// origin, rather than the preceding user prompt's timestamp and a `user -> assistant` origin).
it("/context renders a restored partial-error reply with its own timestamp and origin", async () => {
	let userTimestamp = 0;
	let failedTimestamp = 0;
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async session => {
			await session.prompt("Prompt whose answer fails");
			const branch = session.sessionManager.getBranch();
			const userEntry = branch.find(entry => entry.type === "message" && entry.message.role === "user");
			const failedEntry = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (userEntry?.type !== "message" || failedEntry?.type !== "message") {
				throw new Error("Expected persisted user and failed assistant entries");
			}
			userTimestamp = userEntry.message.timestamp;
			failedTimestamp = userTimestamp + 5_000;
			failedEntry.message.timestamp = failedTimestamp;
			await session.sessionManager.rewriteEntries();
			await session.prompt("Next turn after failure");
		},
		{
			resume: async session => {
				const view = buildSessionContextView(session);
				const assistantCategory = view.categories.find(category => category.id === "assistant-messages");
				const restoredEntry = assistantCategory?.entries.find(entry => entry.text.includes(PARTIAL_ANSWER));
				expect(restoredEntry).toBeDefined();
				expect(restoredEntry?.timestamp).toBe(failedTimestamp);
				expect(restoredEntry?.timestamp).not.toBe(userTimestamp);
				expect(restoredEntry?.info).toBeUndefined();
			},
		},
	);
}, 60_000);

// A real markerless session file written by `8dd62f88`'s own code (partial failure, `triggerTurn: false` note,
// live Retry that succeeded — no `retry-replaced-turn` marker and no `startedTurn` field): reopening it must keep
// the old behavior and not resurrect the replaced partial reply.
it("reopening a real 8dd62f88 markerless file from a triggerTurn: false Retry does not resurrect the replaced partial reply", async () => {
	const fixture = path.join(import.meta.dir, "fixtures", "legacy-8dd62f88-retry-after-custom-note.jsonl");
	const NOTE = "Legacy model-facing note appended without starting a turn.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Continue after reopening the legacy fixture");
			expect(requests).toHaveLength(1);
			const sent = requests[0]!;
			expect(textOf(sent.messages)).toContain(NOTE);
			expect(textOf(sent.messages)).toContain("seen 2");
			expect(textOf(sent.messages)).not.toContain(PARTIAL_ANSWER);
		},
		{ sessionFile: fixture, toolNames: ["read"] },
	);
}, 60_000);

// A real markerless session file written by `8dd62f88`'s own code (a first partial failure, a `triggerTurn: false`
// note, a live Retry that failed again with a second partial failure, then a user prompt that succeeded): reopening it
// must send the second failure and must NOT resurrect the replaced first failure past it.
it("reopening a real 8dd62f88 markerless file where Retry failed again does not resurrect the first replaced reply", async () => {
	const fixture = path.join(import.meta.dir, "fixtures", "legacy-8dd62f88-retry-fails-again-after-custom-note.jsonl");
	const FIRST_PARTIAL = "First partial answer before legacy retry";
	const SECOND_PARTIAL = "Second partial answer from failed retry";
	const NOTE = "Legacy model-facing note appended without starting a turn.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Continue after reopening the legacy fixture");
			expect(requests).toHaveLength(1);
			const sent = requests[0]!;
			expect(textOf(sent.messages)).toContain(NOTE);
			expect(textOf(sent.messages)).toContain(SECOND_PARTIAL);
			expect(textOf(sent.messages)).not.toContain(FIRST_PARTIAL);
		},
		{ sessionFile: fixture, toolNames: ["read"] },
	);
}, 60_000);

// Partial failure at the tail, then bare Resume: live `unansweredPrompt` stops at the failed partial reply and sends
// the continue directive while keeping that reply; reopened bare Resume must decide from the same conversation order,
// send the directive, and keep the reply.
it("reopen and bare Resume after a partial failure at the tail matches live bare Resume", async () => {
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("Prompt whose answer fails partially");
				expect(requests).toHaveLength(1);
				if (!reopenBeforeResume) {
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					resumedRequest = requests[1];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(2);
							resumedRequest = requests[1];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(textOf(reopened.request.messages)).toContain(PARTIAL_ANSWER);
	expect(reopened.request.messages.length).toBeGreaterThan(2);
}, 60_000);

// A prompt whose answer fails partially, a custom message stored with `startedTurn: true`, then an empty 429 at low
// effort, then bare Resume: live `unansweredPrompt` stops at the prompt, keeps the empty 429 (with its low control)
// and sends the continue directive. Reopened bare Resume must do the same.
it("reopen and bare Resume after a partial failure, a startedTurn custom message, and an empty 429 keeps the 429 and sends the directive", async () => {
	const controls = (request: MessagesRequest) =>
		request.messages.flatMap((message, index) => (message.role === "system" ? [{ index, message }] : []));
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => {
				if (turn === 1) return failsAfterPartialAnswer(turn);
				if (turn === 2) return emptyRateLimit();
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Prompt with partial failure");
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a turn at low effort.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeResume) {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.resume();
					await session.waitForIdle();
					expect(requests).toHaveLength(3);
					resumedRequest = requests[2];
				}
			},
			reopenBeforeResume
				? {
						resume: async (session, requests) => {
							session.setThinkingLevel(ThinkingLevel.High);
							await session.resume();
							await session.waitForIdle();
							expect(requests).toHaveLength(3);
							resumedRequest = requests[2];
						},
					}
				: undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(controls(reopened.request)).toEqual(controls(live.request));
	expect(textOf(reopened.request.messages)).toContain(PARTIAL_ANSWER);
	expect(JSON.stringify(controls(reopened.request))).toContain('"effort":"low"');
}, 60_000);

// A prompt, its partial failure, a custom message stored with `startedTurn: true`, then a thinking-only `length`
// cut-off turn, then bare Resume. Live, `unansweredPrompt` stops at the partial failure, so Resume sends the continue
// directive. A rebuild carries the failure on the prompt and keeps the cut-off turn: a reopened bare Resume must count
// the failure where the live context held it and send the same directive.
it("reopen and bare Resume after a carried failure, a startedTurn custom message and a length cut-off sends the directive", async () => {
	const captureBareResume = async (
		reopenBeforeResume: boolean,
	): Promise<{ request: MessagesRequest; cwd: string }> => {
		let resumedRequest: MessagesRequest | undefined;
		let cwd = "";
		const resume = async (session: AgentSession, requests: MessagesRequest[]) => {
			await session.resume();
			await session.waitForIdle();
			expect(requests).toHaveLength(3);
			resumedRequest = requests[2];
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => {
				if (turn === 1) return failsAfterPartialAnswer(turn);
				if (turn === 2) {
					return streamedAnswer(
						turn,
						{ type: "thinking", thinking: "" },
						[
							{ type: "thinking_delta", thinking: "Planning a long answer" },
							{ type: "signature_delta", signature: "sig" },
						],
						"max_tokens",
					);
				}
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				await session.prompt("Prompt with partial failure");
				await session.sendCustomMessage(
					{
						customType: "trigger-note",
						content: "Custom message triggering a turn that runs out of output.",
						display: false,
						attribution: "agent",
					},
					{ triggerTurn: true },
				);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeResume) await resume(session, requests);
			},
			reopenBeforeResume ? { resume } : undefined,
		);
		if (!resumedRequest) throw new Error("Expected a bare-resume request");
		return { request: resumedRequest, cwd };
	};

	const live = await captureBareResume(false);
	const reopened = await captureBareResume(true);
	const normalize = (entry: { request: MessagesRequest; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.request.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(normalize(reopened)).toEqual(normalize(live));
	expect(textOf(reopened.request.messages)).toContain(PARTIAL_ANSWER);
}, 60_000);

// Custom messages that start a turn via drained followUp/steer or hidden next-turn triggerTurn during a failing
// stream must persist `startedTurn: true` so reopening keeps the preceding partial failure just as live did.
it.each([
	["drained followUp custom message", "followUp"],
	["hidden nextTurn triggerTurn custom message", "nextTurn"],
] as const)(
	"keeps the preceding partial failure on reopen after a %s started a turn",
	async (_label, deliverAs) => {
		const CUSTOM_TEXT = `Queued ${deliverAs} custom message starting turn 2.`;
		let releaseFailure: (() => void) | undefined;
		const streamingStarted = Promise.withResolvers<void>();
		const heldPartialError = (turn: number): Response => {
			const encoder = new TextEncoder();
			const events = [
				{
					type: "message_start",
					message: {
						id: `msg_${turn}`,
						type: "message",
						role: "assistant",
						content: [],
						model: "claude-opus-5-5",
						stop_reason: null,
						stop_sequence: null,
						usage: {
							input_tokens: 10,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 100,
						},
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
			];
			const errEvent = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")),
					);
					streamingStarted.resolve();
					releaseFailure = () => {
						controller.enqueue(encoder.encode(`event: ${errEvent.type}\ndata: ${JSON.stringify(errEvent)}\n\n`));
						controller.close();
					};
				},
			});
			return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"Probe result.",
			turn => (turn === 1 ? heldPartialError(turn) : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				const firstPrompt = session.prompt("Prompt whose stream fails");
				await streamingStarted.promise;
				await session.sendCustomMessage(
					{ customType: "queued-custom-turn", content: CUSTOM_TEXT, display: false, attribution: "agent" },
					deliverAs === "followUp" ? { deliverAs: "followUp" } : { deliverAs: "nextTurn", triggerTurn: true },
				);
				releaseFailure?.();
				await firstPrompt;
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(requests[1]!.messages)).toContain(CUSTOM_TEXT);
			},
			{
				resume: async (session, requests) => {
					const before = requests[1]!;
					await session.prompt("Continue after reopen");
					expect(requests).toHaveLength(3);
					expectContinues(before, requests[2]!);
					expect(textOf(requests[2]!.messages)).toContain(PARTIAL_ANSWER);
				},
			},
		);
	},
	60_000,
);

// An eval runtime snapshot between a partial failure and the next prompt reaches the model as runtime context
// without counting as a continuation boundary itself; once a real prompt follows, the partial failure goes back
// before the snapshot and the prompt.
it("restores a partial failure before an intervening eval-state-context snapshot once a user prompt follows", async () => {
	const EVAL_SNAPSHOT = "Eval runtime state: python kernel active.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			await session.sendCustomMessage(
				{ customType: EVAL_STATE_CONTEXT_TYPE, content: EVAL_SNAPSHOT, display: false, attribution: "agent" },
				{ triggerTurn: false },
			);
			await session.prompt("Next user prompt after eval snapshot");
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(requests[1]!.messages)).toContain(EVAL_SNAPSHOT);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				expectContinues(before, requests[2]!);
				expect(textOf(requests[2]!.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(requests[2]!.messages)).toContain(EVAL_SNAPSHOT);
			},
		},
	);
}, 60_000);

// Moving the `/tree` branch to a node before a `retry-replaced-turn` marker brings the failed turn back when a
// real continuation follows on the sibling branch.
it("/tree move to a node before a retry-replaced-turn marker brings the failed reply back when a prompt follows", async () => {
	const NOTE = "Note appended before Retry.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			await session.sendCustomMessage(
				{ customType: "non-turn-note", content: NOTE, display: false, attribution: "agent" },
				{ triggerTurn: false },
			);
			const preMarkerLeaf = session.sessionManager.getLeafId();
			if (!preMarkerLeaf) throw new Error("Expected leaf id before Retry");
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).not.toContain(PARTIAL_ANSWER);

			// Navigate to the node before the `retry-replaced-turn` marker; the sibling branch has no marker, so
			// sending a new user prompt restores the failed partial reply.
			const nav = await session.navigateTree(preMarkerLeaf, { summarize: false });
			expect(nav.cancelled).toBe(false);
			expect(
				session.sessionManager
					.getBranch()
					.some(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn"),
			).toBe(false);
			await session.prompt("Continue on the pre-Retry sibling branch");
			expect(requests).toHaveLength(3);
			expect(textOf(requests[2]!.messages)).toContain(PARTIAL_ANSWER);
		},
	);
}, 60_000);

// A partial failure carrying tool calls and their paired synthetic tool results: aborting an open stream after
// a `tool_use` block persists an `aborted` assistant turn paired with its synthetic `toolResult`. Reopening restores
// both the aborted assistant turn and its paired tool result so the next request matches the live bytes.
it("keeps the live requests' bytes on a warm resume after a partial failure with tool calls and paired results", async () => {
	const toolStreamed = Promise.withResolvers<void>();
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn =>
			turn === 1
				? openToolUseStream(turn, PROBE, "toolu_failed_1", PARTIAL_ANSWER)
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			const unsub = session.subscribe(event => {
				if (
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "toolcall_end" &&
					event.assistantMessageEvent.toolCall.id === "toolu_failed_1"
				) {
					toolStreamed.resolve();
				}
			});
			const abortedPrompt = session.prompt("Call the probe and abort mid-stream");
			await toolStreamed.promise;
			await session.abort();
			await abortedPrompt;
			unsub();
			expect(
				session.agent.state.messages.some(
					message => message.role === "assistant" && message.stopReason === "aborted",
				),
			).toBe(true);
			expect(
				session.agent.state.messages.some(
					message => message.role === "toolResult" && message.toolCallId === "toolu_failed_1" && message.isError,
				),
			).toBe(true);
			await session.prompt("Next prompt after aborted tool-call turn");
			expect(requests).toHaveLength(2);
			const live = requests[1]!;
			expect(JSON.stringify(live.messages)).toContain("toolu_failed_1");
			expect(toolResultOf(live, "toolu_failed_1")).toBeDefined();
		},
		{
			resume: async (session, requests) => {
				// Precondition: the aborted assistant and its paired synthetic tool result stay out of agent state.
				expect(
					session.agent.state.messages.some(
						message => message.role === "toolResult" && message.toolCallId === "toolu_failed_1",
					),
				).toBe(false);
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(JSON.stringify(after.messages)).toContain("toolu_failed_1");
				expect(toolResultOf(after, "toolu_failed_1")).toBeDefined();
			},
		},
	);
}, 60_000);

// With secrets on, every surface keeps a secret masked. A carried failed reply restored on reopen reaches context
// hooks masked, as every other reply does, and the outbound bytes stay masked identically to live.
it("keeps carried failed replies masked on reopen, in context hooks and in request bytes identical to live", async () => {
	const SECRET = "plain-secret-token-9876543210";
	let capturedPlaceholder = "";
	const hookSawOnReopen: string[] = [];
	let isReopened = false;
	const inspectContext: ExtensionFactory = pi => {
		pi.on("context", event => {
			if (isReopened) hookSawOnReopen.push(JSON.stringify(event.messages));
			return { messages: event.messages };
		});
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false, "secrets.enabled": true },
		"Probe result.",
		turn => {
			if (turn === 1) {
				const events = [
					{
						type: "message_start",
						message: {
							id: `msg_${turn}`,
							type: "message",
							role: "assistant",
							content: [],
							model: "claude-opus-5-5",
							stop_reason: null,
							stop_sequence: null,
							usage: {
								input_tokens: 10,
								output_tokens: 0,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 100,
							},
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: `Partial reply echoing ${capturedPlaceholder}` },
					},
					{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
				];
				const body = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
				return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
			}
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			capturedPlaceholder = session.obfuscator?.obfuscate(SECRET) ?? "";
			expect(capturedPlaceholder).not.toBe("");
			expect(capturedPlaceholder).not.toContain(SECRET);
			await session.prompt(`Use secret ${SECRET} and fail`);
			await session.prompt("Next prompt after masked failure");
			expect(requests).toHaveLength(2);
			const liveWire = JSON.stringify(requests[1]!.messages);
			expect(liveWire).toContain(capturedPlaceholder);
			expect(liveWire).not.toContain(SECRET);
		},
		{
			secretsYml: `- type: plain\n  content: ${SECRET}\n`,
			extensions: [inspectContext],
			resume: async (session, requests) => {
				isReopened = true;
				const before = requests[1]!;
				await session.prompt("Continue after reopen with secrets");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				const reopenedWire = JSON.stringify(after.messages);
				expect(reopenedWire).toContain(capturedPlaceholder);
				expect(reopenedWire).not.toContain(SECRET);
				// Context hook received the restored partial reply masked, as it receives every other reply.
				const hookSaw = hookSawOnReopen.join("\n");
				expect(hookSaw).toContain(`Partial reply echoing ${capturedPlaceholder}`);
				expect(hookSaw).not.toContain(SECRET);
			},
		},
	);
}, 60_000);

// An idle agent-attributed custom prompt (`promptCustomMessage` -> `#promptWithMessage`) is a run input and
// persists `startedTurn: true` from the single `#queueMessageEndPersistence` point so reopen keeps the partial reply.
it("keeps the preceding partial failure on reopen after an idle agent-attributed promptCustomMessage started a turn", async () => {
	const CUSTOM_PROMPT = "Idle agent-attributed custom prompt continuing after failure.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			await session.promptCustomMessage({
				customType: "goal-continuation",
				content: CUSTOM_PROMPT,
				display: false,
				attribution: "agent",
			});
			expect(requests).toHaveLength(2);
			const live = requests[1]!;
			expect(textOf(live.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(live.messages)).toContain(CUSTOM_PROMPT);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain(CUSTOM_PROMPT);
			},
		},
	);
}, 60_000);

// A direct `agent.steer({ role: "custom", ... })` delivered into a run after a failure persists
// `startedTurn: true` from the single `#queueMessageEndPersistence` point so reopen keeps the preceding partial reply.
it("keeps the preceding partial failure on reopen after a direct custom steer was delivered", async () => {
	const STEER_TEXT = "Direct custom steer delivered after a failure.";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			session.agent.steer({
				role: "custom",
				customType: "direct-custom-steer",
				content: STEER_TEXT,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
			await session.agent.continue();
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			const live = requests[1]!;
			expect(textOf(live.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(live.messages)).toContain(STEER_TEXT);
		},
		{
			resume: async (session, requests) => {
				const before = requests[1]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(3);
				const after = requests[2]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain(STEER_TEXT);
			},
		},
	);
}, 60_000);

// A live Retry writes a `retry-replaced-turn` marker; if that Retry's own attempt fails without storing an
// assistant entry (e.g. a content-less context overflow rejection), reopening and calling Retry reads the same
// expanded active order as bare Resume, so it does not re-select the already-replaced turn or write a second marker.
it("reopen and Retry after a live Retry whose own attempt failed with an unpersisted overflow does not re-select the replaced reply or write a second marker", async () => {
	const contentlessOverflow = () =>
		Response.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "prompt is too long: 1000001 tokens > 1000000 maximum",
				},
			},
			{ status: 400 },
		);
	const countMarkers = (session: AgentSession) =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn").length;
	let markersAfterLiveRetry = 0;
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => {
			if (turn === 1) return failsAfterPartialAnswer(turn);
			if (turn === 2) return contentlessOverflow();
			return answer(turn, { cacheWriteTokens: 100 });
		},
		async (session, requests) => {
			await session.prompt("Prompt whose answer fails");
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			markersAfterLiveRetry = countMarkers(session);
			expect(markersAfterLiveRetry).toBe(1);
			// Precondition: the content-less overflow was not persisted; only Turn 1's partial reply is on disk.
			const assistantEntries = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "message" && entry.message.role === "assistant");
			expect(assistantEntries).toHaveLength(1);
		},
		{
			resume: async (session, requests) => {
				expect(countMarkers(session)).toBe(markersAfterLiveRetry);
				// Reopened Retry sees no un-replaced failed turn in the expanded active history.
				expect(await session.retry()).toBe(false);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(countMarkers(session)).toBe(markersAfterLiveRetry);
			},
		},
	);
}, 60_000);

// A tool batch whose results all failed, then a failed turn with tool calls of its own (aborted, with its synthetic
// result). A live Retry sees that turn at the tail and asks the model again; a reopened Retry must decide the tool
// replay from the same order, with the carried turn in place, and not run the failed batch again.
it("reopen and Retry after a failed tool batch and a failed turn with tool calls chooses what a live Retry chooses", async () => {
	const capture = async (
		reopenBeforeRetry: boolean,
	): Promise<{ messages: MessagesRequest["messages"]; cwd: string; toolRuns: number; markers: number }> => {
		let retried: MessagesRequest | undefined;
		let cwd = "";
		let toolRuns = 0;
		let markers = 0;
		const toolStreamed = Promise.withResolvers<void>();
		const retryOnce = async (session: AgentSession, requests: MessagesRequest[]) => {
			const unsub = session.subscribe(event => {
				if (event.type === "tool_execution_start") toolRuns++;
			});
			expect(await session.retry()).toBe(true);
			await session.waitForIdle();
			unsub();
			markers = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn").length;
			retried = requests.at(-1);
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false },
			"unused",
			turn => {
				if (turn === 1) {
					return streamedAnswer(
						turn,
						{ type: "tool_use", id: "toolu_read_1", name: "read", input: {} },
						[{ type: "input_json_delta", partial_json: JSON.stringify({ path: "missing-file.txt" }) }],
						"tool_use",
					);
				}
				if (turn === 2) return openToolUseStream(turn, "read", "toolu_failed_2", PARTIAL_ANSWER);
				return answer(turn, { cacheWriteTokens: 100 });
			},
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				const unsub = session.subscribe(event => {
					if (
						event.type === "message_update" &&
						event.assistantMessageEvent.type === "toolcall_end" &&
						event.assistantMessageEvent.toolCall.id === "toolu_failed_2"
					) {
						toolStreamed.resolve();
					}
				});
				const prompted = session.prompt("Read the missing file");
				await toolStreamed.promise;
				await session.abort();
				await prompted;
				unsub();
				expect(requests).toHaveLength(2);
				if (!reopenBeforeRetry) await retryOnce(session, requests);
			},
			{
				toolNames: ["read"],
				...(reopenBeforeRetry ? { resume: retryOnce } : {}),
			},
		);
		if (!retried) throw new Error("Expected a retried request");
		return { messages: retried.messages, cwd, toolRuns, markers };
	};

	const live = await capture(false);
	const resumed = await capture(true);
	const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
		JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
	expect(live.toolRuns).toBe(0);
	expect(resumed.toolRuns).toBe(live.toolRuns);
	expect(resumed.markers).toBe(live.markers);
	expect(normalize(resumed)).toEqual(normalize(live));
}, 60_000);

// The stream dies after committed text. The turn is kept and a reminder continues it. The reminder is stored with
// the turn, so a reopen restores the failed turn before it and the model gets the same reminder the live request sent.
it("keeps the failed turn and the reminder that continued it on reopen after a stream stall", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Prompt whose stream stalls");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(requests[1]!.messages)).toContain("The provider connection dropped mid-response");
			await session.prompt("Next prompt after the stall");
			expect(requests).toHaveLength(3);
		},
		{
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain("The provider connection dropped mid-response");
			},
		},
	);
}, 60_000);

// A provider rejects a turn whose function call it found malformed after the turn's text rendered. The turn is kept
// and a corrective reminder continues it. The reminder is stored with the turn, so a reopen restores the failed turn
// before it and the model gets the same reminder the live request sent.
it("keeps the failed turn and the reminder that continued it on reopen after a malformed function call", async () => {
	const MALFORMED = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PARTIAL_ANSWER } },
						{ type: "error", error: { type: "api_error", message: MALFORMED } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			await session.prompt("Prompt whose function call is malformed");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(PARTIAL_ANSWER);
			expect(textOf(requests[1]!.messages)).toContain("the function call was malformed");
			await session.prompt("Next prompt after the malformed call");
			expect(requests).toHaveLength(3);
		},
		{
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(PARTIAL_ANSWER);
				expect(textOf(after.messages)).toContain("the function call was malformed");
			},
		},
	);
}, 60_000);

// With secrets on, a carried failed turn keeps a secret masked, as its stored entry does. A reopened Retry finds the
// entry by id, so it writes the retry-replaced-turn entry a live Retry writes.
it("reopen and Retry of a carried failed reply that holds a masked secret writes the retry-replaced-turn entry", async () => {
	const SECRET = "plain-secret-token-9876543210";
	let capturedPlaceholder = "";
	const markerCount = (session: AgentSession): number =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === "retry-replaced-turn").length;
	await withMaintenanceSession(
		{ "compaction.enabled": false, "secrets.enabled": true },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: `Partial reply echoing ${capturedPlaceholder}` },
						},
						{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async session => {
			capturedPlaceholder = session.obfuscator?.obfuscate(SECRET) ?? "";
			expect(capturedPlaceholder).not.toBe("");
			await session.prompt(`Use secret ${SECRET} and fail`);
			expect(markerCount(session)).toBe(0);
		},
		{
			secretsYml: `- type: plain\n  content: ${SECRET}\n`,
			resume: async (session, requests) => {
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(markerCount(session)).toBe(1);
				expect(textOf(requests[1]!.messages)).not.toContain("Partial reply echoing");
			},
		},
	);
}, 60_000);

// An auto-retry that keeps the failed turn (its unexecuted tool calls are replay-safe) sends the turn and its
// synthetic results on every later request. Its `retry-kept-turn` entry keeps it on reopen, while the user still sees
// the compact "retried" note its `retryRecovery` gives.
it("keeps a failed turn that an auto-retry kept, with its results, on reopen, and shows it as retried", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 },
		"Probe result.",
		turn =>
			turn === 1
				? eventStream([
						messageStart(turn),
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "toolu_kept_1", name: PROBE, input: {} },
						},
						{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
						{ type: "content_block_stop", index: 0 },
						{
							type: "message_delta",
							delta: { stop_reason: "tool_use", stop_sequence: null },
							usage: { output_tokens: 3 },
						},
						{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
					])
				: answer(turn, { cacheWriteTokens: 100 }),
		async (session, requests) => {
			let retryErrors: unknown[] | undefined;
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryErrors = event.retryErrors;
			});
			await session.prompt("Prompt whose tool turn fails");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(JSON.stringify(requests[1]!.messages)).toContain("toolu_kept_1");
			// Callers and the user see the kept turn as a recovered attempt, as before.
			expect(retryErrors).toHaveLength(1);
			const kept = session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (kept?.type !== "message" || kept.message.role !== "assistant") throw new Error("Expected the kept turn");
			expect(kept.message.retryRecovery?.status).toBe("recovered");
			expect(resolveAssistantErrorPresentation(kept.message).kind).toBe("compact-recovered");
			await session.prompt("Next prompt after the kept turn");
			expect(requests).toHaveLength(3);
			expect(toolResultOf(requests[2]!, "toolu_kept_1")).toBeDefined();
		},
		{
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(JSON.stringify(after.messages)).toContain("toolu_kept_1");
				expect(toolResultOf(after, "toolu_kept_1")).toBeDefined();
			},
		},
	);
}, 60_000);

/** A rule that interrupts a reply as soon as it says FORBIDDEN. */
const NO_FORBIDDEN_RULE: Rule = {
	name: "no-forbidden",
	path: "/tmp/no-forbidden.md",
	content: "Do not say FORBIDDEN.",
	condition: ["FORBIDDEN"],
	_source: { provider: "test", providerName: "test", path: "/tmp/no-forbidden.md", level: "project" },
};

/** The text of the reply {@link NO_FORBIDDEN_RULE} interrupts. */
const RULE_BREAKING_TEXT = "Partial FORBIDDEN answer";

/** The gateway's `turn`th reply: the first streams {@link RULE_BREAKING_TEXT}, each later one answers. */
function breaksRuleOnFirstTurn(turn: number): Response {
	if (turn !== 1) return answer(turn, { cacheWriteTokens: 100 });
	return eventStream([
		messageStart(turn),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: RULE_BREAKING_TEXT } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " continues" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	]);
}

// A rule's interrupt in `keep` mode keeps the interrupted turn and adds an injection the run takes as input. The
// injection is stored with `startedTurn` at the one point every run input is, so a reopen restores the interrupted turn.
it("keeps the interrupted turn on reopen after a keep-mode rule interrupt and its injection", async () => {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "ttsr.enabled": true, "ttsr.contextMode": "keep", "ttsr.interruptMode": "always" },
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages)).toContain(RULE_BREAKING_TEXT);
			expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
			await session.prompt("Next prompt after the interrupt");
			expect(requests).toHaveLength(3);
		},
		{
			rules: [NO_FORBIDDEN_RULE],
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages)).toContain(RULE_BREAKING_TEXT);
				expect(textOf(after.messages)).toContain("violated user-defined rule");
			},
		},
	);
}, 60_000);

// In `discard` mode, the default, a rule's interrupt drops the interrupted turn before it adds the injection, so
// no live request after it holds that turn. The drop is recorded on the turn, so a reopen drops it too.
it("drops the interrupted turn on reopen after a discard-mode rule interrupt, as the live session did", async () => {
	// The injection quotes the matched text; only an assistant turn holds the interrupted reply.
	await withMaintenanceSession(
		{
			"compaction.enabled": false,
			"ttsr.enabled": true,
			"ttsr.contextMode": "discard",
			"ttsr.interruptMode": "always",
		},
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages.filter(message => message.role === "assistant"))).not.toContain(
				RULE_BREAKING_TEXT,
			);
			expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
			await session.prompt("Next prompt after the interrupt");
			expect(requests).toHaveLength(3);
		},
		{
			rules: [NO_FORBIDDEN_RULE],
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages.filter(message => message.role === "assistant"))).not.toContain(
					RULE_BREAKING_TEXT,
				);
				expect(textOf(after.messages)).toContain("violated user-defined rule");
			},
		},
	);
}, 60_000);

// In `discard` mode, when a hook-context row sits between the interrupted turn and the injection, the live session
// drops only the interrupted turn and keeps the hook-context row. Because the drop itself is recorded on the turn,
// a reopen drops the interrupted turn too instead of restoring it before the hook-context row.
it("drops the interrupted turn on reopen after a discard-mode rule interrupt with a hook-context row before the injection", async () => {
	const HOOK_CONTEXT = "Hook context admitted after the rule interrupt.";
	await withMaintenanceSession(
		{
			"compaction.enabled": false,
			"ttsr.enabled": true,
			"ttsr.contextMode": "discard",
			"ttsr.interruptMode": "always",
		},
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			let injectedHookContext = false;
			const unsubscribe = session.subscribe(event => {
				if (
					injectedHookContext ||
					event.type !== "message_end" ||
					event.message.role !== "assistant" ||
					event.message.stopReason !== "aborted"
				) {
					return;
				}
				injectedHookContext = true;
				session.agent.emitExternalEvent({
					type: "message_end",
					message: {
						role: "developer",
						content: [{ type: "text", text: HOOK_CONTEXT }],
						attribution: "agent",
						timestamp: Date.now(),
					},
				});
			});
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			unsubscribe();
			expect(requests).toHaveLength(2);
			expect(textOf(requests[1]!.messages.filter(message => message.role === "assistant"))).not.toContain(
				RULE_BREAKING_TEXT,
			);
			expect(textOf(requests[1]!.messages)).toContain(HOOK_CONTEXT);
			expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
			// Confirm the stored order: interrupted turn, then hook-context row, then the discard injection.
			const branch = session.sessionManager.getBranch();
			const interruptedIndex = branch.findIndex(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted",
			);
			const hookIndex = branch.findIndex(
				entry =>
					entry.type === "message" &&
					entry.message.role === "developer" &&
					textOf(entry.message.content).includes(HOOK_CONTEXT),
			);
			const injectionIndex = branch.findIndex(
				entry => entry.type === "custom_message" && entry.customType === "ttsr-injection",
			);
			expect(interruptedIndex).toBeGreaterThan(-1);
			expect(hookIndex).toBeGreaterThan(interruptedIndex);
			expect(injectionIndex).toBeGreaterThan(hookIndex);
			await session.prompt("Next prompt after the interrupt");
			expect(requests).toHaveLength(3);
		},
		{
			rules: [NO_FORBIDDEN_RULE],
			resume: async (session, requests) => {
				const before = requests[2]!;
				await session.prompt("Continue after reopen");
				expect(requests).toHaveLength(4);
				const after = requests[3]!;
				expectContinues(before, after);
				expect(textOf(after.messages.filter(message => message.role === "assistant"))).not.toContain(
					RULE_BREAKING_TEXT,
				);
				expect(textOf(after.messages)).toContain(HOOK_CONTEXT);
				expect(textOf(after.messages)).toContain("violated user-defined rule");
			},
		},
	);
}, 60_000);

/**
 * A rule interrupts the first answer, and a gate stops the continuation before its request goes out (as a cost cap
 * does), so no answer follows the injection. Then manual Retry, live or after a reopen. Returns the Retry's request,
 * and the whole of it but its session id.
 */
async function retryAfterUnansweredInterrupt(
	mode: "keep" | "discard",
	reopenBeforeRetry: boolean,
): Promise<{ request: MessagesRequest; normalized: unknown }> {
	let captured: MessagesRequest | undefined;
	let cwd = "";
	const runRetry = async (session: AgentSession, requests: MessagesRequest[]) => {
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		captured = requests[1];
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false, "ttsr.enabled": true, "ttsr.contextMode": mode, "ttsr.interruptMode": "always" },
		"Probe result.",
		breaksRuleOnFirstTurn,
		async (session, requests) => {
			cwd = session.sessionManager.getCwd();
			// The second model call is the continuation after the injection: the gate stops it before it is sent.
			let modelCalls = 0;
			session.agent.addBeforeModelCall(() => {
				modelCalls++;
				return modelCalls === 2 ? { stop: true, reason: "continuation stopped before its request" } : undefined;
			});
			await session.prompt("Prompt whose answer breaks a rule");
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			// No answer follows the injection: it is the last message the session stores.
			const tail = session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" || entry.type === "custom_message");
			expect(tail).toMatchObject({ type: "custom_message", customType: "ttsr-injection" });
			if (!reopenBeforeRetry) await runRetry(session, requests);
		},
		{ rules: [NO_FORBIDDEN_RULE], ...(reopenBeforeRetry ? { resume: runRetry } : {}) },
	);
	if (!captured) throw new Error("Expected the manual Retry request");
	return {
		request: captured,
		normalized: JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>")),
	};
}

// A rule's interrupt whose continuation never answered leaves the injection as the last row. Retry treats the
// injection as context the interrupted turn trails, as it did before the injection was stored as a run's input: it
// retries the interrupted turn, live and after a reopen, in `keep` and `discard` mode, and sends the injection.
it.each([
	["keep", "live"],
	["keep", "after reopen"],
	["discard", "live"],
	["discard", "after reopen"],
] as const)(
	"manual Retry after a %s-mode rule interrupt with no answer after the injection retries the turn (%s)",
	async (mode, when) => {
		const target = await retryAfterUnansweredInterrupt(mode, when === "after reopen");
		expect(textOf(target.request.messages.filter(message => message.role === "assistant"))).not.toContain(
			RULE_BREAKING_TEXT,
		);
		expect(textOf(target.request.messages)).toContain("violated user-defined rule");
		if (when === "after reopen") {
			const live = await retryAfterUnansweredInterrupt(mode, false);
			expect(target.normalized).toEqual(live.normalized);
		}
	},
	60_000,
);

/**
 * A prompt whose answer fails after some text, then a custom message that starts a turn at idle (a background result),
 * whose run a gate stops before its first request (as a cost cap does), so the custom message is the last row. Then
 * manual Retry, live or after a reopen. Returns the Retry's request, and the whole of it but its session id.
 */
async function retryPastUnansweredCustomMessage(
	reopenBeforeRetry: boolean,
): Promise<{ request: MessagesRequest; normalized: unknown }> {
	const BACKGROUND_RESULT = "Background job finished: build ok.";
	let captured: MessagesRequest | undefined;
	let cwd = "";
	const runRetry = async (session: AgentSession, requests: MessagesRequest[]) => {
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		captured = requests[1];
	};
	await withMaintenanceSession(
		{ "compaction.enabled": false },
		"Probe result.",
		turn => (turn === 1 ? failsAfterPartialAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			cwd = session.sessionManager.getCwd();
			// The second model call is the custom message's run: the gate stops it before it is sent.
			let modelCalls = 0;
			session.agent.addBeforeModelCall(() => {
				modelCalls++;
				return modelCalls === 2 ? { stop: true, reason: "run stopped before its request" } : undefined;
			});
			await session.prompt("Prompt whose answer fails partially");
			await session.sendCustomMessage(
				{ customType: "background-result", content: BACKGROUND_RESULT, display: false, attribution: "agent" },
				{ triggerTurn: true },
			);
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			// No answer follows the custom message: it is the last message the session stores.
			const tail = session.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" || entry.type === "custom_message");
			expect(tail).toMatchObject({ type: "custom_message", customType: "background-result" });
			if (!reopenBeforeRetry) await runRetry(session, requests);
		},
		reopenBeforeRetry ? { resume: runRetry } : undefined,
	);
	if (!captured) throw new Error("Expected the manual Retry request");
	expect(textOf(captured.messages)).toContain(BACKGROUND_RESULT);
	return {
		request: captured,
		normalized: JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>")),
	};
}

// A custom message that started a turn no answer followed is context the failed turn before it trails, as it is for
// one that started none: Retry replaces the failed turn and sends the custom message, live and after a reopen.
it.each(["live", "after reopen"] as const)(
	"manual Retry after a failed turn and a custom message whose run was stopped before its request retries the turn (%s)",
	async when => {
		const target = await retryPastUnansweredCustomMessage(when === "after reopen");
		expect(textOf(target.request.messages.filter(message => message.role === "assistant"))).not.toContain(
			PARTIAL_ANSWER,
		);
		if (when === "after reopen") {
			const live = await retryPastUnansweredCustomMessage(false);
			expect(target.normalized).toEqual(live.normalized);
		}
	},
	60_000,
);

/** The `retry-replaced-turn` entries of the session's branch, each with its data. */
function retryReplacedEntries(session: AgentSession): unknown[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry => (entry.type === "custom" && entry.customType === "retry-replaced-turn" ? [entry.data] : []));
}

/** One way the live context drops a failed prompt's turn: the gateway's reply to it, and how the session runs it. */
interface DroppedTurnCase {
	settings?: Record<string, unknown>;
	failure: () => Response;
	/** Sees each session event while the failing prompt runs. */
	onFailureEvent?: (session: AgentSession, event: AgentSessionEvent) => void;
	/** Runs the failing prompt with a goal active. */
	goal?: boolean;
	/** Checks the live session once the failing prompt settled. */
	afterFailure?: (session: AgentSession) => void;
}

/**
 * The request a prompt at high effort sends after the gateway's second reply failed a prompt at low effort and the
 * live context dropped that turn: in the live session, and in a reopened one. The whole request is compared but its
 * session id, which a second session does not share. `marks` are the `retry-replaced-turn` entries the live session
 * holds once the failing prompt settled.
 */
async function requestsAfterDroppedTurn(
	failureCase: DroppedTurnCase,
): Promise<{ live: unknown; reopened: unknown; marks: unknown[] }> {
	let marks: unknown[] = [];
	const capture = async (reopenBeforePrompt: boolean): Promise<unknown> => {
		let captured: MessagesRequest | undefined;
		let cwd = "";
		const promptAfterFailure = async (session: AgentSession, requests: MessagesRequest[]) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Prompt after the dropped turn");
			expect(requests).toHaveLength(3);
			captured = requests[2];
		};
		await withMaintenanceSession(
			{ "compaction.enabled": false, ...failureCase.settings },
			"Probe result.",
			turn => (turn === 2 ? failureCase.failure() : answer(turn, { cacheWriteTokens: 100 })),
			async (session, requests) => {
				cwd = session.sessionManager.getCwd();
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Answer at high effort");
				session.setThinkingLevel(ThinkingLevel.Low);
				if (failureCase.goal) {
					const now = Date.now();
					session.setGoalModeState({
						enabled: true,
						mode: "active",
						goal: {
							id: "goal-dropped-turn",
							objective: "finish the ongoing work",
							status: "active",
							tokensUsed: 0,
							timeUsedSeconds: 0,
							createdAt: now,
							updatedAt: now,
						},
					});
				}
				const unsubscribe = session.subscribe(event => failureCase.onFailureEvent?.(session, event));
				await session.prompt("Prompt that fails at low effort");
				await session.waitForIdle();
				unsubscribe();
				if (failureCase.goal) session.setGoalModeState(undefined);
				expect(requests).toHaveLength(2);
				failureCase.afterFailure?.(session);
				if (!reopenBeforePrompt) {
					marks = retryReplacedEntries(session);
					await promptAfterFailure(session, requests);
				}
			},
			reopenBeforePrompt ? { resume: promptAfterFailure } : undefined,
		);
		if (!captured) throw new Error("Expected the request after the dropped turn");
		return JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>"));
	};
	const live = await capture(false);
	return { live, reopened: await capture(true), marks };
}

/** An HTTP 413 no compaction can answer. */
function payloadTooLarge(): Response {
	return Response.json(
		{ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } },
		{ status: 413, headers: { "x-should-retry": "false" } },
	);
}

// An empty 429 at a changed effort starts an auto-retry, which drops the failed turn from the live context before it
// waits. Cancelling the wait leaves no retry to record that: the drop is recorded once, so the request after a reopen
// is the one the live session sends, without the failed turn's controls.
it("sends the live request after an empty 429 whose retry wait was cancelled, on reopen", async () => {
	const { live, reopened, marks } = await requestsAfterDroppedTurn({
		settings: { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 5_000 },
		failure: emptyRateLimit,
		// The user cancels the retry while it waits. `auto_retry_start` comes just before the wait starts, in the same
		// task: a zero-delay timer runs once the wait is armed, with no real delay.
		onFailureEvent: (session, event) => {
			if (event.type === "auto_retry_start") setTimeout(() => session.abortRetry(), 0);
		},
	});
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain('"effort":"low"');
	// The drop at the wait and the error tail after the cancel see the same turn: one entry records it.
	expect(marks).toEqual([{ entryId: expect.any(String), dropped: true }]);
}, 60_000);

// A 413 that no compaction can answer is a dead end: the live context drops the failed turn and keeps it stored for
// the transcript. The drop is recorded, so the request after a reopen is the one the live session sends.
it("sends the live request after an HTTP 413 dead end, on reopen", async () => {
	const { live, reopened } = await requestsAfterDroppedTurn({ failure: payloadTooLarge });
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain('"effort":"low"');
}, 60_000);

// With a goal active the same dead end goes through the goal's own compaction check, which stores the empty 413 and
// ends the run there. It records the drop too, so the request after a reopen is the one the live session sends.
it("sends the live request after an HTTP 413 dead end with a goal active, on reopen", async () => {
	const { live, reopened, marks } = await requestsAfterDroppedTurn({ failure: payloadTooLarge, goal: true });
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain('"effort":"low"');
	expect(marks).toEqual([{ entryId: expect.any(String), dropped: true }]);
}, 60_000);

// A context overflow that arrives after some text is stored with that text; no compaction or promotion can answer it,
// so the live context drops it. The drop is recorded, so a reopen does not send the turn the live requests left out.
it("sends the live request after a context overflow that stored text, on reopen", async () => {
	const OVERFLOWED = "Partial answer before the context overflow";
	const { live, reopened, marks } = await requestsAfterDroppedTurn({
		failure: () =>
			eventStream([
				messageStart(2),
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: OVERFLOWED } },
				{
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "prompt is too long: 1000001 tokens > 1000000 maximum",
					},
				},
			]),
		afterFailure: session => {
			const stored = session.sessionManager
				.getBranch()
				.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "error" &&
						textOf(entry.message.content).includes(OVERFLOWED),
				);
			expect(stored).toBe(true);
		},
	});
	expect(reopened).toEqual(live);
	expect(JSON.stringify(live)).not.toContain(OVERFLOWED);
	expect(marks).toEqual([{ entryId: expect.any(String), dropped: true }]);
}, 60_000);

/**
 * Runs a high-effort turn followed by a low-effort turn whose failure drops it from live context (either an empty 429
 * whose retry wait is cancelled or an HTTP 413 dead end), then runs manual Retry (live or after a reopen) at high
 * effort and returns the retried request.
 */
async function retryAfterDroppedTurn(
	kind: "cancelled-429" | "http-413",
	reopenBeforeRetry: boolean,
): Promise<{ request: MessagesRequest; normalized: unknown }> {
	let captured: MessagesRequest | undefined;
	let cwd = "";
	const runRetry = async (session: AgentSession, requests: MessagesRequest[]) => {
		session.setThinkingLevel(ThinkingLevel.High);
		const retried = await session.retry();
		await session.waitForIdle();
		expect(retried).toBe(true);
		expect(requests).toHaveLength(3);
		captured = requests[2];
	};
	const settings =
		kind === "cancelled-429" ? { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 5_000 } : {};
	const failure =
		kind === "cancelled-429"
			? emptyRateLimit
			: () =>
					Response.json(
						{ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } },
						{ status: 413, headers: { "x-should-retry": "false" } },
					);
	await withMaintenanceSession(
		{ "compaction.enabled": false, ...settings },
		"Probe result.",
		turn => (turn === 2 ? failure() : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			cwd = session.sessionManager.getCwd();
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			const unsubscribe = session.subscribe(event => {
				if (kind === "cancelled-429" && event.type === "auto_retry_start") {
					setTimeout(() => session.abortRetry(), 0);
				}
			});
			await session.prompt("Prompt that fails at low effort");
			unsubscribe();
			expect(requests).toHaveLength(2);
			if (!reopenBeforeRetry) await runRetry(session, requests);
		},
		reopenBeforeRetry ? { resume: runRetry } : undefined,
	);
	if (!captured) throw new Error("Expected the manual Retry request");
	return {
		request: captured,
		normalized: JSON.parse(withoutCacheControl({ ...captured, metadata: undefined }).replaceAll(cwd, "<cwd>")),
	};
}

// Manual Retry after a live-dropped failed turn (an empty 429 whose retry wait was cancelled, or an HTTP 413 dead end)
// must still select and retry the stored failed turn, both live and after a reopen, sending the same request.
it.each([
	["an empty 429 whose retry wait was cancelled", "live", "cancelled-429", false],
	["an empty 429 whose retry wait was cancelled", "after reopen", "cancelled-429", true],
	["an HTTP 413 dead end", "live", "http-413", false],
	["an HTTP 413 dead end", "after reopen", "http-413", true],
] as const)(
	"manual Retry after %s sends one new request (%s)",
	async (_label, _when, kind, reopenBeforeRetry) => {
		const target = await retryAfterDroppedTurn(kind, reopenBeforeRetry);
		expect(target.request.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
		expect(textOf(target.request.messages[0])).toContain("Answer at high effort");
		expect(textOf(target.request.messages[1])).toContain("seen 1");
		expect(textOf(target.request.messages[2])).toContain("Prompt that fails at low effort");
		expect(JSON.stringify(target.request.messages)).not.toContain('"effort":"low"');
		if (reopenBeforeRetry) {
			const live = await retryAfterDroppedTurn(kind, false);
			expect(target.normalized).toEqual(live.normalized);
		}
	},
	60_000,
);

// A failed turn at the open tail goes through a native compaction, a handoff and /btw the way it does
// live. A side request converts the history the session holds, so a reopened session sends the same messages.
it.each(["native compaction", "handoff", "/btw"] as const)(
	"sends the same messages in %s after an open-tail failed turn as the live session",
	async side => {
		const nativeCompaction = side === "native compaction";
		const capture = async (
			reopenBeforeSide: boolean,
		): Promise<{ messages: MessagesRequest["messages"]; cwd: string }> => {
			let captured: MessagesRequest | undefined;
			let cwd = "";
			const act = async (session: AgentSession, requests: MessagesRequest[]) => {
				switch (side) {
					case "native compaction":
						await session.compact(undefined, { suppressContinuation: true });
						break;
					case "handoff":
						await session.compact(undefined, { mode: "handoff", suppressContinuation: true });
						break;
					case "/btw":
						await runBtwTurn(session, {
							question: "What was the last answer?",
							conversationKey: "btw:open-tail",
							onTextDelta: () => {},
							signal: new AbortController().signal,
						});
						break;
				}
				expect(requests).toHaveLength(2);
				captured = requests[1];
			};
			await withMaintenanceSession(
				{ "compaction.enabled": false, "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 },
				"Probe result.",
				turn => {
					if (turn === 1) return failsAfterPartialAnswer(turn);
					if (nativeCompaction && turn === 2) {
						return streamedAnswer(
							turn,
							{ type: "compaction", content: "Summary", signature: "sig" },
							[],
							"compaction",
						);
					}
					if (side === "handoff" && turn === 2) {
						return streamedAnswer(
							turn,
							{ type: "text", text: "" },
							[{ type: "text_delta", text: "## Goal\nAnswer using the conversation." }],
							"end_turn",
						);
					}
					return answer(turn, { cacheWriteTokens: 100 });
				},
				async (session, requests) => {
					cwd = session.sessionManager.getCwd();
					await session.prompt("Prompt whose answer fails");
					expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
					if (!reopenBeforeSide) await act(session, requests);
				},
				{ nativeCompaction, ...(reopenBeforeSide ? { resume: act } : {}) },
			);
			if (!captured) throw new Error("Expected a side request");
			return { messages: captured.messages, cwd };
		};

		const live = await capture(false);
		const resumed = await capture(true);
		const normalize = (entry: { messages: MessagesRequest["messages"]; cwd: string }) =>
			JSON.parse(withoutCacheControl(entry.messages).replaceAll(entry.cwd, "<cwd>"));
		expect(normalize(resumed)).toEqual(normalize(live));
		if (!nativeCompaction) expect(textOf(live.messages)).toContain(PARTIAL_ANSWER);
	},
	60_000,
);
