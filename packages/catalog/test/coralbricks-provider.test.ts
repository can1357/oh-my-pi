import { describe, expect, test } from "bun:test";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	CORALBRICKS_BASE_URL,
	coralbricksModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { applyGeneratedModelPolicies } from "../scripts/generated-policies";

const DISCOVERY_URL = `${CORALBRICKS_BASE_URL}/models`;

/**
 * A Coral `/v1/models` row shaped as the gateway returns it (2026-10-08):
 * OpenAI list fields plus Coral's own per-million pricing block and the
 * capability flags its docs declare authoritative.
 */
function coralRow(overrides: Record<string, unknown> = {}) {
	return {
		id: "glm-5.3-fast",
		object: "model",
		context_length: 1048576,
		pricing: {
			cache_write_multiple: 0.3,
			cache_write_per_m: 1.68,
			cached_input_per_m: 0,
			input_per_m: 1.12,
			output_per_m: 4.4,
		},
		supports_chat: true,
		supports_image_input: false,
		supports_tools: true,
		...overrides,
	};
}

const apiKey = "cb-test-key";
const glmId = "glm-5.3-fast";
const flashId = "deepseek-v4.1-flash-fast";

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
		expect(models?.map(model => model.id)).toEqual(["coral-unknown-model", glmId]);

		// Legacy rows without reasoning metadata keep the bundled fallback;
		// the endpoint still publishes no output cap.
		const glm = models?.find(item => item.id === "glm-5.3-fast");
		expect(glm?.maxTokens).toBe(131072);
		expect(glm?.reasoning).toBe(true);

		// Unknown ids stay neutral: no reasoning evidence either way, no output
		// cap, and the live tools flag maps through.
		const unknown = models?.find(item => item.id === "coral-unknown-model");
		expect(unknown?.reasoning).toBeUndefined();
		expect(unknown?.maxTokens).toBeNull();
		expect(unknown?.cost).toEqual({ input: 0.75, output: 2.4, cacheRead: 0, cacheWrite: 0 });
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
				const glm = models.find(model => model.id === "glm-5.3-fast");
				expect(glm?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
				expect(glm?.thinking?.defaultLevel).toBe(Effort.High);
				expect(glm?.thinking?.requiresEffort).toBe(false);
				expect(glm?.compat?.reasoningDisableMode).toBe("none-effort");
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
					coralRow({ supports_reasoning: true, reasoning: { supported_efforts: [] } }),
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
				expect(models.find(model => model.id === "glm-5.3-fast")?.thinking).toBeUndefined();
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

	test("declares the subscription roster with a required single slot", () => {
		const entry = providerEntry("coralbricks-subscription");
		expect(entry?.defaultModel).toBe("deepseek-v4.1-flash-value");
		expect(entry?.envVars).toEqual(["CORAL_SUBSCRIPTION_KEY", "CORALBRICKS_SUBSCRIPTION_KEY"]);
		expect(entry?.dynamicModelsAuthoritative).toBe(true);
		expect(entry?.discovery).toBeUndefined();

		const bundled = getBundledModels("coralbricks-subscription");
		expect(bundled.map(model => model.id).sort()).toEqual([
			"amazon-ergo-1.0-value",
			"deepseek-v4.1-flash-abliterated",
			"deepseek-v4.1-flash-value",
		]);

		expect(authPolicyFor("coralbricks-subscription")).toMatchObject({
			maxInFlight: 2,
			maxInFlightDefault: 1,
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
				"deepseek-v4.1-flash-abliterated",
				"deepseek-v4.1-flash-value",
			]);
			expect(models.find(model => model.id === "amazon-ergo-1.0-value")?.reasoning).toBe(false);
			expect(models.find(model => model.id === "deepseek-v4.1-flash-abliterated")?.reasoning).toBe(true);
		});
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

	test("keeps live modality removal and zero prices authoritative through the production manager merge", async () => {
		const base = fixtureModel(flashId, "openai-completions", "coralbricks", {
			baseUrl: CORALBRICKS_BASE_URL,
			input: ["text", "image"],
			cost: { input: 0.3, output: 1.2, cacheRead: 0, cacheWrite: 0.09 },
		});
		const { options } = host([
			coralRow({
				id: flashId,
				pricing: { input_per_m: 0.3, output_per_m: 1.2, cache_write_per_m: 0 },
				supports_image_input: false,
			}),
		]);
		const { models } = await resolveProviderModels(
			{ ...options, staticModels: [base], cacheDbPath: ":memory:" },
			"online",
		);
		const model = models.find(item => item.id === flashId);
		expect(model?.input).toEqual(["text"]);
		expect(model?.cost).toMatchObject({ input: 0.3, output: 1.2, cacheRead: 0, cacheWrite: 0 });
	});
});
