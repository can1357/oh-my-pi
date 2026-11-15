import { describe, expect, it } from "bun:test";
import type { OAuthAccountSummary, ResetCreditAccountStatus, UsageReport, UsageResetCredit } from "@oh-my-pi/pi-ai";
import {
	type ClaudeResetPlan,
	type ClaudeResetPlanInput,
	type ClaudeResetSkip,
	type ClaudeResetSkipReason,
	claudeResetStatusesFromReports,
	planClaudeResetRedemptions,
} from "@oh-my-pi/pi-coding-agent/session/claude-auto-reset";

const NOW = 1_700_000_040_000;
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const URGENT_MS = 5 * 60_000;
const ALL = { "5h": "yes", weekly: "yes", fable: "yes" } as const;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

interface ReportOptions {
	orgId?: string;
	email?: string;
	fiveHourUsed?: number;
	weeklyUsed?: number;
	sonnetUsed?: number;
	/** Adds the Fable weekly cap row when set. */
	fableUsed?: number;
}

function report(options: ReportOptions = {}): UsageReport {
	const limit = (
		id: string,
		label: string,
		scope: Record<string, unknown>,
		windowId: string,
		durationMs: number,
		resetsIn: number,
		usedFraction: number,
	) => ({
		id,
		label,
		scope: { provider: "anthropic", windowId, ...scope },
		window: { id: windowId, label: windowId === "5h" ? "5 Hour" : "7 Day", durationMs, resetsAt: NOW + resetsIn },
		amount: { usedFraction, unit: "percent" as const },
	});
	return {
		provider: "anthropic",
		fetchedAt: NOW,
		limits: [
			limit(
				"anthropic:5h",
				"Claude 5 Hour",
				{ shared: true },
				"5h",
				5 * HOUR,
				2 * HOUR,
				options.fiveHourUsed ?? 0.4,
			),
			limit("anthropic:7d", "Claude 7 Day", { shared: true }, "7d", WEEK, 3 * 24 * HOUR, options.weeklyUsed ?? 1),
			limit(
				"anthropic:7d:sonnet",
				"Claude 7 Day (Sonnet)",
				{ tier: "sonnet" },
				"7d",
				WEEK,
				4 * 24 * HOUR,
				options.sonnetUsed ?? 0.2,
			),
			...(options.fableUsed === undefined
				? []
				: [
						limit(
							"anthropic:7d:fable",
							"Claude 7 Day (Fable)",
							{ tier: "fable" },
							"7d",
							WEEK,
							5 * 24 * HOUR,
							options.fableUsed,
						),
					]),
		],
		metadata: { email: options.email ?? "user@example.com", orgId: options.orgId ?? "org-a" },
	};
}

interface StatusOptions extends Partial<Omit<ResetCreditAccountStatus, "credits">> {
	credit?: Partial<UsageResetCredit>;
}

function status({ credit: creditOverrides, ...overrides }: StatusOptions = {}): ResetCreditAccountStatus {
	const credit: UsageResetCredit = {
		id: "cedar-1",
		program: "cedar_ember",
		title: "Saved reset",
		remainingCount: 1,
		usable: true,
		requiresLimit: true,
		clears: ["anthropic:5h", "anthropic:7d"],
		blocking: ["anthropic:7d"],
		usedFractions: { "anthropic:5h": 0.4, "anthropic:7d": 1 },
		status: "available",
		expiresAt: at(2 * HOUR),
		...creditOverrides,
	};
	return {
		provider: "anthropic",
		credentialId: 11,
		email: "user@example.com",
		orgId: "org-a",
		active: true,
		availableCount: 1,
		redeemableCount: 1,
		eligible: true,
		nextCreditId: credit.id,
		credits: [credit],
		...overrides,
	};
}

const settings = (overrides: Partial<ClaudeResetPlanInput["settings"]> = {}): ClaudeResetPlanInput["settings"] => ({
	modes: ALL,
	minBlockedMinutes: 60,
	keepCredits: 0,
	salvageHorizonMs: 12 * HOUR,
	...overrides,
});

