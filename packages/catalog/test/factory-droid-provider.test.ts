import { describe, expect, it, setSystemTime } from "bun:test";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";
import * as path from "node:path";
import { buildModel } from "../src/build";
import { quotaTierFor } from "../src/compat/behavior";
import {
	type FactoryDroidModelPolicy,
	type FactoryDroidRegistryModel,
	factoryDroidRegistry,
	resolveFactoryDroidPolicy,
	resolveFactoryDroidRotation,
} from "../src/compat/factory-droid";
import { resolveModelPolicy } from "../src/compat/resolve";
import rules from "../src/compat/rules.json";
import { serverSideFallbackModels } from "../src/compat/server-side-fallback";
import {
	buildFactoryDroidModel,
	type FactoryDroidModelDiscoveryOptions,
	fetchFactoryDroidModels,
} from "../src/discovery/factory-droid";
import { Effort } from "../src/effort";
import { resolveProviderModels } from "../src/model-manager";
import { getBundledModel, getFactoryDroidCreditRate } from "../src/models";
import { resolveModelCacheProviderId } from "../src/provider-models/cache-provider-id";
import { factoryDroidModelManagerOptions } from "../src/provider-models/special";
import type { FetchImpl } from "../src/types";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const ALL_FLAGS_ON = Object.fromEntries(
	factoryDroidRegistry().flatMap(({ policy }) =>
		policy.entitlement.featureFlag ? [[policy.entitlement.featureFlag, true]] : [],
	),
);

/** A registry model from `rules/providers/factory-droid.kdl`. */
function registryModel(id: string): FactoryDroidRegistryModel {
	const found = factoryDroidRegistry().find(model => model.spec.id === id);
	if (!found) throw new Error(`no registry model ${id}`);
	return found;
}

/** Subject ids chosen by registry predicate, so bumps keep the branches covered. */
function firstModel(predicate: (gates: FactoryDroidModelPolicy["entitlement"]) => boolean): string {
	const found = factoryDroidRegistry().find(model => predicate(model.policy.entitlement));
	if (!found) throw new Error("no registry model matches the predicate");
	return found.spec.id;
}
const PLAIN = firstModel(m => !m.featureFlag && !m.requiresExplicitOptIn && !m.deprecationFlag && !m.baseVariant);
const FLAGGED = firstModel(m => !!m.featureFlag && !m.requiresExplicitOptIn && !m.deprecationFlag && !m.baseVariant);
const OPT_IN = firstModel(m => !!m.requiresExplicitOptIn && !m.featureFlag);
const DEPRECATED = firstModel(m => !!m.deprecationFlag);
const DEPRECATION_FLAG = registryModel(DEPRECATED).policy.entitlement.deprecationFlag!;

interface FactoryEndpoints {
	flags?: Record<string, boolean>;
	modelPolicy?: Record<string, unknown>;
	/** Other managed settings (image generation) beside the model policy. */
	settings?: Record<string, unknown>;
	/** Managed-settings HTTP status; the flags endpoint always succeeds. */
	settingsStatus?: number;
	/** Raw managed-settings body, replacing the JSON one. */
	settingsBody?: string;
	routing?: Record<string, unknown>;
	responseHeaders?: Record<string, string>;
	onRequest?: (url: string, init: RequestInit | undefined) => void;
}

/** Fake of Factory's two discovery endpoints: feature flags (+ live routing) and managed settings. */
function factoryEndpoints(endpoints: FactoryEndpoints = {}): FetchImpl {
	return async (url, init) => {
		endpoints.onRequest?.(String(url), init);
		const body = String(url).includes("feature-flags")
			? {
					flags: endpoints.flags ?? ALL_FLAGS_ON,
					...(endpoints.routing ? { configs: { provider_routing: endpoints.routing } } : {}),
				}
			: {
					settings: {
						...(endpoints.modelPolicy ? { modelPolicy: endpoints.modelPolicy } : {}),
						...endpoints.settings,
					},
				};
		const status = String(url).includes("managed-settings") ? (endpoints.settingsStatus ?? 200) : 200;
		if (String(url).includes("managed-settings") && endpoints.settingsBody !== undefined) {
			return new Response(endpoints.settingsBody, { status, headers: endpoints.responseHeaders });
		}
		return Response.json(body, { status, headers: endpoints.responseHeaders });
	};
}

function discover(endpoints: FactoryEndpoints = {}, scope: FactoryDroidModelDiscoveryOptions = {}) {
	return fetchFactoryDroidModels({ apiKey: "token", ...scope, fetch: factoryEndpoints(endpoints) });
}

