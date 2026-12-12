import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import {
	chunkUsageColumns,
	formatRemainingPercentTag,
	READABLE_COLUMN_WIDTH_MIN,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/usage-column-layout";
import { initTheme } from "../src/ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const HOUR = 3_600_000;

beforeAll(async () => {
	initTheme();
});

function win(label: string, windowId: string, durationMs: number, frac: number) {
	return {
		id: windowId,
		label,
		scope: { provider: "kimi-code", windowId },
		window: { id: windowId, label, durationMs },
		amount: { unit: "percent", usedFraction: frac },
		status: frac >= 1 ? "exhausted" : frac >= 0.9 ? "warning" : "ok",
	} satisfies UsageReport["limits"][number];
}

function acct(email: string, total: number, fiveH: number): UsageReport {
	return {
		provider: "kimi-code",
		fetchedAt: Date.now(),
		metadata: { email },
		limits: [
			win("Total quota", "usage-window", 7 * 24 * HOUR, total),
			win("5h limit", "rolling-5h", 5 * HOUR, fiveH),
		],
	} satisfies UsageReport;
}

function spendAcct(email: string, used: number, limit?: number): UsageReport {
	const amount =
		limit === undefined
			? ({ used, unit: "usd" } as const)
			: ({
					used,
					unit: "usd",
					limit,
					remaining: Math.max(0, limit - used),
					usedFraction: used / limit,
					remainingFraction: Math.max(0, limit - used) / limit,
				} as const);
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		metadata: { email },
		limits: [
			{
				id: "anthropic:extra",
				label: "Claude Extra Usage",
				scope: { provider: "anthropic", windowId: "extra" },
				amount,
				...(limit === undefined ? {} : { status: "ok" as const }),
			},
		],
	};
}

function rows(reports: UsageReport[], width: number): string[] {
	return stripVTControlCharacters(renderUsageReports(reports, currentTheme(), Date.now(), width)).split("\n");
}

function quotaRows(lines: string[], label: string): string[] {
	const header = lines.findIndex(line => line.includes(label));
	expect(header).toBeGreaterThanOrEqual(0);
	return lines.slice(header + 1, header + 3);
}

describe("renderUsageReports multi-account column alignment (#6067)", () => {
	it("keeps account columns in the same order across every window row", () => {
		// Account A: weekly exhausted, 5h free. Account B: weekly light, 5h exhausted.
		// A naive per-window sort by used fraction swaps the columns between rows.
		const reports: UsageReport[] = [acct("alice@example.test", 1.0, 0.0), acct("bob@example.test", 0.2, 1.0)];
		const lines = rows(reports, 160);
		const columnOrder = (label: string) => quotaRows(lines, label)[0]?.match(/\w+@example\.test/g);

		const totalOrder = columnOrder("Total quota");
		const fiveHOrder = columnOrder("5h limit");
		expect(totalOrder).toHaveLength(2);
		expect(fiveHOrder).toEqual(totalOrder);
	});

	it.each([false, true])("aligns narrow spend columns (mixed capped and used-only: %s)", mixed => {
		const width = mixed ? 20 : 11;
		const reports = [
			spendAcct("first@example.test", mixed ? 50 : 67.89, mixed ? 100 : undefined),
			spendAcct("second@example.test", 123.45),
		];
		const [labels, amounts] = quotaRows(rows(reports, width), "Claude Extra Usage");
		if (mixed) {
			const summary = amounts.lastIndexOf(" 2 accts");
			expect(summary).toBeGreaterThanOrEqual(0);
			expect(Bun.stringWidth(labels)).toBe(11);
			expect(Bun.stringWidth(amounts.slice(2, summary))).toBe(9);
		} else {
			const cells = amounts.trim().split(/\s+/);
			expect(cells).toHaveLength(2);
			for (const cell of cells) expect(Bun.stringWidth(cell)).toBeLessThanOrEqual(4);
			expect(Bun.stringWidth(amounts)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps 2 accounts side-by-side in narrow widths while wrapping 3+ accounts into readable chunks (#22003)", () => {
		const two = ["a", "b"];
		expect(chunkUsageColumns(two, 20)).toHaveLength(1);
		expect(chunkUsageColumns(two, 11)).toHaveLength(1);

		const five = ["a", "b", "c", "d", "e"];
		const wrapped = chunkUsageColumns(five, 50);
		expect(wrapped.length).toBeGreaterThan(1);
		for (const chunk of wrapped) {
			expect(chunk.columnWidth).toBeGreaterThanOrEqual(READABLE_COLUMN_WIDTH_MIN);
		}
		expect(wrapped.flatMap(chunk => chunk.items)).toEqual(five);
	});

	it("renders 5 accounts in a narrow terminal across multiple readable row chunks with per-account % left", () => {
		const reports = [0.1, 0.25, 0.5, 0.75, 0.95].map((used, i) => acct(`u${i}@example.test`, used, used));
		const lines = rows(reports, 52);
		const headerIndex = lines.findIndex(line => line.includes("Total quota"));
		expect(headerIndex).toBeGreaterThanOrEqual(0);
		// Five accounts at width 52 cannot fit in 1 row at >=14 cols each, so it wraps cleanly.
		const nextSection = lines.findIndex((line, i) => i > headerIndex && line.includes("5h limit"));
		const block = lines.slice(headerIndex + 1, nextSection);
		expect(block.length).toBeGreaterThan(2);
		const joined = block.join("\n");
		for (const label of ["u0@example.test", "u4@example.test", "90% left", "5% left"]) {
			expect(joined).toContain(label);
		}
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(52);
	});

	it("omits remaining percent tag for spend-only USD amounts and very narrow columns", () => {
		const spendOnly = spendAcct("spend@example.test", 42).limits[0]!;
		expect(formatRemainingPercentTag(spendOnly, 40)).toBeUndefined();
		const bounded = acct("a@example.test", 0.18, 0.18).limits[0]!;
		expect(formatRemainingPercentTag(bounded, 4)).toBeUndefined();
		expect(formatRemainingPercentTag(bounded, 12)).toBe("82%");
		expect(formatRemainingPercentTag(bounded, 20)).toBe("82% left");
	});
});
