import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import {
	isStepfunChatModelId,
	type StepfunProviderId,
	stepfunCnModelManagerOptions,
	stepfunModelManagerOptions,
	stepfunPlanCnModelManagerOptions,
	stepfunPlanModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, withTempDir } from "./helpers/ucatalog2";

const STEP_5_EFFORTS = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const STEP_3_TIER_EFFORTS = [Effort.Low, Effort.Medium, Effort.High];
const DEEPSEEK_EFFORTS = [Effort.Low, Effort.High, Effort.Max];

const PAYG_MODEL_IDS = [
	"deepseek-v4.1-flash",
	"step-3.5-flash",
	"step-3.5-flash-2603",
	"step-3.7-flash",
	"step-5",
	"step-5-preview",
];
const PLAN_MODEL_IDS = PAYG_MODEL_IDS.filter(id => id !== "step-5-preview");

const DEPLOYMENTS = [
	{
		id: "stepfun" as StepfunProviderId,
		baseUrl: "https://api.stepfun.ai/v1",
		modelsUrl: "https://api.stepfun.ai/v1/models",
		envVars: ["STEPFUN_API_KEY"],
		authName: "StepFun",
		authUrl: "https://platform.stepfun.ai/interface-key",
		logo: undefined,
		plan: false,
		manager: stepfunModelManagerOptions,
	},
	{
		id: "stepfun-plan" as StepfunProviderId,
		baseUrl: "https://api.stepfun.ai/step_plan/v1",
		modelsUrl: "https://api.stepfun.ai/step_plan/v1/models",
		envVars: ["STEPFUN_PLAN_API_KEY", "STEPFUN_API_KEY"],
		authName: "StepFun Step Plan",
		authUrl: "https://platform.stepfun.ai/interface-key",
		logo: "stepfun",
		plan: true,
		manager: stepfunPlanModelManagerOptions,
	},
	{
		id: "stepfun-cn" as StepfunProviderId,
		baseUrl: "https://api.stepfun.com/v1",
		modelsUrl: "https://api.stepfun.com/v1/models",
		envVars: ["STEPFUN_CN_API_KEY"],
		authName: "StepFun (China)",
		authUrl: "https://platform.stepfun.com/interface-key",
		logo: "stepfun",
		plan: false,
		manager: stepfunCnModelManagerOptions,
	},
	{
		id: "stepfun-plan-cn" as StepfunProviderId,
		baseUrl: "https://api.stepfun.com/step_plan/v1",
		modelsUrl: "https://api.stepfun.com/step_plan/v1/models",
		envVars: ["STEPFUN_PLAN_CN_API_KEY", "STEPFUN_CN_API_KEY"],
		authName: "StepFun Step Plan (China)",
		authUrl: "https://platform.stepfun.com/interface-key",
		logo: "stepfun",
		plan: true,
		manager: stepfunPlanCnModelManagerOptions,
	},
] as const;

/** Live StepFun `/models` shape: chat rows carry protocol/model metadata and capabilities. */
const LIVE_ROSTER = [
	{
		id: "step-5",
		model_type: "大语言模型",
		max_input_tokens: 1024000,
		max_output_tokens: 128000,
		enable_vision_input: true,
		enable_reason: true,
		supported_protocols: ["chat", "messages", "responses"],
		reasoning_effort_support_list: ["low", "high", "medium", "xhigh", "max"],
	},
	{
		id: "deepseek-v4.1-flash",
		model_type: "大语言模型",
		max_input_tokens: 0,
		max_output_tokens: null,
		enable_vision_input: true,
		enable_reason: false,
		supported_protocols: ["chat", "messages", "responses"],
		reasoning_effort_support_list: null,
	},
	{
		id: "step-3.7-flash",
		model_type: "大语言模型",
		max_input_tokens: 262144,
		max_output_tokens: null,
		enable_vision_input: true,
		enable_reason: true,
		supported_protocols: ["chat", "messages", "responses"],
		reasoning_effort_support_list: ["low", "high", "medium"],
	},
	{
		id: "step-3.5-flash",
		model_type: "大语言模型",
		max_input_tokens: 262144,
		max_output_tokens: null,
		enable_vision_input: false,
		enable_reason: true,
		supported_protocols: ["chat", "messages"],
		reasoning_effort_support_list: null,
	},
	{
		id: "step-6-mini",
		name: "Step 6 Mini",
		supported_protocols: ["chat"],
		max_input_tokens: 524288,
		max_output_tokens: 32768,
		enable_vision_input: true,
		enable_reason: true,
		reasoning_effort_support_list: ["high", "low", "medium"],
	},
	{ id: "step-router", model_type: "路由模型" },
	{ id: "unknown-no-metadata" },
	{ id: "stepaudio-2.5-tts", model_type: "语音合成" },
	{ id: "step-asr-v2" },
	{ id: "search-image" },
	{ id: "dr-search-api", model_type: "大语言模型" },
	{ id: "embedding-1", model_type: "大语言模型", supported_protocols: ["embeddings"] },
];

