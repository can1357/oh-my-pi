import { describe, expect, it } from "bun:test";
import { buildXAICliBillingUrl } from "@oh-my-pi/pi-ai/oauth/xai-oauth";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { xaiOauthRankingStrategy, xaiOauthUsageProvider } from "@oh-my-pi/pi-ai/usage/xai-oauth";
import { isUsageLimitReached, reserveUsageLimits } from "../src/auth/usage-report";

const USER_ID = "cf12ecb5-cca4-4ba0-9f02-298071a2d052";
const DAY = 24 * 60 * 60 * 1000;
const ACCESS_TOKEN = [{ alg: "none", typ: "JWT" }, { sub: USER_ID }]
	.map(part => Buffer.from(JSON.stringify(part)).toString("base64url"))
	.concat("sig")
	.join(".");

/** Weekly period spanning `startDays`..`endDays` from now. */
const weeklyPeriod = (startDays: number, endDays: number) => ({
	start: new Date(Date.now() + startDays * DAY).toISOString(),
	end: new Date(Date.now() + endDays * DAY).toISOString(),
	type: "USAGE_PERIOD_TYPE_WEEKLY",
});

const weeklyPayload = (overrides?: Record<string, unknown>) => ({
	config: {
		creditUsagePercent: 18,
		currentPeriod: weeklyPeriod(-5, 2),
		productUsage: [
			{ product: "GrokBuild", usagePercent: 16 },
			{ product: "Api", usagePercent: 2 },
		],
		...overrides,
	},
});

/** Live unified-billing `?format=credits` body: weekly period, no percents. */
const UNIFIED_CREDITS = {
	currentPeriod: {
		type: "USAGE_PERIOD_TYPE_WEEKLY",
		start: "2026-07-23T11:11:10.769917+00:00",
		end: "2026-07-30T11:11:10.769917+00:00",
	},
	onDemandCap: { val: 0 },
	onDemandUsed: { val: 0 },
	isUnifiedBillingUser: true,
	prepaidBalance: { val: 0 },
	topUpMethod: "TOP_UP_METHOD_SAVED_PAYMENT_METHOD",
	billingPeriodStart: "2026-07-23T11:11:10.769917+00:00",
	billingPeriodEnd: "2026-07-30T11:11:10.769917+00:00",
};

/** Default billing URL body for unified accounts (monthly included quota). */
const unifiedMonthly = (overrides?: Record<string, unknown>) => ({
	config: {
		monthlyLimit: { val: 15000 },
		used: { val: 10548 },
		onDemandCap: { val: 0 },
		billingPeriodStart: "2026-07-01T00:00:00+00:00",
		billingPeriodEnd: "2026-08-01T00:00:00+00:00",
		history: [],
		...overrides,
	},
});

const credential = (overrides?: Partial<UsageFetchParams["credential"]>): UsageFetchParams["credential"] => ({
	type: "oauth",
	accessToken: ACCESS_TOKEN,
	refreshToken: "refresh-fixture",
	expiresAt: Date.now() + 3_600_000,
	...overrides,
});

interface BillingCall {
	url: string;
	headers: Record<string, string>;
	redirect?: RequestInit["redirect"];
}

/** Serves `credits` for `?format=credits` and `monthly` (default: `credits`) otherwise; `null` → HTTP 500. */
function billingFetch(credits: unknown, monthly: unknown = credits): { fetch: FetchImpl; calls: BillingCall[] } {
	const calls: BillingCall[] = [];
	const json = (body: unknown) =>
		new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		// The provider passes a plain header record.
		const raw = (init?.headers ?? {}) as Record<string, string>;
		const headers: Record<string, string> = {};
		for (const key in raw) headers[key.toLowerCase()] = raw[key]!;
		calls.push({ url, headers, redirect: init?.redirect });
		if (url.includes("/oauth2/userinfo")) return json({ sub: USER_ID, email: "user@example.com" });
		const payload = url.includes("format=credits") ? credits : monthly;
		return payload === null ? new Response("internal error", { status: 500 }) : json(payload);
	};
	return { fetch, calls };
}

const fetchUsage = (fetch: FetchImpl, overrides?: Partial<UsageFetchParams["credential"]>) =>
	xaiOauthUsageProvider.fetchUsage({ provider: "xai-oauth", credential: credential(overrides) }, { fetch });

