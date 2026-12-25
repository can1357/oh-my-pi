import { describe, expect, it } from "bun:test";
import type { UsageLimit } from "@oh-my-pi/pi-ai/usage";
import { formatRemaining, formatRemainingOnlyTotal } from "../../src/slash-commands/helpers/usage-amounts";

function cnyBalance(remaining: number): UsageLimit {
	return {
		id: "deepseek:cny",
		label: "CNY balance",
		scope: { provider: "deepseek", windowId: "balance", shared: true },
		amount: { remaining, unit: "cny" },
		status: "ok",
	};
}

describe("CNY usage balances", () => {
	it("renders yuan remaining and debt amounts with the ¥ symbol", () => {
		expect(formatRemaining(110, "cny")).toBe("¥110.00 left");
		expect(formatRemaining(-1.5, "cny")).toBe("¥1.50 debt");
	});

	it("totals a shared CNY account balance once instead of once per key", () => {
		expect(formatRemainingOnlyTotal([cnyBalance(110), cnyBalance(110)])).toBe("¥110.00 left");
	});
});
