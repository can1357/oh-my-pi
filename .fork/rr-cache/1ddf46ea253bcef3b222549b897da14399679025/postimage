import { describe, expect, it } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";

const reportText = (reports: UsageReport[], extra: object = {}) =>
	buildUsageReportText({
		session: { model: undefined, fetchUsageReports: async () => reports, getSessionStats: () => ({}), ...extra },
		settings: Settings.isolated({}),
	} as never);

describe("buildUsageReportText", () => {
	it("falls back to scoped account when metadata identities are empty strings", async () => {
		const text = await reportText(
			[
				{
					provider: "test-provider",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "daily",
							label: "Daily",
							scope: { provider: "test-provider", accountId: "scoped-account", projectId: "scoped-project" },
							amount: { used: 1, usedFraction: 0.1, unit: "requests" },
						},
					],
					metadata: { email: "", accountId: "", projectId: "" },
				},
			],
			{ getUsageReportingModelSelectors: () => ["test-provider/coding-plan-model"] },
		);
		expect(text).toContain("scoped-account: 1.00 requests used");
		expect(text).not.toContain("account 1: 1.00 requests used");
		expect(text).toContain("Models with usage data");
		expect(text).toContain("test-provider/coding-plan-model");
	});

	it("keeps Codex account and reset labels consistent with the live sanitized plan", async () => {
		const text = await reportText([
			{
				provider: "openai-codex",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "weekly",
						label: "Weekly",
						scope: { provider: "openai-codex", accountId: "workspace-id" },
						amount: { usedFraction: 0.2, unit: "percent" },
					},
				],
				metadata: {
					email: "user@example.test",
					orgName: "free",
					orgId: "workspace-id",
					planType: "prolite\nforged",
				},
				resetCredits: { availableCount: 1 },
			},
		]);
		expect(text).toContain("user@example.test · plan: prolite forged: 1 saved rate-limit reset");
		expect(text).toContain("user@example.test · plan: prolite forged: 20.00% used");
		expect(text).not.toContain("prolite\nforged");
		expect(text).not.toContain("(free)");
		expect(text).not.toContain("workspace-id");
	});

	it("formats remaining USD, fractional DIEM, and large credit balances in ACP usage", async () => {
		const balance = (id: string, remaining: number, unit: "usd" | "credits") => ({
			id,
			label: id,
			scope: { provider: "venice" },
			amount: { remaining, unit },
		});
		const report = (...limits: UsageReport["limits"]): UsageReport => ({
			provider: "venice",
			fetchedAt: Date.now(),
			limits,
		});
		const text = await reportText([
			report(balance("usd", 0, "usd"), balance("diem", 0.03181079, "credits"), balance("large", 1234, "credits")),
			report(balance("usd", 5, "usd")),
		]);
		expect(text).toContain("account 1: $0.00 left");
		expect(text).toContain("account 1: 0.032 credits left");
		expect(text).toContain("account 1: 1.2K credits left");
		expect(text).toContain("account 2: $5.00 left");
		expect(text).not.toContain("unknown used");
	});

	it("prints pace beside the reset and honours retry.usageReservePct", async () => {
		const now = Date.now();
		const day = 86_400_000;
		const weekly = (usedFraction: number): UsageReport => ({
			provider: "anthropic",
			fetchedAt: now,
			metadata: { email: "a@test" },
			limits: [
				{
					id: "anthropic:7d",
					label: "Weekly",
					scope: { provider: "anthropic", windowId: "7d" },
					window: { id: "7d", label: "7d", durationMs: 7 * day, resetsAt: now + 3 * day },
					amount: { usedFraction, unit: "percent" },
				},
			],
		});
		const render = (usedFraction: number) =>
			buildUsageReportText({
				session: {
					model: undefined,
					fetchUsageReports: async () => [weekly(usedFraction)],
					getSessionStats: () => ({}),
				},
				settings: Settings.isolated({}),
			} as never);

		expect(await render(0.5)).toMatch(/resets in 3d \u00b7 on pace/);
		expect(await render(0.8)).toMatch(/resets in 3d \u00b7 empty in 1d/);
	});
});
it("names paid-route spend beside the session spend", async () => {
	const text = await buildUsageReportText({
		session: {
			model: undefined,
			fetchUsageReports: async () => [
				{
					provider: "test-provider",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "daily",
							label: "Daily",
							scope: { provider: "test-provider" },
							amount: { used: 1, usedFraction: 0.1, unit: "requests" },
						},
					],
				},
			],
			getSessionStats: () => ({
				paidRoutes: { calls: 2, cost: 0.15, byProvider: { openrouter: { calls: 2, cost: 0.15 } } },
			}),
		},
		settings: Settings.isolated({}),
	} as never);
	expect(text).toContain("Session spend");
	expect(text).toContain("Paid routes: 2 calls, $0.1500 (openrouter 2 / $0.1500)");
});