describe("xai-oauth usage provider", () => {
	it("accepts stored OAuth credentials but never shared API-key fallbacks", () => {
		expect(xaiOauthUsageProvider.supports?.({ provider: "xai-oauth", credential: credential() })).toBe(true);
		expect(
			xaiOauthUsageProvider.supports?.({
				provider: "xai-oauth",
				credential: { type: "api_key", apiKey: ACCESS_TOKEN },
			}),
		).toBe(false);
	});

	it("maps weekly credit and product usage with CLI-aligned billing headers", async () => {
		const { fetch, calls } = billingFetch(weeklyPayload());
		const report = await fetchUsage(fetch);

		expect(report?.limits.map(limit => limit.id)).toEqual([
			"xai-oauth:credits:1w",
			"xai-oauth:product:grokbuild:1w",
			"xai-oauth:product:api:1w",
		]);
		expect(report?.limits[0]?.amount.usedFraction).toBeCloseTo(0.18, 5);
		expect(report?.metadata).toMatchObject({ accountId: USER_ID, email: "user@example.com", billingKind: "weekly" });
		// Non-unified weekly path must not issue a second default-format probe.
		expect(calls.filter(call => call.url.includes("/v1/billing"))).toEqual([
			{
				url: buildXAICliBillingUrl(),
				headers: {
					authorization: `Bearer ${ACCESS_TOKEN}`,
					accept: "application/json",
					"x-xai-token-auth": "xai-grok-cli",
				},
				redirect: "error",
			},
		]);
	});

	it.each([
		["weekly", weeklyPayload({ onDemandCap: { val: 50 }, onDemandUsed: { val: 10 } }), undefined, 10, 50],
		[
			"unified monthly",
			{ config: UNIFIED_CREDITS },
			unifiedMonthly({ onDemandCap: { val: 100 }, onDemandUsed: { val: 25 } }),
			25,
			100,
		],
	])("maps a positive %s on-demand cap", async (_, credits, monthly, used, limit) => {
		const report = await fetchUsage(billingFetch(credits, monthly).fetch);
		expect(report?.limits.at(-1)).toMatchObject({ id: "xai-oauth:on-demand", amount: { used, limit } });
		expect(report?.limits.at(-1)?.amount.usedFraction).toBeCloseTo(used / limit, 5);
	});

	it("still reports usage when the weekly period has just ended", async () => {
		const currentPeriod = { ...weeklyPeriod(-8, 0), end: new Date(Date.now() - 60_000).toISOString() };
		const report = await fetchUsage(billingFetch(weeklyPayload({ currentPeriod })).fetch);
		expect(report?.limits[0]).toMatchObject({
			id: "xai-oauth:credits:1w",
			window: { resetsAt: Date.parse(currentPeriod.end) },
		});
	});

	it("rejects an expired weekly period when creditUsagePercent is omitted", async () => {
		const currentPeriod = { ...weeklyPeriod(-8, 0), end: new Date(Date.now() - 60_000).toISOString() };
		expect(await fetchUsage(billingFetch({ config: { currentPeriod } }).fetch)).toBeNull();
	});

	it("reports zero usage when the weekly period is active but creditUsagePercent is omitted (fresh reset)", async () => {
		const currentPeriod = weeklyPeriod(-1, 6);
		const report = await fetchUsage(
			billingFetch({
				config: { currentPeriod, isUnifiedBillingUser: true, onDemandCap: { val: 0 }, onDemandUsed: { val: 0 } },
			}).fetch,
		);
		expect(report?.metadata?.billingKind).toBe("weekly");
		expect(report?.limits).toMatchObject([
			{
				id: "xai-oauth:credits:1w",
				amount: { used: 0, limit: 100, remaining: 100, usedFraction: 0, remainingFraction: 1 },
				status: "ok",
				window: { resetsAt: Date.parse(currentPeriod.end) },
			},
		]);
	});

	const inferredWeekly = () => ({ config: { currentPeriod: weeklyPeriod(-1, 6), isUnifiedBillingUser: true } });
	it.each([
		["inferred weekly usage when the monthly probe fails", inferredWeekly(), null],
		[
			"inferred weekly usage when the monthly config is malformed",
			inferredWeekly(),
			{ config: { isUnifiedBillingUser: true, monthlyLimit: { val: 15000 } } },
		],
		[
			"inferred weekly usage without monthly quota evidence",
			inferredWeekly(),
			{ config: { isUnifiedBillingUser: true } },
		],
		[
			"unusable credits and monthly shapes",
			{ config: { isUnifiedBillingUser: true, onDemandCap: { val: 0 } } },
			{ config: { isUnifiedBillingUser: true, monthlyLimit: { val: 0 }, used: { val: 0 } } },
		],
	])("returns null for %s", async (_, credits, monthly) => {
		expect(await fetchUsage(billingFetch(credits, monthly).fetch)).toBeNull();
	});

	it("falls back to monthly included quota when credits has no percent fields", async () => {
		const { fetch, calls } = billingFetch({ config: UNIFIED_CREDITS }, unifiedMonthly());
		const report = await fetchUsage(fetch, { accountId: "stored-account", email: "stored@example.com" });

		// Stored account/email: no userinfo request.
		expect(calls.map(call => call.url)).toEqual([buildXAICliBillingUrl(), buildXAICliBillingUrl("")]);
		expect(report?.metadata).toMatchObject({
			billingKind: "monthly",
			endpoint: buildXAICliBillingUrl(""),
			accountId: "stored-account",
			email: "stored@example.com",
		});
		expect(report?.limits).toMatchObject([
			{
				id: "xai-oauth:included:1mo",
				label: "SuperGrok Monthly Included",
				amount: { used: 10548, limit: 15000, remaining: 4452 },
				window: { id: "1mo", label: "Monthly", resetsAt: Date.parse("2026-08-01T00:00:00+00:00") },
				status: "ok",
			},
		]);
		expect(report?.limits[0]?.amount.usedFraction).toBeCloseTo(10548 / 15000, 5);
	});

	it("does not block dispatch on an over-limit monthly counter with active inferred weekly credits", async () => {
		const credits = { config: { ...UNIFIED_CREDITS, currentPeriod: weeklyPeriod(-1, 6) } };
		const monthly = unifiedMonthly({
			monthlyLimit: { val: 9516 },
			used: { val: 9624 },
			billingPeriodStart: new Date(Date.now() - 27 * DAY).toISOString(),
			billingPeriodEnd: new Date(Date.now() + 3 * DAY).toISOString(),
		});
		const usage = async (creditsPayload: unknown) => {
			const report = await fetchUsage(billingFetch(creditsPayload, monthly).fetch, { email: "stored@example.com" });
			if (!report) throw new Error("Expected xai-oauth billing report");
			return report;
		};

		const report = await usage(credits);
		expect(report.limits[0]?.amount).toMatchObject({ used: 9624, limit: 9516 });
		expect(report.limits[0]?.notes?.[0]).toContain("enforcement uncertain");
		expect(xaiOauthRankingStrategy.scopeLimits?.(report, { modelId: "grok-4.7" })).toEqual([]);
		expect(reserveUsageLimits(xaiOauthRankingStrategy, report, { modelId: "grok-4.7" })).toEqual([]);
		expect(xaiOauthRankingStrategy.findWindowLimits(report).secondary).toBeUndefined();

		const monthlyOnly = await usage({ config: { isUnifiedBillingUser: true } });
		expect(isUsageLimitReached(xaiOauthRankingStrategy.scopeLimits?.(monthlyOnly) ?? [])).toBe(true);
		expect(reserveUsageLimits(xaiOauthRankingStrategy, monthlyOnly, { modelId: "grok-4.7" })[0]?.status).toBe(
			"exhausted",
		);

		const explicitWeekly = await usage({ config: { ...credits.config, creditUsagePercent: 2 } });
		expect(isUsageLimitReached(xaiOauthRankingStrategy.scopeLimits?.(explicitWeekly) ?? [])).toBe(true);
	});

	it("merges weekly credits with monthly included when unified account returns both", async () => {
		const credits = {
			config: { ...UNIFIED_CREDITS, creditUsagePercent: 2, productUsage: [{ product: "Api", usagePercent: 2 }] },
		};
		const { fetch, calls } = billingFetch(credits, unifiedMonthly());
		const report = await fetchUsage(fetch, { email: "stored@example.com" });

		expect(calls.map(call => call.url)).toEqual([buildXAICliBillingUrl(), buildXAICliBillingUrl("")]);
		expect(report?.metadata?.billingKind).toBe("unified");
		expect(report?.limits.map(limit => limit.id)).toEqual([
			"xai-oauth:credits:1w",
			"xai-oauth:product:api:1w",
			"xai-oauth:included:1mo",
		]);
		expect(report?.limits[0]?.amount.usedFraction).toBeCloseTo(0.02, 5);
		expect(report?.limits[2]?.amount).toMatchObject({ used: 10548, limit: 15000 });
	});

	it("skips expired OAuth tokens and returns null for rejected billing", async () => {
		expect(await fetchUsage(billingFetch(weeklyPayload()).fetch, { expiresAt: Date.now() - 1 })).toBeNull();
		expect(await fetchUsage(async () => new Response("denied", { status: 403 }))).toBeNull();
	});
});
