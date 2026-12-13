import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { collectUnreportedAccounts } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-accounts";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as activityClient from "@oh-my-pi/pi-coding-agent/stats/activity-client";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { Overlays } from "../src/ui/shell/overlays";
import * as usageDashboardModule from "../src/ui/overlays/panels/usage-dashboard";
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
});

it.each([undefined, "Team Org"])("shows the active org suffix only when present (#5691, org: %s)", orgName => {
	const email = "dev@example.test";
	const reports = [report("anthropic", email, [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.4)])];
	const text = render(reports, 120, () => ({ email, orgId: orgName ? "uuid-A" : undefined, orgName }));
	const marker = text.split("\n").find(line => line.includes("in use by this session"));
	expect(marker?.trim()).toBe(`in use by this session: ${email}${orgName ? ` (${orgName})` : ""}`);
});

describe("renderUsageReports per-account remaining % and Ultra unavailable detail (#5770, #22437)", () => {
	it("renders per-account remaining % inline on the existing bar row without adding extra lines", () => {
		const reports: UsageReport[] = [
			report("anthropic", "alice@example.test", [limit("5 Hour", "5h", 5 * HOUR, 0.18)]),
			report("anthropic", "bob@example.test", [limit("5 Hour", "5h", 5 * HOUR, 0.92)]),
		];
		const text = render(reports, 120);
		const lines = text.split("\n");
		const header = lines.findIndex(line => line.includes("5 Hour"));
		expect(header).toBeGreaterThanOrEqual(0);
		const [titleRow, accountRow, barRow] = lines.slice(header, header + 3);
		expect(titleRow).toContain("5 Hour");
		expect(accountRow).toContain("alice@example.test");
		expect(accountRow).toContain("bob@example.test");
		expect(barRow).toContain("82% left");
		expect(barRow).toContain("8% left");
		expect(barRow).toContain("45% free");
	});

	it("distinguishes Google AI Ultra empty 200 {} from HTTP 503 and fallback unavailable accounts", () => {
		const rendered = stripVTControlCharacters(
			renderUsageReports(
				[],
				currentTheme(),
				NOW,
				120,
				undefined,
				[],
				[
					{
						provider: "google-ai-ultra",
						label: "empty@example.test",
						detail: {
							code: "empty-payload",
							httpStatus: 200,
							reason: "Empty quota payload (HTTP 200 {}): account has no active AI Ultra quota data",
						},
					},
					{
						provider: "google-ai-ultra",
						label: "error@example.test",
						detail: { code: "http-error", httpStatus: 503, reason: "HTTP 503" },
					},
					{
						provider: "google-ai-ultra",
						label: "unknown@example.test",
					},
				],
			),
		);
		expect(rendered).toContain(
			"empty@example.test — Empty quota payload (HTTP 200 {}): account has no active AI Ultra quota data",
		);
		expect(rendered).toContain("error@example.test — HTTP 503 (usage endpoint error)");
		expect(rendered).toContain("unknown@example.test — Usage temporarily unavailable");
	});
});

describe("SelectorController.showUsageDashboard auth-rejection deduplication", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([401, 403] as const)(
		"renders HTTP %s auth-rejection hint once without duplicating unavailableDetail",
		status => {
			spyOn(activityClient, "loadDailyActivity").mockResolvedValue(undefined);
			const dashboards = spyOn(usageDashboardModule, "UsageDashboard").mockImplementation(() => jsx("col", {}));
			const focused = signal<UiNode | null>(null);
			const home = jsx("col", {}) as UiNode;
			const overlays = new Overlays({ focused, focus: node => focused.set(node), fallback: () => home });
			const ctx = {
				shell: {
					overlays,
					focused,
					focus: (node: UiNode | null) => focused.set(node ?? home),
					size: () => ({ columns: 120, rows: 40 }),
					native: () => false,
				},
				session: {
					sessionId: "test-session",
					model: undefined,
					settings: Settings.isolated(),
					getUsageReportingModelSelectors: () => [],
					fetchUsageReports: async () => [],
					modelRegistry: {
						authStorage: {
							credentials: {
								snapshot: () => ({
									credentials: [{ id: 9, provider: "opencode-go", credential: { type: "api_key", key: "k" } }],
								}),
							},
							usage: {
								providerFor: () => ({}),
								authRejection: (_provider: string, id: number) => (id === 9 ? status : undefined),
								unavailableDetail: (_provider: string, id: number) =>
									id === 9
										? { code: "auth-rejected" as const, httpStatus: status, reason: `HTTP ${status}` }
										: undefined,
							},
							oauth: { identity: () => undefined },
						},
					},
				},
			} as unknown as InteractiveModeContext;

			new SelectorController(ctx).showUsageDashboard([]);
			const { model } = dashboards.mock.calls[0]![0];
			const overviewAccount = model.cards[0]?.unavailableAccounts[0] ?? "";
			const detailText = stripVTControlCharacters(model.detailLines(160).join("\n"));

			expect(overviewAccount).toContain(`usage auth rejected (${status}); re-login to restore usage`);
			expect(overviewAccount).not.toContain(`HTTP ${status} (auth rejected)`);
			expect(detailText).toContain(`usage auth rejected (${status}); re-login to restore usage`);
			expect(detailText).not.toContain(`HTTP ${status} (auth rejected)`);
			model.close();
		},
	);

	it("does not report an account as unavailable when a lastGood report is still served after a transient failure", () => {
		const reports: UsageReport[] = [
			{
				provider: "openai-codex",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "primary",
						label: "5-hour",
						scope: { provider: "openai-codex", accountId: "acct-1", windowId: "5h" },
						window: { id: "5h", label: "5-hour" },
						amount: { used: 30, limit: 100, usedFraction: 0.3, unit: "percent" },
						status: "ok",
					},
				],
				metadata: { email: "alice@example.com", accountId: "acct-1" },
			},
		];
		const accounts = [
			{
				provider: "openai-codex",
				type: "oauth" as const,
				email: "alice@example.com",
				accountId: "acct-1",
				usageUnavailable: { code: "network-error" as const, reason: "ECONNRESET" },
			},
		];
		expect(collectUnreportedAccounts(reports, accounts)).toEqual([]);
	});
});
