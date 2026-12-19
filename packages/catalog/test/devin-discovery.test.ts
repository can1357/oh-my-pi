import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-utils";
// Import from source, not the package specifier: the workspace `node_modules`
// copy resolves to the primary checkout, not this worktree.
import { buildModel } from "../src/build";
import { providerEntry, seedModels } from "../src/compat/providers";
import { fetchDevinModels } from "../src/discovery/devin";
import {
	type ClientModelConfig,
	ClientModelConfigSchema,
	DisplayOption,
	GetCliModelConfigsRequestSchema,
	GetCliModelConfigsResponseSchema,
	type Metadata,
	ModelDimensionKind,
	ModelDimensionSchema,
	ModelFamilyMetadataEntrySchema,
	ModelFamilyMetadataSchema,
	ModelFamilyMetadataValueSchema,
	ModelFeaturesSchema,
	ModelInfoSchema,
} from "../src/discovery/devin-proto";
import { create, fromBinary, toBinary } from "../src/discovery/protobuf";
import { Effort } from "../src/effort";
import { readModelCache, retainModelCacheConnection, writeModelCache } from "../src/model-cache";
import { resolveProviderModels } from "../src/model-manager";
import { calculateUncachedInputCost, getEffectiveTokenCost, getTimeBasedPricingPeriod } from "../src/models";
import { devinModelManagerOptions } from "../src/provider-models/special";
import type { ModelCost, ModelSpec, ThinkingConfig } from "../src/types";
import { card, modelSpec } from "./helpers/tcatalog2";

/** `DISPLAY_OPTION_INTERNAL_DEFAULT`, absent from the vendored descriptor's enum. */
const DISPLAY_OPTION_INTERNAL_DEFAULT = 6 as DisplayOption;
/** `DISPLAY_OPTION_NORMAL`: the visible slot used beside `UNSPECIFIED`. */
const DISPLAY_OPTION_NORMAL = 8 as DisplayOption;
/** Unprefixed Devin session token, as OMP's own Devin login stores it. */
const SESSION_TOKEN = "header.payload.signature";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

type DevinSpec = ModelSpec<"devin-agent">;

interface ConfigInit {
	uid: string;
	label?: string;
	disabled?: boolean;
	displayOption?: DisplayOption;
	isModelRouter?: boolean;
	/** Non-empty marks a harness-backed composite, not an AssignModel slot. */
	harnessUids?: string[];
	/** `ClientModelConfig.maxTokens` — the context window. */
	contextWindow?: number;
	/** `ModelInfo.maxTokens` — where current catalogs carry the context window. */
	modelInfoContextWindow?: number;
	maxOutputTokens?: number;
	features?: {
		supportsThinking?: boolean;
		supportsToolCalls?: boolean;
		supportsParallelToolCalls?: boolean;
		supportsImages?: boolean;
	};
	supportsImages?: boolean;
	/** `[label, value]` cost cards per 1M tokens; a `Sidekick` entry is the untyped component separator. */
	dimensions?: readonly (readonly [string, number])[];
	/** `modelFamilyMetadata.modelFamilyLabel`. */
	family?: string;
	/** `Reasoning Effort` entry name; omitted means the family has no effort axis. */
	effort?: string;
	effortOrder?: number;
	/** Boolean axes: `true` -> order 1 under the first name, `false` -> order 0 under the second. */
	fast?: boolean;
	thinking?: boolean;
	oneMillionContext?: boolean;
	isDefault?: boolean;
	/** Emit no `modelInfo` at all — the pre-`modelFeatures` config shape. */
	omitModelInfo?: boolean;
	description?: string;
	isNew?: boolean;
	isBeta?: boolean;
	isRecommended?: boolean;
}

const BOOLEAN_AXES = [
	["fast", "Fast Mode", "Fast", "Standard"],
	["thinking", "Thinking", "Thinking", "No Thinking"],
	["oneMillionContext", "1M Context", "1M Context", "Standard Context"],
] as const;

