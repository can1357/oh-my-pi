import { describe, expect, it } from "bun:test";
import type { RequestBillingMode } from "@oh-my-pi/pi-ai";
import { formatCost, formatRequestCost } from "../src/modes/view-model/overlays/agent-hub-renderer";
import { UsageRow, usageMetrics, type UsageRowProps } from "../src/ui/overlays/panels/usage-row";
import { nativeShell } from "./helpers/native-shell";

function usageRow(total: number, billingMode?: RequestBillingMode): UsageRowProps {
	return {
		usage: {
			input: 4242,
			output: 7,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
		},
		billingMode,
	};
}

function nativeRowText(row: { readonly p: Record<string, unknown> }): string {
	const spans = row.p.spans;
	if (!Array.isArray(spans)) return "";
	return spans.map(span => (typeof span === "object" && span && "t" in span ? String(span.t) : "")).join("");
}

describe("per-request usage cost", () => {
	it("shows each request's cost in terminal metrics when billing mode is known", () => {
		expect(usageMetrics(usageRow(0.0012345, "metered"))).toContainEqual({ value: "$0.0012" });
		expect(usageMetrics(usageRow(0.5, "subscription"))).toContainEqual({ value: "S0.500" });
		expect(usageMetrics(usageRow(12.34, "metered"))).toContainEqual({ value: "$12.34" });
	});

	it("omits zero cost and unknown billing without asserting a unit", () => {
		expect(usageMetrics(usageRow(0, "metered")).some(metric => /[$S]/.test(metric.value))).toBe(false);
		expect(usageMetrics(usageRow(0.5, undefined)).some(metric => /[$S]/.test(metric.value))).toBe(false);
	});

	it("scopes the sub-$0.0001 precision floor to request rows without changing formatCost", () => {
		expect(formatCost(0.00001)).toBe("$0.0000");
		expect(formatRequestCost(0.00001, "metered")).toBe("<$0.0001");
		expect(formatRequestCost(0.00001, "subscription")).toBe("S<0.0001");
		expect(usageMetrics(usageRow(0.00001, "metered"))).toContainEqual({ value: "<$0.0001" });
		expect(usageMetrics(usageRow(0.00001, "subscription"))).toContainEqual({ value: "S<0.0001" });
	});

	it("renders request cost in the negotiated native Tern usage row", async () => {
		await using ui = await nativeShell();
		const readNativeRow = (props: UsageRowProps): string => {
			const block = ui.shell.transcript.append(() => UsageRow(props));
			const row = ui.surface().main.at(-1)!;
			const text = ui
				.children(row)
				.filter(child => child.k === "text")
				.map(nativeRowText)
				.join("");
			ui.shell.transcript.remove(block);
			return text;
		};

		expect(readNativeRow(usageRow(0.5, "metered"))).toContain("$0.500");
		const sub = readNativeRow(usageRow(0.5, "subscription"));
		expect(sub).toContain("S0.500");
		expect(sub).not.toContain("$0.500");
		const unknown = readNativeRow(usageRow(0.5, undefined));
		expect(unknown).not.toContain("$0.500");
		expect(unknown).not.toContain("S0.500");
	});
});