describe("StepFun provider support", () => {
	test.each(DEPLOYMENTS)("$id registers its own endpoint, env fallback, login, and model roster", deployment => {
		const entry = providerEntry(deployment.id);
		expect(entry).toMatchObject({
			defaultModel: "step-5",
			envVars: deployment.envVars,
			dynamicModelsAuthoritative: true,
			skipCrossProviderReferenceFills: true,
		});
		expect(authPolicyFor(deployment.id)).toMatchObject({
			name: deployment.authName,
			...(deployment.logo ? { logo: deployment.logo } : {}),
			login: {
				kind: "api-key",
				authUrl: deployment.authUrl,
				validate: { kind: "models-endpoint", url: deployment.modelsUrl, optional: true },
			},
		});
		expect(deployment.manager({}).dynamicModelsAuthoritative).toBe(true);

		const models = getBundledModels(deployment.id);
		expect(models.map(model => model.id).sort()).toEqual(
			[...(deployment.plan ? PLAN_MODEL_IDS : PAYG_MODEL_IDS)].sort(),
		);
		for (const model of models) {
			const compat = model.compat as ResolvedOpenAICompat;
			expect(model.baseUrl).toBe(deployment.baseUrl);
			expect(compat.maxTokensField).toBe("max_tokens");
			expect(compat.supportsStore).toBe(false);
			expect(compat.supportsDeveloperRole).toBe(false);
		}
	});

	test.each(DEPLOYMENTS)("$id pins documented StepFun model metadata and wire quirks", deployment => {
		const byId = new Map(getBundledModels(deployment.id).map(model => [model.id, model]));

		expect(byId.get("step-5")).toMatchObject({
			reasoning: true,
			input: ["text", "image", "video"],
			cost: { input: 1, output: 2.7, cacheRead: 0.1, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 64_000,
			thinking: { mode: "effort", efforts: STEP_5_EFFORTS },
			compat: { reasoningDisableMode: "lowest-effort" },
		});
		expect(byId.get("step-3.7-flash")).toMatchObject({
			input: ["text", "image", "video"],
			cost: { input: 0.2, output: 1.15, cacheRead: 0.04 },
			contextWindow: 256_000,
			maxTokens: 256_000,
			thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
		});
		expect(byId.get("step-3.5-flash")).toMatchObject({
			input: ["text"],
			cost: { input: 0.1, output: 0.3, cacheRead: 0.02 },
			thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
		});
		// DeepSeek V4.1 Flash's live row reports 0 context and enable_reason false;
		// the documented row owns its 1M/384K limits and low/high/max ladder.
		expect(byId.get("deepseek-v4.1-flash")).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 384_000,
			thinking: { mode: "effort", efforts: DEEPSEEK_EFFORTS, defaultLevel: "high" },
			compat: { reasoningDisableMode: "none-effort" },
		});
		if (deployment.plan) {
			expect(byId.has("step-5-preview")).toBe(false);
			expect(byId.get("deepseek-v4.1-flash")?.cost).toEqual({
				input: 0.15,
				output: 0.6,
				cacheRead: 0.003,
				cacheWrite: 0,
			});
		} else {
			expect(byId.get("step-5-preview")).toMatchObject({
				input: ["text", "image", "video"],
				cost: { input: 1, output: 2.7, cacheRead: 0.1 },
				maxTokens: 64_000,
				thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
			});
			expect(byId.get("deepseek-v4.1-flash")?.cost).toMatchObject({
				input: 0.3,
				output: 1.2,
				cacheRead: 0.006,
				timeBased: {
					offPeakMultiplier: 0.5,
					peakWindows: [
						{ weekdays: [1, 2, 3, 4, 5], startMinute: 60, endMinute: 240 },
						{ weekdays: [1, 2, 3, 4, 5], startMinute: 360, endMinute: 600 },
					],
				},
			});
		}
	});

	test.each(DEPLOYMENTS)("$id discovers its live roster and maps authoritative API fields", async deployment => {
		const { fetch, calls } = listFetch(LIVE_ROSTER);
		const models = await discoverById(deployment.manager({ apiKey: "stepfun-key", fetch }));

		expect(calls).toMatchObject([{ url: deployment.modelsUrl, authorization: "Bearer stepfun-key" }]);
		// Non-chat SKUs are dropped by metadata/protocols or legacy id exclusions;
		// unknown metadata-less chat rows stay visible for forward compatibility.
		expect([...models.keys()].sort()).toEqual([
			"deepseek-v4.1-flash",
			"step-3.5-flash",
			"step-3.7-flash",
			"step-5",
			"step-6-mini",
			"step-router",
			"unknown-no-metadata",
		]);
		for (const model of models.values()) {
			expect(model.provider).toBe(deployment.id);
			expect(model.baseUrl).toBe(deployment.baseUrl);
		}

		// Live positive limits and effort tiers win over the bundled seed; the
		// seed still supplies the display name, pricing, and video capability.
		expect(models.get("step-5")).toMatchObject({
			id: "step-5",
			name: "Step 5",
			contextWindow: 1_024_000,
			maxTokens: 128_000,
			input: ["text", "image", "video"],
			reasoning: true,
			thinking: { mode: "effort", efforts: STEP_5_EFFORTS },
			cost: { input: 1, output: 2.7, cacheRead: 0.1, cacheWrite: 0 },
		});
		// The live row reports max_input_tokens 0 / enable_reason false / no effort
		// list; the bundled reference repairs the documented capabilities.
		expect(models.get("deepseek-v4.1-flash")).toMatchObject({
			name: "DeepSeek V4.1 Flash",
			contextWindow: 1_000_000,
			maxTokens: 384_000,
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: DEEPSEEK_EFFORTS, defaultLevel: "high" },
			cost: deployment.plan
				? { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 }
				: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
		});
		expect(models.get("step-3.7-flash")).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 256_000,
			input: ["text", "image", "video"],
			thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
		});
		expect(models.get("step-3.5-flash")).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 256_000,
			input: ["text"],
			thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
		});
		expect(models.get("step-6-mini")).toMatchObject({
			name: "Step 6 Mini",
			contextWindow: 524_288,
			maxTokens: 32_768,
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(models.get("step-router")).toMatchObject({ input: ["text"] });
		expect(models.get("step-router")?.thinking).toBeUndefined();
		expect(models.get("unknown-no-metadata")).toMatchObject({ input: ["text"] });
		expect(models.get("unknown-no-metadata")?.reasoning).toBeUndefined();
		expect(models.get("unknown-no-metadata")?.thinking).toBeUndefined();
	});

	test("a retired model is pruned through the manager options, not just the descriptor", async () => {
		const bundled = getBundledModels("stepfun");
		const { fetch } = listFetch(
			bundled.filter(model => model.id !== "step-3.5-flash").map(model => ({ id: model.id })),
		);
		await withTempDir(async dir => {
			const options = {
				...stepfunModelManagerOptions({ apiKey: "stepfun-key", fetch }),
				staticModels: bundled,
				cacheDbPath: path.join(dir, "models.db"),
			};
			const result = await resolveProviderModels(options, "online");
			const ids = result.models.map(model => model.id);
			expect(ids).not.toContain("step-3.5-flash");
			expect(ids).toContain("step-5");
			expect(result.stale).toBe(false);
		});
	});

	test.each(DEPLOYMENTS)("$id filters every legacy non-chat StepFun SKU", deployment => {
		expect(isStepfunChatModelId("step-5", deployment.id)).toBe(true);
		expect(isStepfunChatModelId("STEP-5", deployment.id)).toBe(true);
		for (const id of [
			"stepaudio-3-tts",
			"stepaudio-2.5-chat",
			"step-image-edit-2",
			"step-tts-2",
			"step-asr-v2",
			"step-1o-audio",
			"search-image",
			"dr-search-api",
			"   ",
		]) {
			expect(isStepfunChatModelId(id, deployment.id)).toBe(false);
		}
	});
});
