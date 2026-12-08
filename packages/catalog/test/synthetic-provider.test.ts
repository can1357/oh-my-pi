import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { syntheticModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const apiKey = "syn-test-key";
const glm = "hf:zai-org/GLM-5.2";
const off = { mode: "effort", efforts: [Effort.Minimal], effortMap: { minimal: "none" } };

function row(id: string, efforts?: string[], overrides: Record<string, unknown> = {}) {
	return {
		id,
		object: "model",
		context_length: 524_288,
		max_output_length: 65_536,
		input_modalities: ["text"],
		supported_features: ["tools", "reasoning"],
		...(efforts && { reasoning_parameters: { efforts } }),
		...overrides,
	};
}

function host(...data: object[]) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		return Response.json({ data });
	};
	return { options: syntheticModelManagerOptions({ apiKey, fetch }), calls };
}

test("normalizes per-token $, wire limits, vision, and reasoning independently of the bundle", async () => {
	const { options, calls } = host(
		row("syn:large:text", ["none", "high", "max"], {
			hugging_face_id: "zai-org/GLM-5.2",
			pricing: {
				prompt: "$0.000001",
				completion: "$0.000003",
				input_cache_reads: "$0.00000016",
				input_cache_writes: "0",
			},
		}),
		row("hf:example/vision", ["low", "high", "max"], { input_modalities: ["text", "image"] }),
	);
	const models = await options.fetchDynamicModels?.();
	expect(calls).toEqual([["https://api.synthetic.new/openai/v1/models", `Bearer ${apiKey}`]]);
	const large = models?.find(model => model.id === "syn:large:text");
	expect(large).toMatchObject({
		api: "openai-completions",
		reasoning: true,
		input: ["text"],
		contextWindow: 524_288,
		maxTokens: 65_536,
		cost: { input: 1, output: 3, cacheRead: 0.16, cacheWrite: 0 },
		thinking: { ...off, efforts: [Effort.Minimal, Effort.High, Effort.Max] },
	});
	expect(large?.supportsTools).toBeUndefined();
	expect(models?.find(model => model.id === "hf:example/vision")).toMatchObject({
		reasoning: true,
		input: ["text", "image"],
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
	});
});

test.each([{ features: ["json_mode"] }, { features: [] }])(
	"disallows tools and reasoning when capabilities are %p",
	async ({ features }) => {
		const { options } = host(
			row("hf:example/plain", undefined, { supported_features: features, max_output_length: undefined }),
		);
		const models = await options.fetchDynamicModels?.();
		expect(models?.[0]).toMatchObject({ reasoning: false, supportsTools: false, maxTokens: 8_192 });
		expect(models?.[0]?.thinking).toBeUndefined();
	},
);

test("a singleton actual effort stays enabled, unlike a none-only off switch", async () => {
	const { options } = host(row("hf:example/off", ["none"]), row("hf:example/high", ["high"]));
	const models = await options.fetchDynamicModels?.();
	const onlyOff = models?.find(model => model.id === "hf:example/off");
	const high = models?.find(model => model.id === "hf:example/high");
	expect(onlyOff).toMatchObject({ reasoning: false, thinking: off });
	expect(high?.reasoning).toBe(true);
	expect(buildModel(high!).thinking).toEqual({ mode: "effort", efforts: [Effort.High] });
});

test("keeps the wire off switch authoritative through the manager's bundled merge", async () => {
	const { options } = host(row(glm, ["none"], { supported_features: ["tools"] }));
	const discovered = await options.fetchDynamicModels?.();
	expect(discovered?.[0]).toMatchObject({ reasoning: false, thinking: off });
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	const model = models.find(model => model.id === glm);
	expect(model?.reasoning).toBe(false);
	expect(model?.thinking).toBeUndefined();
});

test("does not discover models without a credential", () => {
	expect(syntheticModelManagerOptions().fetchDynamicModels).toBeUndefined();
});
