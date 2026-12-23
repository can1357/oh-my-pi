import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthCredentialStore,
	AuthStorage,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "../src/auth-storage";
import { isUsageLimitReached } from "../src/auth/usage-report";
import * as oauthUtils from "../src/registry/oauth";
import type { FetchImpl } from "../src/types";
import type { UsageFetchParams, UsageProvider, UsageReport } from "../src/usage";
import {
	cursorRankingStrategy,
	cursorUsageProvider,
	parseCursorIndividualUsage,
	parseCursorUsage,
} from "../src/usage/cursor";
import { defaultRankingStrategy } from "../src/usage/registry";

const DAY = 24 * 60 * 60 * 1000;
const AUTH_USAGE = "https://api2.cursor.sh/auth/usage";
const SUMMARY = "https://cursor.com/api/usage-summary";
const GET_ME = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe";
const GET_PLAN_INFO = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
const GET_CURRENT_PERIOD_USAGE = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const NO_CREDIT = { enabled: false, used: 0, limit: 0, remaining: 0 };
const WITH_CREDIT = { enabled: true, used: 500, limit: 5000, remaining: 4500 };

function createCursorAccessToken(sub: string): string {
	const payload = btoa(JSON.stringify({ sub })).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
	return `header.${payload}.signature`;
}

function routeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchImpl {
	return async (input, init) => handler(String(input), init);
}

function fetchCursorUsage(fetch: FetchImpl, credential: UsageFetchParams["credential"], baseUrl?: string) {
	return cursorUsageProvider.fetchUsage({ provider: "cursor", baseUrl, credential }, { fetch });
}

function individualReport(payload: unknown, fetchedAt?: number, weeklyResetsAt?: number): UsageReport {
	const report = parseCursorIndividualUsage(payload, fetchedAt, weeklyResetsAt);
	if (!report) throw new Error("expected Cursor usage report");
	return report;
}

function cursorScopeLimits() {
	const scopeLimits = defaultRankingStrategy("cursor")?.scopeLimits;
	if (!scopeLimits) throw new Error("expected Cursor ranking strategy");
	return scopeLimits;
}

const WEEKLY_PLAN_TOKEN = createCursorAccessToken("grok|user_456");

/**
 * Fetch for a merged Grok/Cursor weekly-plan account (e.g. a Grok Build login): usage-summary answers a
 * stale monthly "premium" payload at 0%, GetPlanInfo reports a weekly included-usage period, and
 * `currentPeriod` answers GetCurrentPeriodUsage.
 */
function weeklyPlanFetch(options: {
	weekEnd: number;
	currentPeriod: () => Response;
	onDemand?: Record<string, unknown>;
}): { fetch: FetchImpl; seenUrls: string[] } {
	const seenUrls: string[] = [];
	const fetch = routeFetch((url, init) => {
		seenUrls.push(url);
		if (url === AUTH_USAGE) return Response.json({ "gpt-4": { numRequests: 0, maxRequestUsage: null } });
		if (url === SUMMARY) {
			return Response.json({
				billingCycleEnd: new Date(Date.now() + 11 * DAY).toISOString(),
				membershipType: "premium",
				individualUsage: {
					plan: {
						enabled: true,
						used: 0,
						limit: 4615,
						autoPercentUsed: 0,
						apiPercentUsed: 0,
						totalPercentUsed: 0,
					},
					onDemand: options.onDemand ?? { enabled: false, used: 0, limit: null, remaining: null },
				},
			});
		}
		if (url === GET_PLAN_INFO) {
			return Response.json({
				planInfo: {
					planName: "Premium",
					includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
					includedUsageResetsAt: String(options.weekEnd),
				},
			});
		}
		if (url === GET_CURRENT_PERIOD_USAGE) {
			expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${WEEKLY_PLAN_TOKEN}`);
			return options.currentPeriod();
		}
		return Response.json({ authId: "grok|user_456", email: "person@example.com" });
	});
	return { fetch, seenUrls };
}

/** A Cursor X Subscription (`unified_ultra`) report with the weekly pool at `poolPercentUsed`. */
function xSubscriptionReport(poolPercentUsed: number, onDemand: Record<string, unknown>, weeklyResetsAt?: number) {
	return individualReport(
		{
			billingCycleEnd: new Date(Date.now() + 20 * DAY).toISOString(),
			membershipType: "unified_ultra",
			individualUsage: {
				plan: {
					enabled: true,
					used: Math.round(55_395 * (poolPercentUsed / 100)),
					limit: 55_395,
					autoPercentUsed: 0,
					apiPercentUsed: 0,
					totalPercentUsed: poolPercentUsed,
				},
				onDemand,
			},
		},
		Date.now(),
		weeklyResetsAt,
	);
}

/** Two stored Cursor OAuth accounts whose usage comes from `reports` (keyed by accountId). */
async function withCursorAccounts(
	reports: Record<string, UsageReport>,
	run: (storage: AuthStorage, store: SqliteAuthCredentialStore) => Promise<void>,
): Promise<void> {
	const usageProvider: UsageProvider = {
		id: "cursor",
		fetchUsage: async params => reports[params.credential.accountId ?? ""] ?? null,
	};
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-cursor-usage-"));
	const store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "cursor" ? usageProvider : undefined),
	});
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
		const credential = credentials.cursor;
		return credential ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
	});
	try {
		const expires = Date.now() + 60 * 60 * 1000;
		await storage.credentials.set(
			"cursor",
			Object.keys(reports).map(accountId => ({
				type: "oauth" as const,
				access: `access-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires,
				accountId,
			})),
		);
		await run(storage, store);
	} finally {
		vi.restoreAllMocks();
		storage.close();
		store.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	}
}