async function discoverIds(endpoints: FactoryEndpoints): Promise<string[]> {
	return (await discover(endpoints))?.map(model => model.id) ?? [];
}

function factoryToken(org: string, user: string, exp: number, jti: string): string {
	const payload = Buffer.from(JSON.stringify({ external_org_id: org, sub: user, exp, jti })).toString("base64url");
	return `header.${payload}.signature`;
}

/** A registry-shaped model for builder branches, independent of the live roster. */
function syntheticModel(policy: Partial<FactoryDroidModelPolicy>): FactoryDroidRegistryModel {
	return {
		spec: fixtureModel("test-model", "factory-droid-agent", "factory-droid", {
			baseUrl: "https://api.factory.ai",
			input: ["text", "image"],
			contextWindow: 100_000,
			maxTokens: 10_000,
		}),
		policy: {
			wire: "openai-completions",
			rotation: ["baseten"],
			regionUpstreams: { global: ["baseten"], us: ["baseten"], eu: [] },
			limits: { contextWindow: 100_000, maxTokens: 10_000 },
			euLimits: {},
			routingFamily: "factory",
			policyAliases: [],
			entitlement: { requiresExplicitOptIn: false },
			defaultReasoningOff: false,
			image: false,
			...policy,
		},
	};
}

describe("Factory Droid model builder", () => {
	it.each([
		{
			label: "strips the off rung while preserving a selectable default",
			id: "kimi-k3",
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High, Effort.Max],
				requiresEffort: false,
				defaultLevel: Effort.High,
			},
			modalities: ["text", "image"],
		},
		{
			label: "forces effort when off is unsupported and marks text-only models",
			id: "qwen3.8-max",
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.XHigh],
				requiresEffort: true,
				defaultLevel: Effort.XHigh,
			},
			modalities: ["text"],
		},
		{
			label: "leaves an off-by-default model without a selectable default",
			id: "claude-haiku-4-5-20251001",
			thinking: {
				mode: "budget",
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				supportsDisplay: false,
				requiresEffort: false,
			},
			modalities: ["text", "image"],
		},
	])("$label", ({ id, thinking, modalities }) => {
		const model = buildFactoryDroidModel(registryModel(id));
		expect(model.thinking).toEqual(thinking);
		expect(model.reasoning).toBe(true);
		expect(model.input).toEqual([...modalities]);
	});

	it("omits thinking for models without a reviewed effort ladder", () => {
		const model = buildFactoryDroidModel(syntheticModel({}));
		expect(model.thinking).toBeUndefined();
		expect(model.reasoning).toBe(false);
	});

	it("prices from the referenced catalog entry and carries the base credit rate", () => {
		const ref = { provider: "anthropic", modelId: "claude-opus-5" } as const;
		const referenced = buildFactoryDroidModel(
			syntheticModel({ listPriceFrom: ref, creditRates: { input: 1.6, output: 5 } }),
		);
		expect(referenced.cost).toEqual(getBundledModel(ref.provider, ref.modelId).cost);
		expect(referenced.factoryDroidCredits).toBe(1.6);

		// Factory-only SKUs have no list price; a zero credit rate survives.
		const unreferenced = buildFactoryDroidModel(syntheticModel({ creditRates: { input: 0 } }));
		expect(unreferenced.cost).toEqual(zeroCost);
		expect(unreferenced.factoryDroidCredits).toBe(0);
		expect(buildFactoryDroidModel(syntheticModel({})).factoryDroidCredits).toBeUndefined();
		// A reference to a provider without bundled rows keeps the zero cost.
		const unknown = buildFactoryDroidModel(syntheticModel({ listPriceFrom: { provider: "nope", modelId: "x" } }));
		expect(unknown.cost).toEqual(zeroCost);
	});

	describe("dated credit rates", () => {
		const startsAt = Date.parse("2026-08-22T00:00:00Z");
		const endsAt = Date.parse("2026-11-22T00:00:00Z");
		const model = buildFactoryDroidModel(
			syntheticModel({
				creditRates: {
					input: 2,
					output: 5,
					effectiveRates: [
						{ effectiveFrom: startsAt, input: 1.6 },
						{ effectiveFrom: endsAt, input: 2 },
					],
				},
			}),
		);

		it("keeps the base rate on the model and applies the card due at each time", () => {
			expect(model.factoryDroidCredits).toBe(2);
			expect(getFactoryDroidCreditRate(model, startsAt - 1)).toEqual({ rate: 2, next: { rate: 1.6, at: startsAt } });
			expect(getFactoryDroidCreditRate(model, startsAt)).toEqual({ rate: 1.6, next: { rate: 2, at: endsAt } });
			expect(getFactoryDroidCreditRate(model, endsAt)).toEqual({ rate: 2 });
		});

		it("drops a discount cached while it was due once the next card takes over", async () => {
			const entry = factoryDroidRegistry().find(model => model.policy.creditRates?.effectiveRates);
			const rates = entry?.policy.creditRates;
			const [discounted, restored] = rates?.effectiveRates ?? [];
			if (!entry || !rates || !discounted || !restored) throw new Error("no registry model with dated credit rates");
			const id = entry.spec.id;
			await withTempDir(async dir => {
				const cacheDbPath = path.join(dir, "models.db");
				const up = factoryEndpoints();
				const down: FetchImpl = async () => new Response("down", { status: 503 });
				const resolve = (fetch: FetchImpl, mode: "online" | "offline") =>
					resolveProviderModels(
						{ ...factoryDroidModelManagerOptions({ apiKey: "token", fetch }), cacheDbPath },
						mode,
					);
				try {
					setSystemTime(new Date(discounted.effectiveFrom));
					const inside = (await resolve(up, "online")).models.find(model => model.id === id);
					expect(inside && getFactoryDroidCreditRate(inside)?.rate).toBe(discounted.input);

					setSystemTime(new Date(restored.effectiveFrom));
					for (const [fetch, mode] of [
						[down, "offline"],
						[down, "online"],
					] as const) {
						const cached = (await resolve(fetch, mode)).models.find(model => model.id === id);
						expect(cached && getFactoryDroidCreditRate(cached)?.rate).toBe(restored.input ?? rates.input);
					}
				} finally {
					setSystemTime();
				}
			});
		});
	});

	it("builds Haiku 5.5 with an Off rung and Anthropic's list price on the Standard pool", () => {
		const model = buildFactoryDroidModel(registryModel("claude-haiku-5-5"));
		expect(model.thinking).toMatchObject({
			mode: "anthropic-adaptive",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			requiresEffort: false,
			defaultLevel: Effort.Medium,
		});
		expect(model.cost).toEqual(getBundledModel("anthropic", "claude-haiku-5-5").cost);
		expect(quotaTierFor("factory-droid", "claude-haiku-5-5")).toBe("standard");
	});

	it("builds Mistral Large 4 on the Core pool without borrowing the lower Mistral list price", () => {
		const model = buildFactoryDroidModel(registryModel("mistral-large-4"));
		expect(model.thinking).toMatchObject({ efforts: [Effort.High], requiresEffort: false });
		expect(model.cost).toEqual(zeroCost);
		expect(quotaTierFor("factory-droid", "mistral-large-4")).toBe("core");
	});
});

