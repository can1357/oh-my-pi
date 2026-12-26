import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateCost, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	isStepfunChatModelId,
	type StepfunProviderId,
	stepfunCnModelManagerOptions,
	stepfunModelManagerOptions,
	stepfunPlanCnModelManagerOptions,
	stepfunPlanModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, jsonFetch, listFetch, restoreEnvAfterEach, withTempDir } from "./helpers/ucatalog2";

restoreEnvAfterEach("STEPFUN_API_KEY", "STEPFUN_CN_API_KEY", "STEPFUN_PLAN_API_KEY", "STEPFUN_PLAN_CN_API_KEY");

const STEP_5_EFFORTS = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const STEP_3_TIER_EFFORTS = [Effort.Low, Effort.Medium, Effort.High];
const DEEPSEEK_EFFORTS = [Effort.Low, Effort.High, Effort.Max];
const STEPFUN_PEAK_SCHEDULE = {
	offPeakMultiplier: 0.5,
	peakWindows: [
		{ weekdays: [1, 2, 3, 4, 5], startMinute: 60, endMinute: 240 },
		{ weekdays: [1, 2, 3, 4, 5], startMinute: 360, endMinute: 600 },
	],
};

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
		defaultModel: "step-5-preview",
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
		defaultModel: "step-5",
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
		defaultModel: "step-5",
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
		defaultModel: "step-5",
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
	test.each(DEPLOYMENTS)("$id registers its own endpoint and bundled model roster", deployment => {
		const entry = providerEntry(deployment.id);
		expect(entry).toMatchObject({
			defaultModel: deployment.defaultModel,
			baseUrl: deployment.baseUrl,
			dynamicModelsAuthoritative: true,
			skipCrossProviderReferenceFills: true,
		});
		expect(deployment.manager({}).dynamicModelsAuthoritative).toBe(true);

		const models = getBundledModels(deployment.id);
		expect(models.map(model => model.id).sort()).toEqual(
			[...(deployment.plan ? PLAN_MODEL_IDS : PAYG_MODEL_IDS)].sort(),
		);
		for (const model of models) {
			expect(model.baseUrl).toBe(deployment.baseUrl);
			expect(model.compat).toMatchObject({
				maxTokensField: "max_tokens",
				supportsStore: false,
				supportsDeveloperRole: false,
			});
		}
	});

	test("prefers dedicated Step Plan keys over regional env fallbacks", () => {
		Bun.env.STEPFUN_API_KEY = "global-key";
		Bun.env.STEPFUN_CN_API_KEY = "china-key";
		Bun.env.STEPFUN_PLAN_API_KEY = "plan-key";
		Bun.env.STEPFUN_PLAN_CN_API_KEY = "plan-cn-key";

		expect(getEnvApiKey("stepfun")).toBe("global-key");
		expect(getEnvApiKey("stepfun-cn")).toBe("china-key");
		expect(getEnvApiKey("stepfun-plan")).toBe("plan-key");
		expect(getEnvApiKey("stepfun-plan-cn")).toBe("plan-cn-key");

		delete Bun.env.STEPFUN_PLAN_API_KEY;
		delete Bun.env.STEPFUN_PLAN_CN_API_KEY;
		expect(getEnvApiKey("stepfun-plan")).toBe("global-key");
		expect(getEnvApiKey("stepfun-plan-cn")).toBe("china-key");
	});

	test.each(DEPLOYMENTS)(
		"$id login probes its own endpoint and rejects an unauthorized key without storing it",
		async deployment => {
			const store = new SqliteAuthCredentialStore(new Database(":memory:"));
			const storage = new AuthStorage(store);
			await storage.credentials.reload();
			const authUrls: string[] = [];
			try {
				const rejected = jsonFetch(() => new Response("Incorrect API key provided", { status: 401 }));
				await expect(
					storage.oauth.login(deployment.id, {
						onAuth: info => authUrls.push(info.url),
						onPrompt: async () => "wrong-region-key",
						fetch: rejected.fetch,
					}),
				).rejects.toThrow(`${deployment.authName} API key validation failed (401)`);
				expect(rejected.calls).toMatchObject([
					{ url: deployment.modelsUrl, authorization: "Bearer wrong-region-key" },
				]);
				expect(authUrls).toEqual([deployment.authUrl]);
				expect(store.getApiKey(deployment.id)).toBeNull();

				const accepted = jsonFetch({ data: [{ id: "step-5" }] });
				await storage.oauth.login(deployment.id, {
					onAuth: () => {},
					onPrompt: async () => "right-region-key",
					fetch: accepted.fetch,
				});
				expect(accepted.calls).toMatchObject([
					{ url: deployment.modelsUrl, authorization: "Bearer right-region-key" },
				]);
				expect(store.getApiKey(deployment.id)).toBe("right-region-key");
			} finally {
				store.close();
			}
		},
	);

	test.each(DEPLOYMENTS)("$id pins documented StepFun model metadata and wire quirks", deployment => {
		const byId = new Map(getBundledModels(deployment.id).map(model => [model.id, model]));

		expect(byId.get("step-5")).toMatchObject({
			reasoning: true,
			input: ["text", "image", "video"],
			cost: deployment.plan
				? {
						input: 2,
						output: 5.4,
						cacheRead: 0.2,
						cacheWrite: 0,
						timeBased: STEPFUN_PEAK_SCHEDULE,
					}
				: { input: 1, output: 2.7, cacheRead: 0.1, cacheWrite: 0 },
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
		} else {
			expect(byId.get("step-5-preview")).toMatchObject({
				input: ["text", "image", "video"],
				cost: { input: 1, output: 2.7, cacheRead: 0.1 },
				maxTokens: 64_000,
				thinking: { mode: "effort", efforts: STEP_3_TIER_EFFORTS },
			});
		}
		expect(byId.get("deepseek-v4.1-flash")?.cost).toMatchObject({
			input: 0.3,
			output: 1.2,
			cacheRead: 0.006,
			timeBased: STEPFUN_PEAK_SCHEDULE,
		});
	});

	test.each(DEPLOYMENTS.filter(deployment => deployment.plan))(
		"$id charges Step 5 and DeepSeek V4.1 Flash twice as much during peak hours",
		deployment => {
			const byId = new Map(getBundledModels(deployment.id).map(model => [model.id, model]));
			const mondayPeak = Date.parse("2026-09-07T02:00:00Z");
			const sundayOffPeak = Date.parse("2026-09-06T02:00:00Z");
			const usage = () => ({
				input: 1_000_000,
				output: 1_000_000,
				cacheRead: 1_000_000,
				cacheWrite: 0,
				totalTokens: 3_000_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			for (const [id, peakTotal] of [
				["step-5", 7.6],
				["deepseek-v4.1-flash", 1.506],
			] as const) {
				const model = byId.get(id);
				if (!model) throw new Error(`missing bundled model ${id}`);
				expect(model.cost.timeBased).toMatchObject(STEPFUN_PEAK_SCHEDULE);
				expect(calculateCost(model, usage(), mondayPeak).total).toBeCloseTo(peakTotal, 12);
				expect(calculateCost(model, usage(), sundayOffPeak).total).toBeCloseTo(peakTotal * 0.5, 12);
			}
		},
	);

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
			cost: deployment.plan
				? { input: 2, output: 5.4, cacheRead: 0.2, cacheWrite: 0 }
				: { input: 1, output: 2.7, cacheRead: 0.1, cacheWrite: 0 },
		});
		// The live row reports max_input_tokens 0 / enable_reason false / no effort
		// list; the mapper keeps that live false and omits the bundled dial, while
		// the seed supplies the documented limits. The reviewed KDL
		// `thinking-upgrade-neutral` rule restores the ladder when resolved.
		expect(models.get("deepseek-v4.1-flash")).toMatchObject({
			name: "DeepSeek V4.1 Flash",
			contextWindow: 1_000_000,
			maxTokens: 384_000,
			input: ["text", "image"],
			reasoning: false,
			cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
		});
		expect(models.get("deepseek-v4.1-flash")?.thinking).toBeUndefined();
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

	test.each(DEPLOYMENTS)(
		"$id resolved discovery enforces live capability flags and the DeepSeek reasoning exception",
		async deployment => {
			const roster = [
				{
					id: "step-5",
					model_type: "大语言模型",
					enable_vision_input: false,
					enable_reason: true,
					supported_protocols: ["chat"],
					reasoning_effort_support_list: null,
				},
				{
					id: "step-3.7-flash",
					model_type: "大语言模型",
					enable_vision_input: true,
					enable_reason: false,
					supported_protocols: ["chat"],
					reasoning_effort_support_list: null,
				},
				{
					id: "deepseek-v4.1-flash",
					model_type: "大语言模型",
					enable_vision_input: true,
					enable_reason: false,
					supported_protocols: ["chat"],
					reasoning_effort_support_list: null,
				},
			];
			const { fetch } = listFetch(roster);
			await withTempDir(async dir => {
				const options = {
					...deployment.manager({ apiKey: "stepfun-key", fetch }),
					cacheDbPath: path.join(dir, "models.db"),
				};
				for (const strategy of ["online", "offline"] as const) {
					const { models } = await resolveProviderModels(options, strategy);
					const byId = new Map(models.map(model => [model.id, model]));
					// Live `enable_vision_input: false` removes only image; the seeded
					// video modality is not described by that flag and survives merge.
					expect(byId.get("step-5")?.input).toEqual(["text", "video"]);
					expect(byId.get("step-5")?.reasoning).toBe(true);
					// A seeded reasoning row that reports live `enable_reason: false`
					// loses its bundled effort selector instead of being sent efforts.
					expect(byId.get("step-3.7-flash")).toMatchObject({ reasoning: false });
					expect(byId.get("step-3.7-flash")?.thinking).toBeUndefined();
					// DeepSeek V4.1 Flash's reviewed KDL upgrade repairs the known
					// stale live false and keeps its documented ladder.
					expect(byId.get("deepseek-v4.1-flash")).toMatchObject({
						reasoning: true,
						input: ["text", "image"],
						thinking: { mode: "effort", efforts: DEEPSEEK_EFFORTS, defaultLevel: "high" },
						compat: { reasoningDisableMode: "none-effort" },
					});
				}
			});
		},
	);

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