function input(overrides: Partial<ClaudeResetPlanInput> = {}): ClaudeResetPlanInput {
	return {
		nowMs: NOW,
		trigger: "blocked",
		provider: "anthropic",
		modelId: "claude-sonnet-4-6",
		settings: settings(),
		reports: [report()],
		statuses: [status()],
		attemptedKeys: new Set(),
		deferredUntilByKey: new Map(),
		lastAttemptAtByAccount: new Map(),
		...overrides,
	};
}

const plan = (overrides: Partial<ClaudeResetPlanInput> = {}) => planClaudeResetRedemptions(input(overrides));
const sweep = (overrides: Partial<ClaudeResetPlanInput> = {}) => plan({ trigger: "sweep", ...overrides });

/** The plan spends nothing and its first skip carries `reason`. */
function expectFirstSkip(result: ClaudeResetPlan, reason: ClaudeResetSkipReason): void {
	expect(result.actions).toEqual([]);
	expect(result.skipped[0]?.reason).toBe(reason);
}

/** The plan spends nothing and skips account `org|credential` under `rule` for `reason`. */
function expectSkipped(
	result: ClaudeResetPlan,
	rule: ClaudeResetSkip["rule"],
	reason: ClaudeResetSkipReason,
	accountKey = "anthropic|org-a|11",
): void {
	expect(result.actions).toEqual([]);
	expect(result.skipped).toContainEqual({ accountKey, rule, reason });
}

const JUNIPER: Partial<UsageResetCredit> = {
	id: "juniper_tide",
	program: "juniper_tide",
	clears: ["anthropic:5h"],
	requiresLimit: true,
};