describe("Factory Droid route policy scoping", () => {
	it("gives every registry completions route a reasoning dialect", () => {
		const bare = factoryDroidRegistry()
			.filter(({ policy }) => policy.wire === "openai-completions")
			.flatMap(model =>
				model.policy.rotation.flatMap(upstream => {
					const spec = { ...buildFactoryDroidModel(model), api: "openai-completions" as const };
					const mode = resolveModelPolicy(spec, { upstream }).request.completionsReasoningMode;
					return mode === "none" ? [`${model.spec.id}@${upstream}`] : [];
				}),
			);
		expect(bare).toEqual([]);
	});

	it("keeps Factory route contracts off missing upstreams, direct hosts and session-level settings", () => {
		const completions = (id: string, provider = "factory-droid") => ({
			...buildFactoryDroidModel(registryModel(id)),
			api: "openai-completions" as const,
			provider,
		});
		expect(resolveModelPolicy(completions("kimi-k3")).request.completionsReasoningMode).toBe("none");
		expect(
			resolveModelPolicy(completions("minimax-m3", "fireworks"), { upstream: "fireworks" }).request
				.completionsReasoningMode,
		).toBeUndefined();
		expect(
			resolveModelPolicy(completions("glm-5.2", "mistral"), { upstream: "mistral" }).request
				.completionsReasoningMode,
		).toBeUndefined();

		const fable = buildFactoryDroidModel(registryModel("claude-fable-5.1"));
		const messages = { ...fable, api: "anthropic-messages" as const };
		// Refusal fallbacks ride only the first-party Anthropic upstream, never the user-facing setting.
		expect(
			resolveModelPolicy(messages, { upstream: "bedrock_anthropic" }).catalog.serverSideFallbackModels,
		).toBeUndefined();
		expect(serverSideFallbackModels(buildModel(fable))).toEqual([]);
		// The shared reader resolves the chain per upstream, memoized apart from the bare model.
		expect(serverSideFallbackModels(messages, { upstream: "anthropic" })).toEqual(["claude-opus-5"]);
		expect(serverSideFallbackModels(messages, { upstream: "bedrock_anthropic" })).toEqual([]);
		expect(serverSideFallbackModels(messages)).toEqual([]);
		// Direct Anthropic keeps its own thinking contract.
		const direct = resolveModelPolicy({ ...messages, provider: "anthropic" }, { upstream: "snowflake" }).compat;
		expect(direct?.stripThinkingHistory).toBeUndefined();
		expect(direct?.disabledThinking).toBeUndefined();
		expect(direct?.effortBeta).toBeUndefined();
	});
});

