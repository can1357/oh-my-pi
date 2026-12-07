import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	fetchWellKnownModels,
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	type ModelsDevModel,
	modelsDevCatalogFallback,
	opencodeGoModelManagerOptions,
	opencodeZenModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type FetchImpl, USER_AGENT } from "@oh-my-pi/pi-utils";
import { mergePreviousSnapshotModels } from "../scripts/generate-models";
import { modelSpec, withTempDir } from "./helpers/tcatalog2";

const LIVE_FREE_MODEL_IDS = [
	"deepseek-v4-flash-free",
	"hy3-free",
	"mimo-v2.5-free",
	"nemotron-3-ultra-free",
	"north-mini-code-free",
] as const;
const LIVE_PAID_MODEL_IDS = ["claude-opus-4-8", "gpt-5.5"] as const;
/** Zen's System One rows, appended to every successful discovery. */
const ZEN_SEED_IDS = seedModels("opencode-zen").map(model => model.id);
const GO_V1 = "https://opencode.ai/inference/go/v1";
const ZEN = "https://opencode.ai/inference";
const ZEN_V1 = `${ZEN}/v1`;
const GATEWAYS = { "opencode-go": opencodeGoModelManagerOptions, "opencode-zen": opencodeZenModelManagerOptions };

type Gateway = keyof typeof GATEWAYS;
type Row = string | { id: string; name?: string; context_length?: number; type?: string };

const ids = (models: readonly { id: string }[]) => models.map(model => model.id).sort();
const descriptor = (provider: Gateway) => MODELS_DEV_PROVIDER_DESCRIPTORS.find(item => item.providerId === provider);

function modelListResponse(rows: readonly Row[]): Response {
	return Response.json({
		object: "list",
		data: rows.map(row => (typeof row === "string" ? { id: row, object: "model", owned_by: "opencode" } : row)),
	});
}

/** Gateway options whose live model list serves `rows`; stencil catalog requests get an empty catalog. */
function gateway(provider: Gateway, rows: readonly Row[], config: { apiKey?: string; baseUrl?: string } = {}) {
	return GATEWAYS[provider]({
		apiKey: config.apiKey ?? "test-key",
		baseUrl: config.baseUrl,
		fetch: async input =>
			String(input).includes("catalog.stencil.so") ? Response.json({}) : modelListResponse(rows),
	});
}

async function discover(provider: Gateway, rows: readonly Row[], config?: { apiKey?: string; baseUrl?: string }) {
	const options = gateway(provider, rows, config);
	const specs = (await options.fetchDynamicModels?.()) ?? [];
	return { options, specs, byId: new Map(specs.map(spec => [spec.id, spec])) };
}

test.each([
	["opencode-go", "https://opencode.ai/zen/go/v1"],
	["opencode-zen", ZEN_V1],
])("%s offers only Step 5 Preview's documented reasoning efforts (#14987)", (provider, baseUrl) => {
	const model = buildModel(
		modelSpec("step-5-preview-free", "openai-completions", provider, { baseUrl, contextWindow: 1_000_000 }),
	);
	expect(model.thinking?.mode).toBe("effort");
	expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High]);
});

test.each([
	["opencode-go", "https://opencode.ai/zen/go"],
	["opencode-zen", ZEN],
])("%s serves Claude Haiku 5.5 with Anthropic's low..max ladder and explicit Off (#19128)", (provider, baseUrl) => {
	const model = buildModel(
		modelSpec("claude-haiku-5-5", "anthropic-messages", provider, {
			baseUrl,
			input: ["text", "image"],
			cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		}),
	);
	expect(model.thinking?.mode).toBe("anthropic-adaptive");
	expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
	expect(model.compat?.disabledThinking).toBe("disabled");
});

