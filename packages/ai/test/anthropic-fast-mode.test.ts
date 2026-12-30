import { describe, expect, it } from "bun:test";
import { isFastModeUnsupported } from "@oh-my-pi/pi-ai/error";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { FallbackParam } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { FetchImpl, Model, ProviderSessionState, ServiceTier } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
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
			serviceTier,
			fallbacks,
		}: {
			startUsage: Record<string, unknown>;
			deltaUsage: Record<string, unknown>;
			serviceTier?: ServiceTier;
			fallbacks?: FallbackParam[];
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

	it("keeps Fast mode pricing off cloud-hosted Claude and unpublished revisions", () => {
		for (const provider of ["google-vertex", "amazon-bedrock"] as const) {
			const claude = getBundledModels(provider).find(candidate => candidate.id.includes("opus-5"));
			expect(claude?.serviceTierCost?.priority).toBeUndefined();
		}
		// Unlisted future revisions must not inherit a 2x Fast multiplier before Anthropic publishes one.
		for (const futureId of ["claude-opus-5-7", "claude-fable-5-3", "claude-mythos-5-3"]) {
			const future = buildModel({
				id: futureId,
				name: futureId,
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "https://api.anthropic.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
			expect(future.serviceTierCost?.priority).toBeUndefined();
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
				serviceTier: "priority",
				startUsage: { ...baseStart, speed: "standard" },
				deltaUsage: { ...baseDelta, speed: "standard" },
			});
			const fast = await runTurn(opus, {
				serviceTier: "priority",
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
			serviceTier: "priority",
			startUsage: { ...baseStart, speed: "fast" },
			deltaUsage: { ...baseDelta, speed: "standard" },
		});
		expect(downgraded.serviceTier).toBe("default");
		expect(downgraded.usage.premiumRequests).toBe(0);
		expect(downgraded.usage.cost.total).toBeCloseTo(24, 6);

		const unattested = await runTurn(opus, { serviceTier: "priority", startUsage: baseStart, deltaUsage: baseDelta });
		expect(unattested.serviceTier).toBeUndefined();
		expect(unattested.usage.premiumRequests).toBeUndefined();
		expect(unattested.usage.cost.total).toBeCloseTo(24, 6);
	});

	it("does not invent a cost multiplier on Anthropic models without serviceTierCost.priority", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-5-6") as Model<"anthropic-messages">;
		const result = await runTurn(sonnet, {
			serviceTier: "priority",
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
				serviceTier: "priority",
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

	it("prices server-side fallback iterations from the fallback entry speed, not message_start usage.speed", async () => {
		const fable = getBundledModel("anthropic", "claude-fable-5-2") as Model<"anthropic-messages">;
		const fallbackIterations = (servedModel: string) => [
			{ type: "message", model: "claude-fable-5-2", input_tokens: 1_000_000, output_tokens: 0 },
			{ type: "fallback_message", model: servedModel, input_tokens: 1_000_000, output_tokens: 1_000_000 },
		];

		// 1. Primary request ran Fast (speed: "fast" on message_start), fallback entry omits speed:
		// stream never attests the fallback model's speed, so keep 1x ($25.50) and clear serviceTier/premiumRequests.
		const unattestedFallback = await runTurn(fable, {
			serviceTier: "priority",
			fallbacks: [{ model: "claude-opus-5" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0, speed: "fast" },
			deltaUsage: { output_tokens: 1_000_000, iterations: fallbackIterations("claude-opus-5") },
		});
		expect(unattestedFallback.model).toBe("claude-opus-5");
		expect(unattestedFallback.serviceTier).toBeUndefined();
		expect(unattestedFallback.usage.premiumRequests).toBeUndefined();
		expect(unattestedFallback.usage.cost.total).toBeCloseTo(25.5, 6);

		// 2. Primary request ran Fast, fallback entry explicitly sets speed: "standard":
		// guaranteed Standard -> default tier, 0 premium requests, 1x ($25.50).
		const standardFallback = await runTurn(fable, {
			serviceTier: "priority",
			fallbacks: [{ model: "claude-opus-5", speed: "standard" } as unknown as FallbackParam],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0, speed: "fast" },
			deltaUsage: { output_tokens: 1_000_000, iterations: fallbackIterations("claude-opus-5") },
		});
		expect(standardFallback.model).toBe("claude-opus-5");
		expect(standardFallback.serviceTier).toBe("default");
		expect(standardFallback.usage.premiumRequests).toBe(0);
		expect(standardFallback.usage.cost.total).toBeCloseTo(25.5, 6);

		// 3. Primary request did NOT ask for Fast (message_start speed: "standard"), fallback entry sets speed: "fast":
		// fast-only fallback -> priority tier, 1 premium request, 2x Opus 5 ($0.50*2 + $25*2 = $51).
		const fastOnlyFromStandard = await runTurn(fable, {
			serviceTier: undefined,
			fallbacks: [{ model: "claude-opus-5", speed: "fast" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0, speed: "standard" },
			deltaUsage: { output_tokens: 1_000_000, iterations: fallbackIterations("claude-opus-5") },
		});
		expect(fastOnlyFromStandard.model).toBe("claude-opus-5");
		expect(fastOnlyFromStandard.serviceTier).toBe("priority");
		expect(fastOnlyFromStandard.usage.premiumRequests).toBe(1);
		expect(fastOnlyFromStandard.usage.cost.total).toBeCloseTo(51, 6);

		// 4. Primary request ran Fast AND fallback entry explicitly sets speed: "fast":
		// Opus 5 scales 2x ($51); Opus 4.8 (no published Fast multiplier) stays 1x ($25.50).
		const fastFallbackOpus5 = await runTurn(fable, {
			serviceTier: "priority",
			fallbacks: [{ model: "claude-opus-5", speed: "fast" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0, speed: "fast" },
			deltaUsage: { output_tokens: 1_000_000, iterations: fallbackIterations("claude-opus-5") },
		});
		expect(fastFallbackOpus5.serviceTier).toBe("priority");
		expect(fastFallbackOpus5.usage.premiumRequests).toBe(1);
		expect(fastFallbackOpus5.usage.cost.total).toBeCloseTo(51, 6);

		const fastFallbackOpus48 = await runTurn(fable, {
			serviceTier: "priority",
			fallbacks: [{ model: "claude-opus-4-8", speed: "fast" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0, speed: "fast" },
			deltaUsage: { output_tokens: 1_000_000, iterations: fallbackIterations("claude-opus-4-8") },
		});
		expect(fastFallbackOpus48.serviceTier).toBe("priority");
		expect(fastFallbackOpus48.usage.premiumRequests).toBe(1);
		expect(fastFallbackOpus48.usage.cost.total).toBeCloseTo(25.5, 6);

		// 5. Fallback configured, but primary Fable 5.2 answered without falling back:
		// message_start speed: "fast" applies normally -> priority, 2x Fable 5.2 ($8*2 + $40*2 = $96).
		const primaryAnswered = await runTurn(fable, {
			serviceTier: "priority",
			fallbacks: [{ model: "claude-opus-5" }],
			startUsage: { input_tokens: 1_000_000, output_tokens: 0, speed: "fast" },
			deltaUsage: {
				output_tokens: 1_000_000,
				iterations: [
					{ type: "message", model: "claude-fable-5-2", input_tokens: 1_000_000, output_tokens: 1_000_000 },
				],
			},
		});
		expect(primaryAnswered.model).toBe("claude-fable-5-2");
		expect(primaryAnswered.serviceTier).toBe("priority");
		expect(primaryAnswered.usage.premiumRequests).toBe(1);
		expect(primaryAnswered.usage.cost.total).toBeCloseTo(96, 6);
	});

	it.each([
		["fast", "priority", [{ model: "claude-opus-5" }], 16],
		["standard", undefined, [{ model: "claude-opus-5", speed: "fast" }], 8],
	] as const)(
		"prices usage without iterations after a fallback at the %s primary's speed",
		async (speed, serviceTier, fallbacks, expected) => {
			const fable = getBundledModel("anthropic", "claude-fable-5-2") as Model<"anthropic-messages">;
			const fetch: FetchImpl = async () =>
				sseResponse([
					{
						type: "message_start",
						message: { id: "msg_fb", usage: { input_tokens: 1_000_000, output_tokens: 0, speed } },
					},
					{
						type: "content_block_start",
						index: 0,
						content_block: {
							type: "fallback",
							from: { model: "claude-fable-5-2" },
							to: { model: "claude-opus-5" },
						},
					},
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
					{ type: "message_stop" },
				]);
			const result = await streamAnthropic(fable, context, {
				apiKey: "test-key",
				fetch,
				serviceTier,
				fallbacks: [...fallbacks],
			}).result();
			expect(result.model).toBe("claude-opus-5");
			expect(result.usage.cost.total).toBeCloseTo(expected, 6);
		},
	);

	it("re-resolves serviceTier and premiumRequests at the fallback handoff before any usage delta", async () => {
		const fable = getBundledModel("anthropic", "claude-fable-5-2") as Model<"anthropic-messages">;
		const encoder = new TextEncoder();
		const sse = (event: Record<string, unknown>) =>
			encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

		const runAbortedAfterFallback = async (fallbacks: FallbackParam[]) => {
			const controller = new AbortController();
			const fetch: FetchImpl = async (_input, init) => {
				const abortGate = Promise.withResolvers<void>();
				let canceled = false;
				const release = () => abortGate.resolve();
				init?.signal?.addEventListener("abort", release, { once: true });
				controller.signal.addEventListener("abort", release, { once: true });
				let sentInitial = false;
				const body = new ReadableStream<Uint8Array>({
					async pull(streamController) {
						if (!sentInitial) {
							sentInitial = true;
							streamController.enqueue(
								sse({
									type: "message_start",
									message: {
										id: "msg_fb_abort",
										usage: { input_tokens: 1_000, output_tokens: 0, speed: "fast" },
									},
								}),
							);
							streamController.enqueue(
								sse({
									type: "content_block_start",
									index: 0,
									content_block: {
										type: "fallback",
										from: { model: "claude-fable-5-2" },
										to: { model: "claude-opus-5" },
										reason: "overloaded",
									},
								}),
							);
							streamController.enqueue(sse({ type: "content_block_stop", index: 0 }));
							streamController.enqueue(
								sse({
									type: "content_block_start",
									index: 1,
									content_block: { type: "text", text: "" },
								}),
							);
							streamController.enqueue(
								sse({
									type: "content_block_delta",
									index: 1,
									delta: { type: "text_delta", text: "hi" },
								}),
							);
							return;
						}
						await abortGate.promise;
						if (!canceled) streamController.close();
					},
					cancel() {
						canceled = true;
						abortGate.resolve();
					},
				});
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			};
			const eventStream = streamAnthropic(fable, context, {
				apiKey: "test-key",
				fetch,
				serviceTier: "priority",
				fallbacks,
				signal: controller.signal,
			});
			for await (const event of eventStream) {
				if (event.type === "text_delta") {
					controller.abort();
				}
			}
			return eventStream.result();
		};

		const unattested = await runAbortedAfterFallback([{ model: "claude-opus-5" }]);
		expect(unattested.stopReason).toBe("aborted");
		expect(unattested.model).toBe("claude-opus-5");
		expect(unattested.serviceTier).toBeUndefined();
		expect(unattested.usage.premiumRequests).toBeUndefined();

		const explicitStandard = await runAbortedAfterFallback([
			{ model: "claude-opus-5", speed: "standard" } as unknown as FallbackParam,
		]);
		expect(explicitStandard.stopReason).toBe("aborted");
		expect(explicitStandard.model).toBe("claude-opus-5");
		expect(explicitStandard.serviceTier).toBe("default");
		expect(explicitStandard.usage.premiumRequests).toBe(0);

		const explicitFast = await runAbortedAfterFallback([{ model: "claude-opus-5", speed: "fast" }]);
		expect(explicitFast.stopReason).toBe("aborted");
		expect(explicitFast.model).toBe("claude-opus-5");
		expect(explicitFast.serviceTier).toBe("priority");
		expect(explicitFast.usage.premiumRequests).toBe(1);
	});
});
