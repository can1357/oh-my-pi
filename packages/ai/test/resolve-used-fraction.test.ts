import { expect, it } from "bun:test";
import { resolveUsedFraction, type UsageLimit } from "@oh-my-pi/pi-ai";

// The remaining-fraction fallback went missing in the TUI's local copy (#3317).
it.each<[UsageLimit["amount"], number | undefined]>([
	[{ usedFraction: 0.75, used: 50, limit: 100, remainingFraction: 0.5, unit: "tokens" }, 0.75],
	[{ used: 10, limit: 200, remainingFraction: 0.9, unit: "tokens" }, 0.05],
	[{ used: 5, limit: 0, unit: "percent" }, 0.05],
	[{ used: 84, unit: "percent" }, 0.84],
	[{ used: 84, unit: "tokens" }, undefined],
	[{ remainingFraction: 0.3, unit: "usd" }, 0.7],
	[{ remainingFraction: 1.5, unit: "usd" }, 0],
	[{ unit: "unknown" }, undefined],
	[{ usedFraction: 1.25, unit: "tokens" }, 1.25],
	[{ remainingFraction: 0, unit: "requests" }, 1],
])("resolves used fraction for %j to %s", (amount, expected) => {
	const actual = resolveUsedFraction({ id: "test", label: "Test limit", scope: { provider: "test" }, amount });
	expect(actual).toBe(expected);
});