describe("planClaudeResetRedemptions: blocked recovery", () => {
	it("spends only the live server-selected Cedar grant through its durable credential", () => {
		expect(plan().actions).toEqual([
			expect.objectContaining({
				reason: "blocked-account",
				target: {
					provider: "anthropic",
					credentialId: 11,
					creditId: "cedar-1",
					accountId: undefined,
					email: "user@example.com",
					orgId: "org-a",
				},
				accountKey: "anthropic|org-a|11",
				blockedWindows: ["anthropic:7d"],
				remainingMs: 3 * 24 * HOUR,
			}),
		]);
	});

	it("restores a weekly-blocked account with a full reset that also clears the Fable cap", () => {
		// A full reset clears both caps; healthy Fable headroom must not mark it a Fable-only grant.
		const result = plan({
			reports: [report({ fableUsed: 0.48 })],
			statuses: [
				status({
					credit: {
						clears: ["anthropic:7d", "anthropic:7d:fable"],
						blocking: [],
						usedFractions: { "anthropic:7d": 1, "anthropic:7d:fable": 0.48 },
					},
				}),
			],
		});
		expect(result.actions).toMatchObject([
			{ reason: "blocked-account", window: "weekly", blockedWindows: ["anthropic:7d"] },
		]);
	});

	it("uses quota evidence from live reset discovery when broker reports are unavailable or stale", () => {
		const live = status({ report: report() });
		const stale = { ...report({ weeklyUsed: 0.1 }), fetchedAt: NOW - HOUR };
		for (const reports of [null, [stale]]) {
			expect(plan({ reports, statuses: [live] }).actions).toMatchObject([
				{ reason: "blocked-account", target: { credentialId: 11 }, blockedWindows: ["anthropic:7d"] },
			]);
		}
		// Never another organization's reset-discovery quota.
		expectSkipped(
			plan({ reports: null, statuses: [status({ report: report({ orgId: "org-other" }) })] }),
			"account",
			"no-report",
		);
	});

	it("uses live grant exhaustion when the usage report predates the blocking response", () => {
		const result = plan({
			reports: [report({ fiveHourUsed: 0.4, weeklyUsed: 0.5 })],
			statuses: [status({ credit: { blocking: [], usedFractions: { "anthropic:7d": 1 } } })],
		});
		expect(result.actions).toMatchObject([
			{
				reason: "blocked-account",
				target: { credentialId: 11, creditId: "cedar-1" },
				blockedWindows: ["anthropic:7d"],
			},
		]);
	});

	it("never guesses eligibility or a grant when the live listing cannot select one", () => {
		expect(plan({ statuses: [] }).actions).toEqual([]);
		expectSkipped(plan({ statuses: [status({ nextCreditId: "cedar-replaced" })] }), "account", "no-selected-credit");
	});

	it("allows Juniper for a sole 5h block but never for a weekly or model-scoped block", () => {
		const juniper = status({
			credit: { ...JUNIPER, blocking: ["anthropic:5h"], usedFractions: { "anthropic:5h": 1 } },
		});
		expect(
			plan({ reports: [report({ fiveHourUsed: 1, weeklyUsed: 0.5 })], statuses: [juniper] }).actions,
		).toMatchObject([{ program: "juniper_tide", blockedWindows: ["anthropic:5h"], remainingMs: 2 * HOUR }]);
		expectSkipped(
			plan({ reports: [report({ fiveHourUsed: 1, weeklyUsed: 1 })], statuses: [juniper] }),
			"blocked-account",
			"incomplete-coverage",
		);
	});

	it("never restores with a 5h-only reset when the provider's retry-after is the weekly reset", () => {
		// The usage report predates the 429 that pushed the weekly window to its cap
		// (99% reported); the 429's retry-after names the weekly reset, so the weekly
		// window binds and clearing the exhausted 5h window cannot serve the retry.
		const juniper = status({
			credit: {
				id: "juniper_tide",
				program: "juniper_tide",
				clears: ["anthropic:5h"],
				blocking: ["anthropic:5h"],
				usedFractions: { "anthropic:5h": 1 },
				requiresLimit: true,
			},
		});
		const reports = [report({ fiveHourUsed: 1, weeklyUsed: 0.99 })];
		const weeklyBinds = planClaudeResetRedemptions(
			input({ reports, statuses: [juniper], activeBlockUnblockAtMs: NOW + 3 * 24 * HOUR }),
		);
		expect(weeklyBinds.actions).toEqual([]);
		expect(weeklyBinds.skipped).toContainEqual({
			accountKey: "anthropic|org-a|11",
			rule: "blocked-account",
			reason: "incomplete-coverage",
		});

		// A retry-after at the 5h reset (rounded to the second) confirms the 5h window binds.
		const fiveHourBinds = planClaudeResetRedemptions(
			input({ reports, statuses: [juniper], activeBlockUnblockAtMs: NOW + 2 * HOUR + 999 }),
		);
		expect(fiveHourBinds.actions).toMatchObject([{ program: "juniper_tide", blockedWindows: ["anthropic:5h"] }]);

		// A full grant clears the weekly window too, so the same weekly hint still restores,
		// governed by weekly consent.
		const full = status({
			credit: { blocking: ["anthropic:5h"], usedFractions: { "anthropic:5h": 1, "anthropic:7d": 0.99 } },
		});
		const fullGrant = planClaudeResetRedemptions(
			input({ reports, statuses: [full], activeBlockUnblockAtMs: NOW + 3 * 24 * HOUR }),
		);
		expect(fullGrant.actions).toMatchObject([
			{ program: "cedar_ember", blockedWindows: ["anthropic:5h", "anthropic:7d"], window: "weekly" },
		]);
	});

	it("refuses a Cedar grant that does not clear an exhausted relevant model scope", () => {
		expectSkipped(
			plan({ reports: [report({ weeklyUsed: 0.5, sonnetUsed: 1 })] }),
			"blocked-account",
			"incomplete-coverage",
		);
	});

	it("honors provider cooldown, local reserve, and episode deferral before mutation", () => {
		// A Cedar grant can hold several resets. The bank depth versions an episode key: ambiguous
		// retries retain it, while a confirmed decrement permits a later reset from the same grant.
		const deep = status({ availableCount: 2, redeemableCount: 2, credit: { remainingCount: 2 } });
		const planned = plan().actions[0]!;
		expect(plan({ statuses: [deep] }).actions[0]?.attemptKey).not.toBe(planned.attemptKey);
		expectFirstSkip(plan({ statuses: [status({ cooldownUntil: at(HOUR) })] }), "provider-cooldown");
		expectFirstSkip(plan({ settings: settings({ keepCredits: 1 }) }), "reserve");
		expectSkipped(
			plan({ deferredUntilByKey: new Map([[planned.attemptKey, NOW + HOUR]]) }),
			"blocked-account",
			"deferred",
		);
	});

	it("never restores an account outside the session's account pool when its own account holds only the reserve", () => {
		const excluded = status({
			credentialId: 22,
			orgId: "org-b",
			active: false,
			availableCount: 2,
			credit: { id: "cedar-2", expiresAt: at(20 * 24 * HOUR) },
		});
		const result = plan({
			settings: settings({ keepCredits: 1 }),
			reports: [report(), report({ orgId: "org-b" })],
			statuses: [status(), excluded],
			permitsCredential: credentialId => credentialId === 11,
		});
		expectSkipped(result, "blocked-account", "outside-account-pool", "anthropic|org-b|22");
	});
});

