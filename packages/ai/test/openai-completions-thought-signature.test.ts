import { describe, expect, it } from "bun:test";
import { completionsModel, deltaStream, replayToolTurn } from "./helpers/tai8";

const model = completionsModel({
	id: "gemini-3.7-flash",
	provider: "gemini",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
	reasoning: true,
});

/** Streams one `read` tool call; `call`/`fn`/`message` merge into the call, its function, and the delta. */
function replay(shape: { call?: object; fn?: object; message?: object }) {
	const toolCall = {
		index: 0,
		id: "call_1",
		type: "function",
		function: { name: "read", arguments: '{"path":"README.md"}', ...shape.fn },
		...shape.call,
	};
	const turn = deltaStream([{ role: "assistant", tool_calls: [toolCall], ...shape.message }], "tool_calls");
	// History is restored through JSON, as session persistence does.
	return replayToolTurn(model, turn, { restore: true });
}

const sig = { thought_signature: "opaque-signature" };

describe("OpenAI-compatible Gemini thought signatures", () => {
	it.each(["google", "vertex"])("round-trips the %s signature namespace", async namespace => {
		const { replayed } = await replay({ call: { extra_content: { [namespace]: sig } } });
		expect(replayed).toMatchObject({ tool_calls: [{ id: "call_1", extra_content: { [namespace]: sig } }] });
	});

	it("round-trips a function-level thought_signature", async () => {
		const { replayed } = await replay({ fn: sig });
		expect(replayed).toMatchObject({ tool_calls: [{ id: "call_1", function: sig }] });
		expect(replayed).not.toHaveProperty("reasoning_details");
		expect(replayed).not.toHaveProperty(["tool_calls", 0, "extra_content"]);
	});

	it.each(["thinking_signature", "thought_signature", "reasoning_signature"])(
		"round-trips a message-level %s",
		async field => {
			const { replayed } = await replay({ message: { [field]: "opaque-signature" } });
			expect(replayed[field]).toBe("opaque-signature");
			if (field === "reasoning_signature") {
				expect(replayed).not.toHaveProperty("thinking_signature");
				expect(replayed).not.toHaveProperty("thought_signature");
			}
		},
	);

	it("preserves extra_content, function.thought_signature, and a message-level signature together", async () => {
		const { replayed } = await replay({
			message: { thinking_signature: "message-sig" },
			fn: { thought_signature: "function-sig" },
			call: { extra_content: { google: { thought_signature: "per-call-sig" } } },
		});
		expect(replayed).toMatchObject({
			thinking_signature: "message-sig",
			tool_calls: [
				{
					id: "call_1",
					function: { thought_signature: "function-sig" },
					extra_content: { google: { thought_signature: "per-call-sig" } },
				},
			],
		});
	});
});