function config(init: ConfigInit): ClientModelConfig {
	const entry = (key: string, name: string, order: number) =>
		create(ModelFamilyMetadataEntrySchema, { key, value: create(ModelFamilyMetadataValueSchema, { name, order }) });
	const entries = init.effort === undefined ? [] : [entry("Reasoning Effort", init.effort, init.effortOrder ?? 0)];
	for (const [field, key, on, off] of BOOLEAN_AXES) {
		const value = init[field];
		if (value !== undefined) entries.push(entry(key, value ? on : off, value ? 1 : 0));
	}
	return create(ClientModelConfigSchema, {
		label: init.label ?? init.uid,
		modelUid: init.uid,
		disabled: init.disabled ?? false,
		supportsImages: init.supportsImages ?? false,
		maxTokens: init.contextWindow ?? 200_000,
		isDefaultModelInFamily: init.isDefault ?? false,
		description: init.description,
		isNew: init.isNew ?? false,
		isBeta: init.isBeta ?? false,
		isRecommended: init.isRecommended ?? false,
		modelDimensions: (init.dimensions ?? []).map(([label, value]) =>
			create(ModelDimensionSchema, {
				label,
				value,
				denominator: "1M tokens",
				kind: label === "Sidekick" ? ModelDimensionKind.UNSPECIFIED : ModelDimensionKind.COST,
			}),
		),
		...(init.family === undefined
			? {}
			: { modelFamilyMetadata: create(ModelFamilyMetadataSchema, { modelFamilyLabel: init.family, entries }) }),
		...(init.omitModelInfo
			? {}
			: {
					modelInfo: create(ModelInfoSchema, {
						modelUid: init.uid,
						displayOption: init.displayOption ?? DisplayOption.UNSPECIFIED,
						maxOutputTokens: init.maxOutputTokens ?? 64_000,
						maxTokens: init.modelInfoContextWindow ?? 0,
						isModelRouter: init.isModelRouter ?? false,
						harnessUids: init.harnessUids ?? [],
						...(init.features ? { modelFeatures: create(ModelFeaturesSchema, init.features) } : {}),
					}),
				}),
	});
}

/** One family lane of `<prefix>-<effort>` members (`uids` overrides), with the server's default effort marked. */
function tiers(
	family: string,
	prefix: string,
	efforts: readonly string[],
	defaultEffort: string,
	{ uids = {}, suffix = "" }: { uids?: Record<string, string>; suffix?: string } = {},
): ClientModelConfig[] {
	return efforts.map((effort, index) =>
		config({
			uid: uids[effort] ?? `${prefix}-${effort.toLowerCase().replace(/ /g, "")}${suffix}`,
			label: `${family} (${effort})`,
			family,
			effort,
			effortOrder: index,
			fast: suffix === "-fast",
			isDefault: effort === defaultEffort,
			displayOption: DISPLAY_OPTION_NORMAL,
			contextWindow: 400_000,
		}),
	);
}

const catalogResponse = (configs: readonly ClientModelConfig[]) =>
	new Response(
		toBinary(
			GetCliModelConfigsResponseSchema,
			create(GetCliModelConfigsResponseSchema, { clientModelConfigs: [...configs] }),
		),
		{ status: 200, headers: { "content-type": "application/proto" } },
	);

const requestMetadataOf = (init?: RequestInit) =>
	fromBinary(GetCliModelConfigsRequestSchema, new Uint8Array(init?.body as Uint8Array)).metadata;

/** Discovers the given configs, recording each request's metadata. */
async function discover(configs: readonly ClientModelConfig[], apiKey = SESSION_TOKEN) {
	const requests: (Metadata | undefined)[] = [];
	const models = await fetchDevinModels({
		apiKey,
		fetch: async (_input, init) => {
			requests.push(requestMetadataOf(init));
			return catalogResponse(configs);
		},
	});
	return { models, requests };
}

const sonnetLane = (thinking: boolean, oneMillionContext: boolean) =>
	config({
		uid: `claude-sonnet-4-6${thinking ? "-thinking" : ""}${oneMillionContext ? "-1m" : ""}`,
		label: `Claude Sonnet 4.6${thinking ? " Thinking" : ""}${oneMillionContext ? " 1M" : ""}`,
		family: "Claude Sonnet 4.6",
		effort: "High",
		effortOrder: 3,
		thinking,
		oneMillionContext,
		contextWindow: oneMillionContext ? 1_000_000 : 200_000,
		isDefault: thinking,
	});

const fusion = (uid: string, dimensions: ConfigInit["dimensions"]) =>
	config({ uid, displayOption: DisplayOption.MODEL_ROUTER, isModelRouter: true, harnessUids: ["fusion"], dimensions });

