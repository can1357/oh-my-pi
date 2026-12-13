// Custom same-model endpoints own opaque tool-call IDs; cross-model replay must
// normalize them for the Anthropic target.
import { expect, it } from "bun:test";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

// Invalid under Anthropic's 64-character alphanumeric ID contract.
const GEMINI_ID = `call_abc123/thoughtSignature=CiQBxY9z${"a".repeat(80)}==`;
const model = testModel("anthropic-messages", "custom-gemini", "gemini-3-pro", {
	baseUrl: "https://proxy.example.com/anthropic",
	contextWindow: 1_000_000,
});

function emittedIds(source: Partial<AssistantMessage>) {
	const transformed = transformMessages(
		[
			{ role: "user", content: "weather?", timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: GEMINI_ID, name: "get_weather", arguments: {} }], source),
			toolResultMessage(GEMINI_ID, "15C", { toolName: "get_weather" }),
		],
		model,
	);
	const callId = transformed
		.flatMap(m => (m.role === "assistant" ? m.content : []))
		.find(b => b.type === "toolCall")?.id;
	const resultId = transformed.find(m => m.role === "toolResult")?.toolCallId;
	return { callId, resultId };
}

it("round-trips a same-model opaque tool-call id verbatim", () => {
	expect(emittedIds({ provider: "custom-gemini", model: "gemini-3-pro" })).toEqual({
		callId: GEMINI_ID,
		resultId: GEMINI_ID,
	});
});

it("sanitizes a foreign-origin tool-call id to a valid Anthropic id, keeping call/result paired", () => {
	const { callId, resultId } = emittedIds({ provider: "openai", model: "gpt-4" });
	expect(callId).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
	expect(resultId).toBe(callId);
});

const claude = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-5");
const codex = { api: "openai-responses", provider: "openai", model: "gpt-5" } as const;

function emittedResults(messages: Parameters<typeof transformMessages>[0]) {
	const transformed = transformMessages(messages, claude);
	const calls = transformed.flatMap(m => (m.role === "assistant" ? m.content : [])).filter(b => b.type === "toolCall");
	return transformed.flatMap(m =>
		m.role === "toolResult"
			? [
					{
						call: calls.find(c => c.id === m.toolCallId)?.name,
						text: m.content[0]?.type === "text" && m.content[0].text,
					},
				]
			: [],
	);
}

it("keeps a Codex answer whose result names only the call_id of a composite call", () => {
	expect(
		emittedResults([
			{ role: "user", content: "Choose a database.", timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: "call_B|fc_1", name: "ask", arguments: {} }], codex),
			toolResultMessage("call_B", "Local Only", { toolName: "ask" }),
		]),
	).toEqual([{ call: "ask", text: "Local Only" }]);
});

it.each(["openai-completions", "openai-responses"] as const)(
	"does not send a new answer to a completed %s call",
	api => {
		expect(
			emittedResults([
				{ role: "user", content: "Choose a database.", timestamp: 0 },
				assistantMessage([{ type: "toolCall", id: "call_A", name: "read", arguments: {} }], { ...codex, api }),
				toolResultMessage("call_A", "old.txt"),
				assistantMessage([{ type: "toolCall", id: "call_A|fc_new", name: "ask", arguments: {} }], codex),
				toolResultMessage("call_A", "B", { toolName: "ask" }),
			]),
		).toEqual([
			{ call: "read", text: "old.txt" },
			{ call: "ask", text: "B" },
		]);
	},
);

it.each(["call_A|fc_new", "call_A", "call_A|fc_other"])(
	"keeps the retry result %s when a duplicate of the completed item arrives first",
	resultId => {
		const old = "call_A|fc_old";
		const read = (id: string) => assistantMessage([{ type: "toolCall", id, name: "read", arguments: {} }], codex);
		expect(
			emittedResults([
				read(old),
				toolResultMessage(old, "first"),
				read("call_A|fc_new"),
				toolResultMessage(old, "first"),
				toolResultMessage(resultId, "fresh"),
			]),
		).toEqual([
			{ call: "read", text: "first" },
			{ call: "read", text: "fresh" },
		]);
	},
);

it("pairs an opaque Chat Completions id exactly even when a Responses call shares its prefix", () => {
	expect(
		emittedResults([
			{ role: "user", content: "Inspect.", timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: "call_A", name: "search", arguments: {} }], codex),
			toolResultMessage("call_A", "found"),
			assistantMessage([{ type: "toolCall", id: "call_A|opaque", name: "read", arguments: {} }], {
				api: "openai-completions",
				provider: "openai",
				model: "gpt-4o",
			}),
			toolResultMessage("call_A|opaque", "contents"),
		]),
	).toEqual([
		{ call: "search", text: "found" },
		{ call: "read", text: "contents" },
	]);
});
