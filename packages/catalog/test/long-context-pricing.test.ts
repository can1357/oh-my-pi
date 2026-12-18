import { expect, it } from "bun:test";
import { calculateCost, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Usage } from "@oh-my-pi/pi-catalog/types";

it.each([
	["openai", 0],
	["openai", 1],
	["openai-codex", 1],
] as const)("bills the entire %s request at the correct tier %d tokens over the boundary", (provider, extra) => {
	const model = getBundledModel(provider, "gpt-5.6-sol");
	const tier = model.cost.longContext;
	if (!tier) throw new Error(`${provider}/gpt-5.6-sol lost long-context pricing`);
	const cacheRead = 200_000;
	const output = 10_000;
	const input = tier.inputThreshold - cacheRead + extra;
	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const expected = extra > 0 ? tier : model.cost;
	const bill = calculateCost(model, usage);
	const inputCost = (expected.input * input) / 1e6;
	const outputCost = (expected.output * output) / 1e6;
	const cacheCost = (expected.cacheRead * cacheRead) / 1e6;
	expect(bill.input).toBeCloseTo(inputCost, 10);
	expect(bill.output).toBeCloseTo(outputCost, 10);
	expect(bill.cacheRead).toBeCloseTo(cacheCost, 10);
	expect(bill.total).toBeCloseTo(inputCost + outputCost + cacheCost, 10);
});
