import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { removeDsmlToolMarkupLeak } from "@oh-my-pi/pi-ai/utils/dsml-leak";
import { removeTrailingTextToolCall } from "@oh-my-pi/pi-ai/utils/text-tool-call-leak";
import { assistantMessage, replayInput, responsesModel, type WireItem } from "./helpers/tai4";

const model = responsesModel();

function withNativeHistory(items: WireItem[]): AssistantMessage {
	return assistantMessage(model, [], {
		providerPayload: { type: "openaiResponsesHistory", provider: "openai", items },
	});
}

function callArgs(input: WireItem[], callId: string): unknown {
	const call = input.find(item => item.type === "function_call" && item.call_id === callId);
	return JSON.parse(String(call?.arguments));
}

it("replays a truncated function call with parseable diagnostic arguments so its output stays paired", () => {
	const truncated = JSON.stringify({ command: "curl https://example.com | jq .", i: "Fetch data" }).slice(0, -5);
	// No follow-up user message: the repaired history is the tail of the request (#15568).
	const input = replayInput(model, [
		withNativeHistory([
			{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_1" },
			{ type: "function_call", id: "fc_ok", call_id: "call_ok", name: "bash", arguments: "{}" },
			{ type: "function_call", id: "fc_bad", call_id: "call_bad", name: "bash", arguments: truncated },
			{ type: "function_call_output", call_id: "call_ok", output: "valid result" },
			{ type: "function_call_output", call_id: "call_bad", output: "durable result" },
		]),
	]);

	expect(callArgs(input, "call_bad")).toEqual({ __parseError: expect.any(String), __rawJson: truncated });
	expect(callArgs(input, "call_ok")).toEqual({});
	expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_bad", output: "durable result" });
	expect(JSON.stringify(input)).not.toContain("Orphan");
});

it("replays frozen caller-owned function calls without mutating them", () => {
	const input = replayInput(model, [
		withNativeHistory([
			Object.freeze({ type: "function_call", id: "fc_ok", call_id: "call_ok", name: "bash", arguments: '{"a":1}' }),
			Object.freeze({ type: "function_call", id: "fc_bad", call_id: "call_bad", name: "bash", arguments: '{"a":' }),
			Object.freeze({ type: "function_call_output", call_id: "call_ok", output: "ok" }),
			Object.freeze({ type: "function_call_output", call_id: "call_bad", output: "bad" }),
		]),
	]);

	expect(input).toContainEqual(expect.objectContaining({ call_id: "call_ok", arguments: '{"a":1}' }));
	expect(callArgs(input, "call_bad")).toMatchObject({ __rawJson: '{"a":' });
});

it("replays a DSML-cleaned turn without the leaked markup in its text, reasoning or arguments", () => {
	const leaked = { i: "Read the struct</｜DSML｜ parameter><｜DSML｜ parameter name=", path: "src/dict.rs" };
	const reasoning = {
		type: "reasoning",
		id: "rs_1",
		summary: [],
		content: [{ type: "reasoning_text", text: "Plan.</｜｜DSML｜｜parameter>" }],
	};
	const previous = withNativeHistory([
		reasoning,
		{
			type: "message",
			id: "msg_1",
			role: "assistant",
			content: [{ type: "output_text", text: "Checking.</｜｜DSML｜｜invoke>" }],
		},
		{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: JSON.stringify(leaked) },
	]);
	previous.content = [
		{ type: "thinking", thinking: "Plan.</｜｜DSML｜｜parameter>", thinkingSignature: JSON.stringify(reasoning) },
		{ type: "text", text: "Checking.</｜｜DSML｜｜invoke>" },
		{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: leaked },
	];

	expect(removeDsmlToolMarkupLeak(previous)).toBe(true);
	const input = replayInput(model, [previous]);

	expect(JSON.stringify(input)).not.toContain("DSML");
	expect(input).toContainEqual(
		expect.objectContaining({ type: "reasoning", content: [{ type: "reasoning_text", text: "Plan." }] }),
	);
	expect(input).toContainEqual(
		expect.objectContaining({ type: "message", content: [{ type: "output_text", text: "Checking." }] }),
	);
	expect(callArgs(input, "call_1")).toEqual({ i: "Read the struct", path: "src/dict.rs" });
});

it("replays a turn cut of its trailing text tool call without the call in its native message", () => {
	const leak = 'Planning the work.\n<tool_call>\n{"name": "todo", "arguments": {"op": "init"}}\n</tool_call>';
	const previous = withNativeHistory([
		{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_1" },
		{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: leak }] },
	]);
	previous.stopReason = "stop";
	previous.content = [{ type: "text", text: leak }];

	expect(removeTrailingTextToolCall(previous, [{ name: "todo" }])).toBe("todo");
	const input = replayInput(model, [previous]);

	expect(JSON.stringify(input)).not.toContain("tool_call");
	expect(input).toContainEqual(
		expect.objectContaining({ type: "message", content: [{ type: "output_text", text: "Planning the work." }] }),
	);
	expect(input).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "enc_1" }));
});

it("replays a turn cut of a trailing text tool call split across native message parts without the call", () => {
	const parts = ["Planning.\n<tool_", 'call>{"name":"echo","arguments":{}}</tool_call>'];
	const previous = withNativeHistory([
		{
			type: "message",
			id: "msg_1",
			role: "assistant",
			content: parts.map(text => ({ type: "output_text", text })),
		},
	]);
	previous.stopReason = "stop";
	// The message's text block joins every part, so the call is whole only there.
	previous.content = [{ type: "text", text: parts.join("") }];

	expect(removeTrailingTextToolCall(previous, [{ name: "echo" }])).toBe("echo");
	const input = replayInput(model, [previous]);

	expect(JSON.stringify(input)).not.toContain("<tool_");
	expect(input).toContainEqual(
		expect.objectContaining({ type: "message", content: [{ type: "output_text", text: "Planning." }] }),
	);
});
