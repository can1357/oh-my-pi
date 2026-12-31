import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { completionsModel, deltaStream, runStream, toolResult, type WirePayload } from "./helpers/tai8";
import { jsonResponse } from "./helpers/uai5";
import { userMessage } from "./helpers/uai7";

const PREFIX_BINDING_ERROR =
	'messages.3.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block". The `system` prompt and the `tools` list both differ from when this block was created.';

const target = completionsModel({
	id: "claude-opus-5-6",
	provider: "custom-gateway",
	baseUrl: "https://gateway.example.com/v1",
	reasoning: true,
});

const badRequest = (message: string) => () =>
	jsonResponse(400, { error: { message, type: "invalid_request_error", param: "upstream_error" } });
const prefixError = badRequest(PREFIX_BINDING_ERROR);
const answer = () => deltaStream([{ role: "assistant", content: "Done." }]);

type Carrier = "reasoning_details" | "thinking_blocks";

/** Signed thinking as each gateway family streams it, and as it must go back. */
const signedThinking: Record<Carrier, (tag: string) => Record<string, unknown>[]> = {
	reasoning_details: tag => [
		{ type: "reasoning.text", index: 0, signature: `sig-${tag}` },
		{ type: "reasoning.encrypted", index: 1, data: `encrypted-${tag}` },
	],
	thinking_blocks: tag => [
		{ type: "thinking", thinking: `Plan ${tag}.`, signature: `sig-${tag}` },
		{ type: "redacted_thinking", data: `encrypted-${tag}` },
	],
};

const toolTurn = (carrier: Carrier, tag: string) => () =>
	deltaStream(
		[
			{ role: "assistant", [carrier]: signedThinking[carrier](tag) },
			{ content: `Reading ${tag}.` },
			{
				tool_calls: [
					{
						index: 0,
						id: `call_${tag}`,
						type: "function",
						function: { name: "read", arguments: JSON.stringify({ path: `${tag}.txt` }) },
					},
				],
			},
		],
		"tool_calls",
	);

/** A stored turn and its tool result, as the agent appends them to the history. */
const completedRound = (turn: AssistantMessage, tag: string): Message[] => [
	turn,
	toolResult(`call_${tag}`, `Contents of ${tag}.`, { toolName: "read" }),
];

/** History whose assistant turn was parsed from a streamed reply, so its signatures are stored as in a real session. */
async function signedHistory(carrier: Carrier): Promise<Message[]> {
	const prompt = userMessage("Read the notes.");
	const { result } = await runStream(target, { messages: [prompt] }, [toolTurn(carrier, "a")]);
	return [prompt, ...completedRound(result, "a")];
}

const assistantTurns = (body: WirePayload | undefined) =>
	(body?.messages ?? []).filter(message => message.role === "assistant");

describe("openai-completions signed-thinking prefix mismatch recovery", () => {
	it.each(["reasoning_details", "thinking_blocks"] as const)(
		"retries without rejected %s, omits it from later requests, and replays thinking signed after the recovery",
		async carrier => {
			const options = { providerSessionState: new Map<string, ProviderSessionState>() };
			const messages = await signedHistory(carrier);
			const recovered = await runStream(target, { messages }, [prefixError, toolTurn(carrier, "b")], options);
			expect(recovered.fetch.bodies).toHaveLength(2);
			const [rejected, retried] = recovered.fetch.bodies;
			expect(assistantTurns(rejected)[0]?.[carrier]).toEqual(signedThinking[carrier]("a"));
			// Only the thinking goes: the text and tool history stay.
			const { [carrier]: _dropped, ...withoutThinking } = assistantTurns(rejected)[0]!;
			expect(assistantTurns(retried)).toEqual([withoutThinking]);
			expect(recovered.result.stopReason).toBe("toolUse");

			const next = await runStream(
				target,
				{ messages: [...messages, ...completedRound(recovered.result, "b")] },
				[answer],
				options,
			);

			expect(next.fetch.bodies).toHaveLength(1);
			expect(JSON.stringify(next.fetch.bodies[0])).not.toMatch(/sig-a|encrypted-a/);
			const [stale, active] = assistantTurns(next.fetch.bodies[0]);
			expect(stale).toMatchObject({ content: "Reading a.", tool_calls: [{ id: "call_a" }] });
			// The active tool round must go back with the thinking that produced its call.
			expect(active).toMatchObject({ content: "Reading b.", tool_calls: [{ id: "call_b" }] });
			expect(active?.[carrier]).toEqual(signedThinking[carrier]("b"));
			expect(next.result.stopReason).toBe("stop");
		},
	);

	it("keeps the main session's thinking after a side request sharing its state was rejected", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const messages = await signedHistory("reasoning_details");
		const side = await runStream(
			target,
			{ messages: [...messages, userMessage("Side question?")] },
			[prefixError, answer],
			{ providerSessionState, sessionId: "main:side:1" },
		);
		expect(side.fetch.bodies).toHaveLength(2);
		expect(side.result.stopReason).toBe("stop");

		// Main is mid tool round: its result must go back with the thinking that made the call.
		const main = await runStream(target, { messages }, [answer], { providerSessionState, sessionId: "main" });
		expect(main.fetch.bodies).toHaveLength(1);
		expect(assistantTurns(main.fetch.bodies[0])[0]?.reasoning_details).toEqual(signedThinking.reasoning_details("a"));
	});

	it("keeps thinking before the refused message, and drops it only when that is refused too", async () => {
		const first = await signedHistory("reasoning_details");
		const { result } = await runStream(target, { messages: first }, [toolTurn("reasoning_details", "b")]);
		const messages = [...first, ...completedRound(result, "b")];

		// The error names message 3: user, assistant a, tool result, assistant b.
		const { fetch } = await runStream(target, { messages }, [prefixError, prefixError, answer]);
		const thinking = fetch.bodies.map(body => assistantTurns(body).map(turn => turn.reasoning_details));
		const { reasoning_details: signed } = signedThinking;
		expect(thinking).toEqual([
			[signed("a"), signed("b")],
			[signed("a"), undefined],
			[undefined, undefined],
		]);
	});

	it("surfaces a repeated prefix-binding rejection after one retry", async () => {
		const messages = await signedHistory("reasoning_details");
		const { result, fetch } = await runStream(target, { messages }, [prefixError]);

		expect(fetch.bodies).toHaveLength(2);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("bound to a different conversation");
	});

	it("sends the signed history whole when the caller wants prefix mismatches to fail", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const messages = await signedHistory("reasoning_details");
		// Record a drop first: the opt-out must ignore it as well as not retry.
		await runStream(target, { messages }, [prefixError, answer], { providerSessionState });

		const { result, fetch } = await runStream(target, { messages }, [prefixError, answer], {
			providerSessionState,
			anthropicPrefixMismatchBehavior: "error",
		});
		expect(fetch.bodies).toHaveLength(1);
		expect(assistantTurns(fetch.bodies[0])[0]?.reasoning_details).toEqual(signedThinking.reasoning_details("a"));
		expect(result.errorMessage).toContain("bound to a different conversation");
	});
});
