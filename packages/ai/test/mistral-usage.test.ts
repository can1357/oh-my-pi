import { beforeEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { mistralUsageProvider } from "../src/usage/mistral";
import { withEnv } from "./helpers";
import { diskAuthFixture } from "./helpers/uai1";

const SUBSCRIPTION_PATH = "/billing/subscription";
const BUDGET_PATH = "/billing/budget";
const MONTH_RESET = "2027-01-01T00:00:00Z";
const WEEK_RESET = "2026-12-21T09:00:00Z";
const SUBSCRIPTION = { plan_name: "INDIVIDUAL", vibe_payg_enabled: null };

function budgetPayload(detail: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		vibe_budget: {
			usage_percentage: 42.5,
			included: true,
			initial_budget: 300,
			reset_at: MONTH_RESET,
			payg_enabled: false,
			windows: [
				{ name: "month", usage_percentage: 42.5, resets_at: MONTH_RESET },
				{ name: "week", usage_percentage: 70.2, resets_at: WEEK_RESET },
				{ name: "day", usage_percentage: 100, resets_at: null },
			],
			...detail,
		},
		// A standard API budget on the same route must never become Vibe usage.
		api_budget: { usage_percentage: 3, initial_budget: 50 },
	};
}

function vibeParams(baseUrl?: string): UsageFetchParams {
	return {
		provider: "mistral",
		credential: { type: "api_key", apiKey: "vibe-key", metadata: { source: "login" } },
		...(baseUrl !== undefined ? { baseUrl } : {}),
	};
}

interface RecordedRequest {
	url: string;
	init?: RequestInit;
}

function billingFetch(subscription: unknown = SUBSCRIPTION, budget: unknown = budgetPayload()) {
	const requests: RecordedRequest[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		requests.push({ url, init });
		const payload = url.endsWith(SUBSCRIPTION_PATH) ? subscription : budget;
		if (payload instanceof Error) throw payload;
		if (payload instanceof Response) return payload;
		return Response.json(payload);
	};
	return { fetch: fetchImpl, requests };
}

async function fetchUsage(params: UsageFetchParams = vibeParams(), subscription?: unknown, budget?: unknown) {
	const mock = billingFetch(subscription, budget);
	const report = await mistralUsageProvider.fetchUsage(params, { fetch: mock.fetch });
	return { report, requests: mock.requests };
}

