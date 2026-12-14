import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	collapseBuiltVariants,
	collapseVariants,
	deriveThinkingPairFamilies,
	getVariantAliasSources,
	isCollapsedVariantSpec,
	resolveBareVariantSelector,
	resolveVariantSelector,
	reviewedCollapseTable,
	type VariantCollapseTable,
} from "@oh-my-pi/pi-catalog/compat/collapse";
import { stripThinkingVariantSuffix } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { defaultSupportedEffort, resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";

function requireReviewedTable(provider: string): VariantCollapseTable {
	const table = reviewedCollapseTable(provider);
	if (table === undefined) throw new Error(`missing reviewed collapse table for ${provider}`);
	return table;
}

const cursorTable = requireReviewedTable("cursor");
const devinTable = requireReviewedTable("devin");
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function specBuilder<TApi extends Api>(
	api: TApi,
	provider: string,
	baseUrl: string,
	defaults: Partial<ModelSpec<TApi>>,
) {
	return (id: string, overrides: Partial<ModelSpec<TApi>> = {}): ModelSpec<TApi> => ({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 200_000,
		maxTokens: 64_000,
		...defaults,
		...overrides,
	});
}

const pairSpec = specBuilder("openai-completions", "venice", "https://api.venice.ai/api/v1", {
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
});
const cursorMemberSpec = specBuilder("cursor-agent", "cursor", "https://api2.cursor.sh", {});
const devinMemberSpec = specBuilder("devin-agent", "devin", "https://server.codeium.com", {
	reasoning: true,
	supportsTools: true,
});

const PAIR_THINKING = { mode: "budget", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] } as const;
const thinkingTwin = (id: string, overrides: Partial<ModelSpec<"openai-completions">> = {}) =>
	pairSpec(id, { reasoning: true, thinking: PAIR_THINKING, ...overrides });

function byId<T extends { id: string }>(items: readonly T[], id: string): T {
	const found = items.find(item => item.id === id);
	if (!found) throw new Error(`${id} did not collapse`);
	return found;
}

const ids = (items: readonly { id: string }[]) => items.map(item => item.id).sort();
const collapseDevin = (rawIds: readonly string[]) =>
	collapseVariants(
		rawIds.map(id => devinMemberSpec(id)),
		{ table: devinTable },
	);
const wire = (spec: ModelSpec, effort: Effort | undefined) => resolveWireModelId(buildModel(spec), effort);

describe("stripThinkingVariantSuffix", () => {
	it.each([
		["kimi-k2-thinking", "kimi-k2"],
		["hf:moonshotai/Kimi-K2-Thinking", "hf:moonshotai/Kimi-K2"],
		["xiaomi/mimo-v2-flash-thinking-original", "xiaomi/mimo-v2-flash-original"],
		["[Kiro] claude-opus-4-8-thinking [X]", "[Kiro] claude-opus-4-8 [X]"],
		// Infix `reasoning` pairs live siblings and dated `-thinking-2507` forms keep pairing.
		["perplexity/sonar-reasoning-pro", "perplexity/sonar-pro"],
		["qwen3-235b-a22b-thinking-2507", "qwen3-235b-a22b-2507"],
		["kimi-k2", undefined],
		// OpenRouter route variants use `:thinking` — a different mechanism.
		["anthropic/claude-3.7-sonnet:thinking", undefined],
		["thinkingcap-1", undefined],
		// `non-thinking` names the NON-thinking SKU.
		["deepseek-non-thinking-v3.2-exp", undefined],
	])("%s -> %s", (id, expected) => {
		expect(stripThinkingVariantSuffix(id)).toBe(expected);
	});
});

