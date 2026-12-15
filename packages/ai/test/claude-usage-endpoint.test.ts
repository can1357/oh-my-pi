import { describe, expect, it } from "bun:test";
import { claudeProfilePlan, claudeRankingStrategy } from "@oh-my-pi/pi-ai/usage/claude";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import {
	CANONICAL_USAGE_URL,
	claudeUsage,
	jsonResponse,
	plainUsageUrls,
	previousClaudeReport,
	recordingFetch,
} from "./helpers/tai12";

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const USAGE_PAYLOAD = {
	five_hour: { utilization: 17, resets_at: inDays(1 / 24) },
	seven_day: { utilization: 75, resets_at: inDays(3) },
	limits: [{ kind: "weekly_scoped", percent: 100, resets_at: inDays(3), scope: { model: { display_name: "Fable" } } }],
};

describe("claudeUsageProvider usage endpoint resolution", () => {
	const GATEWAY = "https://gateway.example.com/api/oauth/usage";
	const MIRROR = "https://mirror.example.com/api/oauth/usage";
	const html = () =>
		new Response("<!doctype html><title>gateway</title>", { headers: { "Content-Type": "text/html" } });
	const truncated = () => new Response('{"five_hour":{"utiliz', { headers: { "Content-Type": "application/json" } });

	// Permanent absence (404/501/non-usage bodies) falls back to the canonical host; account
	// answers (401), transient errors (503) and damaged JSON stay on the configured host.
	it.each([
		[
			"404",
			"https://gateway.example.com/claude/v1",
			() => jsonResponse(404, {}),
			["https://gateway.example.com/claude/api/oauth/usage"],
			true,
		],
		["501 without retries", "https://gateway.example.com/v1", () => jsonResponse(501, {}), [GATEWAY], true],
		["SPA HTML 200 after one probe", "https://gateway.example.com/v1", html, [GATEWAY], true],
		["empty 200", "https://gateway.example.com/v1", () => new Response(""), [GATEWAY], true],
		[
			"unrelated JSON 200",
			"https://gateway.example.com/v1",
			() => jsonResponse(200, { hello: "world" }),
			[GATEWAY, GATEWAY, GATEWAY],
			true,
		],
		["401", "https://gateway.example.com/v1", () => jsonResponse(401, {}), [GATEWAY], false],
		["503", "https://gateway.example.com/v1", () => jsonResponse(503, {}), [GATEWAY, GATEWAY, GATEWAY], false],
		["truncated JSON", "https://mirror.example.com/v1", truncated, [MIRROR, MIRROR, MIRROR], false],
	])("custom baseUrl answering %s", async (_name, baseUrl, offHost, probed, fallsBack) => {
		const { fetch, urls } = recordingFetch(url =>
			url === CANONICAL_USAGE_URL ? jsonResponse(200, USAGE_PAYLOAD) : offHost(),
		);

		const report = await claudeUsage(fetch, { baseUrl });

		expect(plainUsageUrls(urls)).toEqual(fallsBack ? [...probed, CANONICAL_USAGE_URL] : probed);
		if (!fallsBack) {
			expect(report).toBeNull();
			return;
		}
		expect(report?.metadata?.endpoint).toBe(CANONICAL_USAGE_URL);
		expect(report?.limits.find(limit => limit.scope.tier === "fable")?.amount.usedFraction).toBe(1);
		expect(report?.limits.find(limit => limit.id === "anthropic:7d")?.amount.usedFraction).toBe(0.75);
	});

	it("keeps a custom baseUrl that serves usage and never probes the canonical endpoint", async () => {
		const { fetch, urls } = recordingFetch(() => jsonResponse(200, USAGE_PAYLOAD));
		const report = await claudeUsage(fetch, { baseUrl: "https://mirror.example.com/v1" });
		expect(plainUsageUrls(urls)).toEqual([MIRROR]);
		expect(report?.metadata?.endpoint).toBe(MIRROR);
	});

	it("does not double-request when the configured baseUrl already resolves to the canonical endpoint", async () => {
		const { fetch, urls } = recordingFetch(() => jsonResponse(404, {}));
		expect(await claudeUsage(fetch, { baseUrl: "https://api.anthropic.com/v1" })).toBeNull();
		expect(plainUsageUrls(urls)).toEqual([CANONICAL_USAGE_URL]);
	});
});

describe("claudeUsageProvider fast mode availability", () => {
	const FAST_MODE_URL = "https://api.anthropic.com/api/claude_code_penguin_mode";
	const offersFastMode = claudeRankingStrategy.tierGate?.({ serviceTier: "priority" });
	const answering = (status: number, body: unknown, usage: unknown = USAGE_PAYLOAD) =>
		recordingFetch(url => (url === FAST_MODE_URL ? jsonResponse(status, body) : jsonResponse(200, usage))).fetch;

	it("reads the account's entitlement from Claude's own availability check", async () => {
		const enabled = await claudeUsage(answering(200, { enabled: true, disabled_reason: null }));
		const disabled = await claudeUsage(answering(200, { enabled: false, disabled_reason: "extra_usage_disabled" }));
		expect(offersFastMode?.(enabled)).toBe(true);
		expect(offersFastMode?.(disabled)).toBe(false);
	});

	it("keeps the previous answer when the check fails, and has none without one", async () => {
		const fetch = answering(503, {});
		const carried = await claudeUsage(fetch, { previousReport: previousClaudeReport({ fastMode: false }) });
		expect(offersFastMode?.(carried)).toBe(false);
		expect(offersFastMode?.(await claudeUsage(fetch))).toBeUndefined();
	});

	it("withdraws fast mode while the usage-credit cap is spent", async () => {
		const capped = { ...USAGE_PAYLOAD, extra_usage: { is_enabled: true, monthly_limit: 5_000, used_credits: 5_000 } };
		expect(offersFastMode?.(await claudeUsage(answering(200, { enabled: true }, capped)))).toBe(false);
	});

	it("leaves requests for other tiers unsteered", () => {
		expect(claudeRankingStrategy.tierGate?.({ serviceTier: "flex" })).toBeUndefined();
	});
});