describe("Factory Droid offline seed", () => {
	it("hides feature-gated and consent-gated models until live flags load", () => {
		const ids = (factoryDroidModelManagerOptions().staticModels ?? []).map(model => model.id);
		for (const gated of factoryDroidRegistry().filter(
			({ policy }) => policy.entitlement.featureFlag || policy.entitlement.requiresExplicitOptIn,
		)) {
			expect(ids).not.toContain(gated.spec.id);
		}
		expect(ids).toContain(PLAIN);
	});

	it("keeps offline EU models on the EU host with EU rotations", () => {
		const models = factoryDroidModelManagerOptions({ region: "eu" }).staticModels ?? [];
		expect(models.some(model => model.id === "kimi-k3")).toBe(false);
		const opus = models.find(model => model.id === "claude-opus-5");
		expect(opus?.baseUrl).toBe("https://api.eu.factory.ai/api/llm/a");
		expect(opus?.factoryDroidApiProviders).toEqual(["vertex_anthropic", "bedrock_anthropic"]);
	});
});

it("routes, bills and registers exactly the Factory Droid roster, with only exact selectors", () => {
	const ids = factoryDroidRegistry()
		.map(({ spec }) => spec.id)
		.sort();
	const routes = rules.behavior.apiRoutes
		.filter(rule => rule.provider === "factory-droid")
		.flatMap(rule => rule.routes);
	const pricing = rules.behavior.quotaTiers.filter(rule => rule.provider === "factory-droid");
	const blocks = rules.cascade.rules.filter(
		rule => rule.providers?.includes("factory-droid") && rule.catalog?.upstreamRotation !== undefined,
	);

	expect(routes.flatMap(route => route.match.exact ?? []).sort()).toEqual(ids);
	expect(pricing.flatMap(rule => rule.tiers.flatMap(tier => tier.models)).sort()).toEqual(ids);
	expect(blocks.flatMap(rule => rule.models?.map(selector => selector.value) ?? []).sort()).toEqual(ids);
	expect(pricing.flatMap(rule => rule.fallbacks)).toEqual([]);
	for (const route of routes) {
		expect(Object.keys(route.match)).toEqual(["exact"]);
		for (const id of route.match.exact ?? []) {
			const resolved: { id: string; api: string | undefined } = { id, api: resolveFactoryDroidPolicy({ id })?.wire };
			expect(resolved).toEqual({ id, api: route.api });
			expect({ id, pool: quotaTierFor("factory-droid", id) }).toEqual({
				id,
				pool: expect.stringMatching(/^(core|standard)$/),
			});
		}
	}
	for (const rule of blocks) expect(rule.models?.every(selector => selector.kind === "exact")).toBe(true);
});

