import { describe, expect, it } from "bun:test";
import { wrapInbandToolStream } from "../src/dialect/owned-stream";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

import { assistant } from "./helpers/uai5";

const TOOLS = [
	{
		name: "echo",
		description: "Echo a message.",
		parameters: {
			type: "object",
			properties: { msg: { type: "string" } },
			required: ["msg"],
		},
	},
];

const TOOL_CALL_TEXT = "<tool_call>echo\n<arg_key>msg</arg_key>\n<arg_value>hi</arg_value>\n</tool_call>\n";
const FABRICATION_TEXT = "<tool_response>\nFAKE RESULT\n</tool_response>";

// An assistant turn that issues one real tool call, then hallucinates its own
// tool result (the fabrication boundary).
function makeInner(): AssistantMessageEventStream {
	const inner = new AssistantMessageEventStream();
	const seed = assistant([]);
	inner.push({ type: "start", partial: seed });
	inner.push({ type: "text_delta", contentIndex: 0, delta: TOOL_CALL_TEXT, partial: seed });
	inner.push({ type: "text_delta", contentIndex: 0, delta: FABRICATION_TEXT, partial: seed });
	const full = assistant([{ type: "text", text: TOOL_CALL_TEXT + FABRICATION_TEXT }]);
	inner.push({ type: "done", reason: "stop", message: full });
	inner.end(full);
	return inner;
}

describe("wrapInbandToolStream fabrication handling", () => {
	it.each([
		[undefined, true],
		[false, false],
	] as const)("drops fabricated results with abortOnFabrication=%s", async (option, expected) => {
		let aborted = false;
		const wrapped = wrapInbandToolStream(
			makeInner(),
			TOOLS,
			"glm",
			() => {
				aborted = true;
			},
			option,
		);
		const { content } = await wrapped.result();
		expect(aborted).toBe(expected);
		expect(content.filter(block => block.type === "toolCall")).toEqual([
			expect.objectContaining({ name: "echo", arguments: { msg: "hi" } }),
		]);
		expect(
			content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join(""),
		).not.toContain("FAKE RESULT");
	});
});

describe("wrapInbandToolStream reasoning", () => {
	it("turns the dialect's reasoning tags in the reply text into a thinking block", async () => {
		const reply = "<think>\nCheck the config first.\n</think>\nDone.";
		const inner = new AssistantMessageEventStream();
		const seed = assistant([]);
		inner.push({ type: "start", partial: seed });
		inner.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: seed });
		const full = assistant([{ type: "text", text: reply }]);
		inner.push({ type: "done", reason: "stop", message: full });
		inner.end(full);
		const { content } = await wrapInbandToolStream(inner, TOOLS, "glm").result();
		expect(content.map(block => block.type)).toEqual(["thinking", "text"]);
		expect(content[0]).toMatchObject({ thinking: expect.stringContaining("Check the config first.") });
	});
});
