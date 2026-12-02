import { describe, expect, it } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { UsageRow, usageMetrics, type UsageRowProps } from "../src/ui/overlays/panels/usage-row";

function usageRow(total: number): UsageRowProps {
	return {
		usage: {
			input: 4242,
			output: 7,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
		},
	};
}

describe("per-request usage cost", () => {
	it("shows each request's cost in terminal metrics", () => {
		expect(usageMetrics(usageRow(0.0012345))).toContainEqual({ value: "$0.0012" });
	});

	it("omits zero cost", () => {
		expect(usageMetrics(usageRow(0)).some(metric => metric.value.startsWith("$"))).toBe(false);
	});

	it("bounds costs below the displayed precision", () => {
		expect(usageMetrics(usageRow(0.00001))).toContainEqual({ value: "<$0.0001" });
	});
	it("uses the subscription unit for request costs below display precision", () => {
		expect(usageMetrics({ ...usageRow(0.00001), usingSubscription: true })).toContainEqual({
			value: "S<0.0001",
		});
	});

	it("renders a request cost in the native usage row", () => {
		const terminal = createTestTerminal(() => ({ main: [UsageRow(usageRow(0.5))] }), { columns: 100, rows: 10 });
		expect(terminal.screen().join("\n")).toContain("$0.500");
	});

	it("uses the subscription unit for request costs and a plain amount otherwise", () => {
		const props = { ...usageRow(0.5), usingSubscription: true };
		expect(usageMetrics(usageRow(0.5))).toContainEqual({ value: "$0.500" });
		expect(usageMetrics(props)).toContainEqual({ value: "S0.500" });
		const terminal = createTestTerminal(() => ({ main: [UsageRow(props)] }), { columns: 100, rows: 10 });
		const screen = terminal.screen().join("\n");
		expect(screen).toContain("S0.500");
		expect(screen).not.toContain("$0.500");
	});

	it("uses the subscription unit for request costs below display precision", () => {
		expect(usageMetrics({ ...usageRow(0.00001), usingSubscription: true })).toContainEqual({
			value: "S<0.0001",
		});
	});

	it("uses compact formatting for larger request costs", () => {
		expect(usageMetrics(usageRow(12.34))).toContainEqual({ value: "$12.34" });
	});
});