/** In-memory credential store holding `rows` and pool `blocks` (scope → blockedUntilMs). */
function stubStore(rows: StoredAuthCredential[], blocks = new Map<string, number>()): AuthCredentialStore {
	return {
		close() {},
		listAuthCredentials: provider => (provider === undefined || provider === "cursor" ? rows : []),
		updateAuthCredential() {},
		deleteAuthCredential: async () => false,
		tryDisableAuthCredentialIfMatches: () => false,
		replaceAuthCredentials: async () => rows,
		upsertAuthCredential: async () => rows,
		async deleteAuthCredentials() {},
		getCredentialBlock: (_id, _providerKey, blockScope) => blocks.get(blockScope),
		upsertCredentialBlock: block => void blocks.set(block.blockScope, block.blockedUntilMs),
		deleteCredentialBlock: (_id, _providerKey, blockScope) => void blocks.delete(blockScope),
		getCache: () => null,
		setCache() {},
		cleanExpiredCache() {},
	};
}

/** Pool blocks left on one Cursor account after a live usage fetch returns `report`. */
async function blocksAfterLiveReport(report: UsageReport, blockScopes: string[]): Promise<string[]> {
	const row: StoredAuthCredential = {
		id: 1,
		provider: "cursor",
		credential: {
			type: "oauth",
			access: "cursor-access",
			refresh: "cursor-refresh",
			expires: Date.now() + 60 * 60_000,
			accountId: "acct-1",
		},
		disabledCause: null,
	};
	const blocks = new Map(blockScopes.map(scope => [scope, Date.now() + 60 * 60_000]));
	const liveReport: UsageReport = { ...report, metadata: { accountId: "acct-1" } };
	const usageProvider: UsageProvider = { id: "cursor", fetchUsage: async () => liveReport };
	const storage = new AuthStorage(stubStore([row], blocks), {
		usageProviderResolver: provider => (provider === "cursor" ? usageProvider : undefined),
		rankingStrategyResolver: provider => (provider === "cursor" ? cursorRankingStrategy : undefined),
		configValueResolver: async value => value,
	});
	try {
		await storage.credentials.reload();
		await storage.usage.reports();
		return [...blocks.keys()].sort();
	} finally {
		storage.close();
	}
}

