// Duplicate Responses-family tool-call ids are composites (`callId|itemId`).
// The dedup suffix must reach the wire call_id — the FIRST segment, which
// normalizeResponsesToolCallId extracts at encode time — otherwise the request
// carries two function_call/function_call_output pairs sharing one call_id.
import { describe, expect, it } from "bun:test";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Message } from "@oh-my-pi/pi-ai/types";
import { normalizeResponsesToolCallId } from "@oh-my-pi/pi-ai/utils";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const model = testModel("openai-responses", "openai", "gpt-test", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});

const callTurn = (...ids: string[]) =>
	assistantMessage(
		ids.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: "a" } })),
		{ api: "openai-responses", provider: "openai", model: "gpt-test" },
	);

function transformIds(messages: Message[]) {
	const transformed = transformMessages(messages, model);
	return {
		callIds: transformed
			.flatMap(m => (m.role === "assistant" ? m.content.filter(b => b.type === "toolCall") : []))
			.map(b => b.id),
		results: transformed.flatMap(m => (m.role === "toolResult" ? [[m.toolCallId, m.content[0]]] : [])),
	};
}

const text = (value: string) => ({ type: "text" as const, text: value });

describe("deduplicateToolCallIds", () => {
	it("suffixes the call_id segment of composite ids so wire ids stay distinct", () => {
		const dupId = "call_x|fc_y";
		const { callIds, results } = transformIds([
			callTurn(dupId),
			toolResultMessage(dupId, "first"),
			callTurn(dupId),
			toolResultMessage(dupId, "second"),
		]);
		const wireIds = callIds.map(id => normalizeResponsesToolCallId(id).callId);
		expect(new Set(wireIds).size).toBe(2);
		// Each rewritten toolResult resolves to the same wire call_id as its call.
		expect(results.map(([id]) => normalizeResponsesToolCallId(id as string).callId)).toEqual(wireIds);
	});

	// Same-turn repeats: each id's first occurrence keeps its pending rewrites, so the
	// N-th real result pairs with the N-th call (no inverted pairing, no synthetic fill).
	it("pairs same-turn repeats 1:1 with their results in order, per id", () => {
		const { callIds, results } = transformIds([
			{ role: "user", content: "read four times", timestamp: 0 },
			callTurn("call_a", "call_b", "call_a", "call_b"),
			toolResultMessage("call_a", "first"),
			toolResultMessage("call_a", "second"),
			toolResultMessage("call_b", "third"),
			toolResultMessage("call_b", "fourth"),
		]);
		expect(callIds).toEqual(["call_a", "call_b", "call_a_dup1", "call_b_dup1"]);
		expect(results).toEqual([
			["call_a", text("first")],
			["call_a_dup1", text("second")],
			["call_b", text("third")],
			["call_b_dup1", text("fourth")],
		]);
	});

	it("keeps the original reasoning envelope but strips it when a later turn's call ID changes", () => {
		const id = "call_x|fc_y";
		const makeTurn = (reasoningOpaque: string) => {
			const turn = callTurn(id);
			turn.content.unshift({
				type: "thinking",
				thinking: "Read the file.",
				thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque }),
			});
			return turn;
		};
		const first = makeTurn("first-state");
		const later = makeTurn("later-state");

		const transformed = transformMessages(
			[first, toolResultMessage(id, "first"), later, toolResultMessage(id, "second")],
			model,
		);
		const assistants = transformed.filter(message => message.role === "assistant");

		expect(assistants[0]?.content[0]).toEqual({
			type: "thinking",
			thinking: "Read the file.",
			thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque: "first-state" }),
		});
		expect(assistants[1]?.content).toEqual([
			{ type: "thinking", thinking: "Read the file.", thinkingSignature: "reasoning_text" },
			{ type: "toolCall", id: "call_x_dup1|fc_y_dup1", name: "read", arguments: { path: "a" } },
		]);
	});
});
