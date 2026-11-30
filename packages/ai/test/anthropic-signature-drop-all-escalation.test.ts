import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { textEvents } from "./helpers/tai10-anthropic";
import {
	anthropic400,
	assistantMessage,
	firstAssistantBlocks,
	stubAnthropicCreate,
	testModel,
	type WireBlock,
} from "./helpers/uai2";

/**
 * Failover-proxy death loop: a gateway routing across upstreams mints thinking
 * signatures the restored upstream rejects. Every replayed block is signed, so
 * the #4297 unsigned-demotion retry resends an identical body. The transport
 * must escalate to dropping replayed thinking, succeed, and pin
 * (baseUrl, modelId) so later turns skip the doomed round-trips.
 */
const model = testModel("anthropic-messages", "work2", "work2/claude-fable-5-1", { baseUrl: "https://dev.work2.im" });
/** A sibling Claude on the same custom deployment, reached by a model fallback hop. */
const siblingModel = testModel("anthropic-messages", "work2", "work2/claude-opus-4-8", {
	baseUrl: "https://dev.work2.im",
});

function signedContext(sourceModel: string, signature: string): Context {
	return {
		messages: [
			{ role: "user", content: "Summarize README", timestamp: 0 },
			assistantMessage(
				[
					{ type: "thinking", thinking: "Read the file, then summarise.", thinkingSignature: signature },
					{ type: "redactedThinking", data: "oppo_by_upstream_a" },
					{ type: "text", text: "The README covers the CLI." },
				],
				{ provider: "work2", model: sourceModel, stopReason: "stop" },
			),
			{ role: "user", content: "Translate to French.", timestamp: 0 },
		],
	};
}

const foreignSignedContext = signedContext(model.id, "sig_minted_by_upstream_a");
const signatureRejection = () =>
	anthropic400("invalid_request_error", "messages.1.content.0: Invalid `signature` in `thinking` block");
const ofType = (blocks: WireBlock[], type: string) => blocks.find(block => block.type === type);

/** Rejects every request that still replays a thinking block. */
const rejectWhileThinking = () =>
	stubAnthropicCreate((_, params) =>
		ofType(firstAssistantBlocks(params), "thinking") ? signatureRejection() : textEvents("Bonjour."),
	);

function expectThinkingDropped(blocks: WireBlock[]): void {
	expect(ofType(blocks, "thinking")).toBeUndefined();
	expect(ofType(blocks, "redacted_thinking")).toBeUndefined();
	expect(ofType(blocks, "text")?.text).toBe("The README covers the CLI.");
}

describe("anthropic-messages foreign-signed thinking escalation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("drops replayed thinking signed by a foreign upstream after the demotion retry fails", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const payloads = rejectWhileThinking();

		const result = await streamAnthropic(model, foreignSignedContext, {
			apiKey: "sk-test",
			providerSessionState,
		}).result();

		expect(payloads).toHaveLength(3);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		// The demotion retry has nothing to demote: both attempts replay the signed block.
		for (const payload of payloads.slice(0, 2)) {
			expect(ofType(firstAssistantBlocks(payload), "thinking")?.signature).toBe("sig_minted_by_upstream_a");
		}
		expectThinkingDropped(firstAssistantBlocks(payloads[2]));
		expect(providerSessionState.get(`anthropic-messages:${model.baseUrl}\u0000${model.id}`)).toMatchObject({
			thinkingReplayDisabled: true,
		});
		expect(result.disabledFeatures).toContain("thinking-replay");
	});

	it("sends a same-deployment model switch without the sibling model's signed thinking", async () => {
		// A model fallback hop (e.g. the classifier-refusal walk) can move a
		// conversation to another Claude on the same custom deployment. Claude
		// receives no other model's thinking, so the sibling's signed block
		// stays off the wire from the first attempt and no escalation is needed.
		const payloads = rejectWhileThinking();

		const result = await streamAnthropic(
			siblingModel,
			signedContext("work2/claude-sonnet-4-6", "sig_minted_for_sonnet"),
			{ apiKey: "sk-test", providerSessionState: new Map() },
		).result();

		expect(payloads).toHaveLength(1);
		expectThinkingDropped(firstAssistantBlocks(payloads[0]));
		expect(JSON.stringify(payloads[0])).not.toContain("sig_minted_for_sonnet");
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
	});

	it("surfaces the failure after the escalation instead of retrying forever", async () => {
		const payloads = stubAnthropicCreate(() => signatureRejection());

		const result = await streamAnthropic(model, foreignSignedContext, {
			apiKey: "sk-test",
			providerSessionState: new Map(),
		}).result();

		expect(payloads).toHaveLength(3);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Invalid `signature` in `thinking` block");
	});

	it("pre-drops replayed thinking on subsequent turns once the session is pinned", async () => {
		const payloads = stubAnthropicCreate(() => textEvents("Bonjour."));
		const providerSessionState = new Map<string, ProviderSessionState>([
			[
				`anthropic-messages:${model.baseUrl}\u0000${model.id}`,
				{
					close: () => {},
					strictToolsDisabled: false,
					fastModeDisabled: false,
					replayUnsignedThinkingDisabled: false,
					thinkingReplayDisabled: true,
				} as ProviderSessionState,
			],
		]);

		const result = await streamAnthropic(model, foreignSignedContext, {
			apiKey: "sk-test",
			providerSessionState,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(payloads).toHaveLength(1);
		expectThinkingDropped(firstAssistantBlocks(payloads[0]));
		expect(result.disabledFeatures).toContain("thinking-replay");
	});
});