describe("planClaudeResetRedemptions: window consent", () => {
	const fiveHourBlock = { fiveHourUsed: 1, weeklyUsed: 0.5 };
	const fiveHourCredit = { blocking: ["anthropic:5h"], usedFractions: { "anthropic:5h": 1 } };
	const fable = { clears: ["anthropic:5h", "anthropic:7d:fable"], usedFractions: {} };
	const expiring = { requiresLimit: false, blocking: [], expiresAt: at(60_000) };

	it.each<{
		name: string;
		trigger?: "sweep";
		modes: ClaudeResetPlanInput["settings"]["modes"];
		usage?: ReportOptions;
		credit?: Partial<UsageResetCredit>;
		expected: string;
	}>([
		{
			name: "a weekly block is governed by the weekly key",
			modes: { "5h": "yes", weekly: "no" },
			expected: "window-disabled",
		},
		{
			name: "a 5h-only block is governed by the 5h key",
			modes: { "5h": "no", weekly: "yes" },
			usage: fiveHourBlock,
			credit: fiveHourCredit,
			expected: "window-disabled",
		},
		{
			name: "a Fable grant is governed by the Fable key alone",
			modes: { "5h": "yes", weekly: "yes", fable: "no" },
			usage: { ...fiveHourBlock, fableUsed: 1 },
			credit: { ...fable, blocking: ["anthropic:7d:fable"] },
			expected: "window-disabled",
		},
		{
			name: "a Fable grant never restores a block without the Fable cap",
			modes: ALL,
			usage: { ...fiveHourBlock, fableUsed: 0.6 },
			credit: { ...fable, ...fiveHourCredit },
			expected: "fable-not-blocked",
		},
		{
			name: "a Fable grant restores a Fable cap block",
			modes: { fable: "yes" },
			usage: { weeklyUsed: 0.5, fableUsed: 1 },
			credit: { ...fable, blocking: ["anthropic:7d:fable"] },
			expected: "fable",
		},
		{
			name: "an expiring Fable grant is salvaged on its Fable usage",
			trigger: "sweep",
			modes: { fable: "yes" },
			usage: { fiveHourUsed: 0.9, weeklyUsed: 0.5, fableUsed: 0.6 },
			credit: { ...fable, ...expiring },
			expected: "fable",
		},
		{
			name: "an expiring Fable grant with no Fable usage is never spent, whatever its 5h usage",
			trigger: "sweep",
			modes: { fable: "yes" },
			usage: { fiveHourUsed: 0.9, weeklyUsed: 0.5, fableUsed: 0 },
			credit: { ...fable, ...expiring },
			expected: "window-mostly-free",
		},
		{
			name: "a salvage restoring 5h and weekly equally is governed by the weekly key",
			trigger: "sweep",
			modes: { "5h": "yes", weekly: "no" },
			usage: { fiveHourUsed: 0.8, weeklyUsed: 0.8 },
			credit: { ...expiring, usedFractions: {} },
			expected: "window-disabled",
		},
	])("$name", ({ trigger, modes, usage, credit, expected }) => {
		const result = plan({
			trigger: trigger ?? "blocked",
			modelId: "claude-fable-5",
			settings: settings({ modes }),
			...(usage ? { reports: [report(usage)] } : {}),
			...(credit ? { statuses: [status({ credit })] } : {}),
		});
		const rule = trigger === "sweep" ? "expiring-credit" : "blocked-account";
		const outcome: string | undefined =
			result.actions.find(action => action.reason === rule)?.window ??
			result.skipped.find(skip => skip.rule === rule)?.reason;
		expect(outcome).toBe(expected);
	});
});

