import { describe, expect, it } from "bun:test";
import type { UsageLimit } from "@oh-my-pi/pi-ai/usage";
import { formatRemaining, formatRemainingOnlyTotal } from "../../src/slash-commands/helpers/usage-amounts";

function cnyBalance(remaining: number): UsageLimit {
	return {
		id: "deepseek:cny",
		label: "CNY balance",
		scope: { provider: "deepseek", windowId: "balance", shared: true },
		amount: { remaining, unit: "unknown", currency: "CNY" },
		status: "ok",
	};
}

describe("CNY usage balances", () => {
	it("renders yuan remaining and debt amounts with the ¥ symbol", () => {
		expect(formatRemaining(110, "unknown", "CNY")).toBe("¥110.00 left");
		expect(formatRemaining(-1.5, "unknown", "CNY")).toBe("¥1.50 debt");
	});

	it("keeps USD behavior, formats generic ISO currencies, and refuses mixed totals", () => {
		expect(formatRemaining(5, "usd")).toBe("$5.00 left");
		expect(formatRemaining(7, "unknown", "EUR")).toBe("7.00 EUR left");
		const eurBalance: UsageLimit = {
			id: "deepseek:eur",
			label: "EUR balance",
			scope: { provider: "deepseek", windowId: "balance", shared: true },
			amount: { remaining: 7, unit: "unknown", currency: "EUR" },
			status: "ok",
		};
		expect(formatRemainingOnlyTotal([cnyBalance(110), eurBalance])).toBeUndefined();
	});

	it("totals a shared CNY account balance once instead of once per key", () => {
		expect(formatRemainingOnlyTotal([cnyBalance(110), cnyBalance(110)])).toBe("¥110.00 left");
	});
});
