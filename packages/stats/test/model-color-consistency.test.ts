import { describe, expect, it } from "bun:test";
import { buildModelColorLookup, SERIES_COLORS } from "../src/client/data/colors";

describe("buildModelColorLookup", () => {
	it("ranks by requests, breaks ties by provider, and leaves the input unsorted", () => {
		const records = [
			{ model: "Luna", provider: "provider-luna", totalRequests: 10_505 },
			{ model: "Sol", provider: "provider-sol", totalRequests: 389 },
			{ model: "Fable", provider: "provider-fable", totalRequests: 106 },
			{ model: "Opus", provider: "provider-opus", totalRequests: 191 },
			{ model: "Shared", provider: "provider-z", totalRequests: 5 },
			{ model: "Shared", provider: "provider-a", totalRequests: 5 },
		];
		const original = structuredClone(records);

		const lookup = buildModelColorLookup(records);

		const ranked = ["Luna::provider-luna", "Sol::provider-sol", "Opus::provider-opus", "Fable::provider-fable"];
		expect([...ranked, "Shared::provider-a", "Shared::provider-z"].map(key => lookup.get(key))).toEqual(
			SERIES_COLORS.slice(0, 6),
		);
		expect(records).toEqual(original);
	});
});