describe("Factory Droid discovery gates", () => {
	const allowAll = { allowAllFactoryModels: true };
	const restrict = { allowAllFactoryModels: false };
	const gates: [string, FactoryEndpoints, string[], string[]][] = [
		[
			"requires a feature flag even when allowlisted",
			{ flags: {}, modelPolicy: { ...restrict, allowedModelIds: [FLAGGED] } },
			[],
			[FLAGGED],
		],
		["hides denied models without an allowlist", { modelPolicy: restrict }, [], [PLAIN, FLAGGED]],
		[
			"keeps a populated allowlist restrictive",
			{ modelPolicy: { ...allowAll, allowedModelIds: [FLAGGED] } },
			[FLAGGED],
			[PLAIN],
		],
		["requires policy for opt-in models", {}, [PLAIN], [OPT_IN]],
		[
			"honors policy requiring consent",
			{ modelPolicy: { ...allowAll, requireExplicitOptInModelIds: [OPT_IN] } },
			[PLAIN],
			[OPT_IN],
		],
		["shows consented and not-yet-deprecated models", { modelPolicy: allowAll }, [OPT_IN, DEPRECATED], []],
		[
			"hides a deprecated model once flagged",
			{ flags: { ...ALL_FLAGS_ON, [DEPRECATION_FLAG]: true }, modelPolicy: allowAll },
			[PLAIN],
			[DEPRECATED],
		],
	];
	it.each(gates)("%s", async (_, endpoints, show, hide) => {
		const ids = await discoverIds(endpoints);
		for (const id of show) expect(ids).toContain(id);
		for (const id of hide) expect(ids).not.toContain(id);
	});

	it("withdraws fast tiers only when the org explicitly disallows them", async () => {
		const fastIds = factoryDroidRegistry()
			.filter(({ policy }) => policy.entitlement.baseVariant !== undefined)
			.map(({ spec }) => spec.id);
		expect(fastIds.length).toBeGreaterThan(0);
		// Allow-all is the CLI's default kind, and older servers omit the field entirely.
		const allowed = await discoverIds({ modelPolicy: { allowAllFactoryModels: true, isFastModelsAllowed: true } });
		const silent = await discoverIds({ modelPolicy: { allowAllFactoryModels: true } });
		for (const id of fastIds) {
			expect(allowed).toContain(id);
			expect(silent).toContain(id);
		}
		// Only an explicit false hides them, and it hides nothing else.
		const denied = await discoverIds({ modelPolicy: { allowAllFactoryModels: true, isFastModelsAllowed: false } });
		expect(denied).toEqual(allowed.filter(id => !fastIds.includes(id)));
	});

	it("offers a refusal fallback only while the account can run the fallback model", async () => {
		const open = await discover({ modelPolicy: { allowAllFactoryModels: true } });
		const openIds = open?.map(model => model.id) ?? [];
		const withFallback = open?.filter(model => model.factoryDroidRefusalFallbacks?.length) ?? [];
		expect(withFallback.map(model => model.id)).toContain("claude-opus-5-5");
		const fallbackIds = [...new Set(withFallback.flatMap(model => model.factoryDroidRefusalFallbacks ?? []))];
		for (const id of fallbackIds) expect(openIds).toContain(id);

		const blocked = await discover({ modelPolicy: { allowAllFactoryModels: true, blockedModelIds: fallbackIds } });
		for (const { id } of withFallback) {
			expect(blocked?.find(model => model.id === id)?.factoryDroidRefusalFallbacks).toEqual([]);
		}
	});

	describe("image generation models", () => {
		const imageIds = factoryDroidRegistry()
			.filter(({ policy }) => policy.image)
			.map(({ spec }) => spec.id);
		const [firstImage, ...otherImages] = imageIds;

		it("lists enabled models as image specs while leaving chat models alone", async () => {
			const specs = (await discover({ settings: { imageGenerationEnabled: true } })) ?? [];
			expect(
				specs
					.filter(spec => buildModel(spec).kind === "image")
					.map(spec => spec.id)
					.sort(),
			).toEqual([...imageIds].sort());
			expect(buildModel(specs.find(model => model.id === PLAIN)!).kind).toBeUndefined();
			const disabled = await discoverIds({ settings: { imageGenerationEnabled: false } });
			expect(disabled).toEqual(specs.map(spec => spec.id).filter(id => !imageIds.includes(id)));
		});

		const imageCases: [string, FactoryEndpoints, string[]][] = [
			["populated allowlist", { settings: { imageGenerationAllowedModelIds: [firstImage] } }, [firstImage]],
			["empty allowlist", { settings: { imageGenerationAllowedModelIds: [] } }, []],
			["model policy block", { modelPolicy: { ...allowAll, blockedModelIds: [firstImage] } }, otherImages],
			["managed settings failure", { settingsStatus: 500 }, []],
			["malformed managed settings", { settingsBody: "{not json" }, []],
		];
		it.each(imageCases)("scopes image availability for %s without hiding chat", async (_, endpoints, expected) => {
			const ids = await discoverIds(endpoints);
			expect(ids.filter(id => imageIds.includes(id))).toEqual(expected);
			expect(ids).toContain(PLAIN);
		});

		it("hides images in the offline seed until managed settings have been read", () => {
			const offline = factoryDroidModelManagerOptions().staticModels ?? [];
			expect(offline.filter(model => imageIds.includes(model.id))).toEqual([]);
		});
	});

	it.each([
		{ label: "without a credential", apiKey: undefined },
		{ label: "when the flags fetch fails", apiKey: "token" },
	])("returns null $label so the offline snapshot stays", async ({ apiKey }) => {
		let calls = 0;
		const fetchImpl: FetchImpl = async () => {
			calls++;
			throw new Error("network down");
		};
		expect(await fetchFactoryDroidModels({ apiKey, fetch: fetchImpl })).toBeNull();
		// A missing credential never reaches the network.
		expect(calls > 0).toBe(apiKey !== undefined);
	});

	it("applies live provider_routing and leaves unmentioned models on registry routes", async () => {
		const models = await discover({
			routing: {
				version: 1,
				models: {
					"kimi-k3": ["baseten", "fireworks"],
					"gpt-6.1-sol": ["bedrock_openai", "databricks", "openai"],
				},
			},
		});
		for (const [id, upstreams, source] of [
			["kimi-k3", ["baseten", "fireworks"], "configured_order"],
			["gpt-6.1-sol", ["bedrock_openai", "databricks", "openai"], "configured_order"],
			["glm-5.2", ["baseten"], undefined],
		] as const) {
			const model = models?.find(model => model.id === id);
			expect(model?.factoryDroidApiProviders).toEqual([...upstreams]);
			expect(model?.factoryDroidRoutingSource).toBe(source);
		}
	});

	it("lists models without the retired flags", async () => {
		const ids = await discoverIds({
			flags: {
				gpt_6_luna: false,
				deepseek_v4_1_flash: false,
				claude_opus_5_5_fast: false,
				gpt_6_1_sol: false,
				minimax_m3: false,
				gpt_6_fast_modes: false,
				muse_spark_1_2: false,
				muse_spark_1_3: false,
			},
		});
		expect(ids).toEqual(
			expect.arrayContaining([
				"gpt-6-luna",
				"deepseek-v4.1-flash",
				"claude-opus-5-5-fast",
				"gpt-6.1-sol",
				"minimax-m3",
				"gpt-6-sol-fast",
				"gpt-6-luna-fast",
				"muse-spark-1.2",
				"muse-spark-1.3",
			]),
		);
	});

	it("gates Ultra Fast on high-cost opt-in even when features are enabled", async () => {
		const ultraFast = ["gpt-6-astra-ultrafast", "gpt-6.1-sol-ultrafast"];
		const blocked = await discoverIds({ modelPolicy: { ...allowAll, requireExplicitOptInModelIds: ultraFast } });
		const consented = await discoverIds({ modelPolicy: allowAll });
		for (const id of ultraFast) expect(blocked).not.toContain(id);
		expect(consented).toEqual(expect.arrayContaining(ultraFast));
	});

	it("serves Muse Spark 1.3 from Vertex, Global only, with images, on its own effort ladder", async () => {
		const muse = registryModel("muse-spark-1.3");
		expect(buildFactoryDroidModel(muse).thinking).toMatchObject({
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
			requiresEffort: true,
			defaultLevel: Effort.High,
		});
		const global = (await discover())?.find(model => model.id === "muse-spark-1.3");
		expect(global?.factoryDroidApiProviders).toEqual(["google"]);
		expect(global?.input).toEqual(["text", "image"]);
		for (const inferenceRegion of ["us", "eu"] as const) {
			const regional = await discover({}, { inferenceRegion });
			expect(regional?.map(model => model.id)).not.toContain("muse-spark-1.3");
		}
	});

	const fallbackCases: [string, string, FactoryEndpoints, FactoryDroidModelDiscoveryOptions, string][] = [
		[
			"unavailable default",
			"muse-spark-1.3",
			{ routing: { defaults: { factory: ["baseten"] }, models: { "beam-1.0": ["fireworks"] } } },
			{},
			"beam-1.0",
		],
		[
			"empty default",
			"kimi-k3",
			{ routing: { defaults: { factory: [] }, models: { "glm-5.3": [] } } },
			{},
			"glm-5.3",
		],
		[
			"wrong region",
			"claude-sonnet-5",
			{ routing: { defaults: { anthropic: ["anthropic"] } } },
			{ region: "eu" },
			"",
		],
	];
	it.each(fallbackCases)(
		"falls back to the registry on %s but honors a model-specific disable",
		async (_, id, endpoints, scope, hiddenId) => {
			const models = await discover({ modelPolicy: allowAll, ...endpoints }, scope);
			const model = models?.find(model => model.id === id);
			expect(model?.factoryDroidApiProviders).toEqual([
				...resolveFactoryDroidRotation(registryModel(id).policy, scope.region ?? "global"),
			]);
			expect(model?.factoryDroidRoutingSource).toBeUndefined();
			if (hiddenId) expect(models?.find(model => model.id === hiddenId)).toBeUndefined();
			if (id === "muse-spark-1.3")
				expect(models?.find(model => model.id === "nemotron-3.5-super")).toMatchObject({
					factoryDroidApiProviders: ["baseten"],
					factoryDroidRoutingSource: "configured_order",
				});
		},
	);

	it("keeps global overrides restrictive without removing the EU Mistral route", async () => {
		const endpoints = {
			flags: {},
			routing: { models: { "glm-5.3": ["mistral", "baseten"], "glm-5.2": ["mistral"] } },
			modelPolicy: { allowAllFactoryModels: true },
		};
		const global = await discover(endpoints);
		const eu = await discover(endpoints, { region: "eu" });
		expect(global?.find(model => model.id === "glm-5.3")?.factoryDroidApiProviders).toEqual(["baseten"]);
		expect(global?.find(model => model.id === "glm-5.2")).toBeUndefined();
		expect(eu?.find(model => model.id === "glm-5.3")?.factoryDroidApiProviders).toEqual(["mistral"]);
		expect(eu?.find(model => model.id === "glm-5.2")?.factoryDroidApiProviders).toEqual(["mistral"]);
		expect(
			factoryDroidModelManagerOptions().staticModels?.find(model => model.id === "glm-5.2")
				?.factoryDroidApiProviders,
		).toEqual(["baseten"]);
	});
});

