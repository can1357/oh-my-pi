import { describe, expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { modalModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const GATEWAY_URL = "https://inference.us-west.modal.direct/v1";
const ENDPOINT = "https://acme--ep-app.modal.run";
const KEY = "wk-test.ws-secret";
const endpoint = (name: string, extra: object = {}) => ({
	id: `acme--ep-${name}-server.us-west.modal.direct`,
	input_modalities: ["text"],
	output_modalities: ["text"],
	supported_features: [],
	...extra,
});

describe("modal provider discovery", () => {
	test("maps /v1/models endpoint fields into model specs", async () => {
		const { fetch, calls } = listFetch([
			endpoint("kimi-k3", {
				name: "MoonshotAI: Kimi K3",
				base_model_id: "moonshotai/Kimi-K3",
				context_length: 1048576,
				max_output_length: 1048576,
				supported_features: ["tools", "json_mode", "reasoning"],
				reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
				interleaved: { field: "reasoning_content" },
			}),
			endpoint("deepseek", {
				supported_features: ["reasoning"],
				reasoning_options: [{ type: "effort", values: ["none", "low", "high", "xhigh", "max"] }],
			}),
			endpoint("embed", { output_modalities: ["embedding"] }),
			endpoint("voice", { input_modalities: ["audio"] }),
			endpoint("plain"),
		]);
		const options = modalModelManagerOptions({ apiKey: KEY, baseUrl: GATEWAY_URL, fetch });
		expect(options.providerId).toBe("modal");
		expect(options.cacheProviderId).toMatch(/^modal:models-v1:[0-9a-z]+$/);
		const models = await discoverById(options);

		expect(calls).toMatchObject([{ url: `${GATEWAY_URL}/models`, authorization: `Bearer ${KEY}` }]);
		expect(models.size).toBe(3);
		const kimi = models.get(endpoint("kimi-k3").id);
		expect(kimi).toMatchObject({
			name: "MoonshotAI: Kimi K3",
			api: "openai-completions",
			provider: "modal",
			baseUrl: GATEWAY_URL,
			contextWindow: 1048576,
			maxTokens: 1048576,
			input: ["text"],
			reasoning: true,
			pricingStatus: "unknown",
			// `interleaved.field=reasoning_content` names the reasoning replay field.
			compat: { reasoningContentField: "reasoning_content", requiresReasoningContentForToolCalls: true },
		});
		// No `none` tier: thinking is always-on with no advertised off switch.
		expect(kimi?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			requiresEffort: true,
		});
		expect(kimi?.compat?.reasoningDisableMode).toBeUndefined();

		const deepseek = models.get(endpoint("deepseek").id);
		expect(deepseek?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.XHigh, Effort.Max],
		});
		// The advertised `none` tier maps to `reasoning_effort: "none"`; no `tools` feature (or an empty list) → no tools.
		expect(deepseek).toMatchObject({ compat: { reasoningDisableMode: "none-effort" }, supportsTools: false });
		expect(models.get(endpoint("plain").id)?.supportsTools).toBe(false);
	});

	test("skips discovery without a proxy token, even with a dedicated endpoint", () => {
		expect(modalModelManagerOptions({ baseUrl: ENDPOINT }).fetchDynamicModels).toBeUndefined();
	});

	test("normalizes MODAL_BASE_URL and scopes the cache to token plus endpoint", async () => {
		const { fetch, calls } = listFetch([endpoint("plain")]);
		const options = modalModelManagerOptions({ apiKey: KEY, baseUrl: ENDPOINT, fetch });
		const models = await options.fetchDynamicModels?.();
		expect(calls[0]?.url).toBe(`${ENDPOINT}/v1/models`);
		expect(models?.[0]?.baseUrl).toBe(`${ENDPOINT}/v1`);
		expect(modalModelManagerOptions({ apiKey: KEY, baseUrl: `${ENDPOINT}/v1` }).cacheProviderId).toBe(
			options.cacheProviderId,
		);
		expect(modalModelManagerOptions({ apiKey: "wk-other.ws-secret", baseUrl: ENDPOINT }).cacheProviderId).not.toBe(
			options.cacheProviderId,
		);
	});
});