describe("parseCursorUsage", () => {
	it("returns null for non-records and payloads without recognized quotas", () => {
		for (const payload of [null, undefined, "invalid", [], { someOtherField: "hello", startOfMonth: "2026-07-01" }]) {
			expect(parseCursorUsage(payload)).toBeNull();
		}
	});

	it("emits an uncapped used-only bucket when the request limit is null (#6381)", () => {
		const report = parseCursorUsage({
			"gpt-4": { numRequests: 0, numRequestsTotal: 0, numTokens: 0, maxTokenUsage: null, maxRequestUsage: null },
			startOfMonth: "2026-07-23T01:19:45.000Z",
		});
		expect(report?.limits).toHaveLength(1);
		const limit = report?.limits[0];
		expect(limit).toMatchObject({ id: "cursor:requests:gpt-4", label: "gpt-4 requests" });
		expect(limit?.amount).toEqual({ used: 0, unit: "requests" });
		expect(limit?.status).toBeUndefined();
		expect(limit?.window?.resetsAt).toBe(Date.parse("2026-08-23T01:19:45.000Z"));
	});

	it("parses capped and uncapped request buckets side by side with a monthly window", () => {
		const report = parseCursorUsage({
			"gpt-4": { numRequests: 150, maxRequestUsage: 500 },
			"claude-3-5-sonnet": { used: 80, limit: 100 },
			"gpt-4-32k": { numRequests: 12, maxRequestUsage: null },
			startOfMonth: "2026-07-01T00:00:00.000Z",
		});
		expect(report?.provider).toBe("cursor");
		expect(report?.limits.map(limit => limit.id)).toEqual([
			"cursor:requests:gpt-4",
			"cursor:requests:claude-3-5-sonnet",
			"cursor:requests:gpt-4-32k",
		]);
		expect(report?.limits[0]).toMatchObject({
			label: "gpt-4 requests",
			amount: { used: 150, limit: 500, remaining: 350, usedFraction: 0.3, unit: "requests" },
			status: "ok",
			window: { id: "monthly", label: "Monthly", resetsAt: Date.parse("2026-08-01T00:00:00.000Z") },
		});
		expect(report?.limits[1]).toMatchObject({
			label: "claude-3-5-sonnet requests",
			amount: { used: 80, limit: 100, usedFraction: 0.8 },
			status: "ok",
		});
		expect(report?.limits[2]?.amount).toEqual({ used: 12, unit: "requests" });
	});

	it("parses USD/billing plan buckets with stable IDs and labels", () => {
		const report = parseCursorUsage({
			planUsage: { used: 15.5, limit: 20.0 },
			"usd-custom": { amountUsed: 45, amountLimit: 50 },
		});
		expect(report?.limits).toMatchObject([
			{
				id: "cursor:usd:planusage",
				label: "planUsage spend",
				amount: { used: 15.5, limit: 20, unit: "usd" },
				status: "ok",
			},
			// 45 / 50 = 0.9 -> warning
			{
				id: "cursor:usd:usd-custom",
				label: "usd-custom spend",
				amount: { used: 45, limit: 50, unit: "usd" },
				status: "warning",
			},
		]);
	});

	it("derives resetsAt directly from billingCycleEnd", () => {
		const report = parseCursorUsage({
			"gpt-4": { numRequests: 10, maxRequestUsage: 10 },
			billingCycleEnd: "2026-07-20T00:00:00.000Z",
		});
		expect(report?.limits[0]?.window?.resetsAt).toBe(Date.parse("2026-07-20T00:00:00.000Z"));
	});
});

