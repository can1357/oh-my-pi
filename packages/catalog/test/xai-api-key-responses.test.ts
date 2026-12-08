import { describe, expect, it } from "bun:test";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { xaiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { type Api, type Usage } from "@oh-my-pi/pi-catalog/types";
import { applyPricingPeerFallback } from "../scripts/generated-policies";

const baseUrl = "https://api.x.ai/v1";
const id = "grok-4.5";
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const apiKey = "test-key";
const card = { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 };
const spec = <T extends Api>(api: T, modelId = id) =>
	fixtureModel(modelId, api, "xai", { baseUrl, cost: card, contextWindow: 500_000, maxTokens: 500_000 });
const responses = spec("openai-responses");
const completions = spec("openai-completions");

describe("paid xAI Responses", () => {
	it("keeps the image runner transport when the live chat roster repeats its id", async () => {
		const options = xaiModelManagerOptions({
			apiKey,
			fetch: async input =>
				String(input) === `${baseUrl}/models`
					? Response.json({
							data: [
								{ id: "grok-imagine-image" },
								{ id, name: "Grok 4.5 Live", context_length: 333_000, max_completion_tokens: 44_000 },
							],
						})
					: new Response(null, { status: 404 }),
		});
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
		expect(models.find(model => model.id === "grok-imagine-image")).toMatchObject({
			api: "openai-images",
			kind: "image",
			supportsTools: false,
		});
		expect(models.find(model => model.id === id)).toMatchObject({
			api: "openai-responses",
			contextWindow: 333_000,
			maxTokens: 44_000,
		});
	});

	it.each([
		[id, id, { input: 4, output: 12, cacheRead: 0.6, cacheWrite: 0 }],
		[
			"grok-4.20-multi-agent-beta-latest",
			"grok-4.20-multi-agent-0309",
			{ input: 2.5, output: 5, cacheRead: 0.4, cacheWrite: 0 },
		],
	] as const)("bridges paid %s to SuperGrok %s at the correct 200K tier (#18404)", (paidId, oauthId, tier) => {
		const paidSpec = spec("openai-responses", paidId);
		const oauthSpec = { ...paidSpec, id: oauthId, provider: "xai-oauth", cost: zero };
		const composerSpec = { ...oauthSpec, id: "grok-composer-2.5-fast" };
		const [paid, oauth, composer] = applyPricingPeerFallback([paidSpec, oauthSpec, composerSpec]);
		if (!paid || !oauth || !composer) throw new Error("Pricing policy dropped a model");
		expect(oauth.cost).toEqual(paid.cost);
		const model = buildModel(oauth);
		expect(model.cost).toEqual(buildModel(paid).cost);
		expect(model.cost.longContext).toEqual({ ...tier, inputThreshold: 200_000, inputThresholdInclusive: true });
		expect(buildModel(composer).cost).toEqual(zero);
		const usage: Usage = {
			input: 100_000,
			output: 1_000,
			cacheRead: 100_000,
			cacheWrite: 0,
			totalTokens: 201_000,
			cost: { ...zero, total: 0 },
		};
		const bill = calculateCost(model, usage);
		expect(bill.input).toBeCloseTo(tier.input / 10, 10);
		expect(bill.output).toBeCloseTo(tier.output / 1000, 10);
		expect(bill.cacheRead).toBeCloseTo(tier.cacheRead / 10, 10);
	});

	it("drops stale Chat Completions cache rows so Responses takes effect immediately", async () => {
		await withTempDir(async tempDir => {
			const dbPath = path.join(tempDir, "models.db");
			await resolveProviderModels(
				{
					providerId: "xai",
					staticModels: [completions],
					fetchDynamicModels: async () => [completions],
					cacheDbPath: dbPath,
				},
				"online",
			);

			let fetches = 0;
			const options = {
				...xaiModelManagerOptions(),
				staticModels: [responses],
				cacheDbPath: dbPath,
				fetchDynamicModels: async () => {
					fetches++;
					return [responses];
				},
			};
			for (const strategy of ["online-if-uncached", "offline"] as const) {
				const { models } = await resolveProviderModels(options, strategy);
				expect(models.find(model => model.id === id)?.api).toBe("openai-responses");
			}
			expect(fetches).toBe(1);
		});
	});
});
