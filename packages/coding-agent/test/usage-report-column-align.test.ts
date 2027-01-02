import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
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

describe("renderUsageReports past a limit", () => {
	it("labels each window with how far it is used, in red, beside a bar no wider than a full one", () => {
		const text = renderUsageReports([acct("a@example.test", 1.2, 1.07)], currentTheme(), Date.now(), 92);
		expect(text).toContain(currentTheme().fg("error", "120% used"));
		expect(text).toContain(currentTheme().fg("error", "107% used"));
		const bar = (reports: UsageReport[]) => quotaRows(rows(reports, 92), "5h limit")[1]!.match(/█+/)?.[0].length;
		expect(bar([acct("a@example.test", 0, 1.07)])).toBe(bar([acct("a@example.test", 0, 1)]));
	});

	it("keeps an exhausted window at 0% free and never charges one account's overage to another", () => {
		expect(quotaRows(rows([acct("a@example.test", 0, 1)], 92), "5h limit")[1]).toContain("0% free");
		const pooled = rows([acct("a@example.test", 0, 1.2), acct("b@example.test", 0, 0.5)], 92);
		expect(quotaRows(pooled, "5h limit")[1]).toContain(" 25% free");
	});
});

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

	it("aligns spend under its account when columns mix capped and used-only limits", () => {
		const reports = [spendAcct("a@example.test", 50, 100), spendAcct("b@example.test", 123.45)];
		const [labels, amounts] = quotaRows(rows(reports, 60), "Claude Extra Usage");
		expect(labels.indexOf("b@example.test")).toBeGreaterThan(0);
		expect(amounts.indexOf("$123.45 used")).toBe(labels.indexOf("b@example.test"));
		expect(amounts).toEndWith(" 2 accts");
	});
});

describe("renderUsageReports with more accounts than fit side by side (#25373)", () => {
	const NOW = Date.parse("2026-01-01T00:00:00Z");
	const claude = (name: string, plan: string, frac: number, resetHours: number, orgName?: string): UsageReport => {
		const email = `${name}@example.com`;
		const claudeWindow = (label: string, id: string, usedFraction: number) => ({
			id: `anthropic:${id}`,
			label,
			scope: { provider: "anthropic" as const, windowId: id },
			window: { id, label, resetsAt: NOW + resetHours * HOUR },
			amount: { unit: "percent" as const, usedFraction },
			status: "ok" as const,
		});
		return {
			provider: "anthropic",
			fetchedAt: NOW,
			metadata: {
				email,
				orgId: `org-${name}`,
				orgName: orgName ?? `${email}'s Organization`,
				subscriptionPlan: plan,
			},
			limits: [claudeWindow("Claude 5 Hour", "5h", 0), claudeWindow("Claude 7 Day", "7d", frac)],
		};
	};
	const accounts = [
		claude("ops", "Max 20x", 1, 27),
		claude("sales", "Max 5x", 0.9, 102),
		claude("dev", "Pro", 1, 51),
		claude("billing", "Max 20x", 0.1, 68),
		claude("backup", "Max 5x", 0.9, 34),
		claude("support", "Pro", 0.65, 24),
		claude("team", "Max 20x", 0.57, 79, "Team Org"),
		claude("backupteam", "Max 5x", 0, 149),
		claude("admin", "Pro", 0, 142),
	];
	const details = (reports: UsageReport[], width: number) =>
		stripVTControlCharacters(
			renderUsageReports(reports, currentTheme(), NOW, width, () => ({
				email: "team@example.com",
				orgId: "org-team",
				orgName: "Team Org",
			})),
		).split("\n");

	it.each([85, 116])("gives each account a row with its plan, amount and reset at %d columns", width => {
		const lines = details(accounts, width);
		const week = lines.slice(lines.findIndex(line => line.includes("Claude 7 Day ·")));
		expect(week[0]).toEndWith("Claude 7 Day · 43.1% free");
		const row = (start: string) => week.find(line => line.startsWith(start));
		expect(row("  backup@example.com (Max 5x) ")).toMatch(/ 10% free +\(1d10h\)$/);
		expect(row("  backupteam@example.com (Max 5x) ")).toMatch(/ 100% free +\(6d5h\)$/);
		expect(row("  ● team@example.com (Team Org · Max 20x) ")).toMatch(/ 43% free +\(3d7h\)$/);
		const bars = lines.filter(line => /[█░]/.test(line));
		expect(bars).toHaveLength(18);
		expect(new Set(bars.map(line => line.search(/[█▓▒░]/))).size).toBe(1);
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
	});

	it.each([50, 24])("keeps label, plan and amount whole above and below the bar at %d columns", width => {
		const lines = details(accounts, width);
		const week = lines.slice(lines.findIndex(line => line.includes("Claude 7 Day ·")) + 1);
		const text = week.join(" ").replace(/\s+/g, " ");
		for (const account of ["backup@example.com (Max 5x)", "backupteam@example.com (Max 5x)"])
			expect(text).toContain(account);
		expect(text).toContain("● team@example.com (Team Org · Max 20x)");
		expect(text).toContain("43% free (3d7h)");
		for (const line of week) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
	});

	it("keeps accounts side by side while their labels fit", () => {
		const lines = details([claude("backup", "Max 5x", 0.9, 34), claude("backupteam", "Pro", 0, 149)], 116);
		expect(lines.some(line => /backup@example\.com \(Max 5x\) .*backupteam@example\.com \(Pro\) /.test(line))).toBe(
			true,
		);
	});
});