describe("parseCursorIndividualUsage", () => {
	it("parses personal usage cents into a capped monthly dollar limit", () => {
		const payload = {
			individualUsage: { overall: { enabled: true, used: "9000", limit: "10000", remaining: "1000" } },
			teamUsage: { onDemand: { enabled: true, used: 900000, limit: 1000000, remaining: 100000 } },
			billingCycleEnd: "2026-08-20T00:00:00.000Z",
		};
		expect(parseCursorIndividualUsage(payload, 123)).toEqual({
			provider: "cursor",
			fetchedAt: 123,
			limits: [
				{
					id: "cursor:usd:individual-overall",
					label: "Personal Usage",
					scope: { provider: "cursor", windowId: "monthly" },
					window: { id: "monthly", label: "Monthly", resetsAt: Date.parse("2026-08-20T00:00:00.000Z") },
					amount: { used: 90, limit: 100, remaining: 10, usedFraction: 0.9, remainingFraction: 0.1, unit: "usd" },
					status: "warning",
				},
			],
			raw: payload,
		});
	});

	it("maps plan.auto/api percent rails to Cursor Models / Other Models", () => {
		const report = parseCursorIndividualUsage(
			{
				individualUsage: {
					plan: {
						enabled: true,
						used: 1504,
						limit: 7000,
						remaining: 5496,
						autoPercentUsed: 1.85,
						apiPercentUsed: 0,
						totalPercentUsed: 1.63,
					},
					onDemand: { enabled: true, used: 0, limit: 2000, remaining: 2000 },
				},
				billingCycleEnd: "2026-09-08T08:00:31.000Z",
			},
			123,
		);
		expect(report?.limits.map(limit => ({ id: limit.id, label: limit.label }))).toEqual([
			{ id: "cursor:usd:individual-auto", label: "Cursor Models" },
			{ id: "cursor:usd:individual-api", label: "Other Models" },
			{ id: "cursor:usd:individual-ondemand", label: "On-Demand Usage" },
		]);
		const auto = report?.limits[0]?.amount;
		expect(auto?.unit).toBe("percent");
		expect(auto?.used).toBeCloseTo(1.85);
		// Do NOT trust plan.used/limit cents as the dashboard %.
		expect(auto?.usedFraction).toBeCloseTo(0.0185);
		expect(report?.limits[2]?.amount).toEqual({
			used: 0,
			limit: 20,
			remaining: 20,
			usedFraction: 0,
			remainingFraction: 1,
			unit: "usd",
		});
	});

	it("reports Other Models as a percent, never as a share of plan.limit", () => {
		// Live Ultra payload: 48.44% means a $100 third-party pool, not $400.
		const report = parseCursorIndividualUsage({
			membershipType: "ultra",
			individualUsage: {
				plan: { enabled: true, used: 20336, limit: 40000, autoPercentUsed: 5.164, apiPercentUsed: 48.44 },
				onDemand: { enabled: false, used: 0, limit: null, remaining: null },
			},
		});
		const api = report?.limits.find(limit => limit.id === "cursor:usd:individual-api")?.amount;
		expect(api?.unit).toBe("percent");
		expect(api?.used).toBeCloseTo(48.44);
		expect(api?.usedFraction).toBeCloseTo(0.4844);
		expect(api?.limit).toBeUndefined();
	});

	const enabledPlan = {
		enabled: true,
		used: 1504,
		limit: 7000,
		remaining: 5496,
		autoPercentUsed: 1.85,
		apiPercentUsed: 0,
	};
	it.each([
		[
			"prefers overall over plan",
			{ overall: { enabled: true, used: 100, limit: 1000, remaining: 900 }, plan: enabledPlan },
			["cursor:usd:individual-overall"],
		],
		[
			"falls back to plan when overall is disabled",
			{ overall: { enabled: false, used: 100, limit: 1000, remaining: 900 }, plan: enabledPlan },
			["cursor:usd:individual-auto", "cursor:usd:individual-api"],
		],
		[
			"keeps on-demand when the plan is disabled",
			{
				plan: { ...enabledPlan, enabled: false },
				onDemand: { enabled: true, used: 0, limit: 2000, remaining: 2000 },
			},
			["cursor:usd:individual-ondemand"],
		],
		["rejects a disabled plan despite stale percents", { plan: { ...enabledPlan, enabled: false } }, null],
		["rejects a disabled overall", { overall: { enabled: false, used: 100, limit: 1000, remaining: 900 } }, null],
		["rejects a malformed overall", { overall: { limit: null, used: "invalid" } }, null],
		["rejects a zero limit", { overall: { used: 0, limit: 0, remaining: 0 } }, null],
		["rejects a negative limit", { overall: { used: 0, limit: -100, remaining: 0 } }, null],
	])("%s", (_case, individualUsage, ids) => {
		const report = parseCursorIndividualUsage({ individualUsage });
		expect(report === null ? null : report.limits.map(limit => limit.id)).toEqual(ids);
	});

	it("emits uncapped used-only dollar usage when the limit is null", () => {
		const report = parseCursorIndividualUsage({
			individualUsage: { overall: { enabled: true, used: "2500", limit: null } },
		});
		expect(report?.limits).toEqual([
			{
				id: "cursor:usd:individual-overall",
				label: "Personal Usage",
				scope: { provider: "cursor", windowId: "monthly" },
				window: { id: "monthly", label: "Monthly" },
				amount: { used: 25, unit: "usd" },
			},
		]);
	});

	it.each([
		// Reported used is zero: infer it from limit and remaining.
		[
			{ used: 0, limit: 5000, remaining: 1500 },
			{ used: 35, limit: 50, remaining: 15, usedFraction: 0.7, remainingFraction: 0.3 },
		],
		// Reported values conflict: derive remaining from used.
		[
			{ used: 100, limit: 1000, remaining: 0 },
			{ used: 1, limit: 10, remaining: 9, usedFraction: 0.1, remainingFraction: 0.9 },
		],
	])("reconciles overall %p", (overall, amount) => {
		const limit = parseCursorIndividualUsage({ individualUsage: { overall } })?.limits[0];
		expect(limit?.amount).toEqual({ ...amount, unit: "usd" });
		expect(limit?.status).toBe("ok");
	});
});