describe("Shared models.dev catalog fallback", () => {
	const rawModel = (id: string, fields: Partial<ModelsDevModel> = {}) => ({
		id,
		name: id,
		tool_call: true,
		reasoning: true,
		limit: { context: 128_000, output: 32_000 },
		modalities: { input: ["text"], output: ["text"] },
		provider: { npm: "@ai-sdk/anthropic" },
		...fields,
	});
	const zaiBundled = () => {
		const [bundled] = getBundledModels("zai");
		if (!bundled) throw new Error("ZAI bundled catalog is empty");
		return bundled;
	};
	const zaiFallback = (fetch?: FetchImpl, timeoutMs?: number) => {
		const fallback = modelsDevCatalogFallback("zai", fetch, timeoutMs);
		if (!fallback) throw new Error("ZAI did not configure a models.dev fallback");
		return fallback;
	};
	/** A pre-additive models.dev source that overrode bundled rows with whatever it served. */
	const legacyModelsDev = <T extends Model>(rows: T[]) => ({
		fetch: async () => rows,
		map: (payload: T[]) => payload,
	});

	test("adds newly published models for a bundled provider and reuses the cached snapshot", async () => {
		await withTempDir(async dir => {
			const bundledModels = getBundledModels("zai");
			const bundled = zaiBundled();
			// Must stay un-bundled: models.dev publishing a model the bundled catalog does not carry yet.
			const newId = "glm-experimental-probe";
			expect(bundledModels.some(model => model.id === newId)).toBe(false);
			let fetches = 0;
			const modelsDev = {
				...zaiFallback(),
				fetch: async () => {
					fetches++;
					return {
						zai: {
							models: {
								[newId]: rawModel(newId, {
									name: "GLM Experimental Probe",
									limit: { context: 1_000_000, output: 131_072 },
									modalities: { input: ["text", "image"], output: ["text"] },
								}),
								[bundled.id]: rawModel(bundled.id, {
									name: "Untrusted remote override",
									tool_call: false,
									reasoning: false,
									limit: { context: 1, output: 1 },
								}),
							},
						},
					};
				},
			};
			const options = {
				providerId: "zai" as const,
				cacheDbPath: path.join(dir, "models.db"),
				staticModels: bundledModels,
				modelsDev,
			};

			const online = await resolveProviderModels(options, "online");
			expect(online).toMatchObject({ stale: false, source: "models.dev" });
			expect(online.updatedAt).toBeNumber();
			expect(online.models.find(model => model.id === bundled.id)).toMatchObject({
				name: bundled.name,
				contextWindow: bundled.contextWindow,
				maxTokens: bundled.maxTokens,
				reasoning: bundled.reasoning,
				input: bundled.input,
			});
			expect(online.models.find(model => model.id === newId)).toMatchObject({
				api: "anthropic-messages",
				baseUrl: "https://api.z.ai/api/anthropic",
				contextWindow: 1_000_000,
				maxTokens: 131_072,
				reasoning: true,
				input: ["text", "image"],
			});

			const cached = await resolveProviderModels(options, "online-if-uncached");
			expect(cached).toMatchObject({ stale: false, source: "cache", updatedAt: online.updatedAt });
			expect(cached.models.some(model => model.id === newId)).toBe(true);

			const unavailable = async () => {
				throw new Error("models.dev unavailable");
			};
			const staleFallback = await resolveProviderModels(
				{ ...options, now: () => Date.now() + 3 * 60 * 60 * 1000, modelsDev: { ...modelsDev, fetch: unavailable } },
				"online",
			);
			expect(staleFallback).toMatchObject({ stale: true, source: "cache", updatedAt: online.updatedAt });
			expect(staleFallback.models.some(model => model.id === newId)).toBe(true);
			expect(fetches).toBe(1);
		});
	});

	test.each([
		["zai", "glm-5.2[1m]", "glm-5.3-flash", "@ai-sdk/anthropic"],
		["amazon-bedrock", "openai.gpt-5.4", "openai.gpt-oss-120b", "@ai-sdk/openai-compatible"],
	] as const)(
		"filters %s generation-rejected rows before runtime resolution and caching",
		async (providerId, invalidId, validId, npm) => {
			await withTempDir(async dir => {
				const fallback = modelsDevCatalogFallback(providerId);
				if (!fallback) throw new Error(`${providerId} did not configure a models.dev fallback`);
				const options = {
					providerId,
					cacheDbPath: path.join(dir, "models.db"),
					staticModels: [],
					modelsDev: {
						...fallback,
						fetch: async () => ({
							[providerId]: {
								models: {
									[invalidId]: rawModel(invalidId, { provider: { npm } }),
									[validId]: rawModel(validId, { provider: { npm } }),
								},
							},
						}),
					},
				};
				for (const strategy of ["online", "offline"] as const) {
					const resolved = ids((await resolveProviderModels(options, strategy)).models);
					expect(resolved).not.toContain(invalidId);
					expect(resolved).toContain(validId);
				}
			});
		},
	);

	test("keeps upgraded bundled metadata authoritative over an older same-id cache row", async () => {
		await withTempDir(async dir => {
			const bundled = zaiBundled();
			const cacheDbPath = path.join(dir, "models.db");
			const staticV1 = { ...bundled, name: "Bundled before upgrade" };
			const override = { ...staticV1, name: "Untrusted cached override", contextWindow: 1, maxTokens: 1 };
			const legacy = legacyModelsDev([override]);
			const seeded = await resolveProviderModels(
				{ providerId: "zai" as const, cacheDbPath, staticModels: [staticV1], modelsDev: legacy },
				"online",
			);
			expect(seeded.models.find(model => model.id === bundled.id)).toMatchObject({
				name: override.name,
				contextWindow: 1,
				maxTokens: 1,
			});

			const staticV2 = { ...bundled, name: "Bundled after upgrade", contextWindow: 1_000_001, maxTokens: 131_073 };
			const offline = async () => {
				throw new Error("offline");
			};
			const upgraded = await resolveProviderModels(
				{
					providerId: "zai" as const,
					cacheDbPath,
					staticModels: [staticV2],
					modelsDev: { ...legacy, additiveOnly: true, fetch: offline },
				},
				"offline",
			);
			expect(upgraded.models.find(model => model.id === bundled.id)).toMatchObject({
				name: staticV2.name,
				contextWindow: staticV2.contextWindow,
				maxTokens: staticV2.maxTokens,
			});
			expect(upgraded.source).toBe("bundled");
			expect(upgraded.updatedAt).toBeUndefined();
		});
	});

	test("sanitizes a fresh matching cache when additive mode is enabled", async () => {
		await withTempDir(async dir => {
			const bundled = zaiBundled();
			const base = { providerId: "zai" as const, cacheDbPath: path.join(dir, "models.db"), staticModels: [bundled] };
			const legacy = legacyModelsDev([
				{ ...bundled, name: "Untrusted cached override", contextWindow: 1, maxTokens: 1 },
			]);
			await resolveProviderModels({ ...base, modelsDev: legacy }, "online");

			let additiveFetches = 0;
			const resolved = await resolveProviderModels(
				{
					...base,
					modelsDev: {
						...legacy,
						additiveOnly: true,
						fetch: async () => {
							additiveFetches++;
							return [];
						},
					},
				},
				"online-if-uncached",
			);
			expect(additiveFetches).toBe(0);
			expect(resolved.models.find(model => model.id === bundled.id)).toMatchObject({
				name: bundled.name,
				contextWindow: bundled.contextWindow,
				maxTokens: bundled.maxTokens,
			});
			expect(resolved.source).toBe("bundled");
			expect(resolved.updatedAt).toBeUndefined();
		});
	});

	test("sanitizes an authoritative resolver's fallback cache when additive mode is enabled", async () => {
		await withTempDir(async dir => {
			const bundled = zaiBundled();
			const legacyOptions = {
				providerId: "zai" as const,
				cacheDbPath: path.join(dir, "models.db"),
				staticModels: [bundled],
				dynamicModelsAuthoritative: true,
				// The authoritative endpoint fails, so the snapshot is the non-authoritative models.dev merge
				// carrying the override.
				fetchDynamicModels: async () => {
					throw new Error("endpoint down");
				},
				modelsDev: legacyModelsDev([
					{ ...bundled, name: "Untrusted cached override", contextWindow: 1, maxTokens: 1 },
				]),
			};
			await resolveProviderModels(legacyOptions, "online");
			const additiveOptions = { ...legacyOptions, modelsDev: { ...legacyOptions.modelsDev, additiveOnly: true } };
			for (const strategy of ["online-if-uncached", "offline"] as const) {
				const resolved = await resolveProviderModels(additiveOptions, strategy);
				expect(resolved.models.find(model => model.id === bundled.id)).toMatchObject({
					name: bundled.name,
					contextWindow: bundled.contextWindow,
					maxTokens: bundled.maxTokens,
				});
			}
		});
	});

	test("retains one source's cached slice when the other source refreshes", async () => {
		await withTempDir(async dir => {
			const existing = zaiBundled();
			const sharedModel = { ...existing, id: "shared-only", name: "Shared only", requestModelId: undefined };
			let endpointModel = { ...existing, id: "endpoint-only", name: "Endpoint v1", requestModelId: undefined };
			let sharedCatalogAvailable = true;
			const options = {
				providerId: "zai" as const,
				cacheDbPath: path.join(dir, "models.db"),
				staticModels: [existing],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => {
						if (!sharedCatalogAvailable) throw new Error("models.dev unavailable");
						return [sharedModel];
					},
					map: (payload: (typeof sharedModel)[]) => payload,
				},
				fetchDynamicModels: async () => [endpointModel],
			};
			const expected = [existing.id, "shared-only", "endpoint-only"].sort();
			expect(ids((await resolveProviderModels(options, "online")).models)).toEqual(expected);

			sharedCatalogAvailable = false;
			endpointModel = { ...endpointModel, name: "Endpoint v2" };
			const partial = await resolveProviderModels(options, "online");
			expect(ids(partial.models)).toEqual(expected);
			expect(partial.models.find(model => model.id === "endpoint-only")?.name).toBe("Endpoint v2");
			expect(partial).toMatchObject({ source: "provider", stale: true });

			const cached = await resolveProviderModels(options, "offline");
			expect(ids(cached.models)).toEqual(expected);
			expect(cached.stale).toBe(true);
		});
	});

	test("isolates conditional catalog sessions by fetch context", async () => {
		const counts = { first: 0, second: 0 };
		const sourceFetch =
			(source: "first" | "second"): FetchImpl =>
			async () => {
				counts[source]++;
				return Response.json({ source }, { headers: { etag: `"${source}"` } });
			};
		const [first, second] = await Promise.all([
			fetchWellKnownModels(sourceFetch("first")),
			fetchWellKnownModels(sourceFetch("second")),
		]);
		expect(first).toEqual({ source: "first" });
		expect(second).toEqual({ source: "second" });
		expect(counts).toEqual({ first: 1, second: 1 });
	});

	test("reports a stale cache when conditional catalog revalidation fails", async () => {
		await withTempDir(async dir => {
			let catalogAvailable = true;
			let fetches = 0;
			const fallback = zaiFallback(async () => {
				fetches++;
				if (!catalogAvailable) throw new Error("models.dev unavailable");
				return Response.json(
					{
						zai: {
							models: {
								"shared-only": rawModel("shared-only", {
									reasoning: false,
									limit: { context: 128_000, output: 8_192 },
								}),
							},
						},
					},
					{ headers: { etag: '"catalog-v1"' } },
				);
			});
			const options = {
				providerId: "zai" as const,
				cacheDbPath: path.join(dir, "models.db"),
				staticModels: getBundledModels("zai"),
				modelsDev: fallback,
			};

			const initial = await resolveProviderModels(options, "online");
			expect(initial).toMatchObject({ source: "models.dev", stale: false });
			expect(ids(initial.models)).toContain("shared-only");

			catalogAvailable = false;
			const failed = await resolveProviderModels(options, "online");
			expect(failed).toMatchObject({ source: "cache", stale: true, updatedAt: initial.updatedAt });
			expect(ids(failed.models)).toContain("shared-only");
			expect(fetches).toBe(2);
		});
	});

	test("applies subscriber deadlines without aborting a joined catalog request", async () => {
		let aborted = false;
		let fetches = 0;
		const transport = Promise.withResolvers<Response>();
		const stalledFetch: FetchImpl = (_input, init) => {
			fetches++;
			const signal = init?.signal;
			if (!signal) throw new Error("catalog fetch did not receive an abort signal");
			const rejectAborted = () => {
				aborted = true;
				transport.reject(signal.reason);
			};
			if (signal.aborted) rejectAborted();
			else signal.addEventListener("abort", rejectAborted, { once: true });
			return transport.promise;
		};
		const shortRequest = zaiFallback(stalledFetch, 5).fetch();
		const longRequest = zaiFallback(stalledFetch, 5_000).fetch();
		await expect(shortRequest).rejects.toThrow(/timed out/i);
		expect(aborted).toBe(false);
		expect(fetches).toBe(1);

		const payload = { source: "shared-transport" };
		transport.resolve(Response.json(payload));
		expect(await longRequest).toEqual(payload);
		expect(aborted).toBe(false);
	});
});

