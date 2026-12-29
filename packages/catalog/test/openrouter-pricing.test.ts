import { describe, expect, it } from "bun:test";
import {
	openRouterImageEndpointPricing,
	openRouterModelPagePricing,
	openRouterTokenPricing,
	openRouterVideoPricing,
} from "../src/openrouter-pricing";

describe("OpenRouter pricing normalization", () => {
	it("keeps token costs separate from additional rates and conditional overrides", () => {
		const result = openRouterTokenPricing({
			prompt: "0.000001",
			completion: "0.000002",
			input_cache_read: "0.0000001",
			input_cache_write: "0.0000002",
			audio: "0.000032",
			audio_output: "0.000064",
			web_search: "0.01",
			request: "0.1",
			image: "0.008",
			image_output: "0.00003",
			overrides: [{ min_prompt_tokens: 1000, prompt: "0.000002" }],
		});
		expect(result.cost.input).toBe(1);
		expect(result.cost.output).toBe(2);
		expect(result.cost.cacheRead).toBeCloseTo(0.1, 10);
		expect(result.cost.cacheWrite).toBeCloseTo(0.2, 10);
		expect(result.priceCharges).toEqual(
			expect.arrayContaining([
				{ key: "audio", amount: 32, unit: "M audio tokens", label: "audio input tokens" },
				{ key: "audio_output", amount: 64, unit: "M audio tokens", label: "audio output tokens" },
				{ key: "web_search", amount: 0.01, unit: "web search", label: "web search" },
				{ key: "request", amount: 0.1, unit: "request", label: "request" },
				{ key: "image", amount: 0.008, unit: "image", label: "input image" },
				{ key: "image_output", amount: 30, unit: "M image tokens", label: "image output tokens" },
			]),
		);
		expect(result.priceCharges).toContainEqual(
			expect.objectContaining({ key: "overrides[0].prompt", amount: 2, unit: "M tokens" }),
		);
		expect(result.variable).toBe(true);
	});

	it("uses image output and request rates as their dedicated cost axes", () => {
		const result = openRouterTokenPricing(
			{ prompt: "0.000001", completion: "0.000002", image_output: "0.00003", request: "0.1" },
			{ imageOutputAsOutput: true, requestAsImage: true },
		);
		expect(result.cost.output).toBe(30);
		expect(result.cost.image).toEqual({ output: 0.1, unit: "request" });
		expect(result.priceCharges.some(item => item.key === "image_output" || item.key === "request")).toBe(false);
	});

	it("retains mixed-unit and token endpoint quotes beside the primary image card", () => {
		const result = openRouterImageEndpointPricing({
			endpoints: [
				{
					pricing: [
						{ billable: "output_image", unit: "image", cost_usd: 0.03 },
						{ billable: "input_image", unit: "megapixel", cost_usd: 0.008 },
						{ billable: "output_image", unit: "token", cost_usd: 0.00003 },
					],
				},
			],
		});
		expect(result.cost?.image).toEqual({ output: 0.03, unit: "image" });
		expect(result.priceCharges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: "input_image:megapixel", amount: 0.008, unit: "megapixel" }),
				expect.objectContaining({ key: "output_image:token", amount: 30, unit: "M image tokens" }),
			]),
		);
	});

	it("applies endpoint discounts and retains image resolution variants", () => {
		const result = openRouterImageEndpointPricing({
			endpoints: [
				{
					discount: 0.1,
					pricing: [
						{ billable: "output_image", unit: "image", cost_usd: 0.02 },
						{ billable: "output_image", unit: "image", cost_usd: 0.035, variant: "high_resolution" },
						{ billable: "output_image", unit: "image", cost_usd: 0.079, variant: "ultra_high_resolution" },
						{ billable: "input_image", unit: "image", cost_usd: 0.008 },
					],
				},
			],
		});
		expect(result.cost?.image?.unit).toBe("image");
		expect(result.cost?.image?.output).toBeCloseTo(0.018, 10);
		expect(result.cost?.image?.input).toBeCloseTo(0.0072, 10);
		expect(result.priceCharges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					key: "output_image:image(high_resolution)",
					amount: expect.closeTo(0.0315, 10),
					unit: "image",
				}),
				expect.objectContaining({
					key: "output_image:image(ultra_high_resolution)",
					amount: expect.closeTo(0.0711, 10),
					unit: "image",
				}),
			]),
		);
		expect(result.priceCharges.some(item => item.key === "output_image:image")).toBe(false);
	});

	it("converts video SKU cents to USD and preserves billing units", () => {
		const result = openRouterVideoPricing({
			video_tokens: "0.000007",
			video_tokens_1080p: "0.0000077",
			cents_per_image_input: "1",
			minimum_cents_per_generation: "56",
		});
		expect(result.priceCharges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: "video_tokens", amount: 0.000007, unit: "video token" }),
				expect.objectContaining({ key: "video_tokens_1080p", amount: 0.0000077, unit: "video token" }),
				expect.objectContaining({ key: "cents_per_image_input", amount: 0.01, unit: "image" }),
				expect.objectContaining({ key: "minimum_cents_per_generation", amount: 0.56, unit: "generation" }),
			]),
		);
		expect(result.variable).toBe(false);
	});

	it("parses token, duration, character, and 'from' pricing lines", () => {
		expect(
			openRouterModelPagePricing("## Pricing\n\n- OpenAI: $2.50/M tokens input, $10/M tokens output\n"),
		).toMatchObject({
			cost: { input: 2.5, output: 10 },
			priceCharges: [],
		});
		expect(openRouterModelPagePricing("## Pricing\n\n- Azure: $0.10/hour\n").priceCharges).toEqual([
			expect.objectContaining({ amount: 0.1, unit: "hour", label: "Azure" }),
		]);
		expect(openRouterModelPagePricing("## Pricing\n\n- Fish Audio: $15/M UTF-8 bytes\n").priceCharges).toEqual([
			expect.objectContaining({ amount: 15, unit: "M UTF-8 bytes", label: "Fish Audio" }),
		]);
		expect(
			openRouterModelPagePricing(
				"## Pricing\n\n- AssemblyAI: from $0.000083/second (plus 1 more; see the model page for the full price list)\n",
			).priceCharges,
		).toEqual([expect.objectContaining({ amount: 0.000083, unit: "second", label: "AssemblyAI" })]);
	});
});
