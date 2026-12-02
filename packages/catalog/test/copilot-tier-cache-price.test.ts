/**
 * GitHub Copilot `billing.token_prices` tiers carry no cache-write price and often no `cache_price`.
 * An omitted leg carries over from the row the tier derives from, scaled by the tier's input ratio
 * only where the Copilot KDL (`tier-cache-follows-input`) says the rate card scales it. These assert
 * resolved models, after the merge with bundled rows and `buildModel`.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { AmbiguousOverlapError } from "@oh-my-pi/pi-catalog/compat/cascade";
import * as resolve from "@oh-my-pi/pi-catalog/compat/resolve";
import { AmbiguousIdentityError } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { githubCopilotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

/** A priced chat entry: `[max_prompt_tokens, input_price, output_price, cache_price?]` per tier. */
type Tier = [number, number, number, number?];
function entry(id: string, ...tiers: [Tier, Tier]) {
	const [defaultTier, longTier] = tiers.map(([max_prompt_tokens, input_price, output_price, cache_price]) => ({
		max_prompt_tokens,
		input_price,
		output_price,
		cache_price,
	}));
	return {
		id,
		name: id,
		capabilities: {
			type: "chat",
			limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 936_000, max_output_tokens: 64_000 },
			supports: { vision: true },
		},
		billing: { token_prices: { default: defaultTier, long_context: longTier } },
	};
}

const SONNET = entry("claude-sonnet-5.5", [200_000, 200, 1000], [936_000, 400, 1500]);
const HAIKU = entry("claude-haiku-5.5", [100_000, 10, 50], [936_000, 50, 250]);
const LUNA = entry("gpt-6-luna", [272_000, 10, 50], [936_000, 20, 75]);

const copilotOptions = (data: unknown[]) =>
	githubCopilotModelManagerOptions({ apiKey: "copilot-test-key", fetch: async () => Response.json({ data }) });

async function resolveCosts(data: unknown[]) {
	const { models } = await resolveProviderModels({ ...copilotOptions(data), cacheDbPath: ":memory:" }, "online");
	const costs = new Map(
		models.map(({ id, cost: { input, output, cacheRead, cacheWrite } }) => [
			id,
			{ input, output, cacheRead, cacheWrite },
		]),
	);
	return (id: string) => costs.get(id);
}

describe("Copilot tier cache pricing", () => {
	afterEach(() => vi.restoreAllMocks());

	it("carries omitted cache legs over unscaled, or scaled with input where the rate card does", async () => {
		const cost = await resolveCosts([SONNET, LUNA, HAIKU]);
		// The bundled Sonnet 5.5 row prices a cache read at $0.10/MTok and a write at $2.50/MTok.
		expect(cost("claude-sonnet-5.5")).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
		expect(cost("claude-sonnet-5.5-1m")).toEqual({ input: 4, output: 15, cacheRead: 0.1, cacheWrite: 2.5 });
		expect(cost("gpt-6-luna")).toMatchObject({ cacheRead: 0.01, cacheWrite: 0.125 });
		expect(cost("gpt-6-luna-1m")).toEqual({ input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 });
		// Haiku 5.5's long tier: the rate card's 5x cache legs.
		expect(cost("claude-haiku-5.5")).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 });
		expect(cost("claude-haiku-5.5-1m")).toEqual({ input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 });
	});

	it("uses a reported long-tier cache_price over the scaled fallback", async () => {
		const cost = await resolveCosts([entry("gpt-6-luna", [272_000, 10, 50, 1], [936_000, 20, 75, 3])]);
		expect(cost("gpt-6-luna")?.cacheRead).toBe(0.01);
		// The scaled fallback would be 0.02.
		expect(cost("gpt-6-luna-1m")?.cacheRead).toBe(0.03);
	});

	it("keeps the other live rows when a long tier's rules cannot resolve", async () => {
		// Stand in for a rule tree that cannot place two synthesized long tiers: one hits an equal-rank
		// rule overlap, the other an identity tie. Every other row resolves through the real rules.
		const resolveCatalogAxes = resolve.resolveCatalogAxes;
		const unplaceable = new Set<string>();
		spyOn(resolve, "resolveCatalogAxes").mockImplementation((spec, route) => {
			if (spec.id === "claude-sonnet-5.5-1m") {
				unplaceable.add(spec.id);
				throw new AmbiguousOverlapError("github-copilot", spec.id, "tierCacheFollowsInput", "a", "b");
			}
			if (spec.id === "claude-haiku-5.5-1m") {
				unplaceable.add(spec.id);
				throw new AmbiguousIdentityError(spec.id, "a", "b", "family");
			}
			return resolveCatalogAxes(spec, route);
		});
		const data = [SONNET, HAIKU, entry("gpt-6-luna", [272_000, 13, 50], [936_000, 26, 75])];
		const cost = await resolveCosts(data);
		expect([...unplaceable].sort()).toEqual(["claude-haiku-5.5-1m", "claude-sonnet-5.5-1m"]);
		// Live prices, not the bundled fallback a rejected response would leave; only unplaceable tiers drop.
		expect(cost("gpt-6-luna")?.input).toBe(0.13);
		expect(cost("gpt-6-luna-1m")?.input).toBe(0.26);
		expect(cost("claude-sonnet-5.5")?.input).toBe(2);
		expect(cost("claude-haiku-5.5")?.input).toBe(0.1);
		expect(cost("claude-sonnet-5.5-1m")).toBeUndefined();
		expect(cost("claude-haiku-5.5-1m")).toBeUndefined();
		// No sibling is synthesized, so neither base row promotes into a row that never resolves.
		const specs = new Map(((await copilotOptions(data).fetchDynamicModels?.()) ?? []).map(spec => [spec.id, spec]));
		expect(["claude-sonnet-5.5-1m", "claude-haiku-5.5-1m", "gpt-6-luna-1m"].map(id => specs.has(id))).toEqual([
			false,
			false,
			true,
		]);
		expect(specs.get("claude-sonnet-5.5")?.contextPromotionTarget).toBeUndefined();
		expect(specs.get("claude-haiku-5.5")?.contextPromotionTarget).toBeUndefined();
	});
});
