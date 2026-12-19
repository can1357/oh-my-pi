/**
 * Codex usage parser regressions. The widget client (osx-widgets) keys spark detection off
 * `limit.id.includes("spark")`, so `additional_rate_limits[].metered_feature == "codex_bengalfox"`
 * (GPT-5.3-Codex-Spark) MUST surface as separate `UsageLimit` entries with `spark` in the id.
 */
import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { usageResponseSchema } from "@oh-my-pi/pi-ai/auth-broker/wire-schemas";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type UsageReport, usageReportSchema } from "@oh-my-pi/pi-ai/usage";
import { codexRankingStrategy, openaiCodexUsageProvider } from "@oh-my-pi/pi-ai/usage/openai-codex";

const CREDENTIAL = { type: "oauth", accessToken: "tok", accountId: "acct-1" } as const;
const ACCOUNT_URLS = [
	"https://chatgpt.com/backend-api/accounts/verified_access",
	"https://chatgpt.com/backend-api/wham/usage",
];
const CHAT = { modelId: "gpt-5.3-codex" };
const SPARK = { modelId: "gpt-5.3-codex-spark" };

const window = (used_percent: number, limit_window_seconds: number, reset_at: number) => ({
	used_percent,
	limit_window_seconds,
	reset_at,
});
const EXHAUSTED_PLAN = {
	allowed: false,
	limit_reached: true,
	primary_window: window(100, 604800, 2_000_500_000),
	secondary_window: null,
};
const FUNDED = {
	credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: "489.25" },
	spend_control: { reached: false },
};

function makePayload() {
	return {
		plan_type: "pro",
		rate_limit: {
			allowed: true,
			limit_reached: false,
			primary_window: window(4, 17940, 2_000_000_000),
			secondary_window: window(1, 604740, 2_000_500_000),
		},
		additional_rate_limits: [
			{
				limit_name: "GPT-5.3-Codex-Spark" as string | undefined,
				metered_feature: "codex_bengalfox",
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: window(17, 18000, 2_000_001_000),
					secondary_window: window(61, 604800, 2_000_600_000),
				},
			},
		],
	};
}

// Credit-billed workspace seats (Business/Enterprise flexible pricing) report `rate_limit: null`;
// the per-user credit cap under `spend_control` is their only quota.
function makeSpendCapPayload(reached: boolean, used: string) {
	return {
		plan_type: "business",
		rate_limit: null,
		additional_rate_limits: null,
		credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
		spend_control: {
			reached,
			individual_limit: {
				unit: "credit",
				limit: "500000",
				used,
				remaining: String(500_000 - Number(used)),
				used_percent: Math.round((Number(used) / 500_000) * 100),
				reset_at: 1_793_491_200,
			},
		},
	};
}

type Route = (url: string, init?: RequestInit) => Response | undefined;

/** Serves `payload` from every route `route` leaves unanswered; records requested URLs. */
async function fetchUsage(payload: unknown, opts: { baseUrl?: string; route?: Route } = {}) {
	const urls: string[] = [];
	const fetch: FetchImpl = async (url, init) => {
		urls.push(String(url));
		return opts.route?.(String(url), init) ?? Response.json(payload);
	};
	const report = await openaiCodexUsageProvider.fetchUsage(
		{ provider: "openai-codex", credential: CREDENTIAL, baseUrl: opts.baseUrl },
		{ fetch },
	);
	return { report, urls };
}

const report = async (payload: unknown): Promise<UsageReport> => (await fetchUsage(payload)).report!;

const limit = (r: UsageReport, id: string) => r.limits.find(l => l.id === `openai-codex:${id}`);
const scopeIds = (r: UsageReport, ctx: { modelId: string }) =>
	(codexRankingStrategy.scopeLimits?.(r, ctx) ?? []).map(l => l.id);
const healable = (r: UsageReport, scope: string) =>
	codexRankingStrategy.healableBlockScopes?.(r).find(s => s.blockScope === scope);

