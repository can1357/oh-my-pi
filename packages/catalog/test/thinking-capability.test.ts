import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchOpenAICompatibleModels } from "@oh-my-pi/pi-catalog/discovery/openai-compatible";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { clampThinkingLevelForModel, withoutUnverifiedThinking } from "@oh-my-pi/pi-catalog/model-thinking";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	applyThinkingCapability,
	readThinkingCapability,
	type ThinkingCapability,
	withThinkingCapability,
	writeThinkingCapability,
} from "@oh-my-pi/pi-catalog/thinking-capability";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fixtureModel } from "./helpers/ucatalog1";

const baseUrl = "https://gateway.example/v1";
const provider = "capability-test";
function spec(overrides: Partial<ModelSpec<"openai-completions">> = {}) {
	return fixtureModel("undocumented-chat-model", "openai-completions", provider, {
		baseUrl,
		reasoning: undefined,
		...overrides,
	});
}

function capability(overrides: Partial<ThinkingCapability> = {}): ThinkingCapability {
	return {
		checkedAt: Date.now(),
		format: "openai",
		efforts: [Effort.Low, Effort.High],
		observed: false,
		attempts: [
			{ format: "openai", effort: Effort.Low, accepted: true, observed: false },
			{ format: "openai", effort: Effort.Medium, accepted: false, observed: false },
			{ format: "openai", effort: Effort.High, accepted: true, observed: false },
		],
		...overrides,
	};
}

describe("unknown reasoning capability", () => {
	it("offers all six provisional efforts only for unknown supported chat APIs", () => {
		const supported: Api[] = [
			"openai-completions",
			"openrouter",
			"openai-responses",
			"azure-openai-responses",
			"anthropic-messages",
			"google-generative-ai",
			"google-vertex",
		];
		for (const api of supported) {
			const model = buildModel({ ...spec(), api, compat: undefined });
			expect(model).toMatchObject({ reasoning: true, thinking: { unverified: true, efforts: THINKING_EFFORTS } });
		}
		const explicit = buildModel(spec({ reasoning: false }));
		expect(explicit.reasoning).toBe(false);
		for (const model of [
			explicit,
			buildModel(spec({ kind: "image" })),
			buildModel({ ...spec(), api: "openai-embeddings", compat: undefined }),
		]) {
			expect(model.thinking).toBeUndefined();
		}
	});

	it("preserves reviewed unverified rules for capability-less false seeds", () => {
		for (const provider of ["meta", "muse-code"]) {
			const model = buildModel({
				...spec({ provider, reasoning: false }),
				api: "openai-responses",
				compat: undefined,
			});
			expect(model).toMatchObject({ reasoning: true, thinking: { unverified: true, efforts: THINKING_EFFORTS } });
		}
	});

	it("preserves unknown provenance across rebuilds but gives effortless requests a safe view", () => {
		const model = buildModel(spec());
		const projected = toModelSpec(model);
		expect(projected.reasoning).toBeUndefined();
		expect(projected.thinking).toBeUndefined();
		expect(buildModel(projected).thinking?.unverified).toBe(true);
		const safe = withoutUnverifiedThinking(model);
		expect(safe.reasoning).toBe(false);
		expect(safe.thinking).toBeUndefined();
		expect(model.thinking?.unverified).toBe(true);
	});

	it("keeps explicit false separate from absent discovery metadata", async () => {
		const models = await fetchOpenAICompatibleModels({
			api: "openai-completions",
			provider: "capability-test",
			baseUrl: "https://gateway.example/v1",
			fetch: async () =>
				Response.json({
					data: [
						{ id: "unknown" },
						{ id: "negative", supports_reasoning: false },
						{ id: "positive", reasoning: true },
					],
				}),
		});
		expect(models?.find(model => model.id === "unknown")?.reasoning).toBeUndefined();
		expect(models?.find(model => model.id === "negative")?.reasoning).toBe(false);
		expect(models?.find(model => model.id === "positive")?.reasoning).toBe(true);
	});
});

