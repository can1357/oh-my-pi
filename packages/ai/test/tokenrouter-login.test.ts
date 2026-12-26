import { expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { tokenRouterModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { withEnv } from "./helpers";
import { captureFetch, expectBearerProbe, withAuthStorage } from "./helpers/uai9";

it("reads TOKENROUTER_API_KEY from the environment", async () => {
	await withEnv({ TOKENROUTER_API_KEY: "tr-env-key" }, async () => {
		expect(getEnvApiKey("tokenrouter")).toBe("tr-env-key");
	});
});

it.each([200, 401])(
	"validates TokenRouter /login against /v1/models without calling completions (HTTP %s)",
	async status => {
		const { fetch, requests } = captureFetch(() =>
			Response.json({ object: "list", success: true, data: [{ id: "openai/gpt-6-sol" }] }, { status }),
		);
		await withAuthStorage(async storage => {
			const attempt = storage.oauth.login("tokenrouter", {
				onAuth() {},
				onPrompt: async () => "Bearer tr_validated",
				fetch,
			});
			if (status === 200) {
				await attempt;
				expect(await storage.credentials.get("tokenrouter")).toEqual({
					type: "api_key",
					key: "tr_validated",
					source: "login",
				});
			} else {
				await expect(attempt).rejects.toThrow("TokenRouter API key validation failed (401)");
				expect(await storage.credentials.get("tokenrouter")).toBeUndefined();
			}
			expect(requests).toHaveLength(1);
			expectBearerProbe(requests, "https://api.tokenrouter.com/v1/models", "tr_validated");
		});
	},
);

it("meters nonzero cost for paid TokenRouter models discovered with /api/pricing rates", async () => {
	const { fetch } = captureFetch(request => {
		if (request.url === "https://api.tokenrouter.com/api/pricing") {
			return Response.json({
				success: true,
				data: [{ model_name: "deepseek/deepseek-v4-pro", quota_type: 0, model_ratio: 0.66, completion_ratio: 3 }],
			});
		}
		return Response.json({
			object: "list",
			success: true,
			data: [
				{ id: "deepseek/deepseek-v4-pro", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			],
		});
	});
	const { models } = await resolveProviderModels(
		tokenRouterModelManagerOptions({ apiKey: "tr-test-key", fetch }),
		"online",
	);
	const model = models.find(entry => entry.id === "deepseek/deepseek-v4-pro");
	expect(model).toBeDefined();
	const usage = {
		input: 1_000_000,
		output: 500_000,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1_500_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const cost = calculateCost(model!, usage);
	expect(cost.input).toBeCloseTo(1.32, 6);
	expect(cost.output).toBeCloseTo(1.98, 6);
	expect(cost.total).toBeCloseTo(3.3, 6);
});
