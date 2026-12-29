import { describe, expect, it } from "bun:test";
import { isFastModeUnsupported } from "@oh-my-pi/pi-ai/error";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { FetchImpl, Model, ProviderSessionState, ServiceTier } from "@oh-my-pi/pi-ai/types";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";
import { textBlock } from "./helpers/tai10-anthropic";
import { testModel, userMessage } from "./helpers/uai7";
import { capturePayload } from "./helpers/uai8";

const model = (id: string, baseUrl = "https://api.anthropic.com") =>
	testModel({
		id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl,
		reasoning: true,
	});
const context = { messages: [userMessage("Hi")] };
function capture(
	target: Model<"anthropic-messages">,
	serviceTier: ServiceTier | undefined,
	providerSessionState?: Map<string, ProviderSessionState>,
): Promise<{ speed?: string }> {
	return capturePayload(streamAnthropic, target, context, {
		apiKey: "sk-ant-oat-test",
		isOAuth: true,
		serviceTier,
		providerSessionState,
	});
}
const base = model("claude-opus-4-5");
withOfficialAnthropicEndpoint();

it.each([
	["priority", "fast"],
	[undefined, undefined],
	["flex", undefined],
	["scale", undefined],
	["auto", undefined],
	["default", undefined],
] as const)("maps only priority to fast speed, not %s", async (tier, expected) => {
	expect((await capture(base, tier)).speed).toBe(expected);
});

it("scopes learned fast-mode fallback to the exact model and endpoint", async () => {
	const scoped = model("claude-opus-4-7");
	const state = new Map<string, ProviderSessionState>();
	state.set(`anthropic-messages:${scoped.baseUrl}\u0000${scoped.id}`, {
		strictToolsDisabled: false,
		fastModeDisabled: true,
		replayUnsignedThinkingDisabled: false,
		close() {},
	} as ProviderSessionState);
	for (const [target, disabled] of [
		[scoped, true],
		[base, false],
		[model(scoped.id, "https://gateway.example/v1"), false],
	] as const) {
		expect(isAnthropicFastModeFallbackDisabled(state, target)).toBe(disabled);
		expect((await capture(target, "priority", state)).speed).toBe(disabled ? undefined : "fast");
	}
});

it("reads a third-party fast-mode SKU's fallback at the endpoint the encoder keys it on, with Foundry on", async () => {
	const thirdParty = testModel({
		id: "claude-opus-4-7-fast",
		api: "anthropic-messages",
		provider: "acme",
		baseUrl: "https://gateway.example",
		reasoning: true,
	});
	const sku: Model<"anthropic-messages"> = {
		...thirdParty,
		compat: { ...thirdParty.compat, fastMode: true, firstPartyProvider: false },
	};
	const state = new Map<string, ProviderSessionState>();
	state.set(`anthropic-messages:${sku.baseUrl}\u0000${sku.id}`, {
		strictToolsDisabled: false,
		fastModeDisabled: true,
		replayUnsignedThinkingDisabled: false,
		close() {},
	} as ProviderSessionState);
	await withEnv({ CLAUDE_CODE_USE_FOUNDRY: "1", FOUNDRY_BASE_URL: "https://foundry.example/anthropic" }, async () => {
		expect(isAnthropicFastModeFallbackDisabled(state, sku)).toBe(true);
		expect((await capture(sku, undefined, state)).speed).toBeUndefined();
	});
});

it("clears only fast-mode learning and does not materialize an unused session", () => {
	const map = new Map<string, ProviderSessionState>();
	clearAnthropicFastModeFallback(map);
	expect(map.size).toBe(0);
	const state = { fastModeDisabled: true, strictToolsDisabled: true, close() {} };
	map.set("anthropic-messages", state as ProviderSessionState);
	clearAnthropicFastModeFallback(map);
	expect(state).toMatchObject({ fastModeDisabled: false, strictToolsDisabled: true });
});

it.each([
	[400, "invalid_request_error", "'claude-opus-4-5-20251101' does not support the `speed` parameter.", true],
	[429, "rate_limit_error", "Extra usage is required for fast mode.", true],
	[429, "rate_limit_error", "Number of requests has exceeded your account's rate limit.", false],
	[400, "invalid_request_error", "messages: at least one message is required", false],
] as const)("recognizes only fast-mode-specific errors: %d %s %s", (status, type, message, expected) => {
	const body = { type: "error", error: { type, message } };
	const error = Object.assign(new Error(`${status} ${JSON.stringify(body)}`), { status });
	expect(isFastModeUnsupported(error)).toBe(expected);
});

