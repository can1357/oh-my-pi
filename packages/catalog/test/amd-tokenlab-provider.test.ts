import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { amdTokenLabModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, spec, withTempDir } from "./helpers/ucatalog2";

const BASE_URL = "https://api.tokenlab.amd.com/v1";

/** A served row as the seed declares it: reasoning-capable, before any rule applies. */
const served = (id: string) =>
	buildModel(spec("openai-completions", "amd-tokenlab", id, { baseUrl: BASE_URL, reasoning: true }));

/** A `/v1/models` row in the shape Token Lab serves (2026-12-09): no output cap, no effort ladder. */
function row(id: string, output: string[] = ["text"]) {
	return {
		id,
		name: id,
		object: "model",
		owned_by: "amd",
		context_length: 1048576,
		supported_parameters: ["temperature", "max_tokens", "stream", "tools", "tool_choice", "reasoning_effort"],
		architecture: { input_modalities: ["text", "image"], output_modalities: output },
	};
}

describe("AMD Token Lab provider support", () => {
	// Every served model turns reasoning off with `reasoning_effort: "none"`; omitting the field
	// leaves the server default on. Each row covers a distinct class path in providers/amd-tokenlab.kdl.
	test.each<[string, Effort[]]>([
		// The DeepSeek lineage ladder (classes/deepseek.kdl) is kept.
		["DeepSeek-V4.1-Flash", [Effort.Low, Effort.High, Effort.Max]],
		// Qwen3.8's template answers 400 for `high`; xhigh is its top tier.
		["Qwen3.8-27B", [Effort.Low, Effort.Medium, Effort.XHigh]],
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

	test("Qwen3.8 sends OpenAI reasoning_effort instead of Qwen's enable_thinking switch", () => {
		expect(served("Qwen3.8-27B").compat?.thinkingFormat).toBe("openai");
	});

	test("live discovery is the served chat roster: decision routers drop, bundled caps fill the gaps", async () => {
		const { fetch, calls } = listFetch([
			row("DeepSeek-V4.1-Flash"),
			row("Clef", ["decision"]),
			row("d3-flash", ["decision"]),
			row("Future-Model"),
		]);
		const models = await withTempDir(async dir => {
			const options = {
				...amdTokenLabModelManagerOptions({ apiKey: "tl-key", fetch }),
				cacheDbPath: path.join(dir, "models.db"),
			};
			return (await resolveProviderModels(options, "online")).models;
		});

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
});