describe("Cursor credential ranking", () => {
	it("does not let an exhausted Other Models pool block Grok or Composer", () => {
		const report = individualReport({
			individualUsage: { plan: { enabled: true, limit: 2000, autoPercentUsed: 11, apiPercentUsed: 100 } },
		});
		const scopeLimits = cursorScopeLimits();
		for (const [modelId, id, reached] of [
			["grok-4.7-xhigh", "cursor:usd:individual-auto", false],
			["composer-2.5", "cursor:usd:individual-auto", false],
			["claude-opus-5-high", "cursor:usd:individual-api", true],
		] as const) {
			const limits = scopeLimits(report, { modelId });
			expect(limits.map(limit => limit.id)).toEqual([id]);
			expect(isUsageLimitReached(limits)).toBe(reached);
		}
	});

	it("uses the combined pool when Cursor does not report split rails", () => {
		const report = individualReport({
			individualUsage: { plan: { enabled: true, limit: 2000, totalPercentUsed: 100 } },
		});
		const limits = cursorScopeLimits()(report, { modelId: "grok-4.7-xhigh" });
		expect(limits.map(limit => limit.id)).toEqual(["cursor:usd:individual-plan"]);
		expect(isUsageLimitReached(limits)).toBe(true);
	});

	it("keeps an Other Models block from sidelining the account for Grok", async () => {
		const splitReport = (autoPercentUsed: number, apiPercentUsed: number) =>
			individualReport({
				billingCycleEnd: new Date(Date.now() + 7 * DAY).toISOString(),
				individualUsage: { plan: { enabled: true, limit: 2000, autoPercentUsed, apiPercentUsed } },
			});
		await withCursorAccounts({ "acct-a": splitReport(5, 100), "acct-b": splitReport(95, 50) }, async storage => {
			// A's Other Models pool is spent: third-party models must use B.
			expect(await storage.keys.get("cursor", "session-other", { modelId: "claude-opus-5-high" })).toBe(
				"api-acct-b",
			);
			// A's Cursor Models pool is nearly unused, so Grok still prefers it.
			expect(await storage.keys.get("cursor", "session-grok", { modelId: "grok-4.7-xhigh" })).toBe("api-acct-a");
		});
	});

	it("on the X Subscription meters Grok, Composer and Auto by the weekly pool and third-party models by prepaid credit", () => {
		const weeklyResetsAt = Date.now() + 3 * DAY;
		const report = xSubscriptionReport(40, NO_CREDIT, weeklyResetsAt);
		const scopeLimits = cursorScopeLimits();

		for (const modelId of ["grok-4.7", "composer-2.5", "default"]) {
			const limits = scopeLimits(report, { modelId });
			expect(limits.map(limit => limit.id)).toEqual(["cursor:usd:individual-auto"]);
			expect(limits[0]?.amount).toMatchObject({ limit: 553.95, usedFraction: 0.4 });
			expect(limits[0]?.window?.resetsAt).toBe(weeklyResetsAt);
			expect(isUsageLimitReached(limits)).toBe(false);
		}
		// `apiPercentUsed: 0` is not spare third-party capacity: without prepaid credit Cursor refuses them.
		const claudeLimits = scopeLimits(report, { modelId: "claude-opus-5-5" });
		expect(claudeLimits.map(limit => limit.id)).toEqual(["cursor:usd:individual-api"]);
		expect(claudeLimits[0]?.window).toEqual({ id: "prepaid", label: "Prepaid credit" });
		expect(isUsageLimitReached(claudeLimits)).toBe(true);

		// Uncapped on-demand with no spend yet is not exhausted.
		const uncapped = xSubscriptionReport(40, { enabled: true, limit: null }, weeklyResetsAt);
		expect(isUsageLimitReached(scopeLimits(uncapped, { modelId: "claude-opus-5-5" }))).toBe(false);
	});

	it("on the X Subscription sends third-party models to the account with prepaid credit", async () => {
		const reports = {
			"acct-no-credit": xSubscriptionReport(10, NO_CREDIT),
			"acct-credit": xSubscriptionReport(90, WITH_CREDIT),
		};
		await withCursorAccounts(reports, async (storage, store) => {
			expect(await storage.keys.get("cursor", "session-claude", { modelId: "claude-opus-5-5" })).toBe(
				"api-acct-credit",
			);
			// Grok follows the emptier weekly pool, not the credit balance.
			expect(await storage.keys.get("cursor", "session-grok", { modelId: "grok-4.7" })).toBe("api-acct-no-credit");
			// Prepaid credit has no calendar reset: the `pool:api` block is the short default
			// backoff (~60 s), not pinned until `billingCycleEnd` (20 days).
			const blocks = store.listCredentialBlocks([1, 2]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]?.blockScope).toBe("pool:api");
			expect(blocks[0]?.blockedUntilMs).toBeLessThanOrEqual(Date.now() + 65_000);
		});
	});

	it("on the X Subscription lifts pool blocks only while the pool has room", async () => {
		expect(await blocksAfterLiveReport(xSubscriptionReport(40, WITH_CREDIT), ["pool:api", "pool:auto"])).toEqual([]);
		// Prepaid credit off: third-party models stay refused, so `pool:api` stays blocked.
		expect(await blocksAfterLiveReport(xSubscriptionReport(40, NO_CREDIT), ["pool:api"])).toEqual(["pool:api"]);
		expect(await blocksAfterLiveReport(xSubscriptionReport(100, WITH_CREDIT), ["pool:auto"])).toEqual(["pool:auto"]);
	});

	it("does not lift pool blocks from a legacy plan's monthly dashboard percentages", async () => {
		const legacy = individualReport({
			billingCycleEnd: new Date(Date.now() + 20 * DAY).toISOString(),
			membershipType: "pro_plus",
			individualUsage: { plan: { enabled: true, limit: 7000, autoPercentUsed: 5, apiPercentUsed: 5 } },
		});
		expect(legacy.limits.map(limit => limit.window?.id)).toEqual(["monthly", "monthly"]);
		expect(cursorRankingStrategy.healableBlockScopes?.(legacy)).toEqual([]);
		expect(await blocksAfterLiveReport(legacy, ["pool:api", "pool:auto"])).toEqual(["pool:api", "pool:auto"]);
	});

	it("registers Cursor in AuthStorage's default usage resolver", async () => {
		const storage = new AuthStorage(stubStore([]));
		await storage.credentials.reload();
		try {
			expect(storage.usage.providerFor("cursor")).toBe(cursorUsageProvider);
		} finally {
			storage.close();
		}
	});
});

