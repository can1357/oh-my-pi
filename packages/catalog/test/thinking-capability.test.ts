import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchOpenAICompatibleModels } from "@oh-my-pi/pi-catalog/discovery/openai-compatible";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { clampThinkingLevelForModel, withoutUnverifiedThinking } from "@oh-my-pi/pi-catalog/model-thinking";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	applyThinkingCapability,
	readThinkingCapability,
	type ThinkingDisableCapability,
	type ThinkingEnableCapability,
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

function capability(overrides: Partial<ThinkingEnableCapability> = {}): ThinkingEnableCapability {
	return {
		checkedAt: Date.now(),
		format: "openai",
		efforts: [Effort.Low, Effort.High],
		observed: false,
		attempts: [
			{ format: "openai", effort: Effort.Low, accepted: true, observed: false },
			{ format: "openai", effort: Effort.Medium, accepted: false, observed: false },
			{ format: "openai", effort: Effort.High, accepted: true, observed: false },
			{ format: "openai", effort: Effort.Max, accepted: false, observed: false },
		],
		...overrides,
	};
}

function offSwitch(overrides: Partial<ThinkingDisableCapability> = {}): ThinkingDisableCapability {
	return {
		checkedAt: Date.now(),
		mode: "chat-template-thinking-false",
		attempts: [
			{ mode: "lowest-effort", accepted: true, observed: true },
			{ mode: "none-effort", accepted: true, observed: true },
			{ mode: "chat-template-thinking-false", accepted: true, observed: false },
		],
		...overrides,
	};
}

/** A DeepSeek V4.1 Flash row as a models.yml reference supplies it: a known ladder, any host. */
function deepseek(overrides: Partial<ModelSpec<"openai-completions">> = {}) {
	return fixtureModel("deepseek-ai/DeepSeek-V4.1-Flash", "openai-completions", "hosted-deepseek", {
		baseUrl: "https://hosted-app.example/v1",
		...overrides,
	});
}

