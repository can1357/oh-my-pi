import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fixtureModel } from "./helpers/ucatalog1";

const cap = 32_768;
const cases: [string, number | null, number | null][] = [
	["kimi-k2.5", 131_072, cap],
	["kimi-k2.6-turbo", 131_072, cap],
	["accounts/fireworks/models/kimi-k2-instruct", 131_072, cap],
	["accounts/fireworks/routers/kimi-k2p6-turbo", 131_072, cap],
	["kimi-k2.5", 4_096, 4_096],
	["kimi-k2.6", null, cap],
	["kimi-k2.7-code", null, 65_536],
	["kimi-k2.7-code", 131_072, 131_072],
	["kimi-k2.7-code-highspeed", 131_072, 131_072],
	["accounts/fireworks/models/kimi-k2p7-code", 131_072, 131_072],
	["kimi-k1.5", 131_072, 131_072],
	["glm-5.1", 131_072, 131_072],
	["glm-5.1", null, null],
];

it.each(cases)(
	"caps or seeds Fireworks Kimi limits without raising explicit budgets (%s, %p)",
	(id, maxTokens, expected) => {
		for (const provider of ["fireworks", "firepass"] as const) {
			// Only Fireworks supplies the missing-output default.
			if (provider === "firepass" && maxTokens === null) continue;
			const model = buildModel(fixtureModel(id, "openai-completions", provider, { maxTokens }));
			expect(model.maxTokens).toBe(expected);
		}
	},
);