const FIXTURE_CONFIGS: readonly ClientModelConfig[] = [
	// Live-shaped server families; SWE-1.7 Lightning's `Max` tier is served by the bare family uid.
	...tiers("Gemini 3.7 Flash", "gemini-3-7-flash", ["Minimal", "Low", "Medium", "High"], "Medium"),
	...tiers("SWE-1.7 Lightning", "swe-1-7-lightning", ["Medium", "Max"], "Medium", {
		uids: { Max: "swe-1-7-lightning" },
	}),
	...tiers("Grok 4.6", "grok-4-6", ["Low", "Medium", "High", "XHigh"], "Medium"),
	...tiers("DeepSeek V4 Flash", "deepseek-v4-flash", ["Low", "High", "Max"], "High"),
	...tiers("Nemotron 3 Ultra", "nemotron-3-ultra", ["None", "Medium", "High"], "High"),
	// Fast Mode split: two lanes over one family label, each with its own default.
	...tiers("Claude Opus 5", "claude-opus-5", ["Medium", "High"], "Medium"),
	...tiers("Claude Opus 5", "claude-opus-5", ["Medium", "High"], "High", { suffix: "-fast" }),
	// Thinking and context are independent native axes: an off/high effort pair on standard and 1M lanes.
	sonnetLane(false, false),
	sonnetLane(true, false),
	sonnetLane(false, true),
	sonnetLane(true, true),
	// A family the static fallback table has never heard of: only `modelFamilyMetadata` can collapse it.
	...tiers("Mercury 9.1 Ion", "mercury-9-1-ion", ["Low", "High", "X High"], "High"),
	// Server-side router: standalone, no metadata of its own.
	config({
		uid: "adaptive",
		label: "Adaptive",
		displayOption: DisplayOption.MODEL_ROUTER,
		isModelRouter: true,
		contextWindow: 0,
		maxOutputTokens: 0,
		family: "Adaptive",
		effort: "Medium",
	}),
	// Harness-backed composite: its dimensions flatten the composite card plus each component's card
	// behind `Sidekick` markers; only the headline card is priced.
	fusion("fusion", [
		["Input", 10],
		["Cached input", 0.25],
		["Output", 50],
		["Sidekick", 0],
		["Input", 3],
		["Cached input", 0.3],
		["Output", 15],
	]),
	// Sparse headline card: a repeated-label heuristic would take the component's cache rate.
	fusion("fusion-sparse", [
		["Input", 10],
		["Output", 50],
		["Sidekick", 0],
		["Cached input", 0.3],
		["Input", 3],
	]),
	// Internal display slots: requested so the server reveals them, never exposed.
	config({ uid: "quick-review-internal", displayOption: DisplayOption.QUICK_REVIEW }),
	config({ uid: "internal-default", displayOption: DISPLAY_OPTION_INTERNAL_DEFAULT }),
	config({ uid: "retired-model", disabled: true }),
	// Metadata normalization probes.
	config({
		uid: "long-output",
		contextWindow: 1_000_000,
		maxOutputTokens: 128_000,
		features: { supportsThinking: true, supportsToolCalls: true },
	}),
	config({ uid: "info-context", contextWindow: 0, modelInfoContextWindow: 1_048_576 }),
	config({
		uid: "priced-model",
		features: {
			supportsThinking: false,
			supportsToolCalls: true,
			supportsParallelToolCalls: true,
			supportsImages: true,
		},
		dimensions: [
			["Input", 1.25],
			["Cached input", 0.1],
			["Output", 10],
		],
	}),
	// Features present and authoritative: the effort-flavored label loses.
	config({ uid: "label-says-high", label: "Label Says High", features: { supportsThinking: false } }),
	// No `modelInfo`: the label heuristic is the only signal left.
	config({ uid: "legacy-thinking", label: "Legacy Model (Thinking)", omitModelInfo: true, supportsImages: true }),
	config({ uid: "legacy-plain", label: "Legacy Model", omitModelInfo: true }),
	// Family metadata with no effort axis: nothing to route, stays standalone.
	config({ uid: "solo-wire-uid", label: "Solo Family", family: "Solo Family", fast: false }),
	config({
		uid: "badged-model",
		description: "  Frontier coding model.  ",
		isNew: true,
		isBeta: true,
		isRecommended: true,
	}),
	// SWE-1.6 lanes advertise `supports_images` while the backend drops `ChatMessagePrompt.images` (#6072).
	config({
		uid: "swe-1-6",
		label: "SWE-1.6",
		features: { supportsThinking: true, supportsToolCalls: true, supportsImages: true },
	}),
	config({ uid: "swe-1-6-fast", label: "SWE-1.6 Fast", features: { supportsToolCalls: true, supportsImages: true } }),
];

let models: DevinSpec[];
let requestMetadata: Metadata | undefined;

beforeAll(async () => {
	const fixture = await discover(FIXTURE_CONFIGS);
	if (!fixture.models) throw new Error("expected the fixture transport to yield devin models");
	models = fixture.models;
	requestMetadata = fixture.requests[0];
});

