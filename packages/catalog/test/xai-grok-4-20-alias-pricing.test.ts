import { expect, it } from "bun:test";
import { buildModel } from "../src/build";
import type { Provider, TokenCost } from "../src/types";

import { fixtureModel } from "./helpers/ucatalog1";

const stale = { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 0 };
const generation = { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 };
const other = { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 };

const cases: [Provider, string, TokenCost, TokenCost][] = [
	["xai", "grok-4.20-beta-latest-reasoning", stale, generation],
	["xai", "grok-4.20-beta-latest-non-reasoning", stale, generation],
	["xai", "grok-4.20-multi-agent-beta-latest", stale, generation],
	["xai-oauth", "grok-4.20-multi-agent-0309", stale, generation],
	["xai", "grok-4.20-0309-reasoning", generation, generation],
	["xai", "grok-4.20-0309-non-reasoning", generation, generation],
	["xai", "grok-4.7", other, other],
	["xai-oauth", "grok-4.7", other, other],
];
it.each(cases)("uses the correct generation card on %s/%s (#18404)", (provider, id, cost, expected) => {
	const model = buildModel(fixtureModel(id, "openai-responses", provider, { cost, baseUrl: "https://api.x.ai/v1" }));
	expect(model.cost).toMatchObject(expected);
	expect(model.cost.longContext).toEqual({
		inputThreshold: 200_000,
		inputThresholdInclusive: true,
		input: expected.input * 2,
		output: expected.output * 2,
		cacheRead: expected.cacheRead * 2,
		cacheWrite: 0,
	});
});