describe("unknown host reasoning dialect", () => {
	it("marks a known ladder on a custom provider at an unknown or loopback host as dialect-unverified", () => {
		for (const url of ["https://hosted-app.example/v1", "http://127.0.0.1:30000/v1"]) {
			const model = buildModel(deepseek({ baseUrl: url }));
			expect(model.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.High, Effort.Max],
				dialectUnverified: true,
			});
			expect(model.thinking?.unverified).toBeUndefined();
		}
	});

	it("leaves the dialect verified for endpoint types, catalog providers, known hosts and configured controls", () => {
		for (const verified of [
			deepseek({ providerType: "sglang" }),
			deepseek({ provider: "sglang" }),
			deepseek({ provider: "together" }),
			deepseek({ baseUrl: "https://api.together.xyz/v1" }),
			deepseek({ compat: { thinkingFormat: "openai" } }),
			deepseek({ compat: { reasoningDisableMode: "none-effort" } }),
		]) {
			expect(buildModel(verified).thinking?.dialectUnverified).toBeUndefined();
		}
	});

	it("recomputes the fact instead of trusting a value carried by explicit spec thinking", () => {
		const projected = toModelSpec(buildModel(deepseek()));
		expect(projected.thinking?.dialectUnverified).toBe(true);
		expect(buildModel({ ...projected, providerType: "sglang" }).thinking?.dialectUnverified).toBeUndefined();
	});
});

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
			expect(model).toMatchObject({ reasoning: true, thinking: { unverified: true, efforts: STANDARD_EFFORTS } });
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
			expect(model).toMatchObject({ reasoning: true, thinking: { unverified: true, efforts: STANDARD_EFFORTS } });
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
		temp = await TempDir.create("pi-thinking-capability-");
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
		const learned = { enable: capability() };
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
		writeThinkingCapability(model, { enable: capability() }, dbPath);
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
		expect(withThinkingCapability(learned, dbPath)).toEqual(learned);
		const explicitFalse = buildModel(spec({ reasoning: false }));
		expect(withThinkingCapability(explicitFalse, dbPath)).toBe(explicitFalse);
		const configured = buildModel(
			spec({
				reasoning: true,
				thinking: { mode: "effort", efforts: [Effort.Medium] },
				compat: { thinkingFormat: "openai" },
			}),
		);
		expect(applyThinkingCapability(configured, { enable: capability() })).toBe(configured);
	});

	it("keeps a model with only partial evidence unverified so it is probed again after the retry window", () => {
		const model = buildModel(spec());
		writeThinkingCapability(model, { enable: capability({ partial: true }) }, dbPath);
		expect(readThinkingCapability(model, dbPath)?.enable?.efforts).toEqual([Effort.Low, Effort.High]);
		expect(withThinkingCapability(model, dbPath)).toBe(model);
	});

	it("does not let a partial result overwrite fresh complete evidence, but lets complete evidence replace partial", () => {
		const model = buildModel(spec());
		const complete = { enable: capability() };
		writeThinkingCapability(model, complete, dbPath);
		const partial = { enable: capability({ efforts: [Effort.Low], partial: true }) };
		expect(writeThinkingCapability(model, partial, dbPath)).toEqual(complete);
		expect(readThinkingCapability(model, dbPath)).toEqual(complete);

		const stale = { enable: capability({ checkedAt: Date.now() - 31 * 86_400_000 }) };
		writeThinkingCapability(model, stale, dbPath);
		expect(writeThinkingCapability(model, partial, dbPath)).toEqual(partial);
		expect(writeThinkingCapability(model, complete, dbPath)).toEqual(complete);
		expect(readThinkingCapability(model, dbPath)).toEqual(complete);
	});

	it("merges each probed direction into the stored row without erasing the other", () => {
		const model = buildModel(deepseek());
		const enable = capability();
		const disable = offSwitch();
		expect(writeThinkingCapability(model, { disable }, dbPath)).toEqual({ disable });
		expect(writeThinkingCapability(model, { enable }, dbPath)).toEqual({ enable, disable });
		const partialOff = offSwitch({ mode: "none-effort", partial: true });
		expect(writeThinkingCapability(model, { disable: partialOff }, dbPath)).toEqual({ enable, disable });
		const relearned = capability({ efforts: [Effort.High] });
		expect(writeThinkingCapability(model, { enable: relearned }, dbPath)).toEqual({ enable: relearned, disable });
		expect(readThinkingCapability(model, dbPath)).toEqual({ enable: relearned, disable });
	});

	it("keeps the off switch but lets a new ladder replace old complete evidence with a partial probe", () => {
		const model = buildModel(deepseek());
		const disable = offSwitch();
		const enable = capability({
			attempts: [{ format: "openai", effort: Effort.Low, accepted: true, observed: false }],
			efforts: [Effort.Low],
		});
		writeThinkingCapability(model, { enable, disable }, dbPath);
		const projected = withThinkingCapability(model, dbPath);
		expect(projected.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(projected.compat.reasoningDisableMode).toBe("chat-template-thinking-false");

		const partial = capability({ partial: true, attempts: enable.attempts, efforts: enable.efforts });
		writeThinkingCapability(model, { enable: partial }, dbPath);
		expect(readThinkingCapability(model, dbPath)).toEqual({ enable: partial, disable });
	});

	it("reuses a binary switch that never sends a tier on a declared ladder", () => {
		const model = buildModel(deepseek());
		const enable = capability({
			format: "qwen",
			efforts: [Effort.High],
			attempts: [{ format: "qwen", accepted: true, observed: false }],
		});
		writeThinkingCapability(model, { enable }, dbPath);
		const projected = withThinkingCapability(model, dbPath);
		expect(projected.thinking?.efforts).toEqual(model.thinking?.efforts);
		expect(projected.compat).toMatchObject({ thinkingFormat: "qwen", omitReasoningEffort: true });
	});

	it("loads rows saved before off-switch probing as enable controls with an unknown off switch", () => {
		const model = buildModel(spec());
		writeThinkingCapability(model, { disable: offSwitch() }, dbPath);
		const legacy = capability();
		const db = new Database(dbPath);
		try {
			db.run("UPDATE thinking_capability SET capability = ?", [JSON.stringify(legacy)]);
		} finally {
			db.close();
		}
		expect(readThinkingCapability(model, dbPath)).toEqual({ enable: legacy });
		expect(withThinkingCapability(model, dbPath).thinking?.efforts).toEqual([Effort.Low, Effort.High]);
	});

	it("projects a learned off switch onto a known ladder and keeps the host dialect open for probing", () => {
		const model = buildModel(deepseek());
		expect(model.compat.reasoningDisableMode).toBe("lowest-effort");
		writeThinkingCapability(model, { disable: offSwitch() }, dbPath);
		const learned = withThinkingCapability(model, dbPath);
		expect(learned.compat.reasoningDisableMode).toBe("chat-template-thinking-false");
		expect(learned.compat.thinkingFormat).toBe(model.compat.thinkingFormat);
		expect(learned.thinking).toEqual(model.thinking);

		const nothingStops = applyThinkingCapability(model, { disable: offSwitch({ mode: "none" }) });
		expect(nothingStops).toBe(model);
		const other = buildModel(deepseek({ requestModelId: "other-wire" }));
		writeThinkingCapability(other, { disable: offSwitch({ mode: "none-effort", partial: true }) }, dbPath);
		expect(readThinkingCapability(other, dbPath)?.disable?.partial).toBe(true);
		expect(withThinkingCapability(other, dbPath)).toBe(other);
	});

	it("narrows a known ladder to accepted tiers without replacing its wire values", () => {
		const model = buildModel(deepseek());
		const ladder = model.thinking;
		if (!ladder) throw new Error("Expected the reference ladder");
		const learned = applyThinkingCapability(model, {
			enable: capability({ efforts: [Effort.Low, Effort.High] }),
			disable: offSwitch({ mode: "none-effort" }),
		});
		expect(learned.thinking).toEqual({ ...ladder, efforts: [Effort.Low, Effort.High] });
		expect(learned.compat).toMatchObject({ thinkingFormat: "openai", reasoningDisableMode: "none-effort" });
		expect(learned.compat.reasoningEffortMap).toEqual(model.compat.reasoningEffortMap);
	});

	it("learns binary toggles without inventing effort parameters and maps native modes", () => {
		const model = buildModel(spec());
		const binaryFormats: readonly ("zai" | "qwen")[] = ["zai", "qwen"];
		for (const format of binaryFormats) {
			const learned = applyThinkingCapability(model, {
				enable: capability({
					format,
					efforts: STANDARD_EFFORTS,
					attempts: [{ format, accepted: true, observed: false }],
				}),
			});
			expect(learned.compat.thinkingFormat).toBe(format);
			expect(learned.compat.supportsReasoningEffort).toBe(false);
			expect(learned.compat.omitReasoningEffort).toBe(true);
			expect(learned.thinking?.efforts).toEqual(STANDARD_EFFORTS);
		}
		const responseModel = buildModel({ ...spec(), api: "openai-responses", compat: undefined });
		const responses = applyThinkingCapability(responseModel, { enable: capability({ format: "responses" }) });
		expect(responses.compat.supportsReasoningEffort).toBe(true);
		expect(responses.compat.omitReasoningEffort).toBe(false);
		for (const [api, format, mode] of [
			["anthropic-messages", "anthropic-adaptive", "anthropic-adaptive"],
			["anthropic-messages", "anthropic-budget", "budget"],
			["google-generative-ai", "google-level", "google-level"],
			["google-generative-ai", "google-budget", "budget"],
		] as const) {
			const native = buildModel({ ...spec(), api, compat: undefined });
			expect(applyThinkingCapability(native, { enable: capability({ format }) }).thinking?.mode).toBe(mode);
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
			writeThinkingCapability(model, { enable: learned }, dbPath);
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
			writeThinkingCapability(model, { enable: entry }, dbPath);
			expect(readThinkingCapability(model, dbPath)).toEqual(fresh ? { enable: entry } : undefined);
		}
	});

	it("ignores malformed stored metadata and recovers a corrupt database through the model-cache opener", async () => {
		await Bun.write(dbPath, "not a sqlite database");
		const model = buildModel(spec());
		const enable = capability();
		writeThinkingCapability(model, { enable }, dbPath);
		expect(readThinkingCapability(model, dbPath)).toEqual({ enable });
		const db = new Database(dbPath);
		try {
			for (const payload of [
				"{",
				JSON.stringify({ ...enable, efforts: ["bogus"] }),
				JSON.stringify({ ...enable, attempts: [{ format: "openai", accepted: "yes", observed: false }] }),
				JSON.stringify({ enable, disable: { ...offSwitch(), mode: "bogus" } }),
				JSON.stringify({}),
			]) {
				db.run("UPDATE thinking_capability SET capability = ?", [payload]);
				expect(readThinkingCapability(model, dbPath)).toBeUndefined();
			}
		} finally {
			db.close();
		}
	});
});
