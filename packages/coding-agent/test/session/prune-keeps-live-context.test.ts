import { expect, it } from "bun:test";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { Message } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isEmptyErrorTurn } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	answer,
	expectContinues,
	type MessagesRequest,
	probeAnswer,
	prunedToolResultCount,
	streamedAnswer,
	textOf,
	toolResultOf,
	withMaintenanceSession,
} from "../helpers/anthropic-maintenance";

it("sends the compacted context on the next request after a mid-run handoff", async () => {
	const old = "ARCHIVED HISTORY";
	const kept = "CURRENT TASK";
	const handoff = "## Goal\nFinish the current task from the probe result.";
	await withMaintenanceSession(
		{
			"compaction.enabled": true,
			"compaction.methodOrder": ["handoff"],
			"compaction.asyncEnabled": false,
			"compaction.midTurnEnabled": true,
			"compaction.keepRecentTokens": 256,
			"compaction.thresholdTokens": 20_000,
			"contextPromotion.enabled": false,
		},
		"Probe result.",
		turn => {
			if (turn === 2) return probeAnswer(turn, { inputTokens: 24_000 });
			if (turn === 3) {
				return streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: handoff }],
					"end_turn",
				);
			}
			return answer(turn);
		},
		async (session, requests) => {
			await session.sendCustomMessage(
				{ customType: "test-aside", content: kept, display: true },
				{ deliverAs: "aside", triggerTurn: true },
			);
			await session.waitForIdle();

			const cuts = session.sessionManager.getBranch().filter(entry => entry.type === "compaction");
			expect(cuts).toHaveLength(1);
			const cut = cuts[0]!;
			expect(cut.tokensBefore).toBeGreaterThan(20_000);
			expect(cut.method).toBe("handoff");
			expect(cut.summary).toContain(handoff);
			const firstKept = session.sessionManager.getEntry(cut.firstKeptEntryId);
			if (firstKept?.type !== "message" || firstKept.message.role !== "assistant") {
				throw new Error("Expected the kept region to start at the earlier answer");
			}
			const keptStartText = textOf(firstKept.message.content).trim();
			expect(keptStartText).toBe("seen 1");

			expect(requests).toHaveLength(4);
			const [, before, side, next] = requests;
			expect(textOf(before.messages.map(message => message.content))).toContain(old);
			expect(toolResultOf(side, "toolu_2")).toBeDefined();
			const nextText = textOf(next.messages.map(message => message.content));
			expect(nextText).toContain(handoff);
			expect(nextText).toContain(kept);
			expect(nextText).toContain(keptStartText);
			expect(nextText).not.toContain(old);
			expect(textOf(toolResultOf(next, "toolu_2"))).toContain("Probe result.");

			const tokenizer = session.agent.tokenizer;
			const wireTokens = (request: MessagesRequest) =>
				tokenizer.countTokens(textOf(request.system)) +
				(request.tools ?? []).reduce(
					(sum, tool) =>
						sum + tokenizer.countTokens([tool.name, tool.description ?? "", JSON.stringify(tool.input_schema)]),
					0,
				) +
				tokenizer.countTokens(textOf(request.messages.map(message => message.content)));
			// The projection counts message and tool framing differently from the wire estimate.
			expect(Math.abs(wireTokens(next) - cut.tokensAfter!)).toBeLessThan(512);
			expect(wireTokens(before) - wireTokens(next)).toBeGreaterThan(8000);
		},
		{ seedPrompt: `${old}\n${"Earlier work and results.\n".repeat(2400)}` },
	);
}, 60_000);

async function runPruneCase(
	refusals: number,
	toolText: string,
	check: (before: Message[], after: Message[], requests: MessagesRequest[], session: AgentSession) => void,
): Promise<void> {
	await withMaintenanceSession(
		{ "compaction.enabled": false, "compaction.dropUseless": true },
		toolText,
		turn => (turn === 1 ? probeAnswer(turn) : answer(turn, { cacheWriteTokens: 100 })),
		async (session, requests) => {
			const streamFn = session.agent.streamFn;
			let refused = 0;
			const providerContexts: Message[][] = [];
			session.agent.streamFn = (model, context, options) => {
				if (refused < refusals) {
					refused++;
					const stream = new AssistantMessageEventStream();
					stream.push({
						type: "error",
						reason: "error",
						error: {
							role: "assistant",
							content: [],
							api: model.api,
							provider: model.provider,
							model: model.id,
							stopReason: "error",
							errorStatus: 429,
							errorMessage: "Rate limited",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							timestamp: Date.now(),
						},
					});
					stream.end();
					return stream;
				}
				providerContexts.push(structuredClone(context.messages));
				return streamFn(model, context, options);
			};
			for (let i = 0; i < refusals; i++) {
				await session.prompt(`Refused prompt ${i + 1}`);
				await session.waitForIdle();
			}
			await session.prompt("Run the probe");
			await session.waitForIdle();
			expect(prunedToolResultCount(session)).toBe(1);
			await session.prompt("Continue after the prune");
			await session.waitForIdle();
			expect(requests).toHaveLength(3);
			check(providerContexts[1]!, providerContexts[2]!, requests, session);
		},
	);
}

it("keeps empty error turns in live context when pruning a tool result", async () => {
	await runPruneCase(2, "A consumed result.\n".repeat(50), (before, after, requests) => {
		const beforeResult = before.findIndex(message => message.role === "toolResult");
		const afterResult = after.findIndex(message => message.role === "toolResult");
		expect(beforeResult).toBeGreaterThan(0);
		expect(afterResult).toBeGreaterThan(0);
		const prefix = before.slice(0, beforeResult);
		expect(
			prefix.filter(
				message => message.role === "assistant" && message.errorStatus === 429 && isEmptyErrorTurn(message),
			),
		).toHaveLength(2);
		const requestContent = (messages: Message[]) => messages.map(({ role, content }) => ({ role, content }));
		expect(requestContent(after.slice(0, afterResult))).toEqual(requestContent(prefix));
		const prefixRequest = (request: MessagesRequest): MessagesRequest => {
			const target = toolResultOf(request, "toolu_1");
			const end = request.messages.findIndex(
				message => Array.isArray(message.content) && message.content.includes(target),
			);
			expect(end).toBeGreaterThan(0);
			return { ...request, messages: request.messages.slice(0, end) };
		};
		expectContinues(prefixRequest(requests[1]!), prefixRequest(requests[2]!));
	});
}, 60_000);

it("still replaces a pruned result when its savings exceed the cache write", async () => {
	const large = "Large consumed probe result.\n".repeat(1000);
	await runPruneCase(0, large, (_before, _after, requests, session) => {
		const before = textOf(toolResultOf(requests[1]!, "toolu_1"));
		const after = textOf(toolResultOf(requests[2]!, "toolu_1"));
		const tokenizer = session.agent.tokenizer;
		// At 20 reads per write, one read of the saved result outweighs the fixture's 100 cache-write tokens.
		expect(tokenizer.countTokens(before) - tokenizer.countTokens(after)).toBeGreaterThan(2000);
		expect(before.trimStart().startsWith("Large consumed probe result.")).toBe(true);
		expect(after.trim()).toBe(USELESS_NOTICE);
	});
}, 60_000);
