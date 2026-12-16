import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { amdTokenLabModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, spec, withTempDir } from "./helpers/ucatalog2";

const BASE_URL = "https://api.tokenlab.amd.com/v1";
const PROXY_URL = "https://proxy.example.com/v1";

/** A served row as the seed declares it: reasoning-capable, before any rule applies. */
const served = (id: string) =>
	buildModel(spec("openai-completions", "amd-tokenlab", id, { baseUrl: BASE_URL, reasoning: true }));

interface RowShape {
	/** `null` omits `architecture.input_modalities`; `undefined` takes the text+image default. */
	input?: string[] | null;
	output?: string[];
}

/**
 * A `/v1/models` row in the shape Token Lab serves (2026-12-09): context and
 * modalities, no output cap, no effort ladder.
 */
function row(id: string, { input = ["text", "image"], output = ["text"] }: RowShape = {}) {
	return {
		id,
		name: id,
		object: "model",
		owned_by: "amd",
		context_length: 1048576,
		supported_parameters: ["temperature", "max_tokens", "stream", "tools", "tool_choice", "reasoning_effort"],
		architecture: { ...(input !== null && { input_modalities: input }), output_modalities: output },
	};
}

/** Resolves `/v1/models` once through the manager, with a fresh model cache. */
async function discover(data: unknown[]) {
	const { fetch, calls } = listFetch(data);
	const models = await withTempDir(async dir => {
		const options = {
			...amdTokenLabModelManagerOptions({ apiKey: "tl-key", fetch }),
			cacheDbPath: path.join(dir, "models.db"),
		};
		return (await resolveProviderModels(options, "online")).models;
	});
	return { models, calls };
}

describe("AMD Token Lab provider support", () => {
	// Every served model turns reasoning off with `reasoning_effort: "none"`; omitting the field
	// leaves the server default on. Each row covers a distinct class path in providers/amd-tokenlab.kdl.
	test.each<[string, Effort[]]>([
		// The DeepSeek lineage ladder (classes/deepseek.kdl) is kept.
		["DeepSeek-V4.1-Flash", [Effort.Low, Effort.High, Effort.Max]],
		// Qwen3.8's template answers 400 for `high`; xhigh is its top tier.
		["Qwen3.8-27B", [Effort.Low, Effort.Medium, Effort.XHigh]],
		// Qwen4's own thinking control is none/low/high/xhigh.
		["Qwen4-35B-A3B", [Effort.Low, Effort.High, Effort.XHigh]],
		["Gemma-4-31B-IT", [Effort.Low, Effort.Medium, Effort.High]],
		// MiniCPM has no taxonomy class; the `unknown` class rule owns its off switch.
		["MiniCPM5-2B", [Effort.Low, Effort.Medium, Effort.High]],
	])("%s resolves ladder %p with `none` as the off value", (id, efforts) => {
		const model = served(id);
		expect(model).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts },
			compat: { reasoningDisableMode: "none-effort" },
		});
		expect(model.thinking?.requiresEffort).not.toBe(true);
	});

	test("live discovery is the served chat roster: decision routers drop, bundled caps fill the gaps", async () => {
		const { models, calls } = await discover([
			row("DeepSeek-V4.1-Flash"),
			row("Clef", { output: ["decision"] }),
			row("d3-flash", { output: ["decision"] }),
			row("Future-Model"),
		]);

		expect(calls).toMatchObject([{ url: `${BASE_URL}/models`, authorization: "Bearer tl-key" }]);
		// Authoritative: seeded ids missing from the live roster (Qwen, Gemma, MiniCPM) drop too.
		expect(models.map(model => model.id).sort()).toEqual(["DeepSeek-V4.1-Flash", "Future-Model"]);

		// `/v1/models` publishes no output cap or ladder, so the bundled row supplies them.
		const { maxTokens } = getBundledModel("amd-tokenlab", "DeepSeek-V4.1-Flash");
		expect(models.find(model => model.id === "DeepSeek-V4.1-Flash")).toMatchObject({
			reasoning: true,
			maxTokens,
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max] },
		});
		// An id with no bundled row keeps the live context window and invents no output cap.
		expect(models.find(model => model.id === "Future-Model")).toMatchObject({
			contextWindow: 1048576,
			maxTokens: null,
		});
	});

	// A zero rate card with no declared status reads as an unknown price, which cheapest-model
	// selection skips; the provider rule declares these rows free, discovered ids included.
	test("seeded and newly discovered models are priced as free, not unknown", async () => {
		expect(getModelPricingStatus(getBundledModel("amd-tokenlab", "DeepSeek-V4.1-Flash"))).toBe("free");
		const { models } = await discover([row("Future-Model")]);
		const discovered = models.find(model => model.id === "Future-Model");
		expect(discovered && getModelPricingStatus(discovered)).toBe("free");
	});

	// `architecture.input_modalities` decides image input; the seed fills in only when the row omits it.
	test.each<[string, string, RowShape, ("text" | "image")[]]>([
		["an unseeded id advertising images", "Future-Model", { input: ["text", "image"] }, ["text", "image"]],
		["a seeded vision model now listed text-only", "DeepSeek-V4.1-Flash", { input: ["text"] }, ["text"]],
		["a seeded vision model with no live list", "Gemma-4-31B-IT", { input: null }, ["text", "image"]],
	])("%s resolves input %p", async (_case, id, shape, input) => {
		const { models } = await discover([row(id, shape)]);
		expect(models.find(model => model.id === id)?.input).toEqual(input);
	});

	test("the model cache follows the endpoint, and the default endpoint keeps the plain id", () => {
		expect(resolveModelCacheProviderId("amd-tokenlab")).toBe("amd-tokenlab");
		expect(resolveModelCacheProviderId("amd-tokenlab", { baseUrl: `${BASE_URL}/` })).toBe("amd-tokenlab");
		const proxy = resolveModelCacheProviderId("amd-tokenlab", { baseUrl: PROXY_URL });
		expect(proxy).not.toBe("amd-tokenlab");
		expect(resolveModelCacheProviderId("amd-tokenlab", { baseUrl: "https://other.example.com/v1" })).not.toBe(proxy);
	});

	test("a fresh roster cached for the default endpoint never serves another endpoint", async () => {
		await withTempDir(async dir => {
			const cacheDbPath = path.join(dir, "shared.db");
			const hosted = listFetch([row("DeepSeek-V4.1-Flash")]);
			await resolveProviderModels(
				{ ...amdTokenLabModelManagerOptions({ apiKey: "tl-key", fetch: hosted.fetch }), cacheDbPath },
				"online",
			);

			// Within the hosted roster's TTL, a base-URL override must still run its own discovery.
			const proxy = listFetch([row("Qwen3.8-27B")]);
			const { models } = await resolveProviderModels(
				{
					...amdTokenLabModelManagerOptions({ apiKey: "tl-key", baseUrl: PROXY_URL, fetch: proxy.fetch }),
					cacheDbPath,
				},
				"online-if-uncached",
			);
			expect(proxy.calls).toMatchObject([{ url: `${PROXY_URL}/models` }]);
			expect(models.map(model => model.id)).toEqual(["Qwen3.8-27B"]);
		});
	});
});
