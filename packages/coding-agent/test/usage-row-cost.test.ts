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
	it("shows billed cost at per-call precision in terminal metrics", () => {
		expect(usageMetrics(usageRow(0.0012345))).toContainEqual({ value: "$0.0012" });
	});

	it("omits cost when the request was not billed", () => {
		expect(usageMetrics(usageRow(0)).some(metric => metric.value.includes("$"))).toBe(false);
	});

	it("bounds costs below the displayed precision", () => {
		expect(usageMetrics(usageRow(0.00001))).toContainEqual({ value: "<$0.0001" });
	});

	it("renders billed cost in the native usage row", () => {
		const terminal = createTestTerminal(() => ({ main: [UsageRow(usageRow(0.5))] }), { columns: 100, rows: 10 });
		expect(terminal.screen().join("\n")).toContain("$0.5000");
	});
});
