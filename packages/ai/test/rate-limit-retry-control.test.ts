import { afterEach, describe, expect, it } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { reportsSkippedRateLimitRetries, supportsRateLimitRetryControl } from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function model(api: Api, provider = "fixture"): Model<Api> {
	return buildModel({
		api,
		provider,
		id: "fixture",
		name: "fixture",
		baseUrl: "https://fixture.example/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 4096,
	});
}

afterEach(() => {
	clearCustomApis();
	setProviderHooks("fixture-hooked", undefined);
});

describe("rate-limit retry control capability", () => {
	it.each([
		"anthropic-messages",
		"openai-completions",
		"openai-responses",
		"azure-openai-responses",
		"openrouter",
	] as const)("recognizes the built-in %s provider", api => {
		expect(supportsRateLimitRetryControl(model(api))).toBe(true);
	});

	it.each(["openai-codex-responses", "google-gemini-cli", "bedrock-converse-stream"] as const)(
		"does not assume %s honors the option",
		api => expect(supportsRateLimitRetryControl(model(api))).toBe(false),
	);

	// GitLab Duo wraps the APIs above: each of its models carries the API its
	// catalog route assigns, which decides the answer without a provider check.
	it("recognizes every GitLab Duo model through its routed API", () => {
		const models = getGitLabDuoModels();
		expect(models.length).toBeGreaterThan(0);
		for (const duo of models) expect(supportsRateLimitRetryControl(duo)).toBe(true);
	});

	it("does not assume a pi-native gateway resolves the locally described API", () => {
		expect(supportsRateLimitRetryControl({ ...model("anthropic-messages"), transport: "pi-native" })).toBe(false);
	});

	it("does not infer capability for a registered custom API, even under a built-in provider name", () => {
		registerCustomApi("fixture-custom", () => new AssistantMessageEventStream());
		expect(supportsRateLimitRetryControl(model("fixture-custom", "gitlab-duo"))).toBe(false);
	});

	it("does not assume a provider whose stream hook runs its own client honors the option", () => {
		setProviderHooks("fixture-hooked", { stream: () => new AssistantMessageEventStream() });
		expect(supportsRateLimitRetryControl(model("anthropic-messages", "fixture-hooked"))).toBe(false);
	});

	// A built-in provider that honors the option for only some refusals (Gemini
	// Interactions: a 429 inside its 200 stream) reports each resend it skips.
	it.each(["google-interactions", "openrouter", "anthropic-messages", "openai-codex-responses"] as const)(
		"expects the built-in %s provider to report each resend it skips",
		api => expect(reportsSkippedRateLimitRetries(model(api))).toBe(true),
	);

	it("does not expect a pi-native model, a custom API or a provider stream hook to report", () => {
		registerCustomApi("fixture-custom", () => new AssistantMessageEventStream());
		setProviderHooks("fixture-hooked", { stream: () => new AssistantMessageEventStream() });

		expect(reportsSkippedRateLimitRetries({ ...model("anthropic-messages"), transport: "pi-native" })).toBe(false);
		expect(reportsSkippedRateLimitRetries(model("fixture-custom"))).toBe(false);
		expect(reportsSkippedRateLimitRetries(model("anthropic-messages", "fixture-hooked"))).toBe(false);
	});
});
