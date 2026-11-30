import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { scalewayModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, spec, withTempDir } from "./helpers/ucatalog2";

/** A row as `/v1/models` reports it with no bundled reference: no capabilities, limits, or prices. */
const bare = (id: string) =>
	buildModel(spec("openai-completions", "scaleway", id, { baseUrl: "https://api.scaleway.ai/v1" }));

describe("Scaleway provider support", () => {
	// The wire row claims no reasoning, so each ladder arrives through `thinking-upgrade-neutral` promotion
	// of the reviewed card. Thinking-off must send `none` (omitting it leaves the server's medium default on),
	// and the `none` tier keeps even glm-5.3 disableable despite the lineage glob's mandatory thinking.
	test.each<[string, Effort[], Effort | undefined]>([
		// GLM 5.3/5.2 accept `none` (verified live: reasoning_tokens 0); the priority=20 residue outranks classes/glm.kdl.
		["glm-5.3", [Effort.Low, Effort.High, Effort.Max], Effort.Max],
		["glm-5.2", [Effort.High, Effort.Max], Effort.Max],
		["deepseek-v4.1-flash", [Effort.Low, Effort.High, Effort.Max], undefined],
		["deepseek-v4-flash-0731", [Effort.Low, Effort.High, Effort.Max], undefined],
		// Qwen 3.8 keeps its native xhigh tier; 3.6/3.5 stop at high.
		["qwen3.8-27b", [Effort.Low, Effort.Medium, Effort.XHigh], undefined],
		["qwen3.6-35b-a3b", [Effort.Low, Effort.Medium, Effort.High], undefined],
		["qwen3.5-397b-a17b", [Effort.Low, Effort.Medium, Effort.High], undefined],
		["gemma-4-26b-a4b-it", [Effort.Low, Effort.Medium, Effort.High], undefined],
		// Mistral Medium 3.5 documents none/high only; medium is not a tier, so the default pins high.
		["mistral-medium-3.5-128b", [Effort.High], Effort.High],
	])("%s resolves its card ladder %p with `none` as the off value", (id, efforts, defaultLevel) => {
		const model = bare(id);
		expect(model).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts },
			compat: { reasoningDisableMode: "none-effort" },
		});
		expect(model.thinking?.defaultLevel).toBe(defaultLevel);
		expect(model.thinking?.requiresEffort).not.toBe(true);
	});

	// No card ladder: these stay dial-free although their classes reason on other hosts.
	test.each(["qwen3-235b-a22b-instruct-2507", "mistral-small-3.2-24b-instruct-2506", "llama-3.3-70b-instruct"])(
		"%s stays non-reasoning",
		id => {
			const model = bare(id);
			expect(model.reasoning).toBe(false);
			expect(model.thinking).toBeUndefined();
		},
	);

	test("live discovery is the complete roster: retired rows drop, non-chat and tool-less SKUs stay out", async () => {
		const { fetch, calls } = listFetch(
			// glm-5.2 is absent: Scaleway routes it to glm-5.3 after EOL.
			[
				"glm-5.3",
				"whisper-large-v3",
				"qwen3-embedding-8b",
				"bge-multilingual-gemma2",
				"lightonocr-3-0.8b",
				"gpt-oss-120b",
				"llama-3.3-70b-instruct",
			].map(id => ({ id, object: "model" })),
		);
		const models = await withTempDir(async dir => {
			const options = {
				...scalewayModelManagerOptions({ apiKey: "scw-key", fetch }),
				cacheDbPath: path.join(dir, "models.db"),
			};
			return (await resolveProviderModels(options, "online")).models;
		});

		expect(calls).toMatchObject([{ url: "https://api.scaleway.ai/v1/models", authorization: "Bearer scw-key" }]);
		expect(models.map(model => model.id).sort()).toEqual(["glm-5.3", "llama-3.3-70b-instruct"]);
		// The bare live row keeps the bundled row's documented contract and the Scaleway ladder.
		const { name, cost, contextWindow, maxTokens } = getBundledModel("scaleway", "glm-5.3");
		expect(models.find(model => model.id === "glm-5.3")).toMatchObject({
			name,
			cost,
			contextWindow,
			maxTokens,
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max] },
		});
	});
});
