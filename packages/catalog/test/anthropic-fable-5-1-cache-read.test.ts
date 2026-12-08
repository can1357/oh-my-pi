import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { fixtureModel } from "./helpers/ucatalog1";

const current = "claude-fable-5-1";
const previous = "claude-fable-5";

// Anthropic's models endpoint omits prices; only Fable 5.1 received the cache-read cut.
test.each([
	[current, 0.25],
	[previous, 1],
	["claude-mythos-5", 1],
	["claude-opus-4-5", 0.5],
])("resolves the published cache-read rate for %s", (id, cacheRead) => {
	const model = buildModel(
		fixtureModel(id, "anthropic-messages", "anthropic", {
			baseUrl: "https://api.anthropic.com",
			contextWindow: 1,
			maxTokens: 1,
		}),
	);
	expect(model.cost.cacheRead).toBe(cacheRead);
	if (id === current)
		expect(model).toMatchObject({
			cost: { input: 10, output: 50, cacheWrite: 12.5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
	if (id === current || id === previous) expect(getBundledModel("anthropic", id).cost.cacheRead).toBe(cacheRead);
});
