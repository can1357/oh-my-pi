import { describe, expect, test } from "bun:test";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntry, seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	isCredentialScopedModelCacheProvider,
	resolveModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { coralbricksModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { CORALBRICKS_BASE_URL } from "@oh-my-pi/pi-catalog/wire/coralbricks";
import { applyGeneratedModelPolicies } from "../scripts/generated-policies";

const DISCOVERY_URL = `${CORALBRICKS_BASE_URL}/models`;

/**
 * A CoralBricks `/v1/models` row shaped as the gateway returns it (2026-10-08):
 * OpenAI list fields plus CoralBricks' own per-million pricing block and the
 * capability flags its docs declare authoritative.
 */
function coralRow(overrides: Record<string, unknown> = {}) {
	return {
		id: "deepseek-v4.1-flash-fast",
		object: "model",
		context_length: 1048576,
		pricing: {
			cache_write_per_m: 0,
			cached_input_per_m: 0.009,
			input_per_m: 0.45,
			output_per_m: 1.8,
		},
		supports_chat: true,
		supports_image_input: false,
		supports_tools: true,
		...overrides,
	};
}

const apiKey = "cb-test-key";
const flashId = "deepseek-v4.1-flash-fast";
const abliteratedId = "deepseek-v4.1-flash-abliterated";

function host(data: object[], fail = () => false) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		return fail() ? new Response(null, { status: 503 }) : Response.json({ data });
	};
	return { options: coralbricksModelManagerOptions({ apiKey, fetch }), calls };
}

