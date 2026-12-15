import { describe, expect, it } from "bun:test";
import { capturePayload, completionsModel, deltaStream, replayToolTurn, runStream, userContext } from "./helpers/tai8";

// LiteLLM serving Anthropic with thinking streams `thinking_blocks` (plus a
// `provider_specific_fields` mirror) and requires them back verbatim on the
// assistant tool-call turn: https://docs.litellm.ai/docs/reasoning_content#tool-calling-with-thinking

const liteLLM = (id = "claude-test") =>
	completionsModel({ id, provider: "litellm", baseUrl: "http://127.0.0.1:4000/v1", reasoning: true });

const toolCallDelta = {
	tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }],
};
const thinking = (text: string, signature: string) => [{ type: "thinking", thinking: text, signature }];
const replay = (deltas: Record<string, unknown>[], replayModel = liteLLM()) =>
	replayToolTurn(liteLLM(), deltaStream([...deltas, toolCallDelta], "tool_calls"), { replayModel });

describe("openai-completions LiteLLM thinking_blocks", () => {
	it("captures the signed block once and replays it on the tool-call turn", async () => {
		const { assistant, replayed } = await replay([
			{
				role: "assistant",
				reasoning_content: "I should list files.",
				thinking_blocks: thinking("I should list files.", ""),
				provider_specific_fields: { thinking_blocks: thinking("I should list files.", "") },
			},
			// Signature split across deltas must concatenate, like Anthropic signature_delta.
			{ reasoning_content: "", thinking_blocks: thinking("", "SIG_part1_") },
			{ reasoning_content: "", thinking_blocks: thinking("", "part2") },
		]);

		expect(assistant.content.filter(block => block.type === "thinking")).toEqual([
			{
				type: "thinking",
				thinking: "I should list files.",
				thinkingSignature: "SIG_part1_part2",
				summary: false,
				duration: expect.any(Number),
			},
		]);
		expect(replayed.thinking_blocks).toEqual(thinking("I should list files.", "SIG_part1_part2"));
		expect(replayed.tool_calls).toMatchObject([{ id: "call_1" }]);
	});

	it("reads the provider_specific_fields mirror and keeps hidden, redacted, and sequential blocks in order", async () => {
		const mirrored = (blocks: unknown[]) => ({ provider_specific_fields: { thinking_blocks: blocks } });
		const { replayed } = await replay([
			// Hidden thinking: signature with no text.
			{ role: "assistant", ...mirrored(thinking("", "SIG_hidden")) },
			mirrored([{ type: "redacted_thinking", data: "REDACTED_BLOB" }]),
			mirrored(thinking("first", "")),
			mirrored(thinking("", "SIG_first")),
			// Text after a signature opens the next block.
			mirrored(thinking("second", "")),
			mirrored(thinking("", "SIG_second")),
		]);

		expect(replayed.thinking_blocks).toEqual([
			{ type: "thinking", thinking: "", signature: "SIG_hidden" },
			{ type: "redacted_thinking", data: "REDACTED_BLOB" },
			{ type: "thinking", thinking: "first", signature: "SIG_first" },
			{ type: "thinking", thinking: "second", signature: "SIG_second" },
		]);
	});

	it("keeps recovered thinking outside the signed provider block", async () => {
		const { assistant, replayed } = await replay([
			{ thinking_blocks: thinking("Signed.", "SIG") },
			{ content: "<think>Additional.</think>Answer." },
		]);
		expect(assistant.content.filter(block => block.type === "thinking")).toMatchObject([
			{ thinking: "Signed.", thinkingSignature: "SIG" },
			{ thinking: "Additional." },
		]);
		expect(replayed.thinking_blocks).toEqual(thinking("Signed.", "SIG"));
	});

	it("does not replay signatures to a different model", async () => {
		const { replayed } = await replay(
			[
				{ role: "assistant", thinking_blocks: thinking("plan", "SIG_other_model") },
				{ thinking_blocks: [{ type: "redacted_thinking", data: "REDACTED_BLOB" }] },
			],
			liteLLM("claude-other"),
		);

		expect(replayed.thinking_blocks).toBeUndefined();
		expect(JSON.stringify(replayed)).not.toContain("SIG_other_model");
	});

	it("leaves plain reasoning_content turns without thinking_blocks", async () => {
		const { replayed } = await replay([{ role: "assistant", reasoning_content: "plain" }]);
		expect(replayed.thinking_blocks).toBeUndefined();
	});
});

describe("openai-completions LiteLLM Gemini thought signatures", () => {
	it("replays trailing signatures only on the issuing LiteLLM wire, model and provider", async () => {
		const spec = { id: "gemini-4-neon", provider: "workbench", baseUrl: "https://example.com/v1" };
		const model = completionsModel({ ...spec, providerType: "litellm" });
		const plain = completionsModel(spec);
		const deltas = [
			{ role: "assistant", content: "63" },
			{ provider_specific_fields: { thought_signatures: ["SIG"], unrelated: true } },
		];
		const { result } = await runStream(model, userContext(), [deltaStream(deltas)]);
		const context = { messages: [...userContext().messages, result, ...userContext("next").messages] };
		const { messages } = await capturePayload(model, context);
		expect(messages[1]).toEqual({
			role: "assistant",
			content: "63",
			provider_specific_fields: { thought_signatures: ["SIG"] },
		});
		for (const target of [plain, { ...model, id: "other" }, liteLLM(model.id)]) {
			expect((await capturePayload(target, context)).messages[1].provider_specific_fields).toBeUndefined();
		}
		const unsigned = await runStream(plain, userContext(), [deltaStream(deltas)]);
		expect(unsigned.result.content).toEqual([{ type: "text", text: "63" }]);
	});

	it("keeps server-side call and response signatures off the following text", async () => {
		const model = liteLLM("gemini-4-neon");
		const { result } = await runStream(model, userContext(), [
			deltaStream([
				{
					provider_specific_fields: {
						thought_signatures: ["TOOL_SIG", "RESPONSE_SIG"],
						server_side_tool_invocations: [
							{
								id: "search_1",
								tool_type: "GOOGLE_SEARCH",
								args: {},
								response: {},
								thought_signature: "TOOL_SIG",
								response_thought_signature: "RESPONSE_SIG",
							},
						],
					},
				},
				{ content: "63" },
				{ provider_specific_fields: { thought_signatures: ["TEXT_SIG"] } },
			]),
		]);
		expect(result.content).toMatchObject([{ type: "text", textSignature: JSON.stringify(["TEXT_SIG"]) }]);
		const { messages } = await capturePayload(model, { messages: [...userContext().messages, result] });
		expect(messages[1].provider_specific_fields).toEqual({ thought_signatures: ["TEXT_SIG"] });
	});

	it("keeps text and tool signatures on their respective parts", async () => {
		const { replayed } = await replayToolTurn(
			liteLLM("gemini-4-neon"),
			deltaStream(
				[
					{ content: "Checking.", provider_specific_fields: { thought_signatures: ["TEXT"] } },
					{
						tool_calls: [{ ...toolCallDelta.tool_calls[0], id: "call_1__thought__SIG" }],
						provider_specific_fields: { thought_signatures: ["SIG"] },
					},
				],
				"tool_calls",
			),
		);
		expect(replayed.tool_calls?.[0].id).toBe("call_1__thought__SIG");
		expect(replayed.provider_specific_fields).toEqual({ thought_signatures: ["TEXT"] });
	});
});
