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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { dueEffectiveRate } from "@oh-my-pi/pi-catalog/pricing";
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

	it("maps explicit cache_read_price, cache_write_price, and custom batch_size on both tiers", async () => {
		const { models } = await resolveProviderModels(
			{
				...copilotOptions([
					{
						id: "mai-code-1.1-flash",
						name: "MAI-Code-1.1-Flash",
						capabilities: {
							type: "chat",
							limits: {
								max_context_window_tokens: 256_000,
								max_prompt_tokens: 128_000,
								max_output_tokens: 128_000,
							},
							supports: {
								vision: true,
								streaming: true,
								tool_calls: true,
								reasoning_effort: ["low", "medium", "high"],
							},
						},
						billing: {
							token_prices: {
								batch_size: 1_000_000,
								default: { input_price: 20, output_price: 120, cache_read_price: 2, cache_write_price: 25 },
							},
						},
					},
					{
						id: "gpt-9-scaled",
						name: "GPT-9 Scaled",
						capabilities: {
							type: "chat",
							limits: {
								max_context_window_tokens: 1_000_000,
								max_prompt_tokens: 900_000,
								max_output_tokens: 100_000,
							},
							supports: { vision: true, streaming: true, tool_calls: true },
						},
						billing: {
							token_prices: {
								batch_size: 100_000,
								default: {
									max_prompt_tokens: 200_000,
									input_price: 10,
									output_price: 50,
									cache_read_price: 1,
									cache_write_price: 12.5,
								},
								long_context: {
									max_prompt_tokens: 900_000,
									input_price: 20,
									output_price: 75,
									cache_read_price: 2,
									cache_write_price: 25,
								},
							},
						},
					},
				]),
				cacheDbPath: ":memory:",
			},
			"online",
		);
		const byId = new Map(models.map(model => [model.id, model.cost]));
		expect(byId.get("mai-code-1.1-flash")).toEqual({ input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 });
		expect(byId.get("gpt-9-scaled")).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
		expect(byId.get("gpt-9-scaled-1m")).toEqual({ input: 2, output: 7.5, cacheRead: 0.2, cacheWrite: 2.5 });
	});

	it("keeps only Copilot's own bundled price on batch_size: 0 unpriced sentinels", async () => {
		const unpriced = {
			batch_size: 0,
			default: { input_price: 0, output_price: 0, cache_read_price: 0, cache_write_price: 0 },
		};
		const cost = await resolveCosts([
			{
				id: "gpt-4o-2024-08-06",
				name: "GPT-4o",
				capabilities: {
					type: "chat",
					limits: { max_context_window_tokens: 128_000, max_prompt_tokens: 64_000, max_output_tokens: 16_384 },
					supports: { streaming: true, tool_calls: true },
				},
				billing: { token_prices: unpriced },
			},
			{
				id: "gpt-5.4-nano",
				name: "GPT-5.4 nano",
				capabilities: {
					type: "chat",
					limits: { max_context_window_tokens: 400_000, max_prompt_tokens: 272_000, max_output_tokens: 128_000 },
					supports: { vision: true, streaming: true, tool_calls: true, reasoning_effort: ["none", "low", "high"] },
				},
				billing: { token_prices: unpriced },
			},
		]);
		expect(cost("gpt-5.4-nano")).toEqual(getBundledModel("github-copilot", "gpt-5.4-nano").cost);
		expect(cost("gpt-5.4-nano")?.input).toBeGreaterThan(0);
		// Not bundled for Copilot: the cross-provider reference's list price must not leak in.
		expect(cost("gpt-4o-2024-08-06")).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("schedules billing.promo discounts with expiry on base and -1m tiers without double-discounting", async () => {
		const endsAt = "2099-05-18T00:00:00Z";
		const endsAtMs = Date.parse(endsAt);
		const { models } = await resolveProviderModels(
			{
				...copilotOptions([
					{
						id: "gpt-9-promo",
						name: "GPT-9 Promo",
						capabilities: {
							type: "chat",
							limits: {
								max_context_window_tokens: 1_000_000,
								max_prompt_tokens: 900_000,
								max_output_tokens: 100_000,
							},
							supports: { vision: true, streaming: true, tool_calls: true },
						},
						billing: {
							promo: { discount_percent: 50, ends_at: endsAt },
							token_prices: {
								batch_size: 1_000_000,
								default: {
									max_prompt_tokens: 200_000,
									input_price: 100,
									output_price: 500,
									cache_read_price: 10,
									cache_write_price: 125,
								},
								long_context: {
									max_prompt_tokens: 900_000,
									input_price: 200,
									output_price: 750,
								},
							},
						},
					},
					{
						id: "gpt-9-promo-bad-date",
						name: "GPT-9 Promo Bad Date",
						capabilities: {
							type: "chat",
							limits: {
								max_context_window_tokens: 400_000,
								max_prompt_tokens: 272_000,
								max_output_tokens: 128_000,
							},
							supports: { vision: true, streaming: true, tool_calls: true },
						},
						billing: {
							promo: { discount_percent: 50, ends_at: "not-a-date" },
							token_prices: {
								batch_size: 1_000_000,
								default: { input_price: 100, output_price: 500, cache_read_price: 10, cache_write_price: 0 },
							},
						},
					},
				]),
				cacheDbPath: ":memory:",
			},
			"online",
		);
		const base = models.find(model => model.id === "gpt-9-promo")!;
		const long = models.find(model => model.id === "gpt-9-promo-1m")!;
		const badDate = models.find(model => model.id === "gpt-9-promo-bad-date")!;
		expect(base.cost).toMatchObject({ input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 });
		expect(dueEffectiveRate(base.cost.timeBased, endsAtMs - 1)).toMatchObject({
			input: 0.5,
			output: 2.5,
			cacheRead: 0.05,
			cacheWrite: 0.625,
		});
		expect(dueEffectiveRate(base.cost.timeBased, endsAtMs)).toMatchObject({
			input: 1,
			output: 5,
			cacheRead: 0.1,
			cacheWrite: 1.25,
		});
		// Omitted long-tier cache legs inherit undiscounted base cache legs, then get 50% promo once (not 25%).
		expect(long.cost).toMatchObject({ input: 1, output: 3.75, cacheRead: 0.05, cacheWrite: 0.625 });
		expect(dueEffectiveRate(long.cost.timeBased, endsAtMs)).toMatchObject({
			input: 2,
			output: 7.5,
			cacheRead: 0.1,
			cacheWrite: 1.25,
		});
		// Malformed ends_at refuses to apply an unbounded perpetual discount.
		expect(badDate.cost).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 });
	});

	it("honors live billing.promo expiry on mai-code-2 and skips -1m promo when default prices are absent", async () => {
		const liveEndsAt = "2027-01-01T00:00:00Z";
		const liveEndsAtMs = Date.parse(liveEndsAt);
		const { models } = await resolveProviderModels(
			{
				...copilotOptions([
					{
						id: "mai-code-2",
						name: "MAI Code 2",
						supported_endpoints: ["/responses"],
						capabilities: {
							type: "chat",
							limits: {
								max_context_window_tokens: 1_050_000,
								max_prompt_tokens: 922_000,
								max_output_tokens: 128_000,
							},
							supports: {
								vision: true,
								streaming: true,
								tool_calls: true,
								reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
							},
						},
						billing: {
							promo: { discount_percent: 50, ends_at: liveEndsAt },
							token_prices: {
								batch_size: 1_000_000,
								default: { input_price: 100, output_price: 500, cache_read_price: 5, cache_write_price: 0 },
							},
						},
					},
					{
						id: "gpt-6-sol",
						name: "GPT-6 Sol",
						supported_endpoints: ["/responses"],
						capabilities: {
							type: "chat",
							limits: {
								max_context_window_tokens: 1_000_000,
								max_prompt_tokens: 872_000,
								max_output_tokens: 128_000,
							},
							supports: { vision: true, streaming: true, tool_calls: true },
						},
						billing: {
							promo: { discount_percent: 50, ends_at: liveEndsAt },
							token_prices: {
								batch_size: 0,
								default: { max_prompt_tokens: 272_000, input_price: 0, output_price: 0 },
								long_context: { max_prompt_tokens: 872_000, input_price: 0, output_price: 0 },
							},
						},
					},
				]),
				cacheDbPath: ":memory:",
			},
			"online",
		);
		const mai = models.find(model => model.id === "mai-code-2")!;
		expect(dueEffectiveRate(mai.cost.timeBased, liveEndsAtMs - 1)).toMatchObject({
			input: 0.5,
			output: 2.5,
			cacheRead: 0.025,
			cacheWrite: 0,
		});
		expect(dueEffectiveRate(mai.cost.timeBased, liveEndsAtMs)).toMatchObject({
			input: 1,
			output: 5,
			cacheRead: 0.05,
			cacheWrite: 0,
		});
		expect(mai.cost.timeBased?.effectiveRates?.map(rate => rate.effectiveFrom)).toContain(liveEndsAtMs);
		expect(mai.cost.timeBased?.effectiveRates?.map(rate => rate.effectiveFrom)).not.toContain(
			Date.parse("2027-05-18T00:00:00Z"),
		);
		const unpricedLong = models.find(model => model.id === "gpt-6-sol-1m")!;
		expect(unpricedLong.cost.timeBased).toBeUndefined();
	});
});