describe("cursorUsageProvider", () => {
	it.each([
		["cursor", { type: "oauth", accessToken: "valid-token" }, true],
		["cursor", { type: "api_key", apiKey: "valid-api-key" }, true],
		["cursor", { type: "oauth" }, false],
		["cursor", { type: "api_key" }, false],
		["openai-codex", { type: "oauth", accessToken: "token" }, false],
	] as const)("supports(%s, %p) is %p", (provider, credential, expected) => {
		expect(cursorUsageProvider.supports?.({ provider, credential })).toBe(expected);
	});

	it("fetches and parses legacy usage with bearer auth", async () => {
		const fetch = routeFetch((url, init) => {
			expect(url).toBe(AUTH_USAGE);
			const headers = init?.headers as Record<string, string>;
			expect(headers.Accept).toBe("application/json");
			expect(headers.Authorization).toBe("Bearer test-token");
			return Response.json({ "gpt-4": { numRequests: 10, maxRequestUsage: 100 } });
		});
		const report = await fetchCursorUsage(fetch, {
			type: "oauth",
			accessToken: "test-token",
			email: "user@example.com",
			accountId: "acc_123",
		});

		expect(report?.limits.map(limit => limit.id)).toEqual(["cursor:requests:gpt-4"]);
		expect(report?.metadata).toEqual({ email: "user@example.com", accountId: "acc_123" });
	});

	it("fetches personal usage with a WorkOS cookie and the profile email with a bearer token", async () => {
		const accessToken = createCursorAccessToken("auth0|user_123");
		const authUsagePayload = {
			"gpt-4": { numRequests: 0, maxRequestUsage: null },
			"claude-3-5-sonnet": { numRequests: 80, maxRequestUsage: 500 },
			"gpt-4-32k": { numRequests: 12, maxRequestUsage: null },
		};
		const usageSummaryPayload = {
			individualUsage: { overall: { enabled: true, used: 2000, limit: 10000, remaining: 8000 } },
			teamUsage: { onDemand: { enabled: true, used: 900000, limit: 1000000, remaining: 100000 } },
		};
		const seenUrls: string[] = [];
		const fetch = routeFetch((url, init) => {
			seenUrls.push(url);
			const headers = new Headers(init?.headers);
			if (url === AUTH_USAGE) {
				expect(headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
				return Response.json(authUsagePayload);
			}
			if (url === GET_ME) {
				expect(init?.method).toBe("POST");
				expect(headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
				expect(headers.has("Cookie")).toBe(false);
				return Response.json({ email: "person@example.com", authId: "auth0|user_123" });
			}
			expect(url).toBe(SUMMARY);
			expect(headers.get("Accept")).toBe("application/json");
			expect(headers.get("Cookie")).toBe(
				`WorkosCursorSessionToken=${encodeURIComponent(`user_123::${accessToken}`)}`,
			);
			expect(headers.has("Authorization")).toBe(false);
			return Response.json(usageSummaryPayload);
		});

		const report = await fetchCursorUsage(fetch, {
			type: "oauth",
			accessToken,
			email: "stored@example.com",
			accountId: "account_123",
			projectId: "project_123",
		});

		expect(seenUrls).toEqual([AUTH_USAGE, SUMMARY, GET_PLAN_INFO, GET_ME]);
		expect(report?.metadata).toEqual({
			email: "person@example.com",
			accountId: "account_123",
			projectId: "project_123",
		});
		// The uncapped, always-zero legacy `gpt-4` bucket is dropped next to the personal
		// dollar rails; a capped bucket or one with recorded requests stays.
		expect(report?.limits).toMatchObject([
			{ id: "cursor:requests:claude-3-5-sonnet", amount: { used: 80, limit: 500, unit: "requests" } },
			{ id: "cursor:requests:gpt-4-32k", amount: { used: 12, unit: "requests" } },
			{ id: "cursor:usd:individual-overall", amount: { used: 20, limit: 100, remaining: 80, unit: "usd" } },
		]);
		expect(report?.raw).toEqual({ authUsage: authUsagePayload, usageSummary: usageSummaryPayload });
	});

	it("dates an X Subscription's Cursor-models pool by its weekly reset", async () => {
		const accessToken = createCursorAccessToken("github|1245379");
		const weeklyResetsAt = Date.now() + 2 * DAY;
		const fetch = routeFetch((url, init) => {
			if (url === AUTH_USAGE) return Response.json({});
			if (url === SUMMARY) {
				return Response.json({
					billingCycleEnd: new Date(Date.now() + 20 * DAY).toISOString(),
					membershipType: "unified_ultra",
					individualUsage: {
						plan: { enabled: true, used: 0, limit: 55_395, totalPercentUsed: 0 },
						onDemand: NO_CREDIT,
					},
				});
			}
			if (url === GET_PLAN_INFO) {
				expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${accessToken}`);
				return Response.json({ planInfo: { planName: "Ultra", includedUsageResetsAt: String(weeklyResetsAt) } });
			}
			return Response.json({ authId: "github|1245379", email: "person@example.com" });
		});

		const report = await fetchCursorUsage(fetch, { type: "oauth", accessToken });

		const pool = report?.limits.find(limit => limit.id === "cursor:usd:individual-auto");
		expect(pool?.window).toMatchObject({ id: "weekly", resetsAt: weeklyResetsAt });
		expect(report?.metadata).toEqual({ email: "person@example.com" });
	});

	it("reads a weekly merged plan's pool from the current-period meter, not the stale summary", async () => {
		// Grok Build logins: usage-summary answers a monthly "premium" payload stuck at 0%,
		// while GetCurrentPeriodUsage carries the dashboard's live weekly percentage.
		const weekEnd = Date.now() + 4 * DAY;
		const { fetch, seenUrls } = weeklyPlanFetch({
			weekEnd,
			currentPeriod: () =>
				Response.json({
					billingCycleStart: String(weekEnd - 7 * DAY),
					billingCycleEnd: String(weekEnd),
					planUsage: { autoPercentUsed: 26.28, totalPercentUsed: 26.28 },
					enabled: true,
				}),
		});

		const report = await fetchCursorUsage(fetch, { type: "oauth", accessToken: WEEKLY_PLAN_TOKEN });

		expect(seenUrls).toContain(GET_CURRENT_PERIOD_USAGE);
		expect(report?.limits).toMatchObject([
			{
				id: "cursor:usd:individual-auto",
				window: { id: "weekly", resetsAt: weekEnd },
				amount: { unit: "percent" },
			},
		]);
		expect(report?.limits[0]?.amount.used).toBeCloseTo(26.28);
		expect(report?.limits[0]?.amount.usedFraction).toBeCloseTo(0.2628);
	});

	it("falls back to the summary when the weekly plan's current-period meter is unavailable", async () => {
		const { fetch, seenUrls } = weeklyPlanFetch({
			weekEnd: Date.now() + 4 * DAY,
			currentPeriod: () => new Response("Unavailable", { status: 503 }),
		});

		const report = await fetchCursorUsage(fetch, { type: "oauth", accessToken: WEEKLY_PLAN_TOKEN });

		expect(seenUrls).toContain(GET_CURRENT_PERIOD_USAGE);
		expect(report?.limits).toMatchObject([
			{ id: "cursor:usd:individual-auto", window: { id: "monthly" }, amount: { used: 0 } },
			{ id: "cursor:usd:individual-api", window: { id: "monthly" }, amount: { used: 0 } },
		]);
	});

	it("keeps the summary's on-demand meter beside a weekly plan's pool", async () => {
		const weekEnd = Date.now() + 4 * DAY;
		const { fetch } = weeklyPlanFetch({
			weekEnd,
			onDemand: { enabled: true, used: 1500, limit: 5000, remaining: 3500 },
			currentPeriod: () =>
				Response.json({ billingCycleEnd: String(weekEnd), planUsage: { autoPercentUsed: 40 }, enabled: true }),
		});

		const report = await fetchCursorUsage(fetch, { type: "oauth", accessToken: WEEKLY_PLAN_TOKEN });

		expect(report?.limits).toMatchObject([
			{ id: "cursor:usd:individual-auto", window: { id: "weekly" }, amount: { used: 40, unit: "percent" } },
			{
				id: "cursor:usd:individual-ondemand",
				window: { id: "monthly" },
				amount: { used: 15, limit: 50, unit: "usd" },
			},
		]);
	});

	it("keeps the summary's monthly rails when the plan's included usage is not weekly", async () => {
		const accessToken = createCursorAccessToken("auth0|user_123");
		const seenUrls: string[] = [];
		const fetch = routeFetch(url => {
			seenUrls.push(url);
			if (url === AUTH_USAGE) return Response.json({});
			if (url === SUMMARY) {
				return Response.json({
					membershipType: "pro",
					individualUsage: { plan: { enabled: true, autoPercentUsed: 40, apiPercentUsed: 10 } },
				});
			}
			if (url === GET_PLAN_INFO) return Response.json({ planInfo: { planName: "Pro" } });
			return Response.json({ authId: "auth0|user_123" });
		});

		const report = await fetchCursorUsage(fetch, { type: "oauth", accessToken });

		expect(seenUrls).not.toContain(GET_CURRENT_PERIOD_USAGE);
		expect(report?.limits).toMatchObject([
			{ id: "cursor:usd:individual-auto", window: { id: "monthly" }, amount: { used: 40 } },
			{ id: "cursor:usd:individual-api", window: { id: "monthly" }, amount: { used: 10 } },
		]);
	});

	it("ignores a profile email returned for a different subject", async () => {
		const fetch = routeFetch(url => {
			if (url === AUTH_USAGE) return Response.json({});
			if (url === SUMMARY)
				return Response.json({ individualUsage: { overall: { used: 2000, limit: 10000, remaining: 8000 } } });
			return Response.json({ email: "other@example.com", authId: "auth0|different_user" });
		});
		const report = await fetchCursorUsage(fetch, {
			type: "oauth",
			accessToken: createCursorAccessToken("auth0|user_123"),
			email: "stored@example.com",
		});

		expect(report?.metadata).toEqual({ email: "stored@example.com" });
	});

	it("returns legacy usage when the personal summary request fails", async () => {
		const authUsagePayload = { "gpt-4": { numRequests: 10, maxRequestUsage: 100 } };
		const seenUrls: string[] = [];
		const fetch = routeFetch(url => {
			seenUrls.push(url);
			return url === SUMMARY ? new Response("Unavailable", { status: 503 }) : Response.json(authUsagePayload);
		});
		const report = await fetchCursorUsage(fetch, {
			type: "oauth",
			accessToken: createCursorAccessToken("auth0|user_789"),
			email: "fallback@example.com",
		});

		expect(seenUrls).toEqual([AUTH_USAGE, SUMMARY, GET_PLAN_INFO, GET_ME]);
		expect(report?.limits.map(limit => limit.id)).toEqual(["cursor:requests:gpt-4"]);
		expect(report?.raw).toEqual(authUsagePayload);
		expect(report?.metadata).toEqual({ email: "fallback@example.com" });
	});

	it("does not send the session cookie outside the default Cursor origin", async () => {
		const accessToken = createCursorAccessToken("auth0|user_123");
		const requests: Array<{ url: string; headers: Headers }> = [];
		const fetch = routeFetch((url, init) => {
			requests.push({ url, headers: new Headers(init?.headers) });
			return Response.json({ "gpt-4": { numRequests: 10, maxRequestUsage: 100 } });
		});
		const report = await fetchCursorUsage(fetch, { type: "oauth", accessToken }, "https://cursor-proxy.example.com");

		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe("https://cursor-proxy.example.com/auth/usage");
		expect(requests[0]?.headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
		expect(requests[0]?.headers.has("Cookie")).toBe(false);
		expect(report?.limits.map(limit => limit.id)).toEqual(["cursor:requests:gpt-4"]);
	});

	it.each([
		["a non-2xx response", async () => new Response("Error", { status: 403 })],
		[
			"a fetch error",
			async (): Promise<Response> => {
				throw new Error("Network error");
			},
		],
	])("returns null on %s", async (_case, handler) => {
		expect(await fetchCursorUsage(routeFetch(handler), { type: "oauth", accessToken: "test-token" })).toBeNull();
	});
});
