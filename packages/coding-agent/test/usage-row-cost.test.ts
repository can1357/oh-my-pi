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
	it("labels each request's list-price estimate in terminal metrics", () => {
		expect(usageMetrics(usageRow(0.0012345))).toContainEqual({ value: "list $0.0012" });
	});

	it("omits zero cost", () => {
		expect(usageMetrics(usageRow(0)).some(metric => metric.value.includes("list "))).toBe(false);
	});

	it("bounds costs below the displayed precision", () => {
		expect(usageMetrics(usageRow(0.00001))).toContainEqual({ value: "list <$0.0001" });
	});

	it("renders a list-price estimate in the native usage row", () => {
		const terminal = createTestTerminal(() => ({ main: [UsageRow(usageRow(0.5))] }), { columns: 100, rows: 10 });
		expect(terminal.screen().join("\n")).toContain("list $0.500");
	});

	it("uses compact formatting for larger list-price estimates", () => {
		expect(usageMetrics(usageRow(12.34))).toContainEqual({ value: "list $12.34" });
	});
});
