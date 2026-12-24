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

/** Everything in the request's messages except the thinking carriers. */
const conversation = (body: WirePayload | undefined) =>
	body?.messages.map(({ role, content, tool_calls, tool_call_id }) => ({ role, content, tool_calls, tool_call_id }));

async function expectStrippedRetry(carrier: Carrier): Promise<void> {
	const messages = await signedHistory(carrier);
	const { result, fetch } = await runStream(target, { messages }, [prefixError, answer]);

	expect(fetch.bodies).toHaveLength(2);
	const [rejected, retried] = fetch.bodies;
	expect(assistantTurns(rejected)[0]?.[carrier]).toEqual(signedThinking[carrier]("a"));
	expect(assistantTurns(retried)).toHaveLength(1);
	expect(assistantTurns(retried)[0]?.[carrier]).toBeUndefined();
	expect(JSON.stringify(retried)).not.toMatch(/sig-a|encrypted-a/);

	// Pin the first body too, so the comparison below cannot pass on missing content.
	expect(rejected?.messages).toMatchObject([
		{ role: "user" },
		{
			role: "assistant",
			content: "Reading a.",
			tool_calls: [{ id: "call_a", type: "function", function: { name: "read" } }],
		},
		{ role: "tool", tool_call_id: "call_a", content: "Contents of a." },
	]);
	expect(conversation(retried)).toEqual(conversation(rejected));

	expect(result.stopReason).toBe("stop");
	expect(result.content).toMatchObject([{ type: "text", text: "Done." }]);
}

describe("openai-completions signed-thinking prefix mismatch recovery", () => {
	it("retries once without signed reasoning_details and keeps the text and tool history", async () => {
		await expectStrippedRetry("reasoning_details");
	});

	it("retries once without LiteLLM thinking_blocks and keeps the text and tool history", async () => {
		await expectStrippedRetry("thinking_blocks");
	});

	it.each(["reasoning_details", "thinking_blocks"] as const)(
		"omits rejected %s from later requests but replays thinking signed after the recovery",
		async carrier => {
			const options = { providerSessionState: new Map<string, ProviderSessionState>() };
			const messages = await signedHistory(carrier);
			const recovered = await runStream(target, { messages }, [prefixError, toolTurn(carrier, "b")], options);
			expect(recovered.fetch.bodies).toHaveLength(2);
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

	it("surfaces a repeated prefix-binding rejection after one retry", async () => {
		const messages = await signedHistory("reasoning_details");
		const { result, fetch } = await runStream(target, { messages }, [prefixError]);

		expect(fetch.bodies).toHaveLength(2);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("bound to a different conversation");
	});

	it("does not retry when the caller configured prefix mismatches to fail", async () => {
		const messages = await signedHistory("reasoning_details");
		const { result, fetch } = await runStream(target, { messages }, [prefixError, answer], {
			anthropicPrefixMismatchBehavior: "error",
		});

		expect(fetch.bodies).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("bound to a different conversation");
	});

	it("applies cached drops on a warm session but the error opt-out sends the signed history anyway", async () => {
		// Warm the cache: the first request recovers once and latches the drop.
		const providerSessionState = new Map<string, ProviderSessionState>();
		const warm = await signedHistory("reasoning_details");
		const warmRun = await runStream(target, { messages: warm }, [prefixError, answer], { providerSessionState });
		expect(warmRun.fetch.bodies).toHaveLength(2);

		// A later request on the same session state omits the signed history
		// (the gateway never reports the mismatch again)...
		const followUp = await signedHistory("reasoning_details");
		const silent = await runStream(target, { messages: followUp }, [answer], { providerSessionState });
		expect(silent.fetch.bodies).toHaveLength(1);
		expect(JSON.stringify(silent.fetch.bodies[0])).not.toContain("sig-a");
		expect(silent.result.stopReason).toBe("stop");

		// ...but a fresh session state under the "error" opt-out must still
		// send the block, so the gateway's 400 surfaces instead of a silent strip.
		const optedOut = await runStream(
			target,
			{ messages: await signedHistory("reasoning_details") },
			[prefixError, answer],
			{ providerSessionState, anthropicPrefixMismatchBehavior: "error" },
		);
		expect(optedOut.fetch.bodies).toHaveLength(1);
		expect(JSON.stringify(optedOut.fetch.bodies[0])).toContain("sig-a");
		expect(optedOut.result.stopReason).toBe("error");
	});

	it("does not retry a matching 400 thrown after a 200 response", async () => {
		// An `onResponse` hook throwing after the gateway accepted the stream
		// must not latch a permanent history change; only the gateway's own
		// HTTP 400 targets this recovery.
		const messages = await signedHistory("reasoning_details");
		let hookThrew = false;
		const { result, fetch } = await runStream(target, { messages }, [answer], {
			onResponse: () => {
				hookThrew = true;
				throw new Error("messages.3.content.0: Invalid `signature` in `thinking` block.");
			},
		});
		expect(hookThrew).toBe(true);
		expect(fetch.bodies).toHaveLength(1);
		expect(JSON.stringify(fetch.bodies[0])).toContain("sig-a");
		expect(result.stopReason).toBe("error");
	});

	it("does not retry an unrelated 400 with signed thinking in the history", async () => {
		const messages = await signedHistory("reasoning_details");
		const { result, fetch } = await runStream(target, { messages }, [
			badRequest("max_tokens: must be greater than or equal to 1"),
			answer,
		]);

		expect(fetch.bodies).toHaveLength(1);
		expect(JSON.stringify(fetch.bodies[0])).toContain("sig-a");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("max_tokens: must be greater than or equal to 1");
	});
});
