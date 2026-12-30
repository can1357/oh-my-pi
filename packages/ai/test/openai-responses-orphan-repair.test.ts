import { describe, expect, it } from "bun:test";
import type { ResponseInput } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	buildResponsesInput,
	hoistInterleavedResponsesToolBatchMessages,
	repairOrphanResponsesToolCalls,
	repairOrphanResponsesToolOutputs,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, responsesModel, toolResult } from "./helpers/tai4";

const call = (callId: string) => ({ type: "function_call", call_id: callId, name: "read", arguments: "{}" });
const output = (callId: string, text: string) => ({ type: "function_call_output", call_id: callId, output: text });
const interrupted = (callId: string, type = "function_call_output") =>
	expect.objectContaining({ type, call_id: callId, output: expect.stringMatching(/interrupted/i) });

describe("orphan repair", () => {
	it("appends a synthetic function_call_output right after a call with no result", () => {
		const user = { role: "user", content: [{ type: "input_text", text: "continue" }] };
		const repaired = repairOrphanResponsesToolCalls([call("call_a"), user] as ResponseInput);
		expect(repaired).toEqual([call("call_a"), interrupted("call_a"), user]);
	});

	it("keeps a partly answered parallel batch contiguous (#25176)", () => {
		const [a, b, c, a1] = [call("call_a"), call("call_b"), call("call_c"), output("call_a", "ok")];
		expect(repairOrphanResponsesToolCalls([a, b, c, a1] as ResponseInput)).toEqual([
			a,
			b,
			c,
			interrupted("call_b"),
			interrupted("call_c"),
			a1,
		]);
	});

	it("keeps a batch contiguous across reasoning streamed between its calls", () => {
		const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
		const [a, b, c] = [call("call_a"), call("call_b"), call("call_c")];
		const outputs = [output("call_a", "ok"), output("call_c", "ok")];
		expect(repairOrphanResponsesToolCalls([a, b, reasoning, c, ...outputs] as ResponseInput)).toEqual([
			a,
			b,
			reasoning,
			c,
			interrupted("call_b"),
			...outputs,
		]);
	});

	it("answers an interrupted round before the next round starts", () => {
		const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
		const next = [reasoning, call("call_b"), output("call_b", "ok")];
		expect(repairOrphanResponsesToolCalls([call("call_a"), ...next] as ResponseInput)).toEqual([
			call("call_a"),
			interrupted("call_a"),
			...next,
		]);
	});

	it("uses custom_tool_call_output for an orphan custom_tool_call", () => {
		const custom = { type: "custom_tool_call", call_id: "call_c", name: "apply_patch", input: "patch" };
		const repaired = repairOrphanResponsesToolCalls([custom] as ResponseInput);
		expect(repaired).toEqual([custom, interrupted("call_c", "custom_tool_call_output")]);
	});

	it("returns the input unchanged when every call is followed by its output", () => {
		const input = [call("call_a"), output("call_a", "ok")] as ResponseInput;
		expect(repairOrphanResponsesToolCalls(input)).toBe(input);
		expect(repairOrphanResponsesToolOutputs(input)).toBe(input);
	});

	it("never pairs a call with an output that precedes it in replay order", () => {
		const input = [output("call_a", "stale"), call("call_a")] as ResponseInput;
		expect(repairOrphanResponsesToolCalls(input).at(-1)).toEqual(interrupted("call_a"));
		const outputsRepaired = repairOrphanResponsesToolOutputs(input);
		expect(outputsRepaired[0]).toMatchObject({
			type: "message",
			role: "assistant",
			content: expect.stringContaining("stale"),
		});
		expect(outputsRepaired[1]).toBe(input[1]);
	});
});

describe("assistant messages interleaved in a tool-call batch", () => {
	// deepseek-v4-flash on opencode-go (Console Go) rejects an assistant message
	// interleaved between a function_call batch and its function_call_output items.
	const model = responsesModel({
		id: "deepseek-v4-flash",
		provider: "opencode-go",
		baseUrl: "https://opencode.ai/zen/go/v1",
	});

	function wireTypes(assistant: AssistantMessage, callIds: string[]): { items: ResponseInput; types: string[] } {
		const items = buildResponsesInput({
			model,
			context: { messages: [assistant, ...callIds.map(id => toolResult(id, "read", `out ${id}`))] },
			strictResponsesPairing: false,
			supportsImageDetailOriginal: false,
		});
		const types = items.map(item =>
			"type" in item && item.type ? item.type : `message:${"role" in item && item.role}`,
		);
		return { items, types };
	}
	const readCall = (id: string) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: id } });

	it("hoists a trailing text block before its tool-call batch", () => {
		// Model streamed [thinking, 3 tool calls, trailing "</thinking" text].
		const assistant = assistantMessage(model, [
			{ type: "thinking", thinking: "let me call some tools" },
			readCall("call_a"),
			readCall("call_b"),
			readCall("call_c"),
			{ type: "text", text: "<think>\n</thinking\n</think>" },
		]);
		const { items, types } = wireTypes(assistant, ["call_a", "call_b", "call_c"]);
		// The demoted-thinking text is preserved verbatim as the hoisted message.
		expect(JSON.stringify(items[0])).toContain("</thinking");
		expect(types).toEqual(["message", ...Array(3).fill("function_call"), ...Array(3).fill("function_call_output")]);
	});

	it("leaves an already-canonical message → calls → outputs turn unchanged", () => {
		const assistant = assistantMessage(model, [
			{ type: "text", text: "calling read on two files" },
			readCall("call_a"),
			readCall("call_b"),
		]);
		expect(wireTypes(assistant, ["call_a", "call_b"]).types).toEqual([
			"message",
			...Array(2).fill("function_call"),
			...Array(2).fill("function_call_output"),
		]);
	});

	it("leaves commentary between completed sequential tool rounds in place", () => {
		const commentary = (content: string) => ({ type: "message", role: "assistant", content });
		const input = [
			{ type: "message", role: "user", content: "go" },
			call("call_a"),
			output("call_a", "a"),
			commentary("after a"),
			call("call_b"),
			output("call_b", "b"),
			commentary("after b"),
		] as ResponseInput;
		expect(hoistInterleavedResponsesToolBatchMessages(input)).toEqual(input);
	});
});