function model(id: string): DevinSpec {
	const found = models.find(entry => entry.id === id);
	if (!found) throw new Error(`missing devin model ${id}; got ${models.map(entry => entry.id).join(", ")}`);
	return found;
}

const thinking = (id: string): ThinkingConfig => model(id).thinking!;

describe("devin native discovery request", () => {
	it("announces the native chisel client and every supported display slot", () => {
		expect(requestMetadata).toMatchObject({
			ideName: "chisel",
			ideVersion: "0.0.0-dev",
			extensionName: "chisel",
			extensionVersion: "0.0.0-dev",
			locale: "en",
			os: process.platform === "win32" ? "windows" : process.platform,
			supportedModelDisplays: [
				DisplayOption.MODEL_ROUTER,
				DisplayOption.QUICK_REVIEW,
				DISPLAY_OPTION_INTERNAL_DEFAULT,
				7 as DisplayOption,
				DISPLAY_OPTION_NORMAL,
			],
			apiKey: `devin-session-token$${SESSION_TOKEN}`,
		});
	});

	it("sends legacy Windsurf keys bare and never doubles the session-token prefix", async () => {
		// The Devin CLI sends stored keys verbatim: legacy `sk-ws-` keys are rejected with the prefix.
		for (const key of ["sk-ws-01-legacy", `devin-session-token$${SESSION_TOKEN}`]) {
			const { models, requests } = await discover([config({ uid: "swe-2-high" })], key);
			expect(models).not.toBeNull();
			expect(requests.map(request => request?.apiKey)).toEqual([key]);
		}
	});

	it("makes one native request and keeps the seed when it yields only seed models", async () => {
		// A seed-only answer is a real catalog, not a signal to retry under another client identity.
		const { models, requests } = await discover(
			[config({ uid: "swe-1-6" }), config({ uid: "swe-1-6-fast" })],
			"sk-ws-01-legacy",
		);
		expect(models?.map(entry => entry.id)).toEqual(["swe-1-6"]);
		expect(requests.map(request => request?.ideName)).toEqual(["chisel"]);
	});

	it.each([
		["an empty-but-200 catalog", []],
		["a catalog with no usable configs", [config({ uid: "disabled", disabled: true })]],
	])("treats %s as failed discovery so the seed survives", async (_label, configs) => {
		expect((await discover(configs)).models).toBeNull();
	});

	describe("default request timeout", () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		// `GetCliModelConfigs` routinely takes 7-15s before sending headers; a shorter default
		// silently drops discovery back to the seed models.
		function slowCatalog() {
			let signal: AbortSignal | undefined;
			const headers = Promise.withResolvers<Response>();
			const fetch: FetchImpl = (_input, init) => {
				signal = init?.signal ?? undefined;
				signal?.addEventListener("abort", () => headers.reject(signal?.reason));
				return headers.promise;
			};
			vi.useFakeTimers();
			const pending = fetchDevinModels({ apiKey: SESSION_TOKEN, fetch });
			return {
				pending,
				aborted: () => signal?.aborted,
				respond: () => headers.resolve(catalogResponse([config({ uid: "swe-1-6" })])),
			};
		}

		it("keeps waiting for a catalog whose headers arrive after 5s", async () => {
			const catalog = slowCatalog();
			vi.advanceTimersByTime(14_999);
			expect(catalog.aborted()).toBe(false);
			catalog.respond();
			expect((await catalog.pending)?.map(entry => entry.id)).toEqual(["swe-1-6"]);
		});

		it("gives up at 15s and reports failed discovery", async () => {
			const catalog = slowCatalog();
			vi.advanceTimersByTime(15_000);
			expect(catalog.aborted()).toBe(true);
			expect(await catalog.pending).toBeNull();
		});
	});
});