describe("planClaudeResetRedemptions: a wider reset than the block needs", () => {
	const fullClears = ["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"];
	const fableBlock = { weeklyUsed: 0.5, fableUsed: 1 };
	const fableGrant: UsageResetCredit = {
		id: "launch-2610-fable",
		program: "cedar_ember",
		title: "New model launch: one Fable reset",
		remainingCount: 1,
		usable: false,
		requiresLimit: true,
		clears: ["anthropic:5h", "anthropic:7d:fable"],
		blocking: [],
		usedFractions: {},
		status: "unavailable",
		expiresAt: new Date(NOW + 20 * 24 * HOUR).toISOString(),
	};

	it("holds a full reset on a Fable-only block and names the Fable grant offered after it", () => {
		const live = status({
			availableCount: 2,
			credit: {
				id: "full-reset-2611",
				title: "One full limit reset (November 2026)",
				clears: fullClears,
				blocking: ["anthropic:7d:fable"],
				usedFractions: { "anthropic:7d:fable": 1 },
				expiresAt: new Date(NOW + 20 * 24 * HOUR).toISOString(),
			},
		});
		live.credits.push(fableGrant);
		const plan = planClaudeResetRedemptions(
			input({ modelId: "claude-fable-5", reports: [report(fableBlock)], statuses: [live] }),
		);
		expect(plan.actions).toEqual([]);
		expect(plan.skipped).toContainEqual({
			accountKey: "anthropic|org-a|11",
			rule: "blocked-account",
			reason: "broader-than-blocked",
		});
		expect(plan.held).toMatchObject([
			{
				target: { credentialId: 11, creditId: "full-reset-2611" },
				credit: { id: "full-reset-2611" },
				blockedWindows: ["anthropic:7d:fable"],
				beyond: ["anthropic:7d"],
				narrower: { id: "launch-2610-fable" },
			},
		]);
	});

	it("restores another account's Fable grant rather than the active account's full reset", () => {
		const active = status({
			credit: {
				id: "full-reset-2611",
				clears: fullClears,
				blocking: ["anthropic:7d:fable"],
				usedFractions: { "anthropic:7d:fable": 1 },
				expiresAt: new Date(NOW + 20 * 24 * HOUR).toISOString(),
			},
		});
		const other = status({
			credentialId: 22,
			orgId: "org-b",
			active: false,
			credit: { ...fableGrant, usable: true, status: "available", blocking: ["anthropic:7d:fable"] },
		});
		const plan = planClaudeResetRedemptions(
			input({
				modelId: "claude-fable-5",
				reports: [report(fableBlock), report({ ...fableBlock, orgId: "org-b" })],
				statuses: [active, other],
			}),
		);
		expect(plan.actions).toMatchObject([
			{ reason: "blocked-account", target: { credentialId: 22, creditId: "launch-2610-fable" } },
		]);
		expect(plan.held).toEqual([]);
	});

	it("spends a reset that also clears the weekly window on a 5h-only block when no narrower grant is banked", () => {
		const plan = planClaudeResetRedemptions(
			input({
				reports: [report({ fiveHourUsed: 1, weeklyUsed: 0.5 })],
				statuses: [
					status({
						credit: {
							blocking: ["anthropic:5h"],
							usedFractions: { "anthropic:5h": 1 },
							expiresAt: new Date(NOW + 20 * 24 * HOUR).toISOString(),
						},
					}),
				],
			}),
		);
		expect(plan.actions).toMatchObject([
			{ reason: "blocked-account", window: "5h", blockedWindows: ["anthropic:5h"] },
		]);
		expect(plan.held).toEqual([]);
	});

	it("holds a reset that also clears the weekly window on a 5h-only block when a 5h-only grant is banked", () => {
		const live = status({
			availableCount: 2,
			credit: {
				blocking: ["anthropic:5h"],
				usedFractions: { "anthropic:5h": 1 },
				expiresAt: new Date(NOW + 20 * 24 * HOUR).toISOString(),
			},
		});
		live.credits.push({ ...fableGrant, id: "five-hour-2611", clears: ["anthropic:5h"] });
		const plan = planClaudeResetRedemptions(
			input({ reports: [report({ fiveHourUsed: 1, weeklyUsed: 0.5 })], statuses: [live] }),
		);
		expect(plan.actions).toEqual([]);
		expect(plan.held).toMatchObject([
			{ blockedWindows: ["anthropic:5h"], beyond: ["anthropic:7d"], narrower: { id: "five-hour-2611" } },
		]);
	});
});

