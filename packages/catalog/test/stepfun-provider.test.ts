import { describe, expect, test } from "bun:test";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { isStepfunChatModelId, stepfunModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

/** StepFun's documented three-tier ladder; the relay-host default spans minimal…xhigh. */
const STEPFUN_LADDER = [Effort.Low, Effort.Medium, Effort.High];
const STEP5 = {
	contextWindow: 1_000_000,
	maxTokens: 1_000_000,
	cost: { input: 1, output: 2.7, cacheRead: 0.05, cacheWrite: 0 },
};

describe("StepFun provider support", () => {
	test("pins StepFun's own ladder, limits, pricing, and wire fields rather than relay-host rows", () => {
		const bundled = getBundledModels("stepfun");
		const byId = new Map(bundled.map(model => [model.id, model]));
		// The stepfun taxonomy extracts no revision, so a revision-scoped rule would fall through to the
		// neutral ladder and send efforts StepFun rejects; max_completion_tokens is silently ignored.
		for (const model of bundled) {
			expect(model).toMatchObject({
				reasoning: true,
				thinking: { mode: "effort", efforts: STEPFUN_LADDER },
				compat: { maxTokensField: "max_tokens", supportsReasoningEffort: true },
			});
		}
		// Limits from the model cards (the API accepts a 2M `max_tokens`, so a probe cannot set a ceiling),
		// list prices from platform.stepfun.ai, and image input on multimodal SKUs.
		expect(byId.get("step-5-preview")).toMatchObject({ ...STEP5, input: ["text", "image"] });
		for (const id of ["step-3.7-flash", "step-3.5-flash", "step-3.5-flash-2603"]) {
			expect(byId.get(id)).toMatchObject({ contextWindow: 256_000, maxTokens: 256_000 });
		}
		expect(byId.get("step-3.7-flash")).toMatchObject({
			input: ["text", "image"],
			cost: { input: 0.2, output: 1.15, cacheRead: 0.04 },
		});
		expect(byId.get("step-3.5-flash")).toMatchObject({
			input: ["text"],
			cost: { input: 0.1, output: 0.3, cacheRead: 0.02 },
		});
		// The authored rows win over same-id relay-host rows with different ceilings and ladders.
		expect(providerEntry("stepfun")?.skipCrossProviderReferenceFills).toBe(true);
	});

	test("discovery keeps chat models, drops interleaved audio/image SKUs, and reads advertised tiers", async () => {
		const { fetch, calls } = listFetch([
			{ id: "step-5-preview", max_input_tokens: 1024000 },
			{ id: "stepaudio-3-tts" },
			{ id: "stepaudio-2.5-asr" },
			{ id: "step-image-edit-2" },
			// Unbundled: only the advertised tiers can give it a real vocabulary.
			{ id: "step-6-preview", reasoning_effort_support_list: ["low", "medium", "high"] },
			// Advertises no tiers: stays neutral rather than inherit a fabricated ladder.
			{ id: "step-8-chat" },
		]);
		const models = await discoverById(stepfunModelManagerOptions({ apiKey: "stepfun-key", fetch }));

		expect(calls).toMatchObject([{ url: "https://api.stepfun.ai/v1/models", authorization: "Bearer stepfun-key" }]);
		expect([...models.keys()].sort()).toEqual(["step-5-preview", "step-6-preview", "step-8-chat"]);
		expect(models.get("step-5-preview")).toMatchObject({
			...STEP5,
			reasoning: true,
			thinking: { efforts: STEPFUN_LADDER },
		});
		expect(models.get("step-6-preview")).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts: STEPFUN_LADDER },
		});
		expect(models.get("step-8-chat")?.reasoning).toBeUndefined();
		expect(models.get("step-8-chat")?.thinking).toBeUndefined();
	});

	test("a retired model is pruned through the manager options, not just the descriptor", async () => {
		// The live roster no longer lists step-3.5-flash; the bundled seed still does.
		const bundled = getBundledModels("stepfun");
		const { fetch } = listFetch(
			bundled.filter(model => model.id !== "step-3.5-flash").map(model => ({ id: model.id })),
		);
		using _cache = retainModelCacheConnection(":memory:");
		const options = {
			...stepfunModelManagerOptions({ apiKey: "stepfun-key", fetch }),
			staticModels: bundled,
			cacheDbPath: ":memory:",
		};
		// The flag must be on the options `createModelManager()` consumes, not only the KDL descriptor.
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const result = await resolveProviderModels(options, "online");
		const ids = result.models.map(model => model.id);
		expect(ids).not.toContain("step-3.5-flash");
		expect(ids).toContain("step-5-preview");
		expect(result.stale).toBe(false);
	});

	test.each([
		["step-5-preview", true],
		["STEP-5-PREVIEW", true],
		["stepaudio-3-tts", false],
		["stepaudio-2.5-chat", false],
		["step-image-edit-2", false],
		["step-tts-2", false],
		["   ", false],
	])("isStepfunChatModelId(%p) is %p", (id, chat) => {
		expect(isStepfunChatModelId(id)).toBe(chat);
	});
});
