import { describe, expect, it } from "bun:test";
import { pickCheapestModel } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";

function row(id: string, input: number, output: number, pricingStatus?: Model<Api>["pricingStatus"]) {
	return { id, cost: { input, output, cacheRead: 0, cacheWrite: 0 }, pricingStatus };
}

describe("pickCheapestModel", () => {
	it("picks the lowest input plus output price, keeping the earlier row on a tie", () => {
		const models = [row("mid", 1, 4), row("low-a", 0.5, 2), row("low-b", 2, 0.5), row("high", 3, 15)];
		expect(pickCheapestModel(models)?.id).toBe("low-a");
	});

	it("ranks a row without a rate card last but prices a declared free row at 0", () => {
		expect(pickCheapestModel([row("unpriced", 0, 0), row("paid", 1, 4)])?.id).toBe("paid");
		expect(pickCheapestModel([row("paid", 1, 4), row("free", 0, 0, "free")])?.id).toBe("free");
	});

	it("falls back to the first row when none is priced, and to nothing for no rows", () => {
		expect(pickCheapestModel([row("first", 0, 0), row("second", 0, 0)])?.id).toBe("first");
		expect(pickCheapestModel([])).toBeUndefined();
	});
});