describe("claudeUsageProvider subscription plan", () => {
	const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
	const profile = (type: string, tier: string) => ({
		organization: { organization_type: type, rate_limit_tier: tier },
	});

	it("labels plans by organization type with the rate-limit tier's multiplier", () => {
		expect(claudeProfilePlan(profile("claude_max", "default_claude_max_20x"))).toBe("Max 20x");
		expect(claudeProfilePlan(profile("claude_max", "default_claude_max_5x"))).toBe("Max 5x");
		expect(claudeProfilePlan(profile("claude_team", "default_claude_max_5x"))).toBe("Team 5x");
		expect(claudeProfilePlan(profile("constructor", "default_claude_max_5x"))).toBe("Max 5x");
		expect(claudeProfilePlan(profile("claude_max", "unrecognised"))).toBe("Max");
		expect(claudeProfilePlan(profile("claude_enterprise", "default_claude_zero"))).toBe("Enterprise");
		expect(claudeProfilePlan(profile("constructor", "default"))).toBeUndefined();
		expect(claudeProfilePlan({ uuid: "no-organization" })).toBeUndefined();
	});

	it.each([
		[
			"stamps the profile's plan",
			() => jsonResponse(200, profile("claude_max", "default_claude_max_5x")),
			undefined,
			"Max 5x",
		],
		["keeps the previous plan when the probe fails", () => jsonResponse(500, {}), "Max 20x", "Max 20x"],
		["reports no plan when the probe fails without one", () => jsonResponse(500, {}), undefined, undefined],
		[
			"lets a changed plan replace the previous one",
			() => jsonResponse(200, profile("claude_max", "default_claude_max_20x")),
			"Max 5x",
			"Max 20x",
		],
	])("%s", async (_name, profileResponse, previousPlan, expected) => {
		const { fetch } = recordingFetch(url =>
			url === PROFILE_URL ? profileResponse() : jsonResponse(200, USAGE_PAYLOAD),
		);
		const previousReport = previousPlan ? previousClaudeReport({ subscriptionPlan: previousPlan }) : undefined;
		const report = await claudeUsage(fetch, { previousReport });
		if (expected) expect(report?.metadata?.subscriptionPlan).toBe(expected);
		else expect(report?.metadata).not.toHaveProperty("subscriptionPlan");
	});

	// Both payloads declare the 5h/7d windows inactive; only the profile's tier
	// tells a usage-billed seat from a dormant subscription.
	it.each([
		[
			"a zero-tier seat",
			() => jsonResponse(200, profile("claude_enterprise", "default_claude_zero")),
			undefined,
			true,
		],
		[
			"a dormant Max subscription",
			() => jsonResponse(200, profile("claude_max", "default_claude_max_20x")),
			undefined,
			false,
		],
		["a failed probe after a zero-tier report", () => jsonResponse(500, {}), true, true],
		["a failed probe without a previous report", () => jsonResponse(500, {}), undefined, false],
	])("gates on Extra Usage for %s", async (_name, profileResponse, previousSpendOnly, gates) => {
		const spent = {
			five_hour: null,
			seven_day: null,
			limits: [],
			extra_usage: { is_enabled: true, monthly_limit: 15_000, used_credits: 15_009 },
		};
		const { fetch } = recordingFetch(url => (url === PROFILE_URL ? profileResponse() : jsonResponse(200, spent)));
		const previousReport =
			previousSpendOnly === undefined ? undefined : previousClaudeReport({ spendOnly: previousSpendOnly });
		const report = await claudeUsage(fetch, { previousReport });
		if (!report) throw new Error("expected a usage report");
		const ids = (limits: { id: string }[] | undefined) => limits?.map(limit => limit.id) ?? [];
		const expected = gates ? ["anthropic:extra"] : [];
		expect(ids(claudeRankingStrategy.scopeLimitsForReserve?.(report, {}))).toEqual(expected);
		expect(ids(claudeRankingStrategy.scopeLimits?.(report, {}))).toEqual(expected);
	});

	it("gates a zero-tier seat on its Extra Usage row, not another dollar counter listed first", () => {
		const dollars = (id: string, windowId: string, used: number) => ({
			id,
			label: id,
			scope: { provider: "anthropic" as const, windowId },
			amount: { used, limit: 100, usedFraction: used / 100, unit: "usd" as const },
		});
		const report: UsageReport = {
			provider: "anthropic",
			fetchedAt: Date.now(),
			metadata: { spendOnly: true },
			limits: [dollars("anthropic:gift", "gift", 100), dollars("anthropic:extra", "extra", 40)],
		};
		const ids = claudeRankingStrategy.scopeLimitsForReserve?.(report, {}).map(limit => limit.id);
		expect(ids).toEqual(["anthropic:extra"]);
	});
});
