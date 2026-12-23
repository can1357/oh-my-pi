import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { collapseBuiltVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { openUncensoredModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

/** Rows mirror public `GET https://api.openuncensored.com/v1/models` (2026-12-23). */
const row = (id: string, input: string[], prompt: string, completion: string) => ({
	id,
	input_modalities: input,
	context_length: 1000000,
	pricing: { prompt, completion },
});

test("OpenUncensored discovery maps rates and routes thinking to the `-thinking` twin", async () => {
	const { fetch } = listFetch([
		row("deepseek-v4.1-flash-1017-uncensored", ["text", "image"], "0.00000033", "0.00000132"),
		row("deepseek-v4.1-flash-1017-uncensored-thinking", ["text", "image"], "0.00000033", "0.00000132"),
		row("qwen3.8-27b-uncensored", ["text", "image"], "0.00000012", "0.0000006"),
		row("qwen3.8-27b-uncensored-thinking", ["text", "image"], "0.00000012", "0.0000006"),
		row("glm-5.3-uncensored", ["text"], "0.00000039", "0.00000132"),
	]);
	const specs = (await openUncensoredModelManagerOptions({ fetch }).fetchDynamicModels?.()) ?? [];
	const models = new Map(collapseBuiltVariants(specs.map(spec => buildModel(spec))).map(model => [model.id, model]));

	expect([...models.keys()].sort()).toEqual([
		"deepseek-v4.1-flash-1017-uncensored",
		"glm-5.3-uncensored",
		"qwen3.8-27b-uncensored",
	]);
	const deepseek = models.get("deepseek-v4.1-flash-1017-uncensored")!;
	expect(deepseek.input).toEqual(["text", "image"]);
	expect(deepseek.cost.input).toBeCloseTo(0.33);
	expect(deepseek.cost.output).toBeCloseTo(1.32);
	// An effort sent with thinking off would turn the bare twin's reasoning back on.
	expect(deepseek).toMatchObject({
		thinking: {
			efforts: [Effort.Low, Effort.High, Effort.Max],
			effortRouting: { off: deepseek.id, high: `${deepseek.id}-thinking` },
		},
		compat: { reasoningDisableMode: "omit" },
	});
	// The router documents `reasoning_effort`, not Qwen's native `enable_thinking`.
	expect(models.get("qwen3.8-27b-uncensored")).toMatchObject({
		thinking: { effortRouting: { off: "qwen3.8-27b-uncensored", high: "qwen3.8-27b-uncensored-thinking" } },
		compat: { thinkingFormat: "openai", reasoningDisableMode: "omit" },
	});
	expect(models.get("glm-5.3-uncensored")?.input).toEqual(["text"]);
});
