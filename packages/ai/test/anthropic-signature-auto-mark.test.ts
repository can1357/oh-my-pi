import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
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
 * Regression for #4297 — the anthropic-messages transport auto-heals the first
 * `400 Invalid signature in thinking block` from an unmarked custom signing
 * proxy: demote unsigned thinking, retry once, and pin (baseUrl, modelId) as
 * signing in the session state so later turns skip the round-trip.
 */
const model = testModel("anthropic-messages", "cf-anthropic", "cf-anthropic/claude-opus-4-8", {
	baseUrl: "https://opencode.cloudflare.dev/anthropic",
});
const prefixModel = testModel("anthropic-messages", "anthropic", "claude-fable-5-1", {
	baseUrl: "https://api.anthropic.com",
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});
const stateKey = (target: Model<"anthropic-messages">) => `anthropic-messages:${target.baseUrl}\u0000${target.id}`;

function contextWith(target: Model<"anthropic-messages">, thinking: string, thinkingSignature: string): Context {
	return {
		messages: [
			{ role: "user", content: "Summarize README", timestamp: 0 },
			assistantMessage(
				[
					{ type: "thinking", thinking, thinkingSignature },
					{ type: "text", text: "The README covers the CLI." },
				],
				{ provider: target.provider, model: target.id, stopReason: "stop" },
			),
			{ role: "user", content: "Translate to French.", timestamp: 0 },
		],
	};
}

const REASONING = "Read the file, then summarise.";
const priorTurnContext = contextWith(model, REASONING, "");
const prefixBoundContext = contextWith(prefixModel, "", "sig_bound");

const signatureRejection = () =>
	anthropic400("invalid_request_error", "messages.1.content.0: Invalid `signature` in `thinking` block");
// Bedrock-backed proxies reject `signature: ""` in schema validation instead.
const bedrockRejection = () =>
	anthropic400(
		"ValidationException",
		"The model returned the following errors: messages.1.content.0.thinking.signature: Field required",
	);
const prefixBindingRejection = () =>
	anthropic400(
		"invalid_request_error",
		"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
	);

const ofType = (blocks: WireBlock[], type: string) => blocks.find(block => block.type === type);

describe("#4297 anthropic-messages runtime signing auto-mark", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		["Anthropic signature", signatureRejection],
		["Bedrock missing-signature", bedrockRejection],
	])("demotes unsigned thinking, retries, and pins the session on the %s 400", async (_, rejection) => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const payloads = stubAnthropicCreate(attempt => (attempt === 1 ? rejection() : textEvents("Bonjour.")));

		const result = await streamAnthropic(model, priorTurnContext, {
			apiKey: "sk-ant-test",
			providerSessionState,
		}).result();

		expect(payloads).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(ofType(firstAssistantBlocks(payloads[0]), "thinking")).toMatchObject({
			thinking: REASONING,
			signature: "",
		});
		const retryBlocks = firstAssistantBlocks(payloads[1]);
		expect(ofType(retryBlocks, "thinking")).toBeUndefined();
		expect(retryBlocks.filter(block => block.type === "text").map(block => block.text)).toEqual([
			"The README covers the CLI.",
		]);
		expect(providerSessionState.get(stateKey(model))).toMatchObject({ replayUnsignedThinkingDisabled: true });
		expect(result.disabledFeatures).toContain("unsigned-thinking-replay");
	});

	it("pre-demotes unsigned thinking on subsequent turns once the session is pinned", async () => {
		const payloads = stubAnthropicCreate(() => textEvents("Bonjour."));
		const providerSessionState = new Map<string, ProviderSessionState>([
			[
				stateKey(model),
				{
					close: () => {},
					strictToolsDisabled: false,
					fastModeDisabled: false,
					replayUnsignedThinkingDisabled: true,
				} as ProviderSessionState,
			],
		]);

		const result = await streamAnthropic(model, priorTurnContext, {
			apiKey: "sk-ant-test",
			providerSessionState,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(payloads).toHaveLength(1);
		const blocks = firstAssistantBlocks(payloads[0]);
		expect(ofType(blocks, "thinking")).toBeUndefined();
		expect(blocks.filter(block => block.type === "text").map(block => block.text)).toEqual([
			"The README covers the CLI.",
		]);
		expect(result.disabledFeatures).toContain("unsigned-thinking-replay");
	});

	it("remembers prefix-binding drops so later turns avoid another failed request", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const payloads = stubAnthropicCreate(attempt =>
			attempt === 1 ? prefixBindingRejection() : textEvents("Bonjour."),
		);
		const run = () =>
			streamAnthropic(prefixModel, prefixBoundContext, { apiKey: "sk-ant-test", providerSessionState }).result();
		const hasThinking = (index: number) => ofType(firstAssistantBlocks(payloads[index]), "thinking") !== undefined;

		expect((await run()).stopReason).toBe("stop");
		expect(payloads).toHaveLength(2);
		expect([hasThinking(0), hasThinking(1)]).toEqual([true, false]);

		expect((await run()).stopReason).toBe("stop");
		expect(payloads).toHaveLength(3);
		expect(hasThinking(2)).toBe(false);
	});

	it("surfaces prefix-binding errors when the caller requests fail-loud behavior", async () => {
		const payloads = stubAnthropicCreate(() => prefixBindingRejection());

		const result = await streamAnthropic(prefixModel, prefixBoundContext, {
			apiKey: "sk-ant-test",
			providerSessionState: new Map(),
			anthropicPrefixMismatchBehavior: "error",
		}).result();

		expect(payloads).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("bound to a different conversation");
	});

	it("does not auto-mark on unrelated Anthropic invalid_request_error 400s", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const payloads = stubAnthropicCreate(() =>
			anthropic400("invalid_request_error", "Some other validation failure"),
		);

		const result = await streamAnthropic(model, priorTurnContext, {
			apiKey: "sk-ant-test",
			providerSessionState,
		}).result();

		expect(payloads).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Some other validation failure");
		expect(providerSessionState.get(stateKey(model))).toMatchObject({ replayUnsignedThinkingDisabled: false });
	});
});