describe("Factory Droid model cache scope", () => {
	it("keeps refreshed WorkOS tokens in one account cache without crossing org, user or residency", () => {
		const original = factoryToken("org-A", "user-A", 1_000, "first");
		const refreshed = factoryToken("org-A", "user-A", 2_000, "second");
		const account = resolveModelCacheProviderId("factory-droid", { apiKey: original, region: "global" });
		expect(resolveModelCacheProviderId("factory-droid", { apiKey: refreshed, region: "global" })).toBe(account);
		for (const config of [
			{ apiKey: factoryToken("org-B", "user-A", 1_000, "first") },
			{ apiKey: factoryToken("org-A", "user-B", 1_000, "first") },
			{ apiKey: refreshed, region: "eu" },
			{ apiKey: refreshed, inferenceRegion: "us" },
			{ apiKey: refreshed, orgId: "canonical-other" },
		] as const)
			expect(resolveModelCacheProviderId("factory-droid", config)).not.toBe(account);
		expect(account).not.toContain(original);
		expect(account).not.toContain("org-A");
		expect(factoryDroidModelManagerOptions({ apiKey: refreshed }).cacheProviderId).toBe(account);
		const opaque = resolveModelCacheProviderId("factory-droid", { apiKey: "secret-A" });
		expect(opaque).not.toBe(resolveModelCacheProviderId("factory-droid", { apiKey: "secret-B" }));
		expect(opaque).not.toContain("secret-A");
	});

	it("restores the account's authoritative roster after WorkOS refresh", async () => {
		await withTempDir(async dir => {
			const cacheDbPath = path.join(dir, "models.db");
			const original = factoryToken("org-A", "user-A", 1_000, "first");
			const refreshed = factoryToken("org-A", "user-A", 2_000, "second");
			await resolveProviderModels(
				{
					...factoryDroidModelManagerOptions({ apiKey: original }),
					cacheDbPath,
					fetchDynamicModels: async () => [buildFactoryDroidModel(registryModel("glm-5.3"))],
				},
				"online",
			);
			const restored = await resolveProviderModels(
				{ ...factoryDroidModelManagerOptions({ apiKey: refreshed }), cacheDbPath },
				"offline",
			);
			expect(restored.source).toBe("cache");
			expect(restored.models.map(model => model.id)).toEqual(["glm-5.3"]);
		});
	});
});