describe("CoralBricks built-in provider", () => {
	test("authenticates discovery and maps unknown chat rows without inventing capabilities", async () => {
		const { options, calls } = host([
			coralRow(),
			coralRow({
				id: "coral-unknown-model",
				pricing: { input_per_m: 0.75, output_per_m: 2.4 },
				supports_tools: false,
			}),
			coralRow({ id: "coral-embed", supports_chat: false }),
			{ context_length: 8192 },
		]);
		const models = await options.fetchDynamicModels?.();
		expect(calls).toEqual([[DISCOVERY_URL, `Bearer ${apiKey}`]]);
		expect(models?.map(model => model.id)).toEqual(["coral-unknown-model", flashId]);
		expect(models?.every(model => model.api === "openai-responses")).toBe(true);

		// Legacy rows without reasoning metadata keep the bundled fallback;
		// the endpoint still publishes no output cap.
		const flash = models?.find(item => item.id === flashId);
		expect(flash?.maxTokens).toBe(131072);
		expect(flash?.reasoning).toBe(true);

		// Unknown ids stay neutral: no reasoning evidence either way, no output
		// cap, and the live tools flag maps through.
		const unknown = models?.find(item => item.id === "coral-unknown-model");
		expect(unknown?.reasoning).toBeUndefined();
		expect(unknown?.maxTokens).toBeNull();
		expect(unknown?.cost).toEqual({ input: 0.75, output: 2.4, cacheRead: 0, cacheWrite: 0 });
		expect(unknown?.api).toBe("openai-responses");
		expect(unknown?.supportsTools).toBe(false);
	});

	test("uses live reasoning metadata for new models and overrides stale bundled controls through cache reload", async () => {
		await withTempDir(async tempDir => {
			const { options, calls } = host([
				coralRow({
					id: "coral-future-reasoner",
					supports_reasoning: true,
					reasoning: {
						supported_efforts: ["max", "low", "low", "none", "unknown", 7],
						default_effort: "max",
						mandatory: true,
						disable: null,
					},
				}),
				coralRow({
					id: abliteratedId,
					supports_reasoning: true,
					reasoning: {
						supported_efforts: ["high", "low"],
						default_effort: "high",
						mandatory: false,
						disable: { reasoning_effort: "none" },
					},
				}),
				coralRow({ id: flashId, supports_reasoning: false }),
			]);
			const cacheDbPath = path.join(tempDir, "models.db");
			for (const strategy of ["online", "offline"] as const) {
				const { models } = await resolveProviderModels({ ...options, cacheDbPath }, strategy);
				const future = models.find(model => model.id === "coral-future-reasoner");
				expect(future?.reasoning).toBe(true);
				expect(future?.thinking?.efforts).toEqual([Effort.Low, Effort.Max]);
				expect(future?.thinking?.defaultLevel).toBe(Effort.Max);
				expect(future?.thinking?.requiresEffort).toBe(true);
				const abliterated = models.find(model => model.id === abliteratedId);
				expect(abliterated?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
				expect(abliterated?.thinking?.defaultLevel).toBe(Effort.High);
				expect(abliterated?.thinking?.requiresEffort).toBe(false);
				expect(abliterated?.compat?.reasoningDisableMode).toBe("none-effort");
				const disabled = models.find(model => model.id === "deepseek-v4.1-flash-fast");
				expect(disabled?.reasoning).toBe(false);
				expect(disabled?.thinking).toBeUndefined();
			}
			expect(calls).toEqual([[DISCOVERY_URL, `Bearer ${apiKey}`]]);
		});
	});

	test("does not invent a dial for an advertised empty or unrecognized ladder through a failed-refresh reload, while missing metadata keeps the fallback", async () => {
		await withTempDir(async tempDir => {
			let fail = false;
			const { options } = host(
				[
					coralRow({
						id: abliteratedId,
						supports_reasoning: true,
						reasoning: { supported_efforts: [] },
					}),
					coralRow({
						id: "coral-unknown-efforts",
						supports_reasoning: true,
						reasoning: { supported_efforts: ["turbo", null] },
					}),
					coralRow({ id: flashId, supports_reasoning: "true", reasoning: { supported_efforts: "high" } }),
				],
				() => fail,
			);
			const cacheDbPath = path.join(tempDir, "models.db");
			for (const failing of [false, true]) {
				fail = failing;
				const { models, stale } = await resolveProviderModels({ ...options, cacheDbPath }, "online");
				expect(stale).toBe(failing);
				expect(models.find(model => model.id === abliteratedId)?.thinking).toBeUndefined();
				expect(models.find(model => model.id === "coral-unknown-efforts")?.thinking).toBeUndefined();
				expect(models.find(model => model.id === "deepseek-v4.1-flash-fast")?.thinking?.efforts).toEqual([
					Effort.Low,
					Effort.High,
					Effort.Max,
				]);
			}
		});
	});

	test("keeps live effort ladders through the generator's thinking re-bake", async () => {
		const { options } = host([
			coralRow({
				supports_reasoning: true,
				reasoning: { supported_efforts: ["low", "high"], default_effort: "high", mandatory: true },
			}),
		]);
		const specs = (await options.fetchDynamicModels?.())?.map(model => toModelSpec(buildModel(model))) ?? [];
		applyGeneratedModelPolicies(specs);
		expect(specs[0]?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.High,
			requiresEffort: true,
		});
	});

	test("gates discovery on credentials because /v1/models is key-protected", () => {
		expect(coralbricksModelManagerOptions({}).fetchDynamicModels).toBeUndefined();
	});

	test("defaults to the non-fast DeepSeek V4.1 Flash slug", () => {
		const entry = providerEntry("coralbricks");
		expect(entry?.defaultModel).toBe("deepseek-v4.1-flash");
		expect(getBundledModels("coralbricks").some(model => model.id === entry?.defaultModel)).toBe(true);
	});

	test("prices live discovery authoritatively over compiled seeds, including explicit zero rates", async () => {
		await withTempDir(async tempDir => {
			for (const providerId of ["coralbricks", "coralbricks-subscription"] as const) {
				const seeds = seedModels<"openai-responses">(providerId);
				const builtSeeds = seeds.map(spec => buildModel(spec));
				const priced = builtSeeds.find(
					model => model.cost.input > 0 && model.cost.output > 0 && model.cost.cacheRead > 0,
				);
				const zeroed =
					builtSeeds.find(model => model.id !== priced?.id && model.cost.cacheWrite > 0) ??
					builtSeeds.find(model => model.id !== priced?.id && model.cost.output > 0);
				if (!priced || !zeroed) throw new Error(`${providerId} seed pricing fixture is missing`);

				const liveInput = priced.cost.input + 1;
				const liveOutput = priced.cost.output + 1;
				const calls: [string, string | null][] = [];
				const fetch: FetchImpl = async (input, init) => {
					calls.push([String(input), new Headers(init?.headers).get("authorization")]);
					return Response.json({
						data: [
							coralRow({
								id: priced.id,
								pricing: {
									input_per_m: liveInput,
									output_per_m: liveOutput,
									cached_input_per_m: 0,
									cache_write_per_m: 0,
								},
							}),
							coralRow({
								id: zeroed.id,
								pricing: {
									input_per_m: 0,
									output_per_m: 0,
									cached_input_per_m: 0,
									cache_write_per_m: 0,
								},
							}),
						],
					});
				};
				const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === providerId);
				if (!descriptor) throw new Error(`Missing ${providerId} descriptor`);
				const options = descriptor.createModelManagerOptions({ apiKey, fetch });
				const { models } = await resolveProviderModels(
					{
						...options,
						staticModels: seeds,
						cacheDbPath: path.join(tempDir, `${providerId}.db`),
					},
					"online",
				);

				expect(calls).toEqual([[DISCOVERY_URL, `Bearer ${apiKey}`]]);
				const live = models.find(model => model.id === priced.id);
				expect(live?.cost).toMatchObject({ input: liveInput, output: liveOutput, cacheRead: 0, cacheWrite: 0 });
				const zero = models.find(model => model.id === zeroed.id);
				expect(zero?.cost).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			}
		});
	});

	test("uses the Responses API for CoralBricks and its subscription variant", () => {
		for (const providerId of ["coralbricks", "coralbricks-subscription"] as const) {
			const entry = providerEntry(providerId);
			const seeds = seedModels<"openai-responses">(providerId);
			expect(seeds.some(seed => seed.id === entry?.defaultModel)).toBe(true);
			for (const seed of seeds) {
				const model = buildModel(seed);
				expect(model.api).toBe("openai-responses");
				expect(model.baseUrl).toBe(CORALBRICKS_BASE_URL);
				expect(resolveModelPolicy(seed).compat).toMatchObject({
					storeResponses: false,
					statefulResponses: false,
				});
			}
		}
	});

	test("declares the subscription roster with a required single slot", () => {
		const entry = providerEntry("coralbricks-subscription");
		expect(entry?.defaultModel).toBe("deepseek-v4.1-flash-value");
		expect(entry?.envVars).toEqual(["CORAL_SUBSCRIPTION_KEY", "CORALBRICKS_SUBSCRIPTION_KEY"]);
		expect(entry?.dynamicModelsAuthoritative).toBe(true);
		expect(entry?.discovery).toBeUndefined();

		const bundled = getBundledModels("coralbricks-subscription");
		expect(bundled.map(model => model.id).sort()).toEqual([
			"amazon-ergo-1.0-value",
			"deepseek-v4.1-flash-abliterated-value",
			"deepseek-v4.1-flash-value",
			"qwen4-35b-a3b-abliterated-value",
			"qwen4-35b-a3b-value",
		]);

		expect(authPolicyFor("coralbricks-subscription")).toMatchObject({
			maxInFlight: 1,
			loginSubscription: true,
		});
	});

	test("falls back to the bundled subscription roster when discovery fails", async () => {
		await withTempDir(async tempDir => {
			const fetch: FetchImpl = async () => new Response(null, { status: 503 });
			const options = coralbricksModelManagerOptions({ apiKey, fetch }, "coralbricks-subscription");
			const { models } = await resolveProviderModels(
				{ ...options, cacheDbPath: path.join(tempDir, "models.db") },
				"online",
			);
			expect(models.map(model => model.id).sort()).toEqual([
				"amazon-ergo-1.0-value",
				"deepseek-v4.1-flash-abliterated-value",
				"deepseek-v4.1-flash-value",
				"qwen4-35b-a3b-abliterated-value",
				"qwen4-35b-a3b-value",
			]);
			expect(models.find(model => model.id === "amazon-ergo-1.0-value")?.reasoning).toBe(true);
			expect(models.find(model => model.id === "deepseek-v4.1-flash-abliterated-value")?.reasoning).toBe(true);
		});
	});

	test("scopes the model cache namespace per key and endpoint", () => {
		for (const providerId of ["coralbricks", "coralbricks-subscription"] as const) {
			const options = coralbricksModelManagerOptions({ apiKey, baseUrl: CORALBRICKS_BASE_URL }, providerId);
			const namespace = resolveModelCacheProviderId(providerId, { apiKey, baseUrl: CORALBRICKS_BASE_URL });
			expect(options.cacheProviderId).toBe(namespace);
			expect(isCredentialScopedModelCacheProvider(providerId)).toBe(true);
			expect(namespace.startsWith(`${providerId}:models-v2:`)).toBe(true);
			expect(namespace).not.toContain(apiKey);
			expect(namespace).not.toBe(
				resolveModelCacheProviderId(providerId, { apiKey: "cb-other", baseUrl: CORALBRICKS_BASE_URL }),
			);
			expect(namespace).not.toBe(
				resolveModelCacheProviderId(providerId, { apiKey, baseUrl: "https://proxy.example/v1" }),
			);
			expect(resolveModelCacheProviderId(providerId, { apiKey, baseUrl: `${CORALBRICKS_BASE_URL}/` })).toBe(
				namespace,
			);
		}
	});

	test("discovers the subscription roster under its own provider id", async () => {
		const calls: [string, string | null][] = [];
		const fetch: FetchImpl = async (input, init) => {
			calls.push([String(input), new Headers(init?.headers).get("authorization")]);
			return Response.json({ data: [coralRow({ id: "deepseek-v4.1-flash-value" })] });
		};
		const options = coralbricksModelManagerOptions({ apiKey, fetch }, "coralbricks-subscription");
		expect(options.providerId).toBe("coralbricks-subscription");

		const models = await options.fetchDynamicModels?.();

		expect(calls).toEqual([[DISCOVERY_URL, `Bearer ${apiKey}`]]);
		expect(models?.map(model => model.provider)).toEqual(["coralbricks-subscription"]);
		expect(models?.map(model => model.id)).toEqual(["deepseek-v4.1-flash-value"]);
	});

	test("keeps live modality and prices authoritative", async () => {
		const base = fixtureModel(flashId, "openai-responses", "coralbricks", {
			baseUrl: CORALBRICKS_BASE_URL,
			input: ["text", "image"],
			cost: { input: 0.45, output: 1.8, cacheRead: 0.009, cacheWrite: 0.2 },
		});
		const { options } = host([
			coralRow({
				id: flashId,
				pricing: { input_per_m: 0.45, output_per_m: 1.8, cached_input_per_m: 0, cache_write_per_m: 0.08 },
				supports_image_input: false,
			}),
		]);
		const { models } = await resolveProviderModels(
			{ ...options, staticModels: [base], cacheDbPath: ":memory:" },
			"online",
		);
		const model = models.find(item => item.id === flashId);
		expect(model?.input).toEqual(["text"]);
		expect(model?.api).toBe("openai-responses");
		expect(model?.cost).toMatchObject({ input: 0.45, output: 1.8, cacheRead: 0, cacheWrite: 0.08 });
	});
});