describe("deriveThinkingPairFamilies", () => {
	it("derives a pair family routing off to bare and efforts to -thinking", () => {
		const specs = [pairSpec("kimi-k2"), thinkingTwin("kimi-k2-thinking")];
		const families = deriveThinkingPairFamilies(specs);
		expect(families).toHaveLength(1);
		expect(families[0]?.id).toBe("kimi-k2");
		expect(families[0]?.members).toEqual(["kimi-k2", "kimi-k2-thinking"]);
		expect(families[0]?.routing).toEqual({
			off: "kimi-k2",
			minimal: "kimi-k2-thinking",
			low: "kimi-k2-thinking",
			medium: "kimi-k2-thinking",
			high: "kimi-k2-thinking",
		});

		const out = collapseVariants(specs, { table: { families } });
		expect(out).toHaveLength(1);
		expect(out[0]?.id).toBe("kimi-k2");
		expect(out[0]?.requestModelId).toBeUndefined();
		expect(out[0]?.reasoning).toBe(true);
		expect(out[0]?.thinking?.effortRouting?.[Effort.High]).toBe("kimi-k2-thinking");
		expect(out[0]?.thinking?.effortRouting?.off).toBe("kimi-k2");
	});

	it("collapses metadata-poor twins using the bare member's surface", () => {
		// Aggregators routinely ship the twin with reasoning:false, no
		// thinking config, and zero (unknown) pricing — name wins.
		const base = pairSpec("xiaomi/mimo-v2-flash", {
			reasoning: true,
			cost: { input: 0.09, output: 0.29, cacheRead: 0.045, cacheWrite: 0 },
			thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		});
		const twin = pairSpec("xiaomi/mimo-v2-flash-thinking", { cost: ZERO_COST });
		const families = deriveThinkingPairFamilies([base, twin]);
		expect(families).toHaveLength(1);
		expect(families[0]?.thinking?.mode).toBe("effort");

		const out = collapseVariants([base, twin], { table: { families } });
		expect(out).toHaveLength(1);
		expect(out[0]?.reasoning).toBe(true);
		expect(out[0]?.cost.input).toBe(0.09);
		expect(out[0]?.thinking?.effortRouting?.[Effort.XHigh]).toBe("xiaomi/mimo-v2-flash-thinking");
		expect(out[0]?.thinking?.effortRouting?.off).toBe("xiaomi/mimo-v2-flash");
	});

	it("collapses zero-cost metadata-less twins with a derived surface", () => {
		const base = pairSpec("TEE/kimi-k2.5", { cost: ZERO_COST });
		const twin = pairSpec("TEE/kimi-k2.5-thinking", { cost: ZERO_COST });
		const families = deriveThinkingPairFamilies([base, twin]);
		expect(families).toHaveLength(1);
		expect(families[0]?.thinking?.efforts.length).toBeGreaterThan(0);

		const out = collapseVariants([base, twin], { table: { families } });
		expect(out.map(m => m.id)).toEqual(["TEE/kimi-k2.5"]);
		// Effort routing to a live thinking id forces reasoning even though upstream marked neither member.
		expect(out[0]?.reasoning).toBe(true);
		expect(out[0]?.thinking?.effortRouting?.off).toBe("TEE/kimi-k2.5");
	});

	it.each([
		[
			"price-divergent twins",
			[
				pairSpec("kimi-k2"),
				thinkingTwin("kimi-k2-thinking", { cost: { input: 3, output: 6, cacheRead: 0.1, cacheWrite: 0 } }),
			],
		],
		["orphan thinking ids", [thinkingTwin("moonshot.kimi-k2-thinking")]],
		[
			"api-mismatched twins",
			[
				pairSpec("kimi-k2"),
				{
					...thinkingTwin("kimi-k2-thinking"),
					api: "anthropic-messages",
				} as unknown as ModelSpec<"openai-completions">,
			],
		],
	])("never merges %s", (_label, specs) => {
		expect(deriveThinkingPairFamilies(specs)).toEqual([]);
	});

	it("applies hand tables and derived pairs per provider", () => {
		const out = collapseVariants([
			devinMemberSpec("claude-opus-5-low"),
			pairSpec("kimi-k2"),
			thinkingTwin("kimi-k2-thinking"),
			// Same ids on a provider without a table or a live bare twin stay.
			thinkingTwin("qwen3-vl-32b-thinking", { provider: "aimlapi" }),
		]);
		expect(out.map(m => `${m.provider}/${m.id}`).sort()).toEqual([
			"aimlapi/qwen3-vl-32b-thinking",
			"devin/claude-opus-5",
			"venice/kimi-k2",
		]);
	});
});