describe("planClaudeResetRedemptions: expiry salvage", () => {
	const idle = [report({ fiveHourUsed: 0, weeklyUsed: 0, sonnetUsed: 0 })];
	const unlimitedCredit = (expiresInMs: number): Partial<UsageResetCredit> => ({
		expiresAt: at(expiresInMs),
		requiresLimit: false,
		blocking: [],
		usedFractions: {},
	});

	it("salvages at the inclusive five-minute boundary despite zero horizon, reserve, and zero usage", () => {
		const urgent = input({
			trigger: "sweep",
			settings: settings({ keepCredits: 1, salvageHorizonMs: 0 }),
			reports: idle,
			statuses: [status({ credit: unlimitedCredit(URGENT_MS) })],
		});
		expect(planClaudeResetRedemptions(urgent).actions).toMatchObject([
			{
				reason: "expiring-credit",
				target: { credentialId: 11, creditId: "cedar-1" },
				expiresInMs: URGENT_MS,
				salvageUsedFraction: 0,
				requiresLimit: false,
			},
		]);
		expect(planClaudeResetRedemptions({ ...urgent, settings: { ...urgent.settings, modes: {} } }).actions).toEqual(
			[],
		);
		for (const expiresInMs of [-1, 0, URGENT_MS + 1]) {
			const statuses = [status({ credit: unlimitedCredit(expiresInMs) })];
			expect(planClaudeResetRedemptions({ ...urgent, statuses }).actions).toEqual([]);
		}
		expect(planClaudeResetRedemptions({ ...urgent, nowMs: NOW + URGENT_MS - 1 }).actions).toHaveLength(1);
	});

	it("preserves reserve, usage, and horizon policies immediately outside the urgent window", () => {
		const outside = input({
			trigger: "sweep",
			reports: [report({ fiveHourUsed: 0.1, weeklyUsed: 0.1, sonnetUsed: 0.1 })],
			statuses: [status({ credit: unlimitedCredit(URGENT_MS + 1) })],
		});
		expectFirstSkip(planClaudeResetRedemptions(outside), "window-mostly-free");
		expectFirstSkip(planClaudeResetRedemptions({ ...outside, settings: settings({ keepCredits: 1 }) }), "reserve");
		const noHorizon = { ...outside, reports: [report()], settings: settings({ salvageHorizonMs: 0 }) };
		expect(planClaudeResetRedemptions(noHorizon).actions).toEqual([]);
	});

	it("uses urgent salvage rather than bypassing the blocked-recovery reserve", () => {
		const result = plan({
			settings: settings({ keepCredits: 1, salvageHorizonMs: 0 }),
			statuses: [status({ credit: { expiresAt: at(60_000) } })],
		});
		expect(result.actions).toMatchObject([{ reason: "expiring-credit", requiresLimit: true }]);
		expect(result.skipped).toContainEqual({
			accountKey: "anthropic|org-a|11",
			rule: "blocked-account",
			reason: "reserve",
		});
	});

	it("salvages only live eligible Juniper grants with supported five-hour exhaustion", () => {
		const juniper = status({ credit: { ...JUNIPER, blocking: [], usedFractions: {}, expiresAt: at(URGENT_MS) } });
		const juniperInput = input({
			trigger: "sweep",
			reports: [report({ fiveHourUsed: 1, weeklyUsed: 0.5 })],
			statuses: [juniper],
		});
		expect(planClaudeResetRedemptions(juniperInput).actions).toMatchObject([
			{
				reason: "expiring-credit",
				program: "juniper_tide",
				target: { creditId: "juniper_tide" },
				salvageWindow: "anthropic:5h",
				requiresLimit: true,
			},
		]);
		for (const [fiveHourUsed, weeklyUsed, reason] of [
			[0, 0, "no-blocked-window"],
			[1, 1, "incomplete-coverage"],
		] as const) {
			expectFirstSkip(
				planClaudeResetRedemptions({ ...juniperInput, reports: [report({ fiveHourUsed, weeklyUsed })] }),
				reason,
			);
		}
		expect(
			planClaudeResetRedemptions({ ...juniperInput, statuses: [{ ...juniper, eligible: false }] }).actions,
		).toEqual([]);
		const later = status({ credit: { ...juniper.credits[0]!, expiresAt: at(URGENT_MS + 1) } });
		expectFirstSkip(planClaudeResetRedemptions({ ...juniperInput, statuses: [later] }), "unsupported-program");
	});

	it("never overrides live grant safety or provider constraints for imminent expiry", () => {
		const urgent = status({ credit: { expiresAt: at(60_000) } });
		const credit = urgent.credits[0]!;
		const withCredit = (patch: Partial<UsageResetCredit>) => ({ ...urgent, credits: [{ ...credit, ...patch }] });
		const cases: Array<[ResetCreditAccountStatus, ClaudeResetSkipReason]> = [
			[{ ...urgent, eligible: false }, "ineligible"],
			[{ ...urgent, error: "listing failed" }, "credits-unknown"],
			[{ ...urgent, credentialId: Number.NaN }, "no-identity"],
			[{ ...urgent, availableCount: 0 }, "no-credits"],
			[{ ...urgent, redeemableCount: 0 }, "no-credits"],
			[{ ...urgent, nextCreditId: "unselected" }, "no-selected-credit"],
			[{ ...urgent, cooldownUntil: at(1) }, "provider-cooldown"],
			[withCredit({ usable: false }), "credit-unusable"],
			[withCredit({ remainingCount: 0 }), "credit-unusable"],
			[withCredit({ expiresAt: "invalid" }), "credit-expired"],
			[withCredit({ expiresAt: undefined }), "no-expiring-credit"],
			[withCredit({ clears: ["anthropic:5h"] }), "incomplete-coverage"],
			[withCredit({ blocking: ["anthropic:unsupported"] }), "unsupported-window"],
		];
		for (const [live, reason] of cases) expectFirstSkip(sweep({ statuses: [live] }), reason);
		expectFirstSkip(
			sweep({ reports: idle, statuses: [withCredit({ blocking: [], usedFractions: {} })] }),
			"no-blocked-window",
		);
	});

	it("ignores long nonterminal deferrals only while urgent, retaining dedupe and the 60-second cooldown", () => {
		const urgent = input({ trigger: "sweep", statuses: [status({ credit: { expiresAt: at(URGENT_MS) } })] });
		const action = planClaudeResetRedemptions(urgent).actions[0]!;
		for (const deferredKey of [action.attemptKey, `block|${action.accountKey}|previous-episode`]) {
			const deferred = { ...urgent, deferredUntilByKey: new Map([[deferredKey, NOW + HOUR]]) };
			const lastAttemptAgo = (ms: number) => ({
				...deferred,
				lastAttemptAtByAccount: new Map([[action.accountKey, NOW - ms]]),
			});
			expect(planClaudeResetRedemptions(deferred).actions).toHaveLength(1);
			expectFirstSkip(planClaudeResetRedemptions({ ...deferred, nowMs: NOW - 1 }), "deferred");
			expectFirstSkip(
				planClaudeResetRedemptions({ ...deferred, attemptedKeys: new Set([action.attemptKey]) }),
				"already-attempted",
			);
			expectFirstSkip(planClaudeResetRedemptions(lastAttemptAgo(60_000 - 1)), "cooldown");
			expect(planClaudeResetRedemptions(lastAttemptAgo(60_000)).actions).toHaveLength(1);
		}
	});

	it("salvages an expiring Cedar grant only for materially used covered quota, and a limit-gated one only when exhausted", () => {
		const covered = (requiresLimit: boolean, used: number) =>
			sweep({
				reports: [report({ weeklyUsed: used })],
				statuses: [
					status({
						credit: {
							requiresLimit,
							blocking: [],
							clears: ["anthropic:7d"],
							usedFractions: { "anthropic:7d": used },
						},
					}),
				],
			});
		expect(covered(false, 0.4).actions).toMatchObject([
			{
				reason: "expiring-credit",
				target: { provider: "anthropic", credentialId: 11, creditId: "cedar-1", orgId: "org-a" },
				salvageWindow: "anthropic:7d",
				salvageUsedFraction: 0.4,
				requiresLimit: false,
			},
		]);
		expectFirstSkip(covered(false, 0.1), "window-mostly-free");
		expectFirstSkip(covered(true, 0.8), "no-blocked-window");
	});

	it("keeps same-email organizations and their attempt keys independent", () => {
		const result = sweep({
			reports: [report({ orgId: "org-a" }), report({ orgId: "org-b" })],
			statuses: [status(), status({ credentialId: 22, orgId: "org-b", active: false, credit: { id: "cedar-2" } })],
		});
		expect(result.actions.map(action => action.accountKey)).toEqual(["anthropic|org-a|11", "anthropic|org-b|22"]);
		expect(new Set(result.actions.map(action => action.attemptKey)).size).toBe(2);
		expect(result.actions.map(action => action.target.credentialId)).toEqual([11, 22]);
	});
});