describe("Factory Droid EU region", () => {
	it.each(["eu", "global"] as const)("uses %s discovery hosts, rotations and limits", async region => {
		const urls: string[] = [];
		const endpoints = { modelPolicy: { allowAllFactoryModels: true }, onRequest: (url: string) => urls.push(url) };
		const models = await discover(endpoints, region === "eu" ? { region } : {});
		const host = region === "eu" ? "https://api.eu.factory.ai" : "https://api.factory.ai";
		const model = (id: string) => models?.find(model => model.id === id);
		expect(urls).toEqual([`${host}/api/feature-flags`, `${host}/api/organization/managed-settings`]);
		expect(model("claude-opus-5")).toMatchObject({
			baseUrl: `${host}/api/llm/a`,
			factoryDroidApiProviders: [...resolveFactoryDroidRotation(registryModel("claude-opus-5").policy, region)],
		});
		const glm = registryModel("glm-5.2").policy;
		expect(model("glm-5.2")).toMatchObject(region === "eu" ? glm.euLimits : glm.limits);
		if (region === "eu") {
			for (const id of ["kimi-k3", "gemini-3.1-pro-preview", "grok-4.5"]) expect(model(id)).toBeUndefined();
			expect(model("claude-fable-5")?.factoryDroidApiProviders).toEqual(["vertex_anthropic"]);
			expect(model("gemini-3.8-flash")?.factoryDroidApiProviders).toEqual(["google"]);
			expect(model("gpt-5.4")).toMatchObject({
				baseUrl: `${host}/api/llm/o/v1`,
				factoryDroidApiProviders: ["openai"],
			});
			expect(model("glm-5.2")?.factoryDroidApiProviders).toEqual(["mistral"]);
			expect(model("glm-5.2")?.contextWindow).toBeLessThan(glm.limits.contextWindow!);
		} else {
			expect(model("kimi-k3")?.factoryDroidApiProviders).toContain("fireworks");
		}
	});

	it("intersects live provider_routing with the EU rotation instead of resurrecting global upstreams", async () => {
		const models = await discover(
			{
				routing: {
					version: 1,
					models: {
						// No eligible upstream survives: hide rather than widen the live restriction.
						"claude-opus-5": ["anthropic"],
						// Mixed entry narrows to the EU-serving subset.
						"claude-sonnet-4-5-20250929": ["anthropic", "bedrock_anthropic"],
					},
				},
			},
			{ region: "eu" },
		);
		expect(models!.find(model => model.id === "claude-opus-5")).toBeUndefined();
		expect(models!.find(model => model.id === "claude-sonnet-4-5-20250929")?.factoryDroidApiProviders).toEqual([
			"bedrock_anthropic",
		]);
	});
});