describe("Devin tier routing", () => {
	const family = (id: string) => byId(devinTable.families, id);

	it("compiles mandatory effort only for families without an off route", () => {
		expect(family("claude-opus-4-8").thinking?.requiresEffort).toBe(true);
		const nemotron = family("nemotron-3-ultra");
		expect(nemotron.routing.off).toBe("nemotron-3-ultra-none");
		expect(nemotron.thinking?.requiresEffort).toBeUndefined();
	});

	it("collapses entitled variants and resolves the selected effort to the wire UID", () => {
		const collapsed = collapseDevin([
			"claude-5-fable-low",
			"claude-5-fable-medium",
			"claude-5-fable-high",
			"claude-5-fable-xhigh",
			"claude-5-fable-max",
			"swe-1-7-medium",
			"swe-1-7",
			"gemini-3-7-flash-minimal",
			"gemini-3-7-flash-low",
			"gemini-3-7-flash-medium",
			"gemini-3-7-flash-high",
		]);
		expect(ids(collapsed)).toEqual(["claude-fable-5", "gemini-3-7-flash", "swe-1-7"]);
		expect(wire(byId(collapsed, "claude-fable-5"), Effort.XHigh)).toBe("claude-5-fable-xhigh");
		expect(wire(byId(collapsed, "swe-1-7"), Effort.Medium)).toBe("swe-1-7-medium");
		expect(wire(byId(collapsed, "swe-1-7"), Effort.Max)).toBe("swe-1-7");

		const gemini = byId(collapsed, "gemini-3-7-flash");
		expect(gemini.requestModelId).toBe("gemini-3-7-flash-medium");
		const geminiModel = buildModel(gemini);
		expect(geminiModel.thinking?.defaultLevel).toBe(Effort.Medium);
		expect(resolveWireModelId(geminiModel, Effort.High)).toBe("gemini-3-7-flash-high");
		// No `off` route: thinking-off falls back to the default wire uid.
		expect(resolveWireModelId(geminiModel, undefined)).toBe("gemini-3-7-flash-medium");
	});

	it("renames the single-uid Haiku config without inventing an effort surface", () => {
		expect(family("claude-haiku-4-5").members).toEqual(["MODEL_PRIVATE_11"]);
		const [spec] = collapseDevin(["MODEL_PRIVATE_11"]);
		expect(spec?.id).toBe("claude-haiku-4-5");
		expect(spec?.requestModelId).toBe("MODEL_PRIVATE_11");
		// One uid means no controllable surface, but the model still reasons.
		expect(spec?.reasoning).toBe(true);
		expect(spec?.thinking).toBeUndefined();
		expect(spec && buildModel(spec).thinking).toBeUndefined();
	});

	it("collapses the 1M GLM-5.2 variants into one entry with proper effort routing", () => {
		const paid = collapseVariants(
			[
				devinMemberSpec("glm-5-2-1m", { contextWindow: 1_000_000 }),
				devinMemberSpec("glm-5-2-max-1m", { contextWindow: 1_000_000 }),
				devinMemberSpec("glm-5-2-none-1m", { contextWindow: 1_000_000, reasoning: false }),
			],
			{ table: devinTable },
		);
		expect(paid).toHaveLength(1);
		expect(paid[0]?.id).toBe("glm-5-2-1m");
		expect(paid[0]?.contextWindow).toBe(1_000_000);
		expect(paid[0]?.thinking?.effortRouting).toEqual({
			off: "glm-5-2-none-1m",
			high: "glm-5-2-1m",
			xhigh: "glm-5-2-max-1m",
		});
	});
});

