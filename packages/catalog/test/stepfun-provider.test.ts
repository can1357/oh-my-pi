import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateCost, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { type StepfunProviderId, stepfunModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { jsonFetch, listFetch, restoreEnvAfterEach, withTempDir } from "./helpers/ucatalog2";

restoreEnvAfterEach("STEPFUN_API_KEY", "STEPFUN_CN_API_KEY", "STEPFUN_PLAN_API_KEY", "STEPFUN_PLAN_CN_API_KEY");

const DEPLOYMENTS: { id: StepfunProviderId; baseUrl: string }[] = [
	{ id: "stepfun", baseUrl: "https://api.stepfun.ai/v1" },
	{ id: "stepfun-cn", baseUrl: "https://api.stepfun.com/v1" },
	{ id: "stepfun-plan", baseUrl: "https://api.stepfun.ai/step_plan/v1" },
	{ id: "stepfun-plan-cn", baseUrl: "https://api.stepfun.com/step_plan/v1" },
];
const THREE_TIERS = [Effort.Low, Effort.Medium, Effort.High];

/** Live `/models` rows: misreported, capability-revoking, unbundled, and non-chat entries. */
const LIVE_ROSTER = [
	{
		id: "step-5",
		max_input_tokens: 1024000,
		max_output_tokens: 128000,
		enable_vision_input: false,
		enable_reason: true,
		supported_protocols: ["chat", "messages"],
		reasoning_effort_support_list: ["low", "high", "medium", "xhigh", "max"],
	},
	{ id: "step-5-preview", max_output_tokens: 128000, enable_vision_input: true, enable_reason: true },
	{ id: "step-3.7-flash", max_input_tokens: 262144, max_output_tokens: null, enable_reason: false },
	{ id: "deepseek-v4.1-flash", max_input_tokens: 0, enable_vision_input: true, enable_reason: false },
	{
		id: "step-6-mini",
		max_input_tokens: 524288,
		max_output_tokens: 32768,
		enable_vision_input: true,
		reasoning_effort_support_list: ["high", "low", "medium"],
	},
	{ id: "step-router", model_type: "路由模型" },
	{ id: "speech-1", model_type: "语音合成" },
	{ id: "embedding-1", model_type: "大语言模型", supported_protocols: ["embeddings"] },
	{ id: "step-asr-v2" },
	{ id: "search-image" },
	{ id: "dr-search-api", model_type: "大语言模型" },
];

describe("StepFun provider support", () => {
	test("pay-as-you-go and Step Plan keys do not enable each other's providers", () => {
		const envKeys = () => DEPLOYMENTS.map(({ id }) => getEnvApiKey(id));
		delete Bun.env.STEPFUN_PLAN_API_KEY;
		delete Bun.env.STEPFUN_PLAN_CN_API_KEY;
		Bun.env.STEPFUN_API_KEY = "global-key";
		Bun.env.STEPFUN_CN_API_KEY = "china-key";
		expect(envKeys()).toEqual(["global-key", "china-key", undefined, undefined]);

		delete Bun.env.STEPFUN_API_KEY;
		delete Bun.env.STEPFUN_CN_API_KEY;
		Bun.env.STEPFUN_PLAN_API_KEY = "plan-key";
		Bun.env.STEPFUN_PLAN_CN_API_KEY = "plan-cn-key";
		expect(envKeys()).toEqual([undefined, undefined, "plan-key", "plan-cn-key"]);
	});

	test.each(DEPLOYMENTS)("$id login probes its own endpoint and stores only an accepted key", async deployment => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const storage = new AuthStorage(store);
		await storage.credentials.reload();
		const login = (key: string, fetch: typeof rejected.fetch) =>
			storage.oauth.login(deployment.id, { onAuth: () => {}, onPrompt: async () => key, fetch });
		const rejected = jsonFetch(() => new Response("Incorrect API key provided", { status: 401 }));
		const accepted = jsonFetch({ data: [{ id: "step-5" }] });
		try {
			await expect(login("wrong-region-key", rejected.fetch)).rejects.toThrow("API key validation failed (401)");
			expect(store.getApiKey(deployment.id)).toBeNull();
			await login("right-key", accepted.fetch);
			expect(accepted.calls).toMatchObject([
				{ url: `${deployment.baseUrl}/models`, authorization: "Bearer right-key" },
			]);
			expect(store.getApiKey(deployment.id)).toBe("right-key");
		} finally {
			store.close();
		}
	});

	test.each([
		["stepfun", "step-5", 3.8, 3.8],
		["stepfun", "deepseek-v4.1-flash", 1.506, 0.753],
		["stepfun-plan", "step-5", 7.6, 3.8],
		["stepfun-plan", "deepseek-v4.1-flash", 1.506, 0.753],
		["stepfun-plan-cn", "step-5", 7.6, 3.8],
	] as const)("%s/%s costs %d at peak and %d off-peak", (provider, id, peak, offPeak) => {
		const model = getBundledModels(provider).find(row => row.id === id);
		if (!model) throw new Error(`missing bundled model ${id}`);
		const costAt = (time: string) =>
			calculateCost(
				model,
				{
					input: 1_000_000,
					output: 1_000_000,
					cacheRead: 1_000_000,
					cacheWrite: 0,
					totalTokens: 3_000_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				Date.parse(time),
			).total;
		expect(costAt("2026-09-07T02:00:00Z")).toBeCloseTo(peak, 12); // Monday
		expect(costAt("2026-09-07T05:00:00Z")).toBeCloseTo(offPeak, 12); // Monday, between the windows
		expect(costAt("2026-09-06T02:00:00Z")).toBeCloseTo(offPeak, 12); // Sunday
	});

	test.each(DEPLOYMENTS)("$id resolves its live roster over the bundled rows", async ({ id, baseUrl }) => {
		const { fetch, calls } = listFetch(LIVE_ROSTER);
		await withTempDir(async dir => {
			const options = {
				...stepfunModelManagerOptions(id, { apiKey: "stepfun-key", fetch }),
				cacheDbPath: path.join(dir, "models.db"),
			};
			for (const strategy of ["online", "offline"] as const) {
				const { models } = await resolveProviderModels(options, strategy);
				const byId = new Map(models.map(model => [model.id, model]));
				// Non-chat rows are dropped, and bundled rows missing from the roster are pruned.
				expect([...byId.keys()].sort()).toEqual([
					"deepseek-v4.1-flash",
					"step-3.7-flash",
					"step-5",
					"step-5-preview",
					"step-6-mini",
					"step-router",
				]);
				// The vision flag revokes image but says nothing about video; 128K output is capped to the model card.
				expect(byId.get("step-5")).toMatchObject({
					name: "Step 5",
					baseUrl,
					contextWindow: 1_024_000,
					maxTokens: 64_000,
					input: ["text", "video"],
					thinking: { efforts: [...THREE_TIERS, Effort.XHigh, Effort.Max] },
					compat: { maxTokensField: "max_tokens", supportsStore: false, supportsDeveloperRole: false },
				});
				expect(byId.get("step-5-preview")).toMatchObject({ maxTokens: 64_000, thinking: { efforts: THREE_TIERS } });
				// A live `enable_reason: false` removes the bundled effort selector...
				expect(byId.get("step-3.7-flash")).toMatchObject({
					contextWindow: 262_144,
					maxTokens: 256_000,
					reasoning: false,
				});
				expect(byId.get("step-3.7-flash")?.thinking).toBeUndefined();
				// ...except on DeepSeek, whose roster row is known to be wrong.
				expect(byId.get("deepseek-v4.1-flash")).toMatchObject({
					contextWindow: 1_000_000,
					maxTokens: 384_000,
					reasoning: true,
					thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: "high" },
					compat: { reasoningDisableMode: "none-effort" },
				});
				expect(byId.get("step-6-mini")).toMatchObject({
					contextWindow: 524_288,
					maxTokens: 32_768,
					input: ["text", "image"],
					reasoning: true,
					thinking: { efforts: THREE_TIERS },
				});
			}
			expect(calls).toMatchObject([{ url: `${baseUrl}/models`, authorization: "Bearer stepfun-key" }]);
		});
	});
});