describe("devin native display filtering", () => {
	it("drops disabled configs and the internal display slots", () => {
		const ids = models.map(entry => entry.id);
		for (const id of ["retired-model", "quick-review-internal", "internal-default"]) expect(ids).not.toContain(id);
	});

	it("exposes the router once as a standalone model with safe defaults", () => {
		expect(models.filter(entry => entry.compat?.modelRouter === true).map(entry => entry.id)).toEqual(["adaptive"]);
		const adaptive = model("adaptive");
		expect(adaptive).toMatchObject({
			name: "Adaptive",
			supportsTools: true,
			contextWindow: 200_000,
			maxTokens: 64_000,
			baseUrl: "https://server.codeium.com",
		});
		expect(adaptive.requestModelId).toBeUndefined();
		expect(adaptive.thinking).toBeUndefined();
	});

	it("surfaces a harness-backed composite as a direct chat model priced only from its headline card", () => {
		expect(model("fusion").compat?.modelRouter).toBeUndefined();
		expect(model("fusion").cost).toEqual({ input: 10, output: 50, cacheRead: 0.25, cacheWrite: 0 });
		// The Sidekick marker ends the card even when the headline omits a cache rate.
		expect(model("fusion-sparse").cost).toEqual({ input: 10, output: 50, cacheRead: 0, cacheWrite: 0 });
	});

	it("drops Fusion pairings, which would only re-list their lead", async () => {
		const composite = (uid: string) => config({ uid, isModelRouter: true, harnessUids: ["fusion"] });
		const { models } = await discover([
			config({ uid: "gpt-6-sol-high" }),
			composite("fusion-gpt-6-sol-high-sidekick-swe-2-high"),
			composite("fusion-claude-opus-5-5-high-fast-sidekick-swe-2-high"),
			// No lead in the uid: a composite of its own, not a pairing.
			composite("fusion-sidekick-swe-2-high"),
		]);
		expect(models?.map(entry => entry.id).sort()).toEqual(["fusion-sidekick-swe-2-high", "gpt-6-sol-high"]);
	});
});

describe("devin server metadata normalization", () => {
	it("reads limits, costs, tool and image support from server metadata", () => {
		expect(model("long-output")).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_000_000,
			reasoning: true,
			cost: ZERO_COST,
		});
		expect(model("long-output").compat?.supportsParallelToolCalls).toBeUndefined();
		// modelInfo.maxTokens carries the window when the config leaves its own unset.
		expect(model("info-context").contextWindow).toBe(1_048_576);
		expect(model("priced-model")).toMatchObject({
			cost: { input: 1.25, output: 10, cacheRead: 0.1, cacheWrite: 0 },
			compat: { supportsParallelToolCalls: true },
			input: ["text", "image"],
			supportsTools: true,
		});
		// Despite the server flag (#6072).
		expect(model("swe-1-6").input).toEqual(["text"]);
	});

	it("prefers model features over the label heuristic, and falls back when features are absent", () => {
		expect(model("label-says-high").reasoning).toBe(false);
		expect(model("legacy-thinking")).toMatchObject({ reasoning: true, input: ["text", "image"] });
		expect(model("legacy-plain").reasoning).toBe(false);
	});

	it("keeps the server's blurb and badges, and leaves them unset otherwise", () => {
		expect(model("badged-model")).toMatchObject({
			description: "Frontier coding model.",
			isNew: true,
			isBeta: true,
			isRecommended: true,
		});
		const plain = model("long-output");
		for (const field of ["description", "isNew", "isBeta", "isRecommended"] as const)
			expect(plain[field]).toBeUndefined();
	});
});