describe("Factory Droid organization inference policy", () => {
	const allowAll = { allowAllFactoryModels: true };

	it("keeps global hosts for US inference and does not infer policy from an EU network edge", async () => {
		const endpoints: FactoryEndpoints = {
			modelPolicy: allowAll,
			responseHeaders: { "x-vercel-id": "cdg1::iad1::request" },
			onRequest: (url, init) => {
				expect(new URL(url).host).toBe("api.factory.ai");
				expect(new Headers(init?.headers).get("x-factory-org-id")).toBe("selected-org");
			},
		};
		const models = await discover(endpoints, { region: "global", inferenceRegion: "us", orgId: "selected-org" });
		const sonnet = models?.find(model => model.id === "claude-sonnet-4-5-20250929");
		expect(sonnet?.baseUrl).toBe("https://api.factory.ai/api/llm/a");
		expect(sonnet?.factoryDroidApiProviders).toContain("vertex_anthropic");
		expect(sonnet?.factoryDroidApiProviders).not.toContain("anthropic");
		expect(sonnet?.factoryDroidApiProviders).not.toContain("azure_anthropic");
		const global = await discover(endpoints, { orgId: "selected-org" });
		expect(global?.find(model => model.id === "kimi-k3")).toBeDefined();
	});

	it("normalizes policy aliases for blocks and allowlists without inheriting baseVariant policy", async () => {
		const blocked = await discover({ modelPolicy: { blockedModelIds: ["gpt-5.6-fast"] } });
		expect(blocked?.find(model => model.id === "gpt-5.6-sol-fast")).toBeUndefined();
		const allowed = await discover({ modelPolicy: { allowedModelIds: ["gpt-5.6-fast"] } });
		expect(allowed?.map(model => model.id)).toEqual(["gpt-5.6-sol-fast"]);
		const baseBlocked = await discover({ modelPolicy: { blockedModelIds: ["gpt-5.6-sol"] } });
		expect(baseBlocked?.find(model => model.id === "gpt-5.6-sol-fast")).toBeDefined();
	});

	it("intersects family defaults and model blocks with registry providers, including no-provider results", async () => {
		const models = await discover({
			modelPolicy: allowAll,
			routing: {
				defaults: { anthropic: ["unknown", "bedrock_anthropic", "anthropic"] },
				models: { "gpt-5.4": ["openai"], "kimi-k3": [] },
				blockedProviders: { "gpt-5.4": ["openai"], "claude-sonnet-4-5-20250929": ["anthropic"] },
			},
		});
		expect(models?.find(model => model.id === "gpt-5.4")).toBeUndefined();
		expect(models?.find(model => model.id === "kimi-k3")).toBeUndefined();
		expect(models?.find(model => model.id === "claude-sonnet-4-5-20250929")?.factoryDroidApiProviders).toEqual([
			"bedrock_anthropic",
		]);
	});
});