describe("claudeResetStatusesFromReports", () => {
	const legacy: OAuthAccountSummary = { position: 0, credentialId: 11, email: "user@example.com", active: true };
	const early = status({
		credit: { requiresLimit: false, blocking: [], clears: ["anthropic:7d"], usedFractions: { "anthropic:7d": 0.4 } },
	});
	const { availableCount, redeemableCount, eligible, nextCreditId, credits } = early;
	const withInventory = (options: ReportOptions): UsageReport => ({
		...report({ orgId: "org-a", weeklyUsed: 0.4, ...options }),
		resetCredits: { availableCount, redeemableCount, eligible, nextCreditId, credits },
	});
	const planFor = (accounts: OAuthAccountSummary[], reports: UsageReport[]) =>
		sweep({ reports, statuses: claudeResetStatusesFromReports(accounts, reports) });

	it("finds a candidate for a credential stored without its organization under the one discovery stamped on its report", () => {
		expect(planFor([legacy], [withInventory({})]).actions).toMatchObject([
			{
				reason: "expiring-credit",
				accountKey: "anthropic|org-a|11",
				target: { provider: "anthropic", credentialId: 11, creditId: "cedar-1", orgId: "org-a" },
			},
		]);
	});

	it("never hands a credential stored without its organization the report of a stored credential for the same account", () => {
		const sibling: OAuthAccountSummary = { ...legacy, position: 1, credentialId: 22, orgId: "org-a", active: false };
		const result = planFor([legacy, sibling], [withInventory({})]);
		expect(result.actions.map(action => action.target.credentialId)).toEqual([22]);
		expect(result.skipped).toContainEqual({
			accountKey: "anthropic|-|11",
			rule: "account",
			reason: "credits-unknown",
		});
	});

	it("keeps a credential stored without its organization apart from another member of that organization", () => {
		const member: OAuthAccountSummary = {
			position: 1,
			credentialId: 22,
			email: "member@example.com",
			orgId: "org-a",
			active: false,
		};
		const result = planFor([legacy, member], [withInventory({}), withInventory({ email: "member@example.com" })]);
		expect(result.actions.map(action => action.accountKey)).toEqual(["anthropic|org-a|11", "anthropic|org-a|22"]);
	});
});
