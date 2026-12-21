import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { buildGeneratedModel } from "../scripts/generate-models";
import { modelSpec } from "./helpers/tcatalog2";

const shape = {
	reasoning: true,
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

const bedrockSpec = (overrides: Partial<ModelSpec<"bedrock-converse-stream">> = {}) =>
	modelSpec("anthropic.claude-opus-4-6-v1", "bedrock-converse-stream", "amazon-bedrock", {
		...shape,
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		...overrides,
	});

const MESSAGES_BASE_URLS: Record<string, string> = {
	"bedrock-mantle": "https://bedrock-mantle.{region}.api.aws/anthropic",
	"amazon-bedrock": "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
};

const bedrockMessagesSpec = (provider: string, id: string) =>
	modelSpec(id, "anthropic-messages", provider, {
		...shape,
		baseUrl: MESSAGES_BASE_URLS[provider] ?? "https://api.anthropic.com",
	});

describe("Bedrock prompt-cache compat", () => {
	test.each([
		// id, minimum cache tokens (0 = no Converse checkpoints), long retention, adaptive-thinking family
		["anthropic.claude-3-5-haiku-20241022-v1:0", 2048, false, false],
		// Current AWS docs do not advertise Converse cache checkpoints for this legacy v1 model, so catalog
		// cache pricing alone must not enable them.
		["anthropic.claude-3-5-sonnet-20240620-v1:0", 0, false, false],
		["anthropic.claude-3-5-sonnet-20241022-v2:0", 1024, false, false],
		["anthropic.claude-3-7-sonnet-20250219-v1:0", 1024, false, false],
		["anthropic.claude-fable-5", 1024, true, true],
		["anthropic.claude-haiku-4-5-20251001-v1:0", 4096, true, false],
		["anthropic.claude-opus-4-1-20250805-v1:0", 1024, false, false],
		["anthropic.claude-opus-4-20250514-v1:0", 1024, false, false],
		["anthropic.claude-opus-4-5-20251101-v1:0", 4096, true, false],
		["anthropic.claude-opus-4-6-v1", 4096, false, false],
		["global.anthropic.claude-opus-4-7", 4096, true, true],
		["us.anthropic.claude-opus-4-8", 4096, true, true],
		["anthropic.claude-sonnet-4-20250514-v1:0", 1024, false, false],
		["anthropic.claude-sonnet-4-5-20250929-v1:0", 4096, true, false],
		["anthropic.claude-sonnet-4-6", 1024, false, false],
		["us.anthropic.claude-sonnet-5", 4096, true, true],
	] as const)(
		"resolves the AWS-documented cache capability for %s",
		(id, minimumTokens, supportsLongRetention, adaptive) => {
			const model = buildModel(bedrockSpec({ id }));
			expect(model.compat).toMatchObject({
				promptCacheMode: minimumTokens === 0 ? "none" : "explicit",
				supportsLongPromptCacheRetention: supportsLongRetention,
				promptCacheMinimumTokens: minimumTokens,
				promptCacheMaximumCheckpoints: minimumTokens === 0 ? 0 : 4,
				supportsForcedToolChoice: true,
				supportsThinkingBindingControls: true,
				// bedrockSpec is reasoning:true → keepalive-free idle floor (900s adaptive-thinking family, 600s otherwise).
				streamIdleTimeoutMs: adaptive ? 900_000 : 600_000,
				// Converse positions content blocks by wire index, so the TUI must not retire streamed rows early.
				streamRevision: "possible",
				// Adaptive Claude rejects temperature/top_p on every host (class rule).
				...(adaptive ? { supportsSamplingParams: false } : {}),
			});
			if (minimumTokens === 0) expect(model.promptCache).toBeUndefined();
			else expect(model.promptCache).toEqual(supportsLongRetention ? { short: 300, long: 3600 } : { short: 300 });
		},
	);

	test("generation recomputes lifetimes from current policy instead of a previous snapshot row", () => {
		const stale = { short: 999, long: 9999 };
		const cached = buildGeneratedModel(bedrockSpec({ promptCache: stale, promptCacheConfig: stale }));
		expect(cached.promptCache).toEqual({ short: 300 });
		expect(cached.promptCacheConfig).toBeUndefined();

		const uncached = buildGeneratedModel({
			...bedrockSpec(),
			id: "gpt-5.2",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			promptCache: stale,
			promptCacheConfig: stale,
		});
		expect(uncached.promptCache).toBeUndefined();
		expect(uncached.promptCacheConfig).toBeUndefined();
	});

	test("keeps Bedrock Converse cache, pricing, and limit rules on Bedrock Runtime", () => {
		const cost = { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 8 };
		const model = buildModel(
			bedrockSpec({
				provider: "openrouter",
				cost,
				contextWindow: 512_000,
				maxTokens: 64_000,
			}),
		);
		expect(model.promptCache).toBeUndefined();
		expect(model.compat.promptCacheMode).toBe("none");
		expect(model.cost).toEqual(cost);
		expect(model.contextWindow).toBe(512_000);
		expect(model.maxTokens).toBe(64_000);
	});

	test.each<[string, string, { short: number; long?: number } | undefined]>([
		...["amazon-bedrock", "bedrock-mantle"].flatMap(provider =>
			[
				"us.anthropic.claude-opus-4-7",
				"us.anthropic.claude-sonnet-4-6",
				"anthropic.claude-haiku-4-5-20251001-v1:0",
				"anthropic.claude-fable-5",
				"anthropic.claude-mythos-5",
				"anthropic.claude-mythos-preview",
			].map(id => [provider, id, { short: 300 }] as [string, string, { short: number }]),
		),
		// Older AWS Messages revisions, non-Claude IDs, and foreign providers acquire no Bedrock warming lifetime.
		["amazon-bedrock", "us.anthropic.claude-opus-4-6", undefined],
		["amazon-bedrock", "us.anthropic.claude-sonnet-4-5", undefined],
		["amazon-bedrock", "us.amazon.nova-lite-v1:0", undefined],
		["bedrock-mantle", "openai.gpt-5.6-terra", undefined],
		["openrouter", "us.anthropic.claude-opus-4-7", undefined],
		// The direct provider keeps its established short/long policy.
		["anthropic", "claude-opus-4-7", { short: 300, long: 3600 }],
	])("Messages on %s serves %s with cache lifetime %o", (provider, id, promptCache) => {
		expect(buildModel(bedrockMessagesSpec(provider, id)).promptCache).toEqual(promptCache);
	});

	test("grants no cache lifetime to Bedrock Claude or Mantle GPT rows on another API", () => {
		const claude = bedrockMessagesSpec("amazon-bedrock", "us.anthropic.claude-sonnet-5");
		expect(buildModel({ ...claude, api: "openai-responses" }).promptCache).toBeUndefined();
		const mantleGpt = bedrockMessagesSpec("bedrock-mantle", "openai.gpt-5.6-terra");
		const mantleBaseUrl = "https://bedrock-mantle.us-east-1.api.aws/openai/v1";
		expect(buildModel({ ...mantleGpt, api: "openai-responses", baseUrl: mantleBaseUrl }).promptCache).toBeUndefined();
	});

	test("models exact cache-capable Nova IDs for explicit 5m checkpoints", () => {
		const expected = {
			promptCacheMode: "explicit",
			supportsLongPromptCacheRetention: false,
			promptCacheMinimumTokens: 1024,
			promptCacheMaximumCheckpoints: 4,
			supportsForcedToolChoice: true,
			supportsThinkingBindingControls: true,
			streamRevision: "possible",
		} as const;
		for (const id of [
			"us.amazon.nova-lite-v1:0",
			"us.amazon.nova-micro-v1:0",
			"us.amazon.nova-pro-v1:0",
			"us.amazon.nova-premier-v1:0",
			"global.amazon.nova-2-lite-v1:0",
		]) {
			expect(getBundledModel<"bedrock-converse-stream">("amazon-bedrock", id)?.compat, id).toMatchObject(expected);
		}
		// AWS documents in-region model IDs plus geo/global inference-profile IDs.
		for (const id of [
			...["lite", "micro", "pro", "premier"].map(size => `amazon.nova-${size}-v1:0`),
			"us.amazon.nova-premier-v1:0",
			...["", "us.", "eu.", "jp.", "global."].map(geo => `${geo}amazon.nova-2-lite-v1:0`),
		]) {
			const model = buildModel(bedrockSpec({ id }));
			expect(model.compat, id).toMatchObject(expected);
			expect(model.promptCache).toBeUndefined();
		}
	});

	test("keeps unknown routes conservative and honors sparse profile overrides", () => {
		const opaqueProfileId = "arn:aws:bedrock:us-east-1:123:application-inference-profile/opaque";
		const unknown = buildModel(bedrockSpec({ id: opaqueProfileId }));
		expect(unknown.compat.promptCacheMode).toBe("none");

		for (const id of [
			"amazon.nova-lite-v1:1",
			"amazon.nova-micro-v1:1",
			"amazon.nova-pro-v1:1",
			"amazon.nova-premier-v1:1",
			"amazon.nova-2-lite-v1:1",
			"global.amazon.nova-2-lite-v1:1",
			"global.amazon.nova-2-lite-v2:0",
			"us.amazon.nova-2-lite-v1:0-preview",
			"us.amazon.nova-unknown-v1:0",
		]) {
			expect(buildModel(bedrockSpec({ id })).compat.promptCacheMode).toBe("none");
		}
		const sparse = {
			promptCacheMode: "explicit" as const,
			promptCacheMinimumTokens: 1024,
			promptCacheMaximumCheckpoints: 4,
		};
		const configured = buildModel(
			bedrockSpec({ id: "arn:aws:bedrock:us-east-1:123:application-inference-profile/opaque", compat: sparse }),
		);
		expect(configured.compat).toEqual({ ...unknown.compat, ...sparse });
		expect(configured.compatConfig).toBe(sparse);
	});

	test("keeps bundled models memoized while materializing resolved compat", () => {
		const first = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", "anthropic.claude-opus-4-6-v1");
		const second = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", "anthropic.claude-opus-4-6-v1");
		expect(first).toBe(second);
		expect(first?.compat.promptCacheMode).toBe("explicit");
	});
});