describe("OpenCode provider discovery", () => {
	test("seeds exactly one Zen Jev judge row beside the served roster", async () => {
		const sol = { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", context_length: 400_000 };
		const { specs } = await discover("opencode-zen", [sol]);
		expect(specs.map(spec => buildModel(spec)).filter(model => model.id === "jev-1.13")).toEqual([
			expect.objectContaining({
				name: "Jev 1.13",
				api: "typesafe",
				baseUrl: `${ZEN}/systemone`,
				kind: "judge",
				cost: expect.objectContaining({ input: 0.042, output: 0 }),
			}),
		]);
		const proxied = await discover(
			"opencode-zen",
			[sol, { id: "jev-1.13", name: "Jev 1.13", context_length: 32_000 }],
			{
				baseUrl: "https://proxy.example/zen/v1",
			},
		);
		const jevRows = proxied.specs.map(spec => buildModel(spec)).filter(model => model.id === "jev-1.13");
		expect(jevRows).toHaveLength(1);
		expect(jevRows[0]).toMatchObject({
			api: "typesafe",
			kind: "judge",
			baseUrl: "https://proxy.example/zen/systemone",
		});
	});

	test("routes Go's free Jev judge to the Console System One endpoint, not the Go gateway", async () => {
		for (const baseUrl of [undefined, "https://proxy.example/go/v1"]) {
			const { byId } = await discover("opencode-go", [{ id: "kimi-k3", name: "Kimi K3", context_length: 262_144 }], {
				baseUrl,
			});
			expect(buildModel(byId.get("jev-1.13-free")!)).toMatchObject({
				api: "typesafe",
				baseUrl: "https://opencode.ai/inference/systemone",
				kind: "judge",
				cost: { input: 0, output: 0 },
			});
		}
	});

	test("routes Zen decision models to System One judges instead of chat", async () => {
		const { specs } = await discover("opencode-zen", [
			{ id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
			{ id: "jev-1.14", name: "Jev 1.14", type: "decision" },
			{ id: "decision-next", name: "Decision Next", type: "decision" },
		]);
		const models = specs.map(spec => buildModel(spec));
		const judge = { api: "typesafe", baseUrl: `${ZEN}/systemone`, kind: "judge" };
		expect(models.filter(model => model.id === "jev-1.14")).toEqual([
			expect.objectContaining({ ...judge, cost: expect.objectContaining({ input: 0.042 }) }),
		]);
		expect(models.find(model => model.id === "decision-next")).toMatchObject({ ...judge, name: "Decision Next" });
		expect(models.find(model => model.id === "gpt-5.6-sol")?.kind).not.toBe("judge");
	});

	test("returns null from a failed Zen discovery instead of the jev seed alone", async () => {
		const options = opencodeZenModelManagerOptions({
			apiKey: "user_test",
			fetch: async () => new Response("unavailable", { status: 503 }),
		});
		expect(await options.fetchDynamicModels?.()).toBeNull();
	});

	/** Seeds a cache under a binary that predates the drop-listed `id`, then refreshes it under the current one. */
	async function upgradeCache(
		dir: string,
		id: string,
		priorRows: ModelSpec[],
		refresh: () => Promise<readonly ModelSpec[]>,
	) {
		const options = opencodeGoModelManagerOptions({
			apiKey: "go-account-key",
			fetch: async () => modelListResponse([id]),
		});
		const cacheDbPath = path.join(dir, "models.db");
		const priorDropIds = options.dropCachedModelIdsOnStaticMismatch?.filter(dropped => dropped !== id);
		const base = { ...options, cacheDbPath, modelsDev: undefined };
		await resolveProviderModels(
			{ ...base, dropCachedModelIdsOnStaticMismatch: priorDropIds, fetchDynamicModels: async () => priorRows },
			"online",
		);
		let fetches = 0;
		const fetchDynamicModels = async () => {
			fetches++;
			return refresh();
		};
		return {
			options,
			cacheDbPath,
			upgrade: async () => ({
				result: await resolveProviderModels({ ...base, fetchDynamicModels }, "online-if-uncached"),
				fetches,
			}),
		};
	}

	test("invalidates cached GLM-5.3 Flash effort metadata on upgrade (issue #9960)", async () => {
		await withTempDir(async dir => {
			// Multimodal: image input coexists with the effort ladder (`glm.vision` matches only the `…v` shape).
			const flash = modelSpec("glm-5.3-flash", "openai-completions", "opencode-go", {
				name: "GLM-5.3-Flash",
				baseUrl: "https://opencode.ai/zen/go/v1",
				thinking: {
					mode: "effort",
					efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
				},
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 131_072,
			});
			const { options, cacheDbPath, upgrade } = await upgradeCache(dir, flash.id, [flash], async () => [flash]);
			const cacheProviderId = options.cacheProviderId!;
			const prior = readModelCache(cacheProviderId, Number.POSITIVE_INFINITY, Date.now, cacheDbPath)!;
			// Rebuild under the pre-fix identity, persisted with the prior migration-policy fingerprint.
			const staleFlash = { ...buildModel({ ...flash, id: "glm-5.2-flash" }), id: flash.id, name: flash.name };
			writeModelCache(cacheProviderId, prior.updatedAt, [staleFlash], true, prior.staticFingerprint, cacheDbPath);

			const { result, fetches } = await upgrade();
			const upgraded = result.models.find(model => model.id === flash.id);
			expect(fetches).toBe(1);
			expect(upgraded?.input).toEqual(["text", "image"]);
			expect(upgraded?.thinking).toEqual({
				mode: "effort",
				efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
				defaultLevel: Effort.Max,
				requiresEffort: true,
			});
		});
	});

	test("replaces a warm Savant Chat Completions cache with the native Responses route on upgrade (#22008)", async () => {
		await withTempDir(async dir => {
			const id = "subq-savant-1.4-free";
			const { specs } = await discover("opencode-go", [id]);
			const stale = modelSpec(id, "openai-completions", "opencode-go", { baseUrl: GO_V1 });
			const { options, cacheDbPath, upgrade } = await upgradeCache(dir, id, [stale], async () => specs);

			const offline = await resolveProviderModels({ ...options, cacheDbPath }, "offline");
			expect(offline.models.find(model => model.id === id)).toMatchObject({
				api: "openai-responses",
				baseUrl: GO_V1,
			});

			const { result, fetches } = await upgrade();
			expect(fetches).toBe(1);
			expect(result.models.find(model => model.id === id)).toMatchObject({
				api: "openai-responses",
				baseUrl: GO_V1,
			});
		});
	});

	test("replaces a cached $0 Go Flash alias with the reviewed rate card on upgrade (#15357)", async () => {
		await withTempDir(async dir => {
			// The alias row carries the gateway defaults, under the older binary's cache identity.
			const gatewayDefaults = modelSpec("deepseek-flash", "openai-completions", "opencode-go", {
				baseUrl: "https://opencode.ai/zen/go/v1",
				reasoning: false,
				contextWindow: null,
				maxTokens: null,
			});
			const live = gateway("opencode-go", ["deepseek-flash"], { apiKey: "go-account-key" });
			const { upgrade } = await upgradeCache(
				dir,
				"deepseek-flash",
				[gatewayDefaults],
				async () => (await live.fetchDynamicModels?.()) ?? [],
			);
			const { result, fetches } = await upgrade();
			const alias = result.models.find(model => model.id === "deepseek-flash")!;
			expect(fetches).toBe(1);
			expect(alias.cost).toMatchObject({ input: 0.15, output: 0.6, cacheRead: 0.003 });
			expect(alias.contextWindow).toBe(1_000_000);
			expect(getSupportedEfforts(alias)).toEqual([Effort.Low, Effort.High, Effort.Max]);
		});
	});

	test("drops cached Gemini 3.7 Flash effort metadata but keeps bundled drop-listed rows when refresh fails (#10543)", async () => {
		await withTempDir(async dir => {
			const options = opencodeZenModelManagerOptions({ apiKey: "zen-account-key" });
			const bundledModels = getBundledModels("opencode-zen");
			const gemini = bundledModels.find(model => model.id === "gemini-3.7-flash")!;
			const pickle = bundledModels.find(model => model.id === "big-pickle")!;
			const staleGemini = {
				...gemini,
				thinking: { ...gemini.thinking!, efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
			};
			let fetches = 0;
			const managerOptions = {
				...options,
				staticModels: bundledModels,
				cacheDbPath: path.join(dir, "models.db"),
				modelsDev: undefined,
				fetchDynamicModels: async (): Promise<never> => {
					fetches++;
					throw new Error("offline");
				},
			};
			// A single-row cache and a multi-row authoritative cache, both written before the fix.
			for (const [rows, strategy] of [
				[[staleGemini], "online-if-uncached"],
				[[staleGemini, pickle], "online-if-uncached"],
				[[staleGemini, pickle], "offline"],
			] as const) {
				fetches = 0;
				writeModelCache(
					options.cacheProviderId!,
					Date.now(),
					[...rows],
					true,
					"merge-v3:pre-10543",
					managerOptions.cacheDbPath,
				);
				const resolved = await resolveProviderModels(managerOptions, strategy);
				expect(fetches).toBe(strategy === "offline" ? 0 : 1);
				expect(resolved.models.find(model => model.id === gemini.id)?.thinking?.efforts).toEqual([
					Effort.Low,
					Effort.Medium,
					Effort.High,
				]);
				if (rows.length === 2) expect(ids(resolved.models)).toContain("big-pickle");
			}
		});
	});

	// models.dev omits or mislabels these ids; the gateways serve them only at the routes below.
	const npmAnthropic: ModelsDevModel = { provider: { npm: "@ai-sdk/anthropic" }, tool_call: true };
	test.each([
		// Flash serves on /v1/responses, Pro fine on chat completions (verified 2026-08-08).
		["opencode-go", "deepseek-v4-flash", { tool_call: true }, "openai-responses", GO_V1],
		["opencode-go", "deepseek-v4-pro", { tool_call: true }, "openai-completions", GO_V1],
		// #8957, #10610: completions requests 500 on every turn.
		["opencode-go", "muse-spark-1.2", { tool_call: true }, "openai-responses", GO_V1],
		["opencode-go", "muse-spark-1.2-contributor", { tool_call: true }, "openai-responses", GO_V1],
		["opencode-go", "muse-spark-1.3-contributor", { tool_call: true }, "openai-responses", GO_V1],
		["opencode-zen", "muse-spark-1.3-contributor-free", { tool_call: true }, "openai-responses", ZEN_V1],
		// #17031
		["opencode-go", "gemini-4-argon", { tool_call: true }, "google-generative-ai", GO_V1],
		["opencode-go", "gemini-4-argon-contributor", { tool_call: true }, "google-generative-ai", GO_V1],
		// #15977
		[
			"opencode-zen",
			"gemini-4-hydrogen",
			{ tool_call: true, provider: { npm: "@ai-sdk/google" } },
			"google-generative-ai",
			"https://opencode.ai/inference/google/v1beta",
		],
		// stencil.so declares MiniMax M3 with `@ai-sdk/anthropic`, but the gateways serve it only at
		// /v1/chat/completions; the per-id override wins over the anthropic → /v1/messages rule.
		["opencode-zen", "minimax-m3", npmAnthropic, "openai-completions", ZEN_V1],
		["opencode-zen", "minimax-m3-free", npmAnthropic, "openai-completions", ZEN_V1],
		["opencode-go", "minimax-m3", npmAnthropic, "openai-completions", GO_V1],
		["opencode-go", "minimax-m3-free", npmAnthropic, "openai-completions", GO_V1],
	] as const)("%s resolves %s to %s", (provider, id, hint, api, baseUrl) => {
		expect(descriptor(provider)?.resolveApi?.(id, hint)).toEqual({ api, baseUrl });
	});

	test.each([
		// Gateway-only ids without bundled rows; pinned ids invalidate caches written before the pin.
		["opencode-go", "muse-spark-1.2", "openai-responses", GO_V1, true],
		["opencode-go", "muse-spark-1.2-contributor", "openai-responses", GO_V1, true],
		// Unbundled future Muse Spark revisions stay on /responses (#10610).
		["opencode-go", "muse-spark-1.4-contributor", "openai-responses", GO_V1, false],
		["opencode-zen", "muse-spark-1.4-contributor-free", "openai-responses", ZEN_V1, false],
		// #12359, #12030
		["opencode-go", "union-alpha", "anthropic-messages", "https://opencode.ai/inference/go", true],
		["opencode-zen", "union-alpha", "anthropic-messages", ZEN, true],
		["opencode-zen", "gpt-6-astra", "openai-responses", ZEN_V1, true],
		["opencode-zen", "minimax-m3-free", "openai-completions", ZEN_V1, false],
		["opencode-go", "minimax-m3", "openai-completions", GO_V1, false],
		// An unpinned id with a bundled reference keeps its route.
		["opencode-go", "kimi-k3", "openai-completions", undefined, false],
	] as const)("%s live discovery routes %s to %s", async (provider, id, api, baseUrl, dropListed) => {
		const { options, byId } = await discover(provider, [id]);
		expect(byId.get(id)).toMatchObject({ api, ...(baseUrl ? { baseUrl } : {}) });
		if (dropListed) expect(options.dropCachedModelIdsOnStaticMismatch).toContain(id);
	});

	test("posts Savant tool results directly to OpenCode Go Responses (#22008)", async () => {
		const id = "subq-savant-1.4-free";
		const { byId } = await discover("opencode-go", [id]);
		const model = buildModel(byId.get(id)!);
		const requests: Array<{ url: string; body: unknown }> = [];
		const response = await completeSimple(
			model,
			{
				messages: [
					{ role: "user", content: "Check the temperature", timestamp: 0 },
					{
						role: "assistant",
						api: model.api,
						provider: model.provider,
						model: model.id,
						content: [{ type: "toolCall", id: "call_temp|fc_temp", name: "temperature", arguments: {} }],
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { ...model.cost, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 1,
					},
					{
						role: "toolResult",
						toolCallId: "call_temp|fc_temp",
						toolName: "temperature",
						content: [{ type: "text", text: "15C" }],
						isError: false,
						timestamp: 2,
					},
				],
			},
			{
				apiKey: "test-key",
				fetch: async (input, init) => {
					requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
					const item = { type: "message", id: "msg_temp", role: "assistant" };
					const events = [
						{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
						{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
						{ type: "response.output_text.delta", delta: "15C" },
						{
							type: "response.output_item.done",
							item: { ...item, status: "completed", content: [{ type: "output_text", text: "15C" }] },
						},
						{
							type: "response.completed",
							response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
						},
					];
					return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
						headers: { "content-type": "text/event-stream" },
					});
				},
			},
		);
		expect(requests).toEqual([
			{
				url: `${GO_V1}/responses`,
				body: expect.objectContaining({
					model: id,
					input: expect.arrayContaining([
						expect.objectContaining({ type: "function_call", call_id: "call_temp", name: "temperature" }),
						{ type: "function_call_output", call_id: "call_temp", output: "15C" },
					]),
				}),
			},
		]);
		expect(response.stopReason).toBe("stop");
	});

	test("routes Go Argon and Zen Gemini 4 discovery to native Gemini with thinking levels (#17031, #15977)", async () => {
		const requested: string[] = [];
		const goOptions = opencodeGoModelManagerOptions({
			apiKey: "test-key",
			fetch: async input => {
				requested.push(String(input));
				return modelListResponse(["gemini-4-argon", "gemini-4-argon-contributor"]);
			},
		});
		const goSpecs = (await goOptions.fetchDynamicModels?.()) ?? [];
		expect(requested).toEqual([`${GO_V1}/models`]);
		for (const spec of goSpecs.filter(spec => spec.id.startsWith("gemini-4-argon"))) {
			expect(buildModel(spec)).toMatchObject({
				api: "google-generative-ai",
				baseUrl: GO_V1,
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_048_576,
				maxTokens: 65_536,
				thinking: { mode: "google-level", efforts: [Effort.Low, Effort.Medium, Effort.High], requiresEffort: true },
			});
			expect(goOptions.dropCachedModelIdsOnStaticMismatch).toContain(spec.id);
		}
		const zenEfforts: Record<string, string[]> = {
			"gemini-4-argon": ["low", "medium", "high"],
			"gemini-4-carbon": ["low", "medium", "high"],
			"gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
		};
		const zen = await discover("opencode-zen", Object.keys(zenEfforts));
		for (const id in zenEfforts) {
			const spec = zen.byId.get(id)!;
			expect(spec).toMatchObject({
				api: "google-generative-ai",
				baseUrl: "https://opencode.ai/inference/google/v1beta",
			});
			expect(buildModel(spec)).toMatchObject({
				reasoning: true,
				thinking: { mode: "google-level", efforts: zenEfforts[id] },
			});
			expect(zen.options.dropCachedModelIdsOnStaticMismatch).toContain(id);
		}
	});

	test("sends attribution headers on live gateway discovery", async () => {
		// The gateway requires x-opencode-session from 09/06; without omp's UA the request arrives as "Bun fetch".
		for (const make of Object.values(GATEWAYS)) {
			const seen: Headers[] = [];
			await make({
				apiKey: "test-key",
				fetch: async (_input, init) => {
					seen.push(new Headers(init?.headers));
					return modelListResponse(["muse-spark-1.4-contributor"]);
				},
			}).fetchDynamicModels?.();
			expect(seen).toHaveLength(1);
			expect(seen[0].get("user-agent")).toBe(USER_AGENT);
			expect(seen[0].get("x-opencode-session")?.length).toBeGreaterThan(0);
		}
	});

	test("routes gateway-first ids via sibling catalog and variant-base hints", async () => {
		// The Go gateway ships models before models.dev lists them under opencode-go (#8957). Without
		// same-provider metadata the mapper borrows the openai-responses route from the sibling Zen catalog or
		// the billing-variant base id — responses only, never anthropic-messages.
		const { byId } = await discover("opencode-go", [
			"gpt-5.5", // zen bundles it as openai-responses; absent from the go bundle
			"deepseek-v4-flash-free", // base id is pinned to responses on go
			"minimax-m2.5-free", // anthropic hints only -> must keep the completions default
			"brand-new-model", // no hint anywhere -> completions default
		]);
		expect(Object.fromEntries([...byId].map(([id, spec]) => [id, spec.api]))).toMatchObject({
			"gpt-5.5": "openai-responses",
			"deepseek-v4-flash-free": "openai-responses",
			"minimax-m2.5-free": "openai-completions",
			"brand-new-model": "openai-completions",
		});
	});

	test("enriches gateway-first ids from stencil without changing their route", async () => {
		await withTempDir(async dir => {
			const options = gateway("opencode-zen", ["brand-new-stencil-model"], { apiKey: "zen-account-key" });
			const modelsDev = options.modelsDev!;
			const catalog = {
				opencode: {
					models: {
						"brand-new-stencil-model": {
							id: "brand-new-stencil-model",
							name: "Gateway First Test Model",
							tool_call: true,
							reasoning: true,
							limit: { context: 1_000_000, output: 131_072 },
							modalities: { input: ["text", "image", "video"], output: ["text"] },
							provider: { npm: "@ai-sdk/anthropic" },
						},
					},
				},
			};
			const managerOptions = {
				...options,
				cacheDbPath: path.join(dir, "models.db"),
				modelsDev: { ...modelsDev, fetch: async () => catalog },
			};
			const limits = { contextWindow: 1_000_000, maxTokens: 131_072, reasoning: true };
			const online = await resolveProviderModels(managerOptions, "online");
			const model = online.models.find(candidate => candidate.id === "brand-new-stencil-model")!;
			expect(model).toMatchObject({
				name: "Gateway First Test Model",
				api: "openai-completions",
				baseUrl: ZEN_V1,
				input: ["text", "image"],
				...limits,
			});
			expect(getSupportedEfforts(model)).toEqual([
				Effort.Minimal,
				Effort.Low,
				Effort.Medium,
				Effort.High,
				Effort.XHigh,
			]);
			const cached = await resolveProviderModels(managerOptions, "online-if-uncached");
			expect(cached.models.find(candidate => candidate.id === model.id)).toMatchObject(limits);
		});
	});

	test("keeps the pruned authoritative Zen catalog across strategies, failed refreshes, and backoff", async () => {
		await withTempDir(async dir => {
			let fetchFails = false;
			const base = opencodeZenModelManagerOptions({
				apiKey: "free-account-key",
				fetch: async input => {
					if (fetchFails) throw new Error("offline");
					if (String(input).includes("catalog.stencil.so")) return Response.json({});
					return modelListResponse(LIVE_FREE_MODEL_IDS);
				},
			});
			const managerOptions = {
				...base,
				cacheDbPath: path.join(dir, "models.db"),
				modelsDev: base.modelsDev ? { ...base.modelsDev, additiveOnly: true } : undefined,
			};
			const expected = [...LIVE_FREE_MODEL_IDS, ...ZEN_SEED_IDS].sort();
			for (const strategy of ["online", "online-if-uncached", "offline"] as const) {
				const resolved = await resolveProviderModels(managerOptions, strategy);
				expect(resolved.stale, strategy).toBe(false);
				expect(ids(resolved.models)).toEqual(expected);
			}
			// A failed refresh re-persists the snapshot as non-authoritative so the short retry window applies;
			// that demotion must not drop the retention keeping the retired bundled Zen models out.
			fetchFails = true;
			const failed = await resolveProviderModels(managerOptions, "online");
			expect(failed.stale).toBe(true);
			expect(ids(failed.models)).toEqual(expected);
			for (const strategy of ["online-if-uncached", "offline", "online"] as const) {
				expect(ids((await resolveProviderModels(managerOptions, strategy)).models), strategy).toEqual(expected);
			}
		});
	});

	test("recovers muse-spark thinking levels from live OpenCode Go discovery", async () => {
		await withTempDir(async dir => {
			const options = gateway("opencode-go", ["muse-spark-1.2", "muse-spark-1.2-contributor"], {
				apiKey: "go-account-key",
			});
			const result = await resolveProviderModels(
				{ ...options, cacheDbPath: path.join(dir, "models.db") },
				"online-if-uncached",
			);
			for (const id of ["muse-spark-1.2", "muse-spark-1.2-contributor"]) {
				const model = result.models.find(item => item.id === id);
				expect(model).toMatchObject({
					api: "openai-responses",
					reasoning: true,
					thinking: { efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
				});
				expect(model?.thinking?.requiresEffort).toBeUndefined();
			}
		});
	});

	test("replaces stale bundled Zen models with each credential's live endpoint list", async () => {
		await withTempDir(async dir => {
			const resolveFor = async (apiKey: string, rows: readonly string[]) => {
				let fetches = 0;
				const options = opencodeZenModelManagerOptions({
					apiKey,
					fetch: async input => {
						if (String(input).includes("catalog.stencil.so")) return Response.json({});
						fetches++;
						return modelListResponse(rows);
					},
				});
				const result = await resolveProviderModels(
					{ ...options, cacheDbPath: path.join(dir, "models.db") },
					"online-if-uncached",
				);
				expect(result.stale).toBe(false);
				expect(ids(result.models)).toEqual([...rows, ...ZEN_SEED_IDS].sort());
				expect(fetches).toBe(1);
				return options.cacheProviderId;
			};
			const free = await resolveFor("free-account-key", LIVE_FREE_MODEL_IDS);
			const paid = await resolveFor("paid-account-key", LIVE_PAID_MODEL_IDS);
			expect(free).not.toBe(paid);
		});
	});

	test("hydrates the Go bare Flash alias like its V4.1 Flash sibling (#15357)", async () => {
		// The Go roster lists only ids; the sibling hydrates from its bundled row, the bare alias from the rule.
		const { byId } = await discover("opencode-go", ["deepseek-flash", "deepseek-v4.1-flash"], {
			apiKey: "go-account-key",
		});
		const alias = buildModel(byId.get("deepseek-flash")!);
		const sibling = buildModel(byId.get("deepseek-v4.1-flash")!);
		expect(alias).toMatchObject({
			cost: sibling.cost,
			contextWindow: sibling.contextWindow,
			maxTokens: sibling.maxTokens,
			reasoning: true,
		});
		expect(getSupportedEfforts(alias)).toEqual(getSupportedEfforts(sibling));
	});

	test("serves image input on the OpenCode Go DeepSeek Flash lanes", () => {
		// The deepseek class rule strips image input for the lineage; this gateway's Flash lanes accept image_url
		// (live gateway, 2026-09-11). The rule declares the modality as well as clearing the strip, because
		// discovery seeds `input: ["text"]` and the wire guard requires the declared modality.
		const discovered = (id: string) =>
			buildModel(
				modelSpec(id, "openai-completions", "opencode-go", {
					baseUrl: "https://opencode.ai/zen/go/v1",
					contextWindow: 1_048_576,
					maxTokens: 384_000,
				}),
			);
		for (const id of ["deepseek-flash", "deepseek-v4.1-flash"]) {
			const model = discovered(id);
			expect(model.input).toContain("image");
			expect(sendsImageInputOnWire(model)).toBe(true);
		}
		// The plain V4 Flash lane carries no such evidence and stays text-only.
		const plain = discovered("deepseek-v4-flash");
		expect(plain.input).toEqual(["text"]);
		expect(sendsImageInputOnWire(plain)).toBe(false);
	});
});

test("mergePreviousSnapshotModels drops retired and complete-seed providers' rows while restoring live ones", () => {
	// #10416: #309 split `opencode` into `opencode-go` / `opencode-zen`; legacy rows survived as previous-snapshot
	// zombies with no descriptor/auth path. CoralBricks' and Yolo-Auto's reviewed KDL seeds are their complete
	// fallback catalogs, so host-retired ids must not return either.
	const row = (provider: string, id: string) =>
		buildModel(modelSpec(id, "openai-completions", provider, { baseUrl: "https://fixture.invalid/v1" }));
	const merged = mergePreviousSnapshotModels(
		[],
		{
			opencode: { "legacy-opencode-model": row("opencode", "legacy-opencode-model") },
			coralbricks: { "retired-coral-model": row("coralbricks", "retired-coral-model") },
			"yolo-auto": { "retired-yolo-model": row("yolo-auto", "retired-yolo-model") },
			"fixture-provider": { "kept-fallback-model": row("fixture-provider", "kept-fallback-model") },
		},
		new Set(),
	);
	expect(merged.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture-provider/kept-fallback-model"]);
});
