/**
 * Copilot usage provider billing units (#13849) and auth rejection (#17081): each allowance and model row takes its
 * unit from the item that reports it; an absent or unrecognised unit keeps the "Premium Requests" wording.
 */

import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageCredential } from "@oh-my-pi/pi-ai/usage";
import { githubCopilotUsageProvider } from "../src/usage/github-copilot";

interface BillingItem {
	sku: string;
	unitType?: string;
	/** Present on per-model rows; absent on the account-level allowance row. */
	model?: string;
	grossQuantity: number;
	netQuantity?: number;
	limit?: number;
}

/** A Copilot Pro account with a 1,500 AI credit allowance and 375 left. */
const CREDIT_ITEM: BillingItem = {
	sku: "Copilot Premium Request",
	unitType: "AI_CREDITS",
	grossQuantity: 1125,
	netQuantity: 1125,
	limit: 1500,
};

/** The same spend on a legacy annual plan, still metered in requests. */
const REQUEST_ITEM: BillingItem = { ...CREDIT_ITEM, unitType: "REQUESTS", limit: 300 };

function billingPayload(items: BillingItem[]): Record<string, unknown> {
	return { timePeriod: { year: 2026, month: 10 }, user: "octocat", usageItems: items };
}

const PREMIUM = "copilot:premium";
const GROK = "copilot:model:grok-4.6";

/** Answers `/user`, billing, and `copilot_internal/user` with the given outcomes; `/user` defaults to a login. */
function endpointFetch(outcomes: {
	user?: number | Error;
	userBody?: unknown;
	billing?: number | Error;
	billingBody?: unknown;
	internal: number | Error;
	internalBody?: unknown;
}): FetchImpl {
	const respond = (outcome: number | Error, body: unknown): Response => {
		if (outcome instanceof Error) throw outcome;
		return outcome === 200
			? Response.json(body)
			: new Response("Bad credentials", { status: outcome, statusText: "Unauthorized" });
	};
	return async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes("/settings/billing/premium_request/usage")) {
			return respond(outcomes.billing ?? 404, outcomes.billingBody ?? billingPayload([REQUEST_ITEM]));
		}
		if (url.endsWith("/copilot_internal/user")) {
			return respond(
				outcomes.internal,
				outcomes.internalBody ?? {
					copilot_plan: "individual",
					quota_snapshots: {
						premium_interactions: { entitlement: 300, remaining: 100, percent_remaining: 33, unlimited: false },
					},
				},
			);
		}
		return respond(outcomes.user ?? 200, "userBody" in outcomes ? outcomes.userBody : { login: "octocat" });
	};
}

const API_KEY: UsageCredential = { type: "api_key", apiKey: "gh-test", accountId: "octocat" };
const OAUTH: UsageCredential = { type: "oauth", accessToken: "ghu-test", refreshToken: "ghu-test" };
/** No `accountId`, so the provider must resolve the login via `/user` before billing. */
const BARE_API_KEY: UsageCredential = { type: "api_key", apiKey: "gh-test" };

function fetchWith(credential: UsageCredential, fetch: FetchImpl) {
	return githubCopilotUsageProvider.fetchUsage({ provider: "github-copilot", credential }, { fetch });
}

describe("github copilot usage provider — billing units", () => {
	it.each([
		[
			"an AI-credit allowance",
			CREDIT_ITEM,
			PREMIUM,
			{ label: "AI Credits", amount: { unit: "credits", used: 1125, limit: 1500, remaining: 375 } },
		],
		[
			"a credit-billed model row",
			{ ...CREDIT_ITEM, model: "grok-4.6", sku: "Copilot AI Credits" },
			GROK,
			{ label: "Model grok-4.6", amount: { unit: "credits", used: 1125 } },
		],
		[
			"a request-billed allowance",
			REQUEST_ITEM,
			PREMIUM,
			{ label: "Premium Requests", amount: { unit: "requests", used: 1125, limit: 300 } },
		],
		[
			"a request-billed model row",
			{ ...REQUEST_ITEM, model: "grok-4.6", sku: "Copilot Premium Request Model Detail" },
			GROK,
			{ amount: { unit: "requests" } },
		],
		[
			"an item naming no unit",
			{ sku: "Copilot Premium Request", grossQuantity: 40, netQuantity: 40, limit: 300 },
			PREMIUM,
			{ label: "Premium Requests", amount: { unit: "requests", used: 40 } },
		],
		[
			"an unrecognised unit",
			{ ...CREDIT_ITEM, unitType: "SOME_FUTURE_UNIT" },
			PREMIUM,
			{ label: "Premium Requests", amount: { unit: "requests" } },
		],
		[
			"a mixed-case credit unit",
			{ ...CREDIT_ITEM, unitType: "ai-credits" },
			PREMIUM,
			{ label: "AI Credits", amount: { unit: "credits" } },
		],
	] as const)("reports %s with the unit the item names", async (_name, item, id, expected) => {
		const report = await fetchWith(
			API_KEY,
			endpointFetch({ billing: 200, billingBody: billingPayload([item]), internal: 404 }),
		);
		expect(report?.limits.find(limit => limit.id === id)).toMatchObject(expected);
	});
});

