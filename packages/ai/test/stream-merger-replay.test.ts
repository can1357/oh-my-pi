import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, AssistantMessageEvent, Model } from "@oh-my-pi/pi-ai/types";
import { completionsModel, deltaStream, recordingFetch, replayToolTurn, userContext } from "./helpers/tai8";

type Delta = Record<string, unknown>;

const liteLLM = completionsModel({
	id: "claude-test",
	provider: "litellm",
	baseUrl: "http://127.0.0.1:4000/v1",
	reasoning: true,
});

const toolCall = {
	tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
};
const thinkingBlock = (thinking: string, signature: string) => ({
	thinking_blocks: [{ type: "thinking", thinking, signature }],
});
const replay = (
	model: Model<"openai-completions">,
	deltas: Delta[],
	options?: {
		restore?: boolean;
		beforeReplay?: (assistant: AssistantMessage) => void;
		replayModel?: Model<"openai-completions">;
	},
) => replayToolTurn(model, deltaStream([...deltas, toolCall], "tool_calls"), options);
const signedEntries = (replayed: Record<string, unknown>, signature: string) =>
	(replayed.thinking_blocks as { type: string; thinking: string; signature?: string }[] | undefined)?.filter(
		entry => entry.signature === signature,
	);

describe("stream merger: LiteLLM thinking_blocks around recovered and visible content", () => {
	// Anthropic validates a replayed thinking block's text against its signature.
	it("keeps the signature on the text it signs when a <think> section comes between them", async () => {
		const { replayed } = await replay(liteLLM, [
			thinkingBlock("Signed.", ""),
			{ content: "<think>Additional.</think>" },
			thinkingBlock("", "SIG"),
		]);
		expect(replayed.thinking_blocks).toEqual([{ type: "thinking", thinking: "Signed.", signature: "SIG" }]);
	});

	it("keeps a LiteLLM signature after whitespace before recovered thinking", async () => {
		const { replayed } = await replay(liteLLM, [
			thinkingBlock("Signed.", ""),
			{ content: "\n<think>Additional.</think>" },
			thinkingBlock("", "SIG"),
		]);
		expect(signedEntries(replayed, "SIG")).toEqual([{ type: "thinking", thinking: "Signed.", signature: "SIG" }]);
	});

	it("ends the LiteLLM block when whitespace is followed by visible text", async () => {
		const { replayed } = await replay(liteLLM, [
			thinkingBlock("Signed.", ""),
			{ content: "\n" },
			{ content: "Visible." },
			thinkingBlock("", "SIG"),
		]);
		expect(signedEntries(replayed, "SIG")).toEqual([{ type: "thinking", thinking: "", signature: "SIG" }]);
	});

	it("starts a new block after visible text instead of joining an earlier unsigned one", async () => {
		const { replayed } = await replay(liteLLM, [
			thinkingBlock("A.", ""),
			{ content: "Visible." },
			{ content: "<think>Recovered.</think>" },
			thinkingBlock("B.", "SIG_B"),
		]);
		expect(signedEntries(replayed, "SIG_B")).toEqual([{ type: "thinking", thinking: "B.", signature: "SIG_B" }]);
	});

	it("does not sign text that visible text already ended", async () => {
		const { replayed } = await replay(liteLLM, [
			thinkingBlock("A", ""),
			{ content: "Visible." },
			{ content: "<think>Other.</think>" },
			thinkingBlock("", "S"),
		]);
		expect(signedEntries(replayed, "S")).toEqual([{ type: "thinking", thinking: "", signature: "S" }]);
	});

	it("does not extend a signed block's signature after visible text", async () => {
		const { replayed } = await replay(liteLLM, [
			thinkingBlock("A", "S1"),
			{ content: "Answer." },
			{ content: "<think>X</think>" },
			thinkingBlock("", "S2"),
		]);
		expect(signedEntries(replayed, "S1")).toEqual([{ type: "thinking", thinking: "A", signature: "S1" }]);
	});

	it("keeps each signature on its own block across a tool call", async () => {
		const call = (index: number) => ({
			tool_calls: [{ index, id: `call_${index}`, type: "function", function: { name: "read", arguments: "{}" } }],
		});
		const { replayed } = await replayToolTurn(
			liteLLM,
			deltaStream(
				[
					thinkingBlock("A", ""),
					thinkingBlock("", "S1"),
					call(0),
					{ reasoning_content: "B" },
					thinkingBlock("", "S2"),
					call(1),
				],
				"tool_calls",
			),
		);
		expect(signedEntries(replayed, "S1")).toEqual([{ type: "thinking", thinking: "A", signature: "S1" }]);
		expect(signedEntries(replayed, "S2")).toEqual([{ type: "thinking", thinking: "", signature: "S2" }]);
	});

	it("ends a signed block once, after its last fragment", async () => {
		const events: AssistantMessageEvent[] = [];
		const turn = streamOpenAICompletions(liteLLM, userContext(), {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream(
					[
						thinkingBlock("A", ""),
						{ content: "<think>X</think>" },
						thinkingBlock("B", ""),
						thinkingBlock("", "S"),
						toolCall,
					],
					"tool_calls",
				),
			),
		});
		for await (const event of turn) events.push(event);
		const result = await turn.result();
		const index = result.content.findIndex(block => block.type === "thinking" && block.thinkingSignature === "S");
		expect(result.content[index]).toMatchObject({ type: "thinking", thinking: "AB" });
		const own = events.flatMap(event =>
			(event.type === "thinking_delta" || event.type === "thinking_end") && event.contentIndex === index
				? [event.type === "thinking_delta" ? `delta:${event.delta}` : `end:${event.content}`]
				: [],
		);
		expect(own).toEqual(["delta:A", "delta:B", "end:AB"]);
	});

	it("emits the complete split signature at thinking_end", async () => {
		const turn = streamOpenAICompletions(liteLLM, userContext(), {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream(
					[
						thinkingBlock("A", ""),
						{ content: "<think>X</think>" },
						thinkingBlock("", "sig-"),
						thinkingBlock("", "tail"),
						toolCall,
					],
					"tool_calls",
				),
			),
		});
		const signatures: (string | undefined)[] = [];
		for await (const event of turn) {
			if (event.type === "thinking_end" && event.content === "A") {
				const block = event.partial.content[event.contentIndex];
				signatures.push(block?.type === "thinking" ? block.thinkingSignature : undefined);
			}
		}
		expect(signatures).toEqual(["sig-tail"]);
	});
});