describe("mistral Vibe usage provider", () => {
	it("reads month and week percentages, resets, and the plan from the two public billing routes", async () => {
		const { report, requests } = await fetchUsage();
		expect(requests.map(request => request.url).sort()).toEqual(
			[`https://api.mistral.ai/v1${SUBSCRIPTION_PATH}`, `https://api.mistral.ai/v1${BUDGET_PATH}`].sort(),
		);
		for (const request of requests) {
			const headers = new Headers(request.init?.headers);
			expect(request.init?.method).toBe("GET");
			expect(request.init?.redirect).toBe("error");
			expect(headers.get("authorization")).toBe("Bearer vibe-key");
			expect(headers.get("accept")).toBe("application/json");
			expect([...headers.keys()].sort()).toEqual(["accept", "authorization"]);
		}

		expect(report?.provider).toBe("mistral");
		expect(report?.metadata).toMatchObject({ subscriptionPlan: "Pro", paygEnabled: false });
		expect(report?.limits).toHaveLength(2);
		const [month, week] = report?.limits ?? [];
		expect(month).toMatchObject({
			id: "monthly",
			label: "Vibe Code monthly allowance",
			scope: { provider: "mistral", windowId: "monthly", shared: true },
			window: { id: "monthly", label: "Month", resetsAt: Date.parse(MONTH_RESET) },
			amount: { used: 42.5, limit: 100, remaining: 57.5, unit: "percent" },
		});
		expect(month.amount.usedFraction).toBeCloseTo(0.425, 8);
		expect(month.window?.durationMs).toBeUndefined();
		expect(week).toMatchObject({
			id: "weekly",
			scope: { provider: "mistral", windowId: "7d", shared: true },
			window: { id: "7d", label: "Week", resetsAt: Date.parse(WEEK_RESET) },
			amount: { used: 70.2, limit: 100, unit: "percent" },
		});
		expect(week.window?.durationMs).toBe(7 * 24 * 60 * 60 * 1000);
		expect(month.modelUsages).toBeUndefined();
		expect(week.modelUsages).toBeUndefined();
		expect(report?.raw).toBeUndefined();
	});

	it("ignores inference gateways and always uses canonical HTTPS billing", async () => {
		const custom = await fetchUsage(vibeParams("http://gateway.example/mistral/v1/?key=secret"));
		expect(custom.report?.limits).toHaveLength(2);
		expect(custom.requests.map(request => request.url).sort()).toEqual(
			[`https://api.mistral.ai/v1${SUBSCRIPTION_PATH}`, `https://api.mistral.ai/v1${BUDGET_PATH}`].sort(),
		);
		expect(custom.requests.every(request => request.init?.redirect === "error")).toBe(true);
	});

	it.each([
		["another provider", { ...vibeParams(), provider: "openai" }],
		[
			"OAuth",
			{ ...vibeParams(), credential: { type: "oauth", accessToken: "token", metadata: { source: "login" } } },
		],
		["a missing key", { ...vibeParams(), credential: { type: "api_key", metadata: { source: "login" } } }],
		["a pasted key", { ...vibeParams(), credential: { type: "api_key", apiKey: "api-key" } }],
		[
			"a non-login source",
			{ ...vibeParams(), credential: { type: "api_key", apiKey: "api-key", metadata: { source: "api" } } },
		],
	] as const)("does not probe or report for %s", async (_name, params) => {
		const mock = billingFetch();
		expect(mistralUsageProvider.supports?.(params)).toBe(false);
		expect(await mistralUsageProvider.fetchUsage(params, { fetch: mock.fetch })).toBeNull();
		expect(mock.requests).toHaveLength(0);
	});

	it.each([
		["current included allowance", { included: true, initial_budget: undefined }, true],
		["included false overriding legacy amount", { included: false, initial_budget: 300 }, false],
		["legacy positive initial_budget", { included: undefined, initial_budget: 300 }, true],
		["legacy zero initial_budget", { included: undefined, initial_budget: 0 }, false],
		["missing allowance metadata", { included: undefined, initial_budget: undefined }, false],
		["null included falling back to legacy amount", { included: null, initial_budget: 300 }, true],
		["included true overriding zero legacy amount", { included: true, initial_budget: 0 }, true],
	] as const)("handles %s without inventing spend", async (_name, detail, allowed) => {
		const { report } = await fetchUsage(vibeParams(), SUBSCRIPTION, budgetPayload(detail));
		if (!allowed) {
			expect(report).toBeNull();
			return;
		}
		expect(report?.limits).toHaveLength(2);
		expect(report?.limits[0].amount).toMatchObject({ used: 42.5, limit: 100, unit: "percent" });
		expect(report?.limits[0].amount.used).not.toBe(127.5);
	});

	it("drops malformed windows alone and ignores unsupported windows and invalid reset times", async () => {
		const { report } = await fetchUsage(
			vibeParams(),
			SUBSCRIPTION,
			budgetPayload({
				reset_at: "not-a-date",
				windows: [
					null,
					{ name: "week" },
					"bad",
					{ name: "day", usage_percentage: 100, resets_at: null },
					{ name: "week", usage_percentage: 70, resets_at: "not-a-date" },
					{ name: "week", usage_percentage: 99, resets_at: WEEK_RESET },
				],
			}),
		);
		expect(report?.limits).toHaveLength(2);
		expect(report?.limits[0].window?.resetsAt).toBeUndefined();
		expect(report?.limits[1]).toMatchObject({ id: "weekly", amount: { used: 70, unit: "percent" } });
		expect(report?.limits[1].window?.resetsAt).toBeUndefined();
	});

	it.each([
		["a missing Vibe budget", { api_budget: { usage_percentage: 3, initial_budget: 50 } }],
		["a null Vibe budget", { vibe_budget: null }],
		["a malformed percentage", budgetPayload({ usage_percentage: "42.5" })],
		["a malformed included flag", budgetPayload({ included: "yes" })],
	] as const)("returns no Vibe report for %s", async (_name, payload) => {
		const { report } = await fetchUsage(vibeParams(), SUBSCRIPTION, payload);
		expect(report).toBeNull();
	});

	it("treats each billing route as optional without hiding a valid budget", async () => {
		const noPlan = await fetchUsage(vibeParams(), { plan_name: 42 }, budgetPayload());
		expect(noPlan.report?.limits).toHaveLength(2);
		expect(noPlan.report?.metadata?.subscriptionPlan).toBeUndefined();

		const deniedBudget = await fetchUsage(vibeParams(), SUBSCRIPTION, new Response(null, { status: 403 }));
		expect(deniedBudget.report).toBeNull();

		const deniedSubscription = await fetchUsage(vibeParams(), new Response(null, { status: 403 }), budgetPayload());
		expect(deniedSubscription.report?.limits).toHaveLength(2);

		const failedSubscription = await fetchUsage(vibeParams(), new Error("offline"), budgetPayload());
		expect(failedSubscription.report?.limits).toHaveLength(2);

		const unauthorized = await fetchUsage(
			vibeParams(),
			new Response(null, { status: 401 }),
			new Response(null, { status: 401 }),
		);
		expect(unauthorized.report).toBeNull();
	});

	it("uses the subscription PAYG default only when the budget omits its decision", async () => {
		const { report } = await fetchUsage(
			vibeParams(),
			{ plan_name: "TEAM", vibe_payg_enabled: true },
			budgetPayload({ payg_enabled: null, usage_percentage: 100, windows: [] }),
		);
		expect(report?.metadata).toMatchObject({ subscriptionPlan: "Team", paygEnabled: true });
		expect(report?.limits[0].status).toBe("exhausted");
		expect(report?.notes?.[0]).toContain("billed separately");
	});
});