describe("github copilot usage provider — auth rejection (#17081)", () => {
	// AuthStorage purges a credential's last-good report only for a thrown
	// 401/403; `null` keeps serving stale quota as a transient failure.
	it("throws when every attempted endpoint rejects the token", async () => {
		for (const [credential, outcomes] of [
			[OAUTH, { internal: 401 }],
			[OAUTH, { internal: 403 }],
			[API_KEY, { billing: 401, internal: 401 }],
			[BARE_API_KEY, { user: 401, internal: 401 }],
		] as const) {
			const outcome = await fetchWith(credential, endpointFetch(outcomes)).catch(error => error);
			expect(outcome).toBeInstanceOf(ProviderHttpError);
			expect((outcome as ProviderHttpError).status).toBe(outcomes.internal);
		}
	});

	it("keeps the report when a sibling endpoint rejects the token", async () => {
		for (const [credential, outcomes] of [
			[API_KEY, { billing: 403, internal: 200 }],
			[OAUTH, { user: 401, internal: 200 }],
		] as const) {
			const report = await fetchWith(credential, endpointFetch(outcomes));
			expect(report?.limits.find(limit => limit.id === "copilot:premium")?.amount.used).toBe(200);
		}
	});

	it("stays transient when any attempt failed for a non-auth reason", async () => {
		for (const [credential, outcomes] of [
			[OAUTH, { internal: 503 }],
			[OAUTH, { internal: new TypeError("fetch failed") }],
			[API_KEY, { billing: 401, internal: 503 }],
			[API_KEY, { billing: 404, internal: 401 }],
			[BARE_API_KEY, { user: 503, internal: 401 }],
			[BARE_API_KEY, { user: new TypeError("fetch failed"), internal: 401 }],
			[BARE_API_KEY, { userBody: { login: null }, internal: 401 }],
		] as const) {
			expect(await fetchWith(credential, endpointFetch(outcomes))).toBeNull();
		}
	});
});

describe("github copilot usage provider — quota snapshot units", () => {
	// Shape from a live Business account: usage-based metering is flagged on the account and on each snapshot, and
	// chat is unlimited with a zero entitlement.
	const premium = { entitlement: 50000, remaining: 25183, percent_remaining: 50.3, unlimited: false };
	const tokenBilled = {
		copilot_plan: "business",
		quota_reset_date: "2026-12-01",
		token_based_billing: true,
		quota_snapshots: {
			chat: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true, token_based_billing: true },
			premium_interactions: { ...premium, overage_count: 12, token_based_billing: true },
		},
	};
	const bounded = { entitlement: 100, remaining: 40, percent_remaining: 40, unlimited: false };

	it.each([
		[
			"a usage-based allowance as AI credits",
			tokenBilled,
			PREMIUM,
			{
				label: "AI Credits",
				amount: { unit: "credits", used: 24817, limit: 50000 },
				notes: expect.arrayContaining(["Overage: 12"]),
			},
		],
		[
			"an unflagged account in requests",
			undefined,
			PREMIUM,
			{ label: "Premium Requests", amount: { unit: "requests" } },
		],
		[
			"a snapshot without its own flag by the account flag",
			{
				...tokenBilled,
				quota_snapshots: { premium_interactions: { ...premium, entitlement: 1500, remaining: 1000 } },
			},
			PREMIUM,
			{ amount: { unit: "credits", used: 500, limit: 1500 } },
		],
		[
			"a bounded chat snapshot on an account flag in requests",
			{ ...tokenBilled, quota_snapshots: { chat: bounded } },
			"copilot:chat",
			{ label: "Chat Requests", amount: { unit: "requests" } },
		],
		[
			"a usage-billed chat snapshot in credits",
			{
				...tokenBilled,
				token_based_billing: false,
				quota_snapshots: { chat: { ...bounded, token_based_billing: true } },
			},
			"copilot:chat",
			{ label: "Chat AI Credits", amount: { unit: "credits" } },
		],
	] as const)("reports %s", async (_name, internalBody, id, expected) => {
		const report = await fetchWith(OAUTH, endpointFetch({ internal: 200, internalBody }));
		expect(report?.limits.find(entry => entry.id === id)).toMatchObject(expected);
	});
});