describe("first-party Anthropic Fast mode accounting", () => {
	function sseResponse(events: Record<string, unknown>[]): Response {
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	}

	async function runTurn(
		target: Model<"anthropic-messages">,
		{
			startUsage,
			deltaUsage,
			serviceTier = "priority",
			fallbacks,
		}: {
			startUsage: Record<string, unknown>;
			deltaUsage: Record<string, unknown>;
			serviceTier?: ServiceTier;
			fallbacks?: Array<{ model: string }>;
		},
	) {
		const fetch: FetchImpl = async () =>
			sseResponse([
				{ type: "message_start", message: { id: "msg_fast", usage: startUsage } },
				...textBlock(0, "ok"),
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: deltaUsage },
				{ type: "message_stop" },
			]);
		return streamAnthropic(target, context, {
			apiKey: "test-key",
			fetch,
			serviceTier,
			...(fallbacks ? { fallbacks } : {}),
		}).result();
	}

	it("publishes 2x serviceTierCost.priority only on direct Anthropic models with Fast mode pricing", () => {
		const expectedFast: Record<string, true> = {
			"claude-fable-5-2": true,
			"claude-mythos-5-2": true,
			"claude-opus-5": true,
			"claude-opus-5-5": true,
			"claude-opus-5-6": true,
		};
		for (const candidate of getBundledModels("anthropic")) {
			expect(candidate.serviceTierCost?.priority).toBe(expectedFast[candidate.id] ? 2 : undefined);
		}
		for (const provider of ["google-vertex", "amazon-bedrock"] as const) {
			const claude = getBundledModels(provider).find(candidate => candidate.id.includes("opus-5"));
			expect(claude?.serviceTierCost?.priority).toBeUndefined();
		}
	});

	it.each([
		["delta only", { speed: undefined }, { speed: "fast" }],
		["message_start only", { speed: "fast" }, { speed: undefined }],
		["both start and delta", { speed: "fast" }, { speed: "fast" }],
	] as const)(
		"records priority, premiumRequests=1, and 2x token cost once when usage.speed is fast (%s)",
		async (_label, startExtra, deltaExtra) => {
			const opus = getBundledModel("anthropic", "claude-opus-5-5") as Model<"anthropic-messages">;
			const baseStart = {
				input_tokens: 1_000_000,
				cache_read_input_tokens: 1_000_000,
				cache_creation_input_tokens: 1_000_000,
				output_tokens: 0,
			};
			const baseDelta = { output_tokens: 1_000_000 };

			const standard = await runTurn(opus, {
				startUsage: { ...baseStart, speed: "standard" },
				deltaUsage: { ...baseDelta, speed: "standard" },
			});
			const fast = await runTurn(opus, {
				startUsage: { ...baseStart, ...(startExtra.speed ? startExtra : {}) },
				deltaUsage: { ...baseDelta, ...(deltaExtra.speed ? deltaExtra : {}) },
			});

			expect(standard.serviceTier).toBe("default");
			expect(standard.usage.premiumRequests).toBe(0);
			expect(standard.usage.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, total: 29.2 });

			expect(fast.serviceTier).toBe("priority");
			expect(fast.usage.premiumRequests).toBe(1);
			expect(fast.usage.cost).toEqual({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, total: 58.4 });
		},
	);

	it("keeps standard 1x cost on downgrade or when usage.speed is omitted", async () => {
		const opus = getBundledModel("anthropic", "claude-opus-5-5") as Model<"anthropic-messages">;
		const baseStart = { input_tokens: 1_000_000, output_tokens: 0 };
		const baseDelta = { output_tokens: 1_000_000 };

		const downgraded = await runTurn(opus, {
			startUsage: { ...baseStart, speed: "fast" },
			deltaUsage: { ...baseDelta, speed: "standard" },
		});
		expect(downgraded.serviceTier).toBe("default");
		expect(downgraded.usage.premiumRequests).toBe(0);
		expect(downgraded.usage.cost.total).toBeCloseTo(24, 6);

		const unattested = await runTurn(opus, { startUsage: baseStart, deltaUsage: baseDelta });
		expect(unattested.serviceTier).toBeUndefined();
		expect(unattested.usage.premiumRequests).toBeUndefined();
		expect(unattested.usage.cost.total).toBeCloseTo(24, 6);
	});

	it("does not invent a cost multiplier on Anthropic models without serviceTierCost.priority", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-5-6") as Model<"anthropic-messages">;
		const result = await runTurn(sonnet, {
			startUsage: { input_tokens: 1_000_000, output_tokens: 0 },
			deltaUsage: { output_tokens: 1_000_000, speed: "fast" },
		});
		expect(result.serviceTier).toBe("priority");
		expect(result.usage.premiumRequests).toBe(1);
		expect(result.usage.cost.total).toBeCloseTo(12, 6);
	});

	it("skips fast-mode SKU, explicit first-party opt-out, and third-party providers", async () => {
		const opus = getBundledModel("anthropic", "claude-opus-5-5") as Model<"anthropic-messages">;
		const cases: Model<"anthropic-messages">[] = [
			{ ...opus, compat: { ...opus.compat, fastMode: true } },
			{ ...opus, compat: { ...opus.compat, firstPartyProvider: false } },
			{ ...opus, provider: "acme", compat: { ...opus.compat, firstPartyProvider: false } },
		];
		for (const target of cases) {
			const result = await runTurn(target, {
				startUsage: { input_tokens: 1_000_000, output_tokens: 0 },
				deltaUsage: { output_tokens: 1_000_000, speed: "fast" },
			});
			expect(result.serviceTier).toBeUndefined();
			expect(result.usage.premiumRequests).toBeUndefined();
			expect(result.usage.cost.total).toBeCloseTo(24, 6);
		}
	});

	it("scales pre-warm cache-write cost when Anthropic attests Fast mode", async () => {
		const opus = getBundledModel("anthropic", "claude-opus-5-5") as Model<"anthropic-messages">;
		const fetch: FetchImpl = async () =>
			Response.json({
				id: "msg_prewarm",
				type: "message",
				role: "assistant",
				content: [],
				model: opus.id,
				stop_reason: "max_tokens",
				usage: {
					input_tokens: 1_000_000,
					cache_creation_input_tokens: 1_000_000,
					output_tokens: 0,
					speed: "fast",
				},
			});
		const result = await streamAnthropic(opus, context, {
			apiKey: "test-key",
			fetch,
			serviceTier: "priority",
			prewarm: true,
		}).result();
		expect(result.serviceTier).toBe("priority");
		expect(result.usage.premiumRequests).toBe(1);
		expect(result.usage.cost).toEqual({ input: 8, output: 0, cacheRead: 0, cacheWrite: 10, total: 18 });
	});

	it("scales multi-iteration server-side fallback cost per resolved iteration model", async () => {
		const fable = getBundledModel("anthropic", "claude-fable-5-2") as Model<"anthropic-messages">;
		// Fallback to claude-opus-5 ($5/$25/$0.50, 2x fast -> $10/$50/$1):
		// fallback_message bills input as cacheRead ($0.50 * 2 = $1) + output ($25 * 2 = $50) = $51.
		const opus5Fallback = await runTurn(fable, {
			fallbacks: [{ model: "claude-opus-5" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0 },
			deltaUsage: {
				output_tokens: 1_000_000,
				speed: "fast",
				iterations: [
					{ type: "message", model: "claude-fable-5-2", input_tokens: 1_000_000, output_tokens: 0 },
					{
						type: "fallback_message",
						model: "claude-opus-5",
						input_tokens: 1_000_000,
						output_tokens: 1_000_000,
					},
				],
			},
		});
		expect(opus5Fallback.serviceTier).toBe("priority");
		expect(opus5Fallback.usage.premiumRequests).toBe(1);
		expect(opus5Fallback.usage.cost.total).toBeCloseTo(51, 6);

		// Fallback to claude-opus-4-8 (no serviceTierCost.priority): stays 1x ($0.50 + $25 = $25.50).
		const opus48Fallback = await runTurn(fable, {
			fallbacks: [{ model: "claude-opus-4-8" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0 },
			deltaUsage: {
				output_tokens: 1_000_000,
				speed: "fast",
				iterations: [
					{ type: "message", model: "claude-fable-5-2", input_tokens: 1_000_000, output_tokens: 0 },
					{
						type: "fallback_message",
						model: "claude-opus-4-8",
						input_tokens: 1_000_000,
						output_tokens: 1_000_000,
					},
				],
			},
		});
		expect(opus48Fallback.serviceTier).toBe("priority");
		expect(opus48Fallback.usage.cost.total).toBeCloseTo(25.5, 6);
	});
});