describe("mistral Vibe usage auth storage integration", () => {
	const requests: RecordedRequest[] = [];
	const fixture = diskAuthFixture({
		copilotBillingProbe: false,
		usageFetch: Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				requests.push({ url, init });
				return Response.json(url.endsWith(SUBSCRIPTION_PATH) ? SUBSCRIPTION : budgetPayload());
			},
			{ preconnect: fetch.preconnect },
		),
	});

	beforeEach(() => {
		requests.length = 0;
	});

	it("uses the registered provider for a real aggregate Vibe-login report", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
		const reports = await fixture.auth.usage.reports({
			provider: "mistral",
			baseUrlResolver: () => "http://gateway.example/v1",
		});
		expect(reports?.filter(report => report.provider === "mistral")).toHaveLength(1);
		expect(reports?.find(report => report.provider === "mistral")?.limits.map(limit => limit.id)).toEqual([
			"monthly",
			"weekly",
		]);
		expect(requests.map(request => request.url).sort()).toEqual(
			[`https://api.mistral.ai/v1${SUBSCRIPTION_PATH}`, `https://api.mistral.ai/v1${BUDGET_PATH}`].sort(),
		);
		expect(
			requests.every(request => new Headers(request.init?.headers).get("authorization") === "Bearer vibe-key"),
		).toBe(true);
	});

	it("does not invoke the provider or create a report for a pasted key", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "pasted-key" });
		const reports = await fixture.auth.usage.reports({ provider: "mistral" });
		expect(reports?.some(report => report.provider === "mistral")).toBe(false);
		expect(requests).toHaveLength(0);
	});

	it("does not invoke the provider or create a report for an environment key", async () => {
		await withEnv({ MISTRAL_API_KEY: "env-key" }, async () => {
			const reports = await fixture.auth.usage.reports({ provider: "mistral" });
			expect(reports?.some(report => report.provider === "mistral")).toBe(false);
		});
		expect(requests).toHaveLength(0);
	});

	it("keeps health probes to the same two billing routes and skips manual keys", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
		const vibeHealth = await fixture.auth.health.check();
		expect(vibeHealth).toHaveLength(1);
		expect(vibeHealth[0].ok).toBe(true);
		expect(requests).toHaveLength(2);

		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "pasted-key" });
		requests.length = 0;
		const manualHealth = await fixture.auth.health.check();
		expect(manualHealth[0].reason).toContain("does not support");
		expect(requests).toHaveLength(0);
	});
});
