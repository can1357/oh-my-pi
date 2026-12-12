import { describe, expect, it, spyOn } from "bun:test";
import { buildModel } from "../src/build";
import { calculateUsageCost, getBundledModel, getEffectiveTokenCost } from "../src/models";
import type { Api, Model, ModelSpec, Provider, TokenCost } from "../src/types";
import { spec } from "./helpers/ucatalog2";

const UNPRICED = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// Midnight US Pacific (PST) on 2027-01-12, when paid Gemini 4 cache writes start.
const SWITCH = Date.parse("2027-01-12T08:00:00Z");
const BEFORE = SWITCH - 1;

const gemini = (provider: Provider, api: Api, id: string, cost: TokenCost) =>
	spec(api, provider, id, { reasoning: true, input: ["text", "image"], cost });
const rates = ({ input, output, cacheRead, cacheWrite }: TokenCost): TokenCost => ({
	input,
	output,
	cacheRead,
	cacheWrite,
});

function buildAt(timestamp: number, modelSpec: ModelSpec<Api>): Model<Api> {
	const clock = spyOn(Date, "now").mockReturnValue(timestamp);
	try {
		return buildModel(modelSpec);
	} finally {
		clock.mockRestore();
	}
}

const costAt = (timestamp: number, modelSpec: ModelSpec<Api>) => rates(buildAt(timestamp, modelSpec).cost);

/** Rates billed for a request at `timestamp`: one million tokens in each priced bucket. */
function billedAt(model: Model<Api>, timestamp: number): TokenCost {
	const usage = {
		input: 1_000_000,
		output: 1_000_000,
		cacheRead: 1_000_000,
		cacheWrite: 1_000_000,
		totalTokens: 4_000_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return rates(calculateUsageCost(model.cost, usage, timestamp));
}

describe("Gemini 4 paid cache writes (2027-01-12)", () => {
	it("bills Gemini API cache writes at 1.25x input from the switch, reads unchanged", () => {
		const hosts: [ModelSpec<Api>, TokenCost][] = [
			[
				// Argon/Carbon keep their Dec 2026 list card; only the write leg moves.
				gemini("google", "google-generative-ai", "gemini-4-carbon", UNPRICED),
				{ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			],
			[
				gemini("google", "google-generative-ai", "gemini-4-neon", UNPRICED),
				{ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3.75 },
			],
			[
				// Hydrogen's base price tracks upstream; only the write leg is pinned.
				gemini("google", "google-generative-ai", "gemini-4-hydrogen", {
					input: 1.5,
					output: 7.5,
					cacheRead: 0.075,
					cacheWrite: 0,
				}),
				{ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.875 },
			],
		];
		for (const [modelSpec, after] of hosts) {
			expect(costAt(BEFORE, modelSpec), `${modelSpec.id} before`).toEqual({ ...after, cacheWrite: 0 });
			expect(costAt(SWITCH, modelSpec), `${modelSpec.id} after`).toEqual(after);
			// A row built before the switch bills post-switch requests at the write rate.
			expect(billedAt(buildAt(BEFORE, modelSpec), SWITCH), `${modelSpec.id} billed after`).toEqual(after);
		}
	});

	it("leaves Vertex Argon/Carbon writes free and Gemini 3 untouched", () => {
		// Vertex's price page lists no cache-write rate for Argon or Carbon.
		const vertexCarbon = gemini("google-vertex", "google-vertex", "gemini-4-carbon", UNPRICED);
		expect(costAt(SWITCH, vertexCarbon)).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 });
		// Neon and Hydrogen do carry the paid-write rate on Vertex.
		const vertexNeon = gemini("google-vertex", "google-vertex", "gemini-4-neon", UNPRICED);
		expect(costAt(SWITCH, vertexNeon)).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3.75 });
		// Vertex Hydrogen switches only its write leg at the boundary; the
		// upstream base legs survive untouched.
		const vertexHydrogen = gemini("google-vertex", "google-vertex", "gemini-4-hydrogen", {
			input: 1.5,
			output: 7.5,
			cacheRead: 0.075,
			cacheWrite: 0,
		});
		expect(costAt(BEFORE, vertexHydrogen)).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
		expect(costAt(SWITCH, vertexHydrogen)).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.875 });
		// Gemini 3 and earlier keep free implicit cache writes.
		const flash = gemini("google", "google-generative-ai", "gemini-3.8-flash", {
			input: 0.75,
			output: 3.75,
			cacheRead: 0.075,
			cacheWrite: 0,
		});
		expect(costAt(SWITCH, flash)).toEqual({ input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 });
	});

	it("ships the schedule in the bundled rows", () => {
		const neon = getBundledModel("google", "gemini-4-neon");
		expect(rates(getEffectiveTokenCost(neon.cost, BEFORE))).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.15,
			cacheWrite: 0,
		});
		expect(rates(getEffectiveTokenCost(neon.cost, SWITCH))).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.15,
			cacheWrite: 3.75,
		});
		const hydrogen = getBundledModel("google-vertex", "gemini-4-hydrogen");
		expect(rates(getEffectiveTokenCost(hydrogen.cost, SWITCH))).toEqual({
			input: 1.5,
			output: 7.5,
			cacheRead: 0.075,
			cacheWrite: 1.875,
		});
	});
});
