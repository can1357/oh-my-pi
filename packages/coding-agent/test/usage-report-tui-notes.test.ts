import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { initTheme } from "../src/ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-01-01T00:00:00Z");

beforeAll(async () => {
	initTheme();
});

function limit(label: string, windowId: string, durationMs: number, frac: number, notes?: string[]) {
	return {
		id: windowId,
		label,
		scope: { provider: "github-copilot", windowId },
		window: { id: windowId, label, durationMs },
		amount: { unit: "percent", usedFraction: frac },
		status: frac >= 0.8 ? "warning" : "ok",
		...(notes ? { notes } : {}),
	} satisfies UsageReport["limits"][number];
}

function report(provider: string, email: string, limits: UsageReport["limits"], notes?: string[]) {
	return {
		provider,
		fetchedAt: NOW,
		limits,
		...(notes ? { notes } : {}),
		metadata: { email },
	} satisfies UsageReport;
}

function render(
	reports: UsageReport[],
	width = 120,
	active?: Parameters<typeof renderUsageReports>[4],
	models?: readonly string[],
): string {
	return stripVTControlCharacters(renderUsageReports(reports, currentTheme(), NOW, width, active, models));
}

describe("renderUsageReports (#3268 TUI aggregate)", () => {
	it("deduplicates provider and limit notes across accounts sharing a quota", () => {
		const providerNote = "Usage data can be delayed by up to five minutes.";
		const limitNote = "Overage requests: 5";
		const text = render(
			[0.8, 0.9].map((fraction, i) =>
				report(
					"github-copilot",
					`acct-${i}@example.test`,
					[limit("Copilot", "monthly", 30 * 24 * HOUR, fraction, [limitNote])],
					[providerNote],
				),
			),
		);
		for (const note of [providerNote, limitNote]) expect(text.split(note)).toHaveLength(2);
	});

	it("lists every model mapped to the provider's live usage data", () => {
		const reports = [
			report("github-copilot", "acct@example.test", [limit("Copilot", "monthly", 30 * 24 * HOUR, 0.4)]),
		];
		const models = ["github-copilot/gpt-5.6", "github-copilot/claude-sonnet-4.6"];
		const text = render(reports, 120, undefined, models);
		expect(text).toContain("Models with usage data");
		expect(text).toContain(models[0]);
		expect(text).toContain(models[1]);
	});

	it("preserves organization suffixes when wide account columns can fit them", () => {
		const accountLimit = () => ({
			...limit("5 Hour limit", "rolling-5h", 5 * HOUR, 0.3),
			window: {
				id: "rolling-5h",
				label: "5 Hour limit",
				durationMs: 5 * HOUR,
				resetsAt: NOW + 2.5 * HOUR,
			},
		});
		const reports: UsageReport[] = [
			{
				...report("anthropic", "rae@example.com", [accountLimit()]),
				metadata: { email: "rae@example.com", orgId: "team-org", orgName: "Team Org" },
			},
			report("anthropic", "rae@example.com", [accountLimit()]),
		];

		const text = render(reports, 160);

		expect(text).toContain("rae@example.com (Team Org)");
	});

	it.each([false, true])("renders used-only spending without replacing capped group status (mixed: %s)", mixed => {
		const bucket = {
			id: "anthropic:extra",
			label: "Claude Extra Usage",
			scope: { provider: "anthropic", windowId: "extra" },
		};
		const spend = report("anthropic", "spend@example.test", [{ ...bucket, amount: { used: 123.45, unit: "usd" } }]);
		const capped = report("anthropic", "capped@example.test", [
			{
				...bucket,
				amount: { used: 50, unit: "usd", limit: 100, remaining: 50, usedFraction: 0.5, remainingFraction: 0.5 },
				status: "ok",
			},
		]);
		const text = render(mixed ? [capped, spend] : [spend], 160);
		const symbols = currentTheme().symbols;
		expect(text).toContain("$123.45 used");
		expect(text).toContain(symbols.symbol(mixed ? "status.success" : "status.info"));
		if (mixed) expect(text).toContain("2 accts");
		else {
			expect(text).not.toContain("1 accts");
			expect(text).not.toContain(symbols.symbol("status.pending"));
		}
	});

	it("keeps distinct buckets that share a label and window as separate rows (#16790)", () => {
		const bucket = (id: string, frac: number) => ({
			id,
			label: "Gemini",
			scope: { provider: "google", windowId: "weekly" },
			window: { id: "weekly", label: "Weekly", durationMs: 7 * 24 * HOUR, resetsAt: NOW + HOUR },
			amount: { unit: "percent" as const, usedFraction: frac, remainingFraction: 1 - frac },
			status: frac >= 1 ? ("exhausted" as const) : ("ok" as const),
		});
		const reports: UsageReport[] = [
			report("google", "user@example.test", [
				bucket("google:google:default:gemini-weekly", 0.0),
				bucket("google:google:default:gemini-argon-wtu-weekly", 1.0),
			]),
		];

		const text = render(reports);

		const geminiRows = text.split("\n").filter(line => /\bGemini \(Weekly\)$/.test(line));
		expect(geminiRows).toHaveLength(2);
		expect(text).toContain("0% free");
		expect(text).toContain("100% free");
		expect(text).not.toContain("50% free");
	});

	it("merges a Codex weekly window reported under different slots into one row (#22003)", () => {
		// A weekly-only Codex account reports its 7-day window as `primary`; one with a 5-hour window reports it as `secondary`.
		const codex = (slot: "primary" | "secondary", windowId: "5h" | "7d", frac: number) => ({
			...limit(windowId === "5h" ? "5 hours" : "7 days", windowId, windowId === "5h" ? 5 * HOUR : 168 * HOUR, frac),
			id: `openai-codex:${slot}`,
			scope: { provider: "openai-codex", windowId, shared: true },
		});
		const reports: UsageReport[] = [
			report("openai-codex", "both@example.test", [codex("primary", "5h", 0.5), codex("secondary", "7d", 0.2)]),
			report("openai-codex", "weekly-a@example.test", [codex("primary", "7d", 0.4)]),
			report("openai-codex", "weekly-b@example.test", [codex("primary", "7d", 0.6)]),
		];

		const lines = render(reports, 200).split("\n");

		expect(lines.filter(line => line.endsWith("7 days"))).toHaveLength(1);
		const weeklyAccounts = lines[lines.findIndex(line => line.endsWith("7 days")) + 1]!;
		expect(weeklyAccounts).toContain("both@example.test");
		expect(weeklyAccounts).toContain("weekly-a@example.test");
		expect(weeklyAccounts).toContain("weekly-b@example.test");
		expect(lines.join("\n")).toContain("60% free");
	});
});

it.each([undefined, "Team Org"])("shows the active org suffix only when present (#5691, org: %s)", orgName => {
	const email = "dev@example.test";
	const reports = [report("anthropic", email, [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.4)])];
	const text = render(reports, 120, () => ({ email, orgId: orgName ? "uuid-A" : undefined, orgName }));
	const marker = text.split("\n").find(line => line.includes("in use by this session"));
	expect(marker?.trim()).toBe(`in use by this session: ${email}${orgName ? ` (${orgName})` : ""}`);
});