describe("persisted thinking controls", () => {
	let temp: TempDir;
	let dbPath: string;
	beforeEach(async () => {
		temp = await TempDir.create("@pi-thinking-capability-");
		dbPath = temp.join("models.db");
	});
	afterEach(async () => {
		await temp.remove();
	});

	it("materializes discovery specs with absent or explicitly undefined reasoning and restores their cache", async () => {
		const authored = spec({ id: "missing-evidence" });
		const projected = toModelSpec(buildModel(spec({ id: "projected-evidence" })));
		const negative = spec({ id: "negative-evidence", reasoning: false });
		const options = {
			providerId: "capability-test",
			staticModels: [],
			cacheDbPath: dbPath,
			fetchDynamicModels: async () => [authored, projected, negative],
		};
		const online = await resolveProviderModels(options, "online");
		expect(online.models).toHaveLength(3);
		expect(online.models.find(model => model.id === authored.id)?.thinking?.unverified).toBe(true);
		expect(online.models.find(model => model.id === projected.id)?.thinking?.unverified).toBe(true);
		expect(online.models.find(model => model.id === negative.id)?.reasoning).toBe(false);
		const offline = await resolveProviderModels(options, "offline");
		expect(offline.models).toEqual(online.models);
	});

	it("survives a new database access and isolates endpoint, API, provider and wire id", () => {
		const model = buildModel(spec({ requestModelId: "wire-id" }));
		const learned = capability();
		writeThinkingCapability(model, learned, dbPath);
		for (const alias of [model, { ...model, baseUrl: `${baseUrl}/` }, { ...model, id: "another-alias" }]) {
			expect(readThinkingCapability(alias, dbPath)).toEqual(learned);
		}
		for (const other of [
			{ baseUrl: "https://gateway.example/other" },
			{ api: "openai-responses" },
			{ provider: "other-provider" },
			{ requestModelId: "other-wire-id" },
		] as const)
			expect(readThinkingCapability({ ...model, ...other }, dbPath)).toBeUndefined();
	});

	it("persists accepted effort support without visible reasoning, clamps and preserves sparse config", () => {
		const model = buildModel(spec({ compat: { supportsDeveloperRole: false }, headers: { "X-Local": "secret" } }));
		writeThinkingCapability(model, capability(), dbPath);
		const learned = withThinkingCapability(model, dbPath);
		expect(learned.thinking?.unverified).toBeUndefined();
		expect(learned.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
		expect(clampThinkingLevelForModel(learned, Effort.Medium)).toBe(Effort.Low);
		expect(clampThinkingLevelForModel(learned, Effort.Max)).toBe(Effort.High);
		expect(learned.compat).toMatchObject({
			thinkingFormat: "openai",
			supportsReasoningEffort: true,
			omitReasoningEffort: false,
			reasoningEffortMap: { low: "low", high: "high" },
			supportsDeveloperRole: false,
		});
		expect(learned.headers).toBe(model.headers);
		expect(learned.cost).toEqual(model.cost);
		expect(withThinkingCapability(learned, dbPath)).toBe(learned);
		const explicitFalse = buildModel(spec({ reasoning: false }));
		expect(withThinkingCapability(explicitFalse, dbPath)).toBe(explicitFalse);
		const configured = buildModel(spec({ reasoning: true, thinking: { mode: "effort", efforts: [Effort.Medium] } }));
		expect(applyThinkingCapability(configured, capability())).toBe(configured);
	});

	it("keeps a model with only partial evidence unverified so it is probed again after the retry window", () => {
		const model = buildModel(spec());
		writeThinkingCapability(model, capability({ partial: true }), dbPath);
		expect(readThinkingCapability(model, dbPath)?.efforts).toEqual([Effort.Low, Effort.High]);
		expect(withThinkingCapability(model, dbPath)).toBe(model);
	});

	it("does not let a partial result overwrite fresh complete evidence, but lets complete evidence replace partial", () => {
		const model = buildModel(spec());
		const complete = capability();
		writeThinkingCapability(model, complete, dbPath);
		const partial = capability({ efforts: [Effort.Low], partial: true });
		expect(writeThinkingCapability(model, partial, dbPath)).toEqual(complete);
		expect(readThinkingCapability(model, dbPath)).toEqual(complete);

		const stale = capability({ checkedAt: Date.now() - 31 * 86_400_000 });
		writeThinkingCapability(model, stale, dbPath);
		expect(writeThinkingCapability(model, partial, dbPath)).toEqual(partial);
		expect(writeThinkingCapability(model, complete, dbPath)).toEqual(complete);
		expect(readThinkingCapability(model, dbPath)).toEqual(complete);
	});

	it("learns binary toggles without inventing effort parameters and maps native modes", () => {
		const model = buildModel(spec());
		const binaryFormats: readonly ("zai" | "qwen")[] = ["zai", "qwen"];
		for (const format of binaryFormats) {
			const learned = applyThinkingCapability(
				model,
				capability({ format, efforts: THINKING_EFFORTS, attempts: [{ format, accepted: true, observed: false }] }),
			);
			expect(learned.compat.thinkingFormat).toBe(format);
			expect(learned.compat.supportsReasoningEffort).toBe(false);
			expect(learned.compat.omitReasoningEffort).toBe(true);
			expect(learned.thinking?.efforts).toEqual(THINKING_EFFORTS);
		}
		const responseModel = buildModel({ ...spec(), api: "openai-responses", compat: undefined });
		const responses = applyThinkingCapability(responseModel, capability({ format: "responses" }));
		expect(responses.compat.supportsReasoningEffort).toBe(true);
		expect(responses.compat.omitReasoningEffort).toBe(false);
		for (const [api, format, mode] of [
			["anthropic-messages", "anthropic-adaptive", "anthropic-adaptive"],
			["anthropic-messages", "anthropic-budget", "budget"],
			["google-generative-ai", "google-level", "google-level"],
			["google-generative-ai", "google-budget", "budget"],
		] as const) {
			const native = buildModel({ ...spec(), api, compat: undefined });
			expect(applyThinkingCapability(native, capability({ format })).thinking?.mode).toBe(mode);
		}
	});

	it("distinguishes native reasoning without a dial from verified nonreasoning", () => {
		const model = buildModel(spec());
		for (const observed of [false, true]) {
			const learned = capability({
				format: "none",
				efforts: [],
				observed,
				attempts: [{ format: "none", accepted: true, observed }],
			});
			writeThinkingCapability(model, learned, dbPath);
			const resolved = withThinkingCapability(model, dbPath);
			expect(resolved.reasoning).toBe(observed);
			expect(resolved.thinking).toBeUndefined();
		}
	});

	it("expires successful controls after 30 days, no-dial results after one day, and partial results after 30 minutes", () => {
		const model = buildModel(spec());
		const minute = 60_000;
		const day = 86_400_000;
		const now = Date.now();
		for (const [format, partial, age, fresh] of [
			["openai", false, 29 * day, true],
			["openai", false, 31 * day, false],
			["none", false, 2 * day, false],
			["openai", false, -day, false],
			["openai", true, 29 * minute, true],
			["openai", true, 31 * minute, false],
		] as const) {
			const entry = capability({
				format,
				checkedAt: now - age,
				...(format === "none" && { efforts: [] }),
				...(partial && { partial }),
			});
			writeThinkingCapability(model, entry, dbPath);
			expect(readThinkingCapability(model, dbPath)).toEqual(fresh ? entry : undefined);
		}
	});

	it("ignores malformed stored metadata and recovers a corrupt database through the model-cache opener", async () => {
		await Bun.write(dbPath, "not a sqlite database");
		const model = buildModel(spec());
		const learned = capability();
		writeThinkingCapability(model, learned, dbPath);
		expect(readThinkingCapability(model, dbPath)).toEqual(learned);
		const db = new Database(dbPath);
		try {
			for (const payload of [
				"{",
				JSON.stringify({ ...learned, efforts: ["bogus"] }),
				JSON.stringify({ ...learned, attempts: [{ format: "openai", accepted: "yes", observed: false }] }),
			]) {
				db.run("UPDATE thinking_capability SET capability = ?", [payload]);
				expect(readThinkingCapability(model, dbPath)).toBeUndefined();
			}
		} finally {
			db.close();
		}
	});
});