describe("Cursor Grok tier routing (issue #8803)", () => {
	const RAW_SIBLINGS = [
		...["low", "medium", "high"].map(tier => `cursor-grok-4.5-${tier}`),
		...["low", "medium", "high", "xhigh"].map(tier => `cursor-grok-4.6-${tier}`),
	].flatMap(id => [id, `${id}-fast`]);

	it("collapses effort siblings per -fast lane, routes efforts, and defaults to -medium (issue #9478)", () => {
		const collapsed = collapseVariants(
			RAW_SIBLINGS.map(id => cursorMemberSpec(id)),
			{ table: cursorTable },
		);
		expect(ids(collapsed)).toEqual(["4.5", "4.5-fast", "4.6", "4.6-fast"].map(s => `cursor-grok-${s}`));

		const g46 = byId(collapsed, "cursor-grok-4.6");
		expect(g46.name).toBe("Grok 4.6");
		// Effort route forces reasoning even though every member said false.
		expect(g46.reasoning).toBe(true);
		expect(g46.thinking?.mode).toBe("effort");
		expect(g46.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(g46.thinking?.requiresEffort).toBe(true);
		expect(wire(g46, Effort.XHigh)).toBe("cursor-grok-4.6-xhigh");
		expect(wire(byId(collapsed, "cursor-grok-4.6-fast"), Effort.High)).toBe("cursor-grok-4.6-high-fast");
		// 4.5 has no xhigh sibling: the ceiling stays at high.
		expect(byId(collapsed, "cursor-grok-4.5").thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);

		// The Start plan refuses the -low floor; the collapsed default and
		// effort-less clamp target must both be the fixed-settings tier.
		for (const spec of collapsed) {
			const requestModelId = spec.id.replace(/(-fast)?$/, "-medium$1");
			expect(spec.requestModelId).toBe(requestModelId);
			const model = buildModel(spec);
			expect(defaultSupportedEffort(model)).toBe(Effort.Medium);
			expect(resolveWireModelId(model, defaultSupportedEffort(model))).toBe(requestModelId);
		}
	});

	it("collapses built Grok 4.7 rows per service-tier lane before their per-row effort ladders leak (#12773)", () => {
		const tiers = ["low", "medium", "high", "xhigh"];
		const collapsed = collapseBuiltVariants(
			[...tiers.map(tier => `grok-4.7-${tier}`), ...tiers.map(tier => `grok-4.7-${tier}-fast`)].map(id =>
				buildModel({ ...cursorMemberSpec(id), reasoning: true }),
			),
		);
		expect(collapsed.map(model => model.id)).toEqual(["grok-4.7", "grok-4.7-fast"]);
		const [grok, fast] = collapsed;
		if (!grok || !fast) throw new Error("grok-4.7 lanes did not collapse");
		expect(grok.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(fast.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(resolveWireModelId(grok, Effort.XHigh)).toBe("grok-4.7-xhigh");
		expect(resolveWireModelId(fast, Effort.XHigh)).toBe("grok-4.7-xhigh-fast");
		expect(resolveWireModelId(fast, Effort.Low)).toBe("grok-4.7-low-fast");
	});

	it("re-points a stale collapsed snapshot pinned to -low back to -medium (issue #9478)", () => {
		const stale: ModelSpec<"cursor-agent"> = {
			...cursorMemberSpec("cursor-grok-4.6"),
			name: "Grok 4.6",
			reasoning: true,
			requestModelId: "cursor-grok-4.6-low",
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
				requiresEffort: true,
				effortRouting: Object.fromEntries(
					(["low", "medium", "high", "xhigh"] as const).map(tier => [tier, `cursor-grok-4.6-${tier}`]),
				),
			},
		};
		const requestIdAfter = (extra: string[], snapshot = stale) =>
			byId(
				collapseBuiltVariants([buildModel(snapshot), ...extra.map(id => buildModel(cursorMemberSpec(id)))]),
				"cursor-grok-4.6",
			).requestModelId;
		// Offline pass-through (no live siblings) and online discovery both re-point.
		expect(requestIdAfter([])).toBe("cursor-grok-4.6-medium");
		expect(
			requestIdAfter(RAW_SIBLINGS.filter(id => id.startsWith("cursor-grok-4.6-") && !id.endsWith("-fast"))),
		).toBe("cursor-grok-4.6-medium");
		// Account-specific discovery can omit the preferred tier. Do not route
		// effort-less requests to a sibling the account did not advertise.
		expect(
			requestIdAfter(["cursor-grok-4.6-low", "cursor-grok-4.6-high"], {
				...stale,
				requestModelId: "cursor-grok-4.6-medium",
			}),
		).toBe("cursor-grok-4.6-low");
	});
});

describe("Cursor GPT-5.6 tier routing (issue #9025)", () => {
	const TIERS = ["none", "low", "medium", "high", "xhigh", "max"];
	const RAW_SIBLINGS = ["luna", "sol", "terra"].flatMap(variant =>
		TIERS.flatMap(tier => [`gpt-5.6-${variant}-${tier}`, `gpt-5.6-${variant}-${tier}-fast`]),
	);
	const bundledLuna = (overrides: Partial<ModelSpec<"cursor-agent">> = {}): ModelSpec<"cursor-agent"> => ({
		...cursorMemberSpec("gpt-5.6-luna"),
		name: "GPT-5.6 Luna",
		cursorMaxMode: false,
		requestModelId: "gpt-5.6-luna-none",
		thinking: {
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			effortRouting: {
				off: "gpt-5.6-luna-none",
				...Object.fromEntries(TIERS.slice(1).map(tier => [tier, `gpt-5.6-luna-${tier}`])),
			},
		},
		...overrides,
	});

	it("collapses the 36 siblings into six lanes, keeping max mode when only the premium tiers carry it", () => {
		// The collapsed row is what the cursor-agent transport reads for the
		// `max_mode` request flag, while the wire id comes from effort routing —
		// dropping the flag sends `max_mode: false` on a max-mode-only wire id.
		const maxModeTier = /-(xhigh|max)(-fast)?$/;
		const collapsed = collapseVariants(
			RAW_SIBLINGS.map(id => cursorMemberSpec(id, { cursorMaxMode: maxModeTier.test(id) })),
			{ table: cursorTable },
		);
		expect(ids(collapsed)).toEqual(["luna", "sol", "terra"].flatMap(v => [`gpt-5.6-${v}`, `gpt-5.6-${v}-fast`]));
		const luna = byId(collapsed, "gpt-5.6-luna");
		expect(luna.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
		// `-none` is the thinking-off tier; the -fast lane routes onto its own sibling ids.
		expect(wire(byId(collapsed, "gpt-5.6-sol"), undefined)).toBe("gpt-5.6-sol-none");
		expect(wire(byId(collapsed, "gpt-5.6-terra-fast"), Effort.XHigh)).toBe("gpt-5.6-terra-xhigh-fast");
		expect(luna.cursorMaxMode).toBe(true);
		expect(wire(luna, Effort.Max)).toBe("gpt-5.6-luna-max");
		// The OR cannot say which tier needed max mode, so the transport reads the members' own markers per wire id.
		expect(luna.cursorMaxModeRoutes).toEqual(
			Object.fromEntries(TIERS.map(tier => [`gpt-5.6-luna-${tier}`, tier === "xhigh" || tier === "max"])),
		);
	});

	it("lifts the live max-mode flag onto a bundled collapsed row (existing-collapsed merge)", () => {
		// The existing-collapsed pass-through keeps the snapshot verbatim, so live
		// `-xhigh`/`-max` marks have to be lifted onto the row.
		const bundled = buildModel(bundledLuna({ reasoning: true }));
		const tiers = (marked: boolean) =>
			TIERS.map(tier =>
				buildModel(
					cursorMemberSpec(`gpt-5.6-luna-${tier}`, {
						cursorMaxMode: marked && (tier === "xhigh" || tier === "max"),
					}),
				),
			);
		const luna = byId(collapseBuiltVariants([bundled, ...tiers(true)]), "gpt-5.6-luna");
		expect(luna.cursorMaxMode).toBe(true);
		expect(resolveWireModelId(luna, Effort.Max)).toBe("gpt-5.6-luna-max");
		expect(luna.cursorMaxModeRoutes?.["gpt-5.6-luna-max"]).toBe(true);
		expect(luna.cursorMaxModeRoutes?.["gpt-5.6-luna-low"]).toBe(false);
		// A roster that marks no tier leaves the snapshot's own flag alone.
		expect(byId(collapseBuiltVariants([bundled, ...tiers(false)]), "gpt-5.6-luna").cursorMaxMode).toBe(false);
	});

	it("derives max mode from bundled routing when Cursor discovery is unavailable", () => {
		const [luna] = collapseVariants([bundledLuna()], { table: cursorTable });
		expect(luna?.cursorMaxMode).toBe(true);
	});
});

describe("Cursor generic tier routing (issue #9237)", () => {
	it("collapses live pure-effort siblings into logical standard and fast lanes", () => {
		const raw = ["none", "minimal", "low", "medium", "high", "xhigh", "max"].flatMap(tier => [
			cursorMemberSpec(`gpt-5.5-${tier}`, { name: `GPT-5.5 ${tier}` }),
			cursorMemberSpec(`gpt-5.5-${tier}-fast`, { name: `GPT-5.5 ${tier} Fast` }),
		]);
		const collapsed = collapseVariants(raw);
		expect(ids(collapsed)).toEqual(["gpt-5.5", "gpt-5.5-fast"]);
		const standard = byId(collapsed, "gpt-5.5");
		const fast = byId(collapsed, "gpt-5.5-fast");
		expect(standard.name).toBe("GPT-5.5");
		expect(fast.name).toBe("GPT-5.5 Fast");
		expect(standard.thinking?.efforts).toEqual([
			Effort.Minimal,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
			Effort.Max,
		]);
		expect(wire(standard, undefined)).toBe("gpt-5.5-none");
		expect(wire(standard, Effort.XHigh)).toBe("gpt-5.5-xhigh");
		expect(wire(fast, Effort.Max)).toBe("gpt-5.5-max-fast");
	});

	it("maps Cursor's extra-high suffix to xhigh", () => {
		const collapsed = collapseVariants(
			["none", "low", "extra-high"].map(tier => cursorMemberSpec(`gpt-5.5-${tier}`, { name: `GPT-5.5 ${tier}` })),
		);
		expect(collapsed.map(model => model.id)).toEqual(["gpt-5.5"]);
		expect(collapsed[0]?.thinking?.efforts).toEqual([Effort.Low, Effort.XHigh]);
		expect(collapsed[0] && wire(collapsed[0], Effort.XHigh)).toBe("gpt-5.5-extra-high");
	});

	it("keeps a reference-backed base and its existing thinking ladders intact", () => {
		const ladder = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] } as const;
		const raw = [
			cursorMemberSpec("gpt-5.2", { reasoning: true, contextWindow: 400_000, thinking: ladder }),
			cursorMemberSpec("gpt-5.2-low", { contextWindow: 400_000 }),
			cursorMemberSpec("gpt-5.2-high", { reasoning: true, contextWindow: 400_000, thinking: ladder }),
		];
		const collapsed = collapseVariants(raw);
		expect(collapsed.map(model => model.id)).toEqual(raw.map(model => model.id));
		expect(collapsed[0]?.thinking?.efforts).toEqual(ladder.efforts);
		expect(collapsed[0]?.contextWindow).toBe(400_000);
	});

	it.each([
		[
			"context SKUs differ",
			[
				cursorMemberSpec("gemini-3.6-flash-low", { contextWindow: 200_000 }),
				cursorMemberSpec("gemini-3.6-flash-high", { contextWindow: 1_000_000 }),
			],
		],
		[
			"max-mode SKUs differ",
			[
				cursorMemberSpec("gemini-3.7-flash-low", { cursorMaxMode: false }),
				cursorMemberSpec("gemini-3.7-flash-max", { cursorMaxMode: true }),
			],
		],
		[
			"names are product -max or split -thinking",
			[
				"gpt-5.1-codex-low",
				"gpt-5.1-codex-max",
				"gpt-5.1-codex-max-high",
				"gpt-5.1-codex-max-xhigh",
				"claude-opus-5-low",
				"claude-opus-5-medium",
				"claude-opus-5-high",
				"claude-opus-5-thinking-xhigh",
				"claude-opus-5-thinking-max",
			].map(id => cursorMemberSpec(id)),
		],
	])("keeps tier-looking siblings separate when %s", (_label, raw) => {
		expect(collapseVariants(raw).map(model => model.id)).toEqual(raw.map(model => model.id));
	});

	it("dedupes live tiers beside matching collapsed static rows", () => {
		const raw = ["low", "high"].flatMap(tier => [
			buildModel(cursorMemberSpec(`review-merged-9237-${tier}`)),
			buildModel(cursorMemberSpec(`review-merged-9237-${tier}-fast`)),
		]);
		const merged = collapseBuiltVariants([...collapseBuiltVariants(raw), ...raw]);
		expect(ids(merged)).toEqual(["review-merged-9237", "review-merged-9237-fast"]);
		expect(resolveWireModelId(byId(merged, "review-merged-9237"), Effort.High)).toBe("review-merged-9237-high");
	});

	it("retargets internal model references whose destination tier collapses", () => {
		const sourceOverrides = {
			contextPromotionTarget: "cursor/review-promotion-target-low",
			compactionModel: "review-promotion-target-high",
		};
		const collapsed = collapseVariants([
			cursorMemberSpec("review-promotion-target-low"),
			cursorMemberSpec("review-promotion-target-high"),
			cursorMemberSpec("review-promotion-source-none", sourceOverrides),
			cursorMemberSpec("review-promotion-source-high", sourceOverrides),
		]);
		const source = byId(collapsed, "review-promotion-source");
		expect(source.contextPromotionTarget).toBe("cursor/review-promotion-target");
		expect(source.compactionModel).toBe("review-promotion-target");
	});

	it("preserves references to live tiers after an earlier family becomes unsafe", () => {
		collapseVariants([
			cursorMemberSpec("review-changing-target-low"),
			cursorMemberSpec("review-changing-target-high"),
		]);
		const collapsed = collapseVariants([
			cursorMemberSpec("review-changing-target-low", { contextWindow: 200_000 }),
			cursorMemberSpec("review-changing-target-high", { contextWindow: 1_000_000 }),
			cursorMemberSpec("review-changing-source", {
				contextPromotionTarget: "cursor/review-changing-target-low",
				compactionModel: "review-changing-target-high",
			}),
		]);
		const source = byId(collapsed, "review-changing-source");
		expect(source.contextPromotionTarget).toBe("cursor/review-changing-target-low");
		expect(source.compactionModel).toBe("review-changing-target-high");
	});
});

describe("variant aliases", () => {
	it("resolves members per provider, in bare lookups, and in reverse", () => {
		expect(resolveVariantSelector("devin", "claude-opus-5-xhigh")).toBe("claude-opus-5");
		expect(resolveVariantSelector("devin", "claude-opus-5-max-fast")).toBe("claude-opus-5-fast");
		expect(resolveVariantSelector("anthropic", "claude-opus-5-low")).toBeUndefined();

		const hit = resolveBareVariantSelector("CLAUDE-OPUS-5-LOW");
		expect(hit?.id).toBe("claude-opus-5");
		expect(hit?.providers).toContain("devin");
		expect(resolveBareVariantSelector("gpt-4o")).toBeUndefined();

		const sources = getVariantAliasSources("devin", "claude-opus-5");
		expect(sources).toContain("claude-opus-5-low");
		expect(sources).toContain("claude-opus-5-max");
		expect(getVariantAliasSources("openai", "gpt-4o")).toEqual([]);
	});

	it("registers selector aliases for dynamically collapsed Cursor tier families", () => {
		const collapsed = collapseVariants(
			["low", "high", "low-fast", "high-fast"].map(tier => cursorMemberSpec(`review-model-9237-${tier}`)),
		);
		expect(ids(collapsed)).toEqual(["review-model-9237", "review-model-9237-fast"]);
		expect(resolveVariantSelector("cursor", "review-model-9237-high")).toBe("review-model-9237");
		expect(resolveVariantSelector("CURSOR", "review-model-9237-low-fast")).toBe("review-model-9237-fast");
		expect(resolveBareVariantSelector("review-model-9237-high")).toEqual({
			id: "review-model-9237",
			providers: ["cursor"],
		});
		expect(getVariantAliasSources("cursor", "review-model-9237")).toEqual([
			"review-model-9237-low",
			"review-model-9237-high",
		]);
		expect(getVariantAliasSources("cursor", "review-model-9237-fast")).toEqual([
			"review-model-9237-low-fast",
			"review-model-9237-high-fast",
		]);
	});

	it("keeps provider-scoped aliases out of bare-id and reverse lookups", () => {
		const aliases = {
			opus: "claude-opus-5",
			haiku: "claude-haiku-4-5",
			gpt: "gpt-5-6-terra",
			swe: "swe-1-7-lightning",
		};
		expect(resolveVariantSelector("devin", "SWE")).toBe("swe-1-7-lightning");
		for (const alias in aliases) {
			expect(resolveVariantSelector("devin", alias)).toBe(aliases[alias as keyof typeof aliases]);
			// Generic labels must stay meaningless without a provider.
			expect(resolveBareVariantSelector(alias)).toBeUndefined();
			expect(resolveVariantSelector("cursor", alias)).toBeUndefined();
		}
		// ...and must never re-key config off the collapsed model.
		expect(getVariantAliasSources("devin", "claude-opus-5")).not.toContain("opus");
	});

	it.each([
		["gpt-5.6-terra", "gpt-5-6-terra"],
		["swe-1.7-lightning", "swe-1-7-lightning"],
		["claude-haiku-4.5", "claude-haiku-4-5"],
		// Members still win over provider aliases.
		["claude-opus-5-max", "claude-opus-5"],
	])("resolves the native Devin spelling %s to %s", (selector, logical) => {
		expect(resolveVariantSelector("devin", selector)).toBe(logical);
	});

	it("scopes collapsed-spec detection to routing and hand-table families", () => {
		const [collapsed] = collapseDevin(["claude-opus-5-low"]);
		expect(collapsed && isCollapsedVariantSpec(collapsed)).toBe(true);
		expect(isCollapsedVariantSpec(devinMemberSpec("claude-opus-5-low"))).toBe(false);
		// Copilot long-context variants carry requestModelId but are NOT
		// collapsed specs — the generator rebake must not skip them.
		expect(
			isCollapsedVariantSpec(
				pairSpec("claude-opus-4.7-1m", { provider: "github-copilot", requestModelId: "claude-opus-4.7" }),
			),
		).toBe(false);
	});
});

describe("resolveWireModelId", () => {
	it("survives buildModel and routes per effort with requestModelId fallback", () => {
		const [collapsed] = collapseDevin(["low", "medium", "high", "xhigh", "max"].map(tier => `claude-opus-5-${tier}`));
		if (!collapsed) throw new Error("claude-opus-5 did not collapse");
		const model = buildModel(collapsed);
		expect(model.thinking?.effortRouting).toEqual(collapsed.thinking?.effortRouting);
		expect(resolveWireModelId(model, Effort.High)).toBe("claude-opus-5-high");
		expect(resolveWireModelId(model, Effort.Max)).toBe("claude-opus-5-max");

		// Dropped route (partial family) falls back to requestModelId.
		const [partial] = collapseDevin(["claude-opus-5-low"]);
		expect(partial && wire(partial, Effort.High)).toBe("claude-opus-5-low");
		// Models without routing serialize their own id.
		expect(wire(pairSpec("kimi-k2"), Effort.High)).toBe("kimi-k2");
	});
});

describe("merge-point collapsing (resolveProviderModels)", () => {
	async function tempDb(): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "variant-collapse-"));
		return path.join(dir, "models.db");
	}

	it("converges stale static raw ids with collapsed dynamic results", async () => {
		const cacheDbPath = await tempDb();
		const staticModels = ["claude-opus-5-low", "claude-opus-5-high", "standalone-model"].map(id =>
			devinMemberSpec(id),
		);
		const liveCollapsed = collapseDevin(["claude-opus-5-low", "claude-opus-5-high"]);
		const resolve = (dynamic: ModelSpec[] | null) =>
			resolveProviderModels(
				{ providerId: "devin", staticModels, fetchDynamicModels: () => Promise.resolve(dynamic), cacheDbPath },
				"online",
			);

		expect(ids((await resolve(liveCollapsed)).models)).toEqual(["claude-opus-5", "standalone-model"]);
		// The cache snapshot written above is collapsed too: a later resolve
		// whose dynamic fetch fails must not resurrect raw ids.
		const offline = await resolve(null);
		expect(offline.models.filter(m => m.id.startsWith("claude-opus-5")).map(m => m.id)).toEqual(["claude-opus-5"]);
	});

	it("collapses X/X-thinking pairs for providers without a hand table", async () => {
		const result = await resolveProviderModels(
			{
				providerId: "venice",
				staticModels: [pairSpec("kimi-k2"), thinkingTwin("kimi-k2-thinking")],
				cacheDbPath: await tempDb(),
			},
			"offline",
		);
		expect(result.models.map(m => m.id)).toEqual(["kimi-k2"]);
		const model = result.models[0];
		expect(model?.reasoning).toBe(true);
		expect(model && resolveWireModelId(model, Effort.High)).toBe("kimi-k2-thinking");
		expect(model && resolveWireModelId(model, undefined)).toBe("kimi-k2");
	});
});
