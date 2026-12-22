import { expect, it } from "bun:test";
import { isFastModeUnsupported } from "@oh-my-pi/pi-ai/error";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Model, ProviderSessionState, ServiceTier } from "@oh-my-pi/pi-ai/types";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";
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

it("reads learned fast-mode fallback at the advertised request root", () => {
	const target = testModel({
		id: "claude-opus-4-7-fast",
		api: "anthropic-messages",
		provider: "acme",
		baseUrl: "https://gateway.example/v1",
		advertisedChatApis: ["anthropic-messages"],
	});
	const state = new Map<string, ProviderSessionState>();
	state.set(`anthropic-messages:${target.baseUrl}\u0000${target.id}`, {
		fastModeDisabled: true,
		close() {},
	} as ProviderSessionState);
	expect(isAnthropicFastModeFallbackDisabled(state, target)).toBe(true);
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