describe("openai-codex usage parser", () => {
	it.each([200, 500])(
		"reports active cyber access without letting a failed entitlement request hide usage (%d)",
		async status => {
			const programs = [{ program: "cyber", state: "active", grants: [{ level: "tac1" }] }];
			const { report: result, urls } = await fetchUsage(makePayload(), {
				baseUrl: "https://chatgpt.com/backend-api/codex/responses",
				route: (url, init) => {
					expect(init?.headers).toMatchObject({ Authorization: "Bearer tok", "ChatGPT-Account-Id": "acct-1" });
					if (url.endsWith("/accounts/verified_access")) return Response.json({ programs }, { status });
				},
			});
			expect(urls).toEqual(ACCOUNT_URLS);
			expect(result?.limits.map(l => l.id)).toContain("openai-codex:primary");
			if (status === 200) expect(result?.metadata?.daybreak).toBe(true);
			else expect(result?.metadata).not.toHaveProperty("daybreak");
		},
	);

	// AuthStorage purges last-good quota only for a thrown 401/403; `null` keeps serving the old report.
	it.each([401, 403, 503])("throws on a rejected token but treats 5xx as transient (%d)", async status => {
		const outcome = await fetchUsage({}, { route: () => new Response("{}", { status }) })
			.then(result => result.report)
			.catch((err: unknown) => err);
		if (status === 503) return expect(outcome).toBeNull();
		expect(outcome).toBeInstanceOf(ProviderHttpError);
		expect((outcome as ProviderHttpError).status).toBe(status);
	});

	it("emits main windows and additional_rate_limits as spark entries the widget can detect", async () => {
		const r = await report(makePayload());
		expect(r.limits.map(l => l.id)).toEqual([
			"openai-codex:primary",
			"openai-codex:secondary",
			"openai-codex:spark:primary",
			"openai-codex:spark:secondary",
		]);
		expect(r.limits[0].scope).toEqual({ provider: "openai-codex", windowId: "5h", shared: true });
		expect(r.limits[0].amount.usedFraction).toBeCloseTo(0.04, 5);
		const [sparkPrimary, sparkSecondary] = r.limits.slice(2);
		expect([sparkPrimary.label, sparkSecondary.label]).toEqual(["5 hours (Spark)", "7 days (Spark)"]);
		expect(sparkPrimary.scope).toMatchObject({ tier: "spark", modelId: "GPT-5.3-Codex-Spark" });
		expect(sparkPrimary.amount.usedFraction).toBeCloseTo(0.17, 5);
		expect(sparkSecondary.amount.usedFraction).toBeCloseTo(0.61, 5);
		// A request gates only on the meters it actually spends.
		expect(scopeIds(r, CHAT)).toEqual(["openai-codex:primary", "openai-codex:secondary"]);
		expect(scopeIds(r, SPARK)).toEqual(["openai-codex:spark:primary", "openai-codex:spark:secondary"]);
	});

	it("treats bengalfox codename as spark even without explicit limit_name", async () => {
		const payload = makePayload();
		payload.additional_rate_limits[0].limit_name = undefined;
		expect(limit(await report(payload), "spark:primary")?.scope).toMatchObject({
			tier: "spark",
			modelId: "codex_bengalfox",
		});
	});

	it("returns a report even when only additional_rate_limits are present (no main rate_limit)", async () => {
		const r = await report({ ...makePayload(), rate_limit: null });
		expect(r.limits.map(l => l.id)).toEqual(["openai-codex:spark:primary", "openai-codex:spark:secondary"]);
	});

	it("keeps an explicitly allowed Team window usable at 100% reported usage", async () => {
		const payload = makePayload();
		payload.plan_type = "team";
		payload.rate_limit.secondary_window.used_percent = 100;
		const r = await report(payload);
		expect(limit(r, "secondary")).toMatchObject({ amount: { usedFraction: 1 }, status: "warning" });
		expect(r.metadata).toMatchObject({ planType: "team", allowed: true, limitReached: false });
	});

	it("keeps a window with headroom usable when the account flag is set", async () => {
		// The account-level flag covers the whole account; applying it per window marked one with real headroom exhausted.
		const payload = makePayload();
		payload.rate_limit.limit_reached = true;
		const primary = limit(await report(payload), "primary");
		expect(primary?.amount.usedFraction).toBeLessThan(1);
		expect(primary?.status).not.toBe("exhausted");
	});

	it("keeps each Spark window independent of the shared meter flag", async () => {
		const payload = makePayload();
		payload.additional_rate_limits[0].rate_limit.limit_reached = true;
		payload.additional_rate_limits[0].rate_limit.secondary_window.used_percent = 100;
		const r = await report(payload);
		expect(limit(r, "spark:primary")?.status).toBe("ok");
		expect(limit(r, "spark:secondary")?.status).toBe("exhausted");
	});

	// Codex CLI keeps serving a plan-exhausted Pro account off its credit balance; ignoring `credits`
	// would park a usable account until the weekly reset. Spark is a separate allowance: plan credits
	// say nothing about it, so an exhausted Spark meter stays blocked.
	it("keeps a plan-exhausted account usable when credits fund overage, but not its exhausted Spark meter", async () => {
		const spark = { ...makePayload().additional_rate_limits[0], rate_limit: EXHAUSTED_PLAN };
		const r = await report({
			...makePayload(),
			rate_limit: EXHAUSTED_PLAN,
			additional_rate_limits: [spark],
			...FUNDED,
		});
		expect(limit(r, "primary")).toMatchObject({ amount: { usedFraction: 1 }, status: "warning" });
		expect(limit(r, "spark:primary")?.status).toBe("exhausted");
		expect(r.metadata).toMatchObject({ allowed: true, limitReached: false });
		expect(r.metadata?.meterStates).toMatchObject({
			chat: { allowed: true, limitReached: false },
			spark: { allowed: false, limitReached: true },
		});
		// The account verdict above reads as allowed; the plan's own refusal stays visible beside the balance.
		expect(r.credits).toEqual({
			balance: "489.25",
			unit: "credits",
			hasCredits: true,
			unlimited: false,
			overageLimitReached: false,
			spendCapReached: false,
			includedUsageAllowed: false,
			funding: "credits",
		});
	});

	it("distinguishes a spent plan missing allowed from a credit-billed seat", async () => {
		const { allowed: _omitted, ...rate_limit } = EXHAUSTED_PLAN;
		const r = await report({ ...makePayload(), rate_limit, ...FUNDED });
		expect(r.credits).toMatchObject({ includedUsageAllowed: false, funding: "credits" });
	});

	// `raw` never leaves the process (cache, broker, `omp usage --json`), so the report field is the only copy.
	it("keeps the exact balance, unreported values and the saved-reset count apart in a valid report", async () => {
		const exact = await report({
			...makePayload(),
			credits: { has_credits: true, balance: "62170.7214510000" },
			rate_limit_reset_credits: { available_count: 0 },
		});
		expect(exact.credits).toEqual({
			balance: "62170.7214510000",
			unit: "credits",
			hasCredits: true,
			includedUsageAllowed: true,
			funding: "included",
		});
		expect(exact.resetCredits).toEqual({ availableCount: 0 });

		// A non-decimal balance is as unknown as a missing one.
		const unreported = await report({
			plan_type: "enterprise",
			rate_limit: null,
			credits: { unlimited: true, balance: "N/A" },
		});
		expect(unreported.credits).toEqual({ balance: null, unit: "credits", unlimited: true, funding: "unknown" });

		for (const r of [exact, unreported]) {
			const { raw: _raw, ...wire } = r;
			expect(usageReportSchema(wire)).toEqual(wire);
			expect(usageResponseSchema({ generatedAt: 1, reports: [wire] })).toEqual({ generatedAt: 1, reports: [wire] });
		}
	});

	it.each([
		["no credit balance", { has_credits: false, balance: "0" }, undefined],
		["overage cap hit", { has_credits: true, overage_limit_reached: true, balance: "12" }, undefined],
		["spend control tripped", { has_credits: true, balance: "12" }, { reached: true }],
	])("keeps a plan-exhausted account blocked with %s", async (_name, credits, spend_control) => {
		const r = await report({ ...makePayload(), rate_limit: EXHAUSTED_PLAN, credits, spend_control });
		expect(limit(r, "primary")?.status).toBe("exhausted");
		expect(r.metadata).toMatchObject({ allowed: false, limitReached: true });
		expect(r.credits?.funding).toBe("blocked");
	});

	// Credits pay for plan overage only; any other refusal must survive untouched.
	it("keeps a refused account blocked when the denial is not plan exhaustion", async () => {
		const rate_limit = { ...EXHAUSTED_PLAN, limit_reached: false, primary_window: window(12, 604800, 2_000_500_000) };
		const r = await report({ ...makePayload(), rate_limit, ...FUNDED });
		expect(r.metadata).toMatchObject({ allowed: false, limitReached: false });
		expect(r.credits?.funding).toBe("blocked");
		expect(r.metadata?.meterStates).toMatchObject({ chat: { allowed: false, limitReached: false } });
	});

	it.each([
		["under the cap", false, "663.0780472755432", "ok", true],
		["at the cap", true, "500000", "exhausted", false],
		// The explicit flag wins over counters that show no headroom.
		["unreached at 100%", false, "500000", "warning", true],
		// The backend can deny before the reported amount reaches the limit.
		["reached below 100%", true, "450000", "exhausted", false],
	] as const)(
		"reports a credit-billed seat's spend cap %s as its chat quota",
		async (_name, reached, used, status, allowed) => {
			const r = await report(makeSpendCapPayload(reached, used));
			expect(r.limits.map(l => l.id)).toEqual(["openai-codex:spend-cap"]);
			const cap = r.limits[0];
			expect(cap.amount).toMatchObject({ used: Number(used), limit: 500_000, unit: "credits" });
			expect(cap.amount.usedFraction).toBeCloseTo(Number(used) / 500_000, 9);
			expect(cap.window?.resetsAt).toBe(1_793_491_200_000);
			expect(cap.status).toBe(status);
			expect(r.metadata).toMatchObject({ planType: "business", allowed, limitReached: !allowed });
			// No included allowance: credits pay for every request the cap allows.
			expect(r.credits).toMatchObject({ spendCapReached: reached, funding: allowed ? "credits" : "blocked" });
			// The cap gates chat requests (and heals the chat block) but not Spark.
			expect(scopeIds(r, CHAT)).toEqual(["openai-codex:spend-cap"]);
			expect(scopeIds(r, SPARK)).toEqual([]);
		},
	);

	it("shows a spend cap alongside plan windows without letting it gate them", async () => {
		// With plan windows the cap only bounds credit-funded overage.
		const r = await report({ ...makePayload(), spend_control: makeSpendCapPayload(true, "500000").spend_control });
		expect(r.limits.map(l => l.id)).toContain("openai-codex:spend-cap");
		expect(r.metadata).toMatchObject({ allowed: true, limitReached: false });
		expect(scopeIds(r, CHAT)).toEqual(["openai-codex:primary", "openai-codex:secondary"]);
		// The display-only cap must not keep a legacy shared block from healing.
		const shared = healable(r, "shared");
		expect(shared?.limits.map(l => l.id)).not.toContain("openai-codex:spend-cap");
		expect(shared?.healthy).toBe(true);
	});

	it("leaves an omitted spend-cap verdict to the counters instead of reading it as allowed", async () => {
		const { spend_control, ...base } = makeSpendCapPayload(false, "500000");
		const { reached: _omitted, ...spendControl } = spend_control;
		const r = await report({ ...base, spend_control: spendControl });
		expect(r.limits[0]?.status).toBe("exhausted");
		expect(r.metadata?.allowed).toBeUndefined();
		expect(r.metadata?.limitReached).toBeUndefined();
		expect(healable(r, "chat")?.healthy).toBe(false);
	});

	it.each([
		["full counters", (cap: Record<string, unknown>) => cap],
		["only remaining: 0", (cap: Record<string, unknown>) => ({ unit: cap.unit, remaining: "0" })],
	] as const)(
		"does not let credits fund plan overage when the spend cap has %s and the verdict is omitted",
		async (_name, shape) => {
			const { reached: _omitted, ...rest } = makeSpendCapPayload(false, "500000").spend_control;
			const r = await report({
				...makePayload(),
				rate_limit: EXHAUSTED_PLAN,
				credits: FUNDED.credits,
				spend_control: { ...rest, individual_limit: shape(rest.individual_limit) },
			});
			expect(r.metadata).toMatchObject({ allowed: false, limitReached: true });
			expect((codexRankingStrategy.scopeLimits?.(r, CHAT) ?? [])[0]).toMatchObject({
				id: "openai-codex:primary",
				status: "exhausted",
			});
			expect(healable(r, "chat")?.healthy).toBe(false);
			expect(healable(r, "shared")?.healthy).toBe(false);
			// The counters' stop is the reason credits cannot pay.
			expect(r.credits).toMatchObject({ spendCapReached: true, funding: "blocked" });
		},
	);

	const credit = (n: number, status: string, expires_at: string) => ({
		id: `RateLimitResetCredit_${n}`,
		status,
		granted_at: "2025-01-15T00:00:00Z",
		expires_at,
	});
	it.each([
		["no saved resets block", undefined, undefined, undefined, 0],
		// The detail endpoint is skipped when nothing is available.
		["available_count 0", { available_count: 0 }, undefined, { availableCount: 0 }, 0],
		// An empty detail list keeps the count from /wham/usage.
		["an empty detail list", { available_count: 1 }, { available_count: 1, credits: [] }, { availableCount: 1 }, 1],
		[
			"available credits (redeemed ones filtered)",
			{ available_count: 2 },
			{
				available_count: 2,
				credits: [
					credit(1, "available", "2025-02-14T00:00:00Z"),
					credit(2, "available", "2025-02-19T00:00:00Z"),
					credit(3, "redeemed", "2025-01-31T00:00:00Z"),
				],
			},
			{ availableCount: 2, credits: [{ expiresAt: "2025-02-14T00:00:00Z" }, { expiresAt: "2025-02-19T00:00:00Z" }] },
			1,
		],
	])("reports resetCredits for %s", async (_name, block, resets, expected, listCalls) => {
		const { report: r, urls } = await fetchUsage(
			{ ...makePayload(), rate_limit_reset_credits: block },
			{ route: url => (url.includes("rate-limit-reset-credits") ? Response.json(resets) : undefined) },
		);
		if (expected === undefined) expect(r?.resetCredits).toBeUndefined();
		else expect(r?.resetCredits).toMatchObject(expected);
		expect(urls.filter(url => url.includes("rate-limit-reset-credits"))).toHaveLength(listCalls);
	});

	// Headroom and similar /responses proxies don't serve ChatGPT account endpoints (#3679).
	it.each(["http://127.0.0.1:8787/v1", "https://chatgpt.com"])(
		"resolves account endpoints on chatgpt.com/backend-api for baseUrl %s",
		async baseUrl => {
			expect((await fetchUsage(makePayload(), { baseUrl })).urls).toEqual(ACCOUNT_URLS);
		},
	);

	it("backs off Spark and chat under separate scopes", () => {
		// "shared" stays in both lists because blocks written before scoping meant "block everything".
		expect(codexRankingStrategy.blockScope?.(CHAT)).not.toBe(codexRankingStrategy.blockScope?.(SPARK));
		expect(codexRankingStrategy.blockScopes?.(CHAT)).toEqual(["chat", "shared"]);
		expect(codexRankingStrategy.blockScopes?.(SPARK)).toEqual(["spark", "shared"]);
		// Reconciliation runs with no request context and must heal every scope.
		expect(codexRankingStrategy.blockScopes?.()).toEqual(["chat", "spark", "shared"]);
	});
});
