import { expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { isEmptyErrorTurn } from "@oh-my-pi/pi-coding-agent/session/messages";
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
