import { describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { StoredAuthCredential, UsageReport } from "@oh-my-pi/pi-ai";
import {
	annotateUsagePolicy,
	formatUsageBreakdown,
	type UsagePolicyDiagnosticsOptions,
} from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import {
	parsePauseDurationMs,
	parsePausePercent,
	parsePauseUntilMs,
	resolveStoredAccountTarget,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import type { UsageAccountIdentity } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-accounts";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");

const storedRows: StoredAuthCredential[] = [
	{
		id: 10,
		provider: "anthropic",
		disabledCause: null,
		credential: {
			type: "oauth",
			access: "tok-a",
			refresh: "ref-a",
			expires: NOW + 3_600_000,
			email: "account-a@example.com",
			accountId: "acct-a",
		},
	},
	{
		id: 11,
		provider: "anthropic",
		disabledCause: null,
		credential: {
			type: "oauth",
			access: "tok-b",
			refresh: "ref-b",
			expires: NOW + 3_600_000,
			email: "account-b@example.com",
			accountId: "acct-b",
		},
	},
];

describe("omp auth pause/resume helpers", () => {
	it("parses compact relative durations and rejects malformed inputs", () => {
		expect(parsePauseDurationMs("30m")).toBe(30 * 60_000);
		expect(parsePauseDurationMs("2h")).toBe(2 * 3_600_000);
		expect(parsePauseDurationMs("1d12h30m")).toBe((36 * 60 + 30) * 60_000);
		expect(parsePauseDurationMs("90s")).toBe(90_000);
		expect(parsePauseDurationMs("0h")).toBeUndefined();
		expect(parsePauseDurationMs("-2h")).toBeUndefined();
		expect(parsePauseDurationMs("soon")).toBeUndefined();
		expect(parsePauseDurationMs("")).toBeUndefined();
	});

	it("parses --below remaining-usage percentages and rejects out-of-range values", () => {
		expect(parsePausePercent("20")).toBe(20);
		expect(parsePausePercent("20%")).toBe(20);
		expect(parsePausePercent("0")).toBe(0);
		expect(parsePausePercent("100%")).toBe(100);
		expect(parsePausePercent("12.5%")).toBe(12.5);
		expect(parsePausePercent("-1")).toBeUndefined();
		expect(parsePausePercent("101")).toBeUndefined();
		expect(parsePausePercent("abc")).toBeUndefined();
		expect(parsePausePercent("")).toBeUndefined();
	});

	it("parses --until as relative duration or ISO timestamp", () => {
		expect(parsePauseUntilMs("6h", NOW)).toBe(NOW + 6 * 3_600_000);
		expect(parsePauseUntilMs("2026-12-18T09:30:00.000Z", NOW)).toBe(Date.parse("2026-12-18T09:30:00.000Z"));
		expect(parsePauseUntilMs("not-a-time", NOW)).toBeUndefined();
	});

	it("resolves target accounts by id, exact email, and unique prefix while rejecting ambiguity", () => {
		expect(resolveStoredAccountTarget(storedRows, "10", "anthropic").id).toBe(10);
		expect(resolveStoredAccountTarget(storedRows, "account-b@example.com", "anthropic").id).toBe(11);
		expect(resolveStoredAccountTarget(storedRows, "account-a", "anthropic").id).toBe(10);
		expect(() => resolveStoredAccountTarget(storedRows, "account-", "anthropic")).toThrow(/ambiguous/);
		expect(() => resolveStoredAccountTarget(storedRows, "missing", "anthropic")).toThrow(/No anthropic account/);
	});
});

describe("omp usage paused display and hard policy diagnostics", () => {
	it("shows active and scheduled pause badges while keeping live quota bars visible", () => {
		const reports: UsageReport[] = [
			{
				provider: "anthropic",
				fetchedAt: NOW,
				metadata: { email: "account-a@example.com", accountId: "acct-a", credentialId: 10 },
				limits: [
					{
						id: "anthropic:7d",
						label: "Claude 7 Day",
						scope: { provider: "anthropic", shared: true, windowId: "7d", accountId: "acct-a" },
						window: { id: "7d", label: "7 Day", durationMs: 7 * 86_400_000, resetsAt: NOW + 4 * 3_600_000 },
						amount: { unit: "percent", usedFraction: 0.4 },
						status: "ok",
					},
				],
			},
			{
				provider: "anthropic",
				fetchedAt: NOW,
				metadata: { email: "account-b@example.com", accountId: "acct-b", credentialId: 11 },
				limits: [
					{
						id: "anthropic:7d",
						label: "Claude 7 Day",
						scope: { provider: "anthropic", shared: true, windowId: "7d", accountId: "acct-b" },
						window: { id: "7d", label: "7 Day", durationMs: 7 * 86_400_000, resetsAt: NOW + 4 * 3_600_000 },
						amount: { unit: "percent", usedFraction: 0.85 },
						status: "ok",
					},
				],
			},
		];
		const accounts: UsageAccountIdentity[] = [
			{
				credentialId: 10,
				provider: "anthropic",
				type: "oauth",
				email: "account-a@example.com",
				accountId: "acct-a",
				pause: {
					credentialId: 10,
					startsAtMs: 0,
					untilMs: NOW + 2 * 3_600_000,
					reason: "waiting for reset",
					updatedAtMs: NOW,
				},
			},
			{
				credentialId: 11,
				provider: "anthropic",
				type: "oauth",
				email: "account-b@example.com",
				accountId: "acct-b",
				pause: {
					credentialId: 11,
					startsAtMs: NOW + 3_600_000,
					untilMs: null,
					reason: "scheduled break",
					updatedAtMs: NOW,
				},
			},
		];
		const policyOptions: UsagePolicyDiagnosticsOptions = {
			globalReservePct: 10,
			getAccountPolicy: (_provider, identity) =>
				identity.email === "account-b@example.com"
					? {
							provider: "anthropic",
							account: { email: "account-b@example.com" },
							hardReservePct: 20,
							allowExtraUsage: false,
						}
					: undefined,
		};

		const rendered = stripVTControlCharacters(
			formatUsageBreakdown(reports, accounts, NOW, undefined, [], policyOptions),
		);
		expect(rendered).toContain("⏸ account-a@example.com · ⏸ paused (waiting for reset, resumes in 2h)");
		expect(rendered).toContain("40.0% used");
		expect(rendered).toContain("account-b@example.com · ⏸ pauses in 1h (scheduled break)");
		expect(rendered).toContain("hard reserve 20%");
		expect(rendered).toContain("no extra usage");
		expect(rendered).toContain("hard-paused");

		const annotated = annotateUsagePolicy(reports, [], accounts, policyOptions);
		expect(annotated.reports[1]?.policy).toMatchObject({
			hardReservePct: 20,
			allowExtraUsage: false,
			state: "hard-paused",
			remainingPct: 15,
		});
	});
});
