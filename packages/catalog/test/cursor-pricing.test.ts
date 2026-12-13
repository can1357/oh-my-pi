import { describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { card, modelSpec } from "./helpers/tcatalog2";

/** Builds a zero-cost discovery spec, mirroring GetUsableModels (no pricing upstream). */
const model = (id: string) =>
	buildModel(modelSpec(id, "cursor-agent", "cursor", { baseUrl: "https://api2.cursor.sh", contextWindow: 200_000 }));
const cost = (id: string) => model(id).cost;

/** Every `${base}${variant}${suffix}` wire id. */
const lanes = (base: string, variants: string[], suffixes = [""]) =>
	variants.flatMap(variant => suffixes.map(suffix => `${base}${variant}${suffix}`));

describe("cursor API-equivalent pricing", () => {
	it("applies Cursor rate cards: fast multipliers, exact ids over globs, and long-context tiers", () => {
		expect(cost("cursor-grok-4.6-fast")).toMatchObject(card(4, 12, 1));
		// Grok 4.5 Fast output is 3x base per the Cursor docs, unlike 4.6 Fast.
		expect(cost("cursor-grok-4.5-fast")).toMatchObject(card(4, 18, 1));
		// Opus 5.5's fast lane bills at base since no fast multiplier is published.
		expect(cost("claude-opus-5-5-fast")).toMatchObject(card(4, 20, 0.2, 5));
		expect(cost("grok-4.7-medium")).toMatchObject({
			...card(2, 6, 0.5),
			longContext: { inputThreshold: 256_000, ...card(4, 12, 1) },
		});
		// Fast long context bills at 3x standard rates (1.5x the fast base card).
		expect(cost("grok-4.7-xhigh-fast")).toMatchObject({
			...card(4, 12, 1),
			longContext: { inputThreshold: 256_000, ...card(6, 18, 1.5) },
		});
		// GPT-5.6: 2x input and cache, 1.5x output above 272K.
		expect(cost("gpt-5.6-sol")).toMatchObject({
			...card(4, 20, 0.4, 5),
			longContext: { inputThreshold: 272_000, ...card(8, 30, 0.8, 10) },
		});
		// Claude Haiku 5.5's 5x tier above 100K applies on both lanes.
		for (const id of ["claude-haiku-5-5", "claude-haiku-5-5-1m"]) {
			expect(cost(id), id).toMatchObject({
				...card(0.1, 0.5, 0.01, 0.125),
				longContext: { inputThreshold: 100_000, ...card(0.5, 2.5, 0.05, 0.625) },
			});
		}
		// DeepSeek V4.1 Flash 1017 bills one card for its bare id and every reasoning-effort wire id.
		for (const id of lanes("deepseek-v41-flash-1017", ["", "-none", "-low", "-medium", "-high", "-max"])) {
			expect(cost(id), id).toMatchObject(card(0.3, 1.2, 0.006));
		}
	});

	it("keeps the explicit 500K Grok 4.7 lanes uncapped and on their own cards", () => {
		for (const [id, input, output, cacheRead] of [
			["grok-4.7-500k", 4, 12, 1],
			["grok-4.7-500k-fast", 6, 18, 1.5],
		] as const) {
			const lane = model(id);
			expect(lane.longContextWindowUncapped, id).toBe(true);
			// The exact-id card wins over the `grok-4.7*` globs' cheaper 256K-lane card.
			expect(lane.cost, id).toMatchObject(card(input, output, cacheRead));
		}
		// The base lane's wire context is pinned to 256k; it must keep the cap.
		expect(model("grok-4.7").longContextWindowUncapped).toBeUndefined();
	});

	it("prices every served catalog id; only docs-absent ids stay zero", () => {
		// Snapshot of the Cursor roster on 2026-09-22, plus DeepSeek V4.1 Flash 1017 (served from 2026-10-27).
		// A newly served id without a cost-patch rule fails here instead of silently billing at zero.
		const efforts = ["low", "medium", "high", "xhigh", "max"];
		const servedIds = [
			"claude-4-sonnet",
			"claude-4.5-opus-high",
			"claude-4.5-sonnet",
			"claude-4.6-opus-high",
			"claude-4.6-opus-max",
			"claude-4.6-sonnet-medium",
			...lanes("claude-fable-5-1-", efforts),
			...lanes("claude-fable-5-2", ["", "-1m"], ["", "-fast"]),
			...lanes("claude-fable-5-", efforts),
			"claude-haiku-4-5",
			...lanes("claude-opus-4-7-", efforts, ["", "-fast"]),
			...lanes("claude-opus-4-8-", efforts, ["", "-fast"]),
			...lanes("claude-opus-5-5", ["", "-fast"]),
			...lanes("claude-opus-5-", ["low", "medium", "high", "thinking-xhigh", "thinking-max"], ["", "-fast"]),
			...lanes("claude-sonnet-5-", efforts),
			...lanes("claude-sonnet-5-5", ["", "-1m"]),
			...lanes("composer-", ["1", "1.5", "2.5", "2.5-fast"]),
			...lanes("cursor-grok-4.", ["5", "6"], ["", "-fast"]),
			...lanes("deepseek-v41-flash-1017-", ["none", "low", "medium", "high", "max"]),
			"default",
			...lanes("gemini-", [
				"2.5-flash",
				"3-flash",
				"3-pro",
				"3.1-pro",
				"3.5-flash",
				"3.6-flash",
				"3.7-flash",
				"3.8-flash",
			]),
			...lanes("gemini-4-", ["argon", "carbon"]),
			...lanes("gemini-4-", ["hydrogen", "neon"], ["", "-1m"]),
			...lanes("glm-", ["5.2", "5p3", "5p3-flash"]),
			"gpt-5-mini",
			...lanes("gpt-5.1", ["", "-high", "-low", "-codex-max", "-codex-max-high", "-codex-mini"]),
			...lanes("gpt-5.2", ["", "-high", "-low", "-xhigh"], ["", "-fast"]),
			...lanes("gpt-5.2-codex", ["", "-high", "-low", "-xhigh"], ["", "-fast"]),
			...lanes("gpt-5.3-codex", ["", "-high", "-low", "-xhigh"], ["", "-fast"]),
			"gpt-5.3-codex-spark-preview",
			...lanes("gpt-5.4", ["", "-fast", "-mini", "-nano"]),
			...lanes("gpt-5.5", ["", "-fast"]),
			...lanes("gpt-5.6-", ["luna", "sol", "terra"], ["", "-fast"]),
			...lanes("grok-4.7-", ["low", "medium", "high", "xhigh"], ["", "-fast"]),
			"grok-code-fast-1",
			...lanes("kimi-", ["k2.5", "k2.7-code", "k3-high", "k3-low", "k3-max"]),
			...lanes("muse-", ["spark-1.3", "wonder-1.0", "wonder-1.0-1m"]),
		];
		// Absent from https://cursor.com/docs/models-and-pricing; left unpriced rather than proxied from another card.
		const unpriced: Record<string, true> = {
			"composer-1": true,
			"composer-1.5": true,
			default: true,
			"grok-code-fast-1": true,
			"kimi-k2.5": true,
		};
		for (const id of servedIds) {
			if (unpriced[id]) {
				expect(cost(id), id).toMatchObject(card(0, 0, 0));
			} else {
				expect(cost(id).input, `${id} input`).toBeGreaterThan(0);
				expect(cost(id).output, `${id} output`).toBeGreaterThan(0);
			}
		}
	});
});