describe("devin server-declared family collapsing", () => {
	it("collapses effort ladders onto normalized family ids routed at the server default", () => {
		expect(thinking("gemini-3-7-flash")).toMatchObject({
			effortRouting: {
				minimal: "gemini-3-7-flash-minimal",
				low: "gemini-3-7-flash-low",
				medium: "gemini-3-7-flash-medium",
				high: "gemini-3-7-flash-high",
			},
			defaultLevel: Effort.Medium,
			requiresEffort: true,
		});
		expect(thinking("grok-4-6").efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(thinking("deepseek-v4-flash").efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		// The `Max` tier's wire uid is the bare family id: the raw row is consumed.
		expect(thinking("swe-1-7-lightning").effortRouting).toEqual({
			medium: "swe-1-7-lightning-medium",
			max: "swe-1-7-lightning",
		});
		expect(model("gemini-3-7-flash")).toMatchObject({
			name: "Gemini 3.7 Flash",
			requestModelId: "gemini-3-7-flash-medium",
			contextWindow: 400_000,
			reasoning: true,
		});
		expect(model("swe-1-7-lightning").requestModelId).toBe("swe-1-7-lightning-medium");
		expect(models.some(entry => entry.id === "gemini-3-7-flash-medium")).toBe(false);
	});

	it("collapses a family the static fallback table does not know", () => {
		expect(thinking("mercury-9-1-ion")).toMatchObject({
			effortRouting: { low: "mercury-9-1-ion-low", high: "mercury-9-1-ion-high", xhigh: "mercury-9-1-ion-xhigh" },
			efforts: [Effort.Low, Effort.High, Effort.XHigh],
			requiresEffort: true,
			defaultLevel: Effort.High,
		});
		expect(model("mercury-9-1-ion")).toMatchObject({
			name: "Mercury 9.1 Ion",
			requestModelId: "mercury-9-1-ion-high",
		});
	});

	it("maps a None tier to the thinking-off route instead of requiring effort", () => {
		const nemotron = thinking("nemotron-3-ultra");
		expect(nemotron.effortRouting).toEqual({
			off: "nemotron-3-ultra-none",
			medium: "nemotron-3-ultra-medium",
			high: "nemotron-3-ultra-high",
		});
		expect(nemotron.efforts).toEqual([Effort.Medium, Effort.High]);
		expect(nemotron.requiresEffort).toBeUndefined();
		// `off` only routes thinking-disabled requests; the default stays the server's default tier.
		expect(model("nemotron-3-ultra").requestModelId).toBe("nemotron-3-ultra-high");
	});

	it("folds the Fast Mode lane into its standard row as the /fast route", () => {
		expect(models.some(entry => entry.id.endsWith("-fast"))).toBe(false);
		expect(thinking("claude-opus-5").effortRouting).toEqual({
			medium: "claude-opus-5-medium",
			high: "claude-opus-5-high",
		});
		expect(model("claude-opus-5").requestModelId).toBe("claude-opus-5-medium");
		// Each effort's wire uid pairs with the fast uid serving the same effort.
		expect(model("claude-opus-5").priorityLane).toMatchObject({
			id: "claude-opus-5-fast",
			routes: {
				"claude-opus-5-medium": "claude-opus-5-medium-fast",
				"claude-opus-5-high": "claude-opus-5-high-fast",
			},
		});
		// Rows without an effort ladder pair their single wire uids.
		expect(model("swe-1-6").priorityLane?.routes).toEqual({ "swe-1-6": "swe-1-6-fast" });
	});

	it("splits context lanes and maps the Thinking axis onto off and high routes", () => {
		for (const [suffix, name, contextWindow] of [
			["", "Claude Sonnet 4.6", 200_000],
			["-1m", "Claude Sonnet 4.6 1M", 1_000_000],
		] as const) {
			const id = `claude-sonnet-4-6${suffix}`;
			expect(model(id)).toMatchObject({
				name,
				contextWindow,
				requestModelId: `claude-sonnet-4-6-thinking${suffix}`,
			});
			expect(thinking(id).effortRouting).toEqual({ off: id, high: `claude-sonnet-4-6-thinking${suffix}` });
		}
	});

	it("keeps configs whose family declares no effort axis on their wire uid", () => {
		expect(model("solo-wire-uid").name).toBe("Solo Family");
		expect(model("solo-wire-uid").thinking).toBeUndefined();
		expect(models.some(entry => entry.id === "solo-family")).toBe(false);
	});
});

describe("devin catalog seed", () => {
	it("seeds the live SWE-1.6 lane so the descriptor default resolves offline", () => {
		expect(providerEntry("devin")?.defaultModel).toBe("swe-1-6");
		expect(seedModels("devin").map(model => model.id)).toEqual(["swe-1-6"]);
		const seeded = buildModel(seedModels("devin")[0] as DevinSpec);
		// Image-blind lanes ship text-only; Cascade encodes effort in the uid, so the lane reasons
		// without exposing a selectable ladder.
		expect(seeded).toMatchObject({ contextWindow: 200_000, maxTokens: 128_000, input: ["text"], reasoning: true });
		expect(seeded.compat.supportsParallelToolCalls).toBe(true);
		expect(seeded.thinking).toBeUndefined();
	});

	it("pins the seed to a configured Cascade host", () => {
		expect(devinModelManagerOptions().staticModels).toBe(seedModels("devin"));
		const scoped = devinModelManagerOptions({ baseUrl: "https://cascade.internal" });
		expect(scoped.staticModels?.map(model => model.baseUrl)).toEqual(["https://cascade.internal"]);
	});

	it("refetches a catalog cached before context windows came from modelInfo", async () => {
		let fetches = 0;
		const options = devinModelManagerOptions({
			apiKey: "fixture-token",
			fetch: async () => {
				fetches++;
				return catalogResponse([
					config({ uid: "info-context", contextWindow: 0, modelInfoContextWindow: 1_048_576 }),
				]);
			},
		});
		const cacheProviderId = options.cacheProviderId!;
		// Discover once into a scratch cache for the row and its fingerprint; the scratch cache closes on return.
		const { current, written } = await (async () => {
			using _scratch = retainModelCacheConnection(":memory:");
			const online = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
			return {
				current: online.models.find(model => model.id === "info-context")!,
				written: readModelCache(cacheProviderId, Number.POSITIVE_INFINITY, Date.now, ":memory:")!,
			};
		})();
		// The fresh authoritative cache a release reading only `ClientModelConfig.maxTokens` left behind.
		using _cache = retainModelCacheConnection(":memory:");
		writeModelCache(
			"devin:models-v2",
			Date.now(),
			[{ ...current, contextWindow: 200_000 }],
			true,
			written.staticFingerprint,
			":memory:",
		);
		fetches = 0;
		const upgraded = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online-if-uncached");
		expect(fetches).toBe(1);
		expect(upgraded.models.find(model => model.id === "info-context")?.contextWindow).toBe(1_048_576);
	});
});

describe("devin catalog pricing", () => {
	const build = (id: string, cost: ModelCost = ZERO_COST, overrides: Partial<DevinSpec> = {}) =>
		buildModel(
			modelSpec(id, "devin-agent", "devin", {
				baseUrl: "https://server.codeium.com",
				supportsTools: true,
				cost,
				contextWindow: 200_000,
				maxTokens: 128_000,
				...overrides,
			}),
		);
	const PROMO_ENDS = Date.parse("2027-01-01T08:00:00Z");

	it("keeps SWE-2 Flash, SWE-2, SWE-2.1 and SWE-2 Fast billing separate across their promo cutoffs", () => {
		// SWE-2 Flash was billed at SWE-2 rates, 7.5x its real price, and SWE-2 Fast at half its own.
		const now = Date.parse("2026-11-06T00:00:00Z");
		const clock = spyOn(Date, "now").mockReturnValue(now);
		try {
			// Each family's logical id and a raw effort uid that arrives without family metadata.
			for (const [ids, promoEnds, promo, list] of [
				[
					["swe-2-flash", "swe-2-flash-max"],
					Date.parse("2026-11-18T18:00:00Z"),
					card(0.075, 0.375, 0.0075, 0.09375),
					card(0.1, 0.5, 0.01, 0.125),
				],
				[["swe-2", "swe-2-high"], PROMO_ENDS, card(0.5, 2.5, 0.05), card(3, 15, 0.3)],
				[["swe-2-1", "swe-2-1-xhigh"], Date.parse("2027-01-31T08:00:00Z"), card(0.5, 2.5, 0.05), card(2, 10, 0.2)],
				// No dated card: Devin publishes no end date or list price for SWE-2 Fast.
				[["swe-2-fast", "swe-2-high-lightning"], PROMO_ENDS, card(1, 5, 0.1), card(1, 5, 0.1)],
			] as const) {
				for (const id of ids) {
					const { cost } = build(id);
					expect(cost).toMatchObject(promo);
					expect(getEffectiveTokenCost(cost, now)).toMatchObject(promo);
					expect(getEffectiveTokenCost(cost, promoEnds - 1)).toMatchObject(promo);
					expect(getEffectiveTokenCost(cost, promoEnds)).toMatchObject(list);
					// A dated card is not a peak/off-peak tariff.
					expect(getTimeBasedPricingPeriod(cost, promoEnds)).toBeUndefined();
				}
			}
		} finally {
			clock.mockRestore();
		}
	});

	it("switches Gemini promo prices that discovery reports to list when each promo ends", () => {
		const flashPromo = card(0.75, 3.75, 0.075);
		const gemini4Promo = card(2, 10, 0.1);
		const gemini4List = card(4, 20, 0.2);
		const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-17T00:00:00Z"));
		try {
			for (const [id, reported, ends, list] of [
				["gemini-3-8-flash", flashPromo, "2027-01-01T08:00:00Z", card(1.5, 7.5, 0.15)],
				["gemini-4-argon", gemini4Promo, "2026-12-01T08:00:00Z", gemini4List],
				// An account billed below the public promo keeps its own rate until the promo ends.
				["gemini-4-argon-low", card(1, 5, 0.05), "2026-12-01T08:00:00Z", gemini4List],
				// A raw effort uid that arrives without family metadata.
				["gemini-4-carbon-high", gemini4Promo, "2026-11-24T16:00:00Z", gemini4List],
			] as const) {
				const { cost } = build(id, reported);
				expect(cost, id).toMatchObject(reported);
				expect(getEffectiveTokenCost(cost, Date.parse(ends) - 1), id).toMatchObject(reported);
				expect(getEffectiveTokenCost(cost, Date.parse(ends)), id).toMatchObject(list);
			}
			// Hydrogen shares Argon's and Carbon's class rank; Gemini 3.6 Flash sits below the promo revisions.
			for (const [id, upstream] of [
				["gemini-4-hydrogen", card(1.5, 7.5, 0.075)],
				["gemini-3-6-flash", card(1.5, 7.5, 0.15)],
			] as const) {
				const { cost } = build(id, upstream);
				expect(cost, id).toMatchObject(upstream);
				expect(cost.timeBased, id).toBeUndefined();
			}
		} finally {
			clock.mockRestore();
		}
	});

	it("switches the SWE-2 fallback to list after the promo ends, including on rows rebuilt from promo-era rows", () => {
		const promoEra = build("swe-2");
		const clock = spyOn(Date, "now").mockReturnValue(PROMO_ENDS);
		try {
			// A fresh row, and a promo-era row re-materialized (dynamic merge, override) after the promo.
			for (const model of [build("swe-2"), buildModel(promoEra)]) {
				expect(model.cost).toMatchObject(card(3, 15, 0.3));
				// Requests made during the promo keep the promo price.
				expect(calculateUncachedInputCost(model.cost, 1_000_000, PROMO_ENDS - 1)).toBeCloseTo(0.5, 10);
			}
		} finally {
			clock.mockRestore();
		}
	});

	it("does not overwrite a discovery row that already has token prices", () => {
		const { cost } = build("swe-2", card(3, 15, 0.3, 3));
		expect(cost).toMatchObject(card(3, 15, 0.3, 3));
		expect(cost.timeBased).toBeUndefined();
	});

	it("derives cache-write rates: Claude, GPT-5.6+ at 1.25x input, Adaptive at input, earlier GPT at nothing", () => {
		expect(build("claude-haiku-5-5", card(0.1, 0.5, 0.01)).cost.cacheWrite).toBeCloseTo(0.125, 10);
		expect(build("gpt-5-6-terra", card(2, 12, 0.2)).cost.cacheWrite).toBe(2.5);
		expect(build("gpt-5-5", card(5, 30, 0.5)).cost.cacheWrite).toBe(0);
		// An unpublished generation records no cache-write price.
		expect(build("gpt-7-sol", card(2, 12, 0.2)).cost.cacheWrite).toBe(0);
		expect(build("adaptive", card(1, 5, 0.1)).cost.cacheWrite).toBe(1);
	});

	it.each([
		// A GPT-6 Fast lane's tier derives from its own price.
		["gpt-6-sol-fast", card(4, 20, 0.4), 272_000, card(8, 30, 0.8, 10)],
		["gpt-5-6-terra-high-priority", card(4, 24, 0.4), 272_000, card(8, 36, 0.8, 10)],
		// Sol's published tier did not follow its standard-context price rise.
		["gpt-5-6-sol-high", card(5, 30, 0.5), 272_000, card(8, 30, 0.8, 10)],
		["gpt-5-6-sol-max-priority", card(10, 60, 1), 272_000, card(16, 60, 1.6, 20)],
		// Grok doubles every leg; Gemini Pro raises output only 1.5x, Gemini 2.5 Pro's legacy uid included.
		["grok-4-7", card(2, 6, 0.5), 200_000, card(4, 12, 1)],
		["gemini-3-1-pro", card(2, 12, 0.2), 200_000, card(4, 18, 0.4)],
		["MODEL_GOOGLE_GEMINI_2_5_PRO", card(1.25, 10, 0.125), 200_000, card(2.5, 15, 0.25)],
	])("tiers %s at Devin's published long-context rates", (id, cost, inputThreshold, tier) => {
		expect(build(id, cost).cost.longContext).toEqual({ inputThreshold, ...tier });
	});

	it("prices a folded fast lane under its own listed id's rules", () => {
		const sol = build("gpt-5-6-sol", card(5, 30, 0.5), {
			priorityLane: {
				id: "gpt-5-6-sol-fast",
				routes: { "gpt-5-6-sol-high": "gpt-5-6-sol-high-priority" },
				cost: card(10, 60, 1),
			},
		});
		expect(sol.cost.longContext).toMatchObject({ input: 8, output: 30 });
		// Fast Sol's published tier, not the standard lane's, and its own cache-write rate.
		expect(sol.priorityLane?.cost).toMatchObject({
			cacheWrite: 12.5,
			longContext: { inputThreshold: 272_000, ...card(16, 60, 1.6, 20) },
		});
	});

	it("leaves models Devin publishes no tier for untiered", () => {
		for (const id of [
			"gpt-7-sol",
			"gpt-6-mini",
			"gpt-6-nano",
			"gpt-5-5-high-priority",
			"gemini-3-pro",
			"gemini-4-pro",
			"grok-5",
		]) {
			expect(build(id, card(2, 12, 0.2)).cost.longContext, id).toBeUndefined();
		}
	});
});
