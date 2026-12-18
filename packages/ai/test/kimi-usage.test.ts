import { afterEach, describe, expect, it } from "bun:test";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { kimiGlobalUsageProvider, kimiUsageProvider } from "@oh-my-pi/pi-ai/usage/kimi";

type Credential = UsageFetchParams["credential"];
type Request = { url: string; authorization: string | null };

const REGIONS = [
	{ id: "kimi-code", provider: kimiUsageProvider, url: "https://api.kimi.com/coding/v1/usages" },
	{ id: "kimi-code-global", provider: kimiGlobalUsageProvider, url: "https://api.kimi.ai/coding/v1/usages" },
] as const;
const USAGE = { usage: { limit: "100", used: "28", remaining: "72" }, limits: [] };

function makeCtx(payload: unknown, requests: Request[] = []): UsageFetchContext {
	return {
		fetch: async (input, init) => {
			requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
			return Response.json(payload);
		},
	};
}

/** Mainland usage report for `payload` under an OAuth credential. */
async function report(payload: unknown, credential: Credential = { type: "oauth", accessToken: "kimi-test-token" }) {
	const result = await kimiUsageProvider.fetchUsage({ provider: "kimi-code", credential }, makeCtx(payload));
	if (!result) throw new Error("expected a usage report");
	return result;
}

const ORIGINAL_KIMI_CODE_BASE_URL = Bun.env.KIMI_CODE_BASE_URL;
afterEach(() => {
	if (ORIGINAL_KIMI_CODE_BASE_URL === undefined) delete Bun.env.KIMI_CODE_BASE_URL;
	else Bun.env.KIMI_CODE_BASE_URL = ORIGINAL_KIMI_CODE_BASE_URL;
});

describe("kimi usage provider", () => {
	it("maps the aggregate quota to the weekly window and the 5h limit's detail reset onto its window", async () => {
		// Live shape: `resetTime` lives on `detail`; `window` carries only duration/timeUnit.
		const detailReset = "2026-07-18T05:43:35.355947Z";
		const usageReset = "2026-07-21T07:43:35.355947Z";
		const { limits } = await report({
			usage: { limit: "100", used: "28", remaining: "72", resetTime: usageReset },
			limits: [
				{
					window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
					detail: { limit: "100", remaining: "100", resetTime: detailReset },
				},
			],
		});
		// Canonical window ids let the status-line usage segment pick the windows up.
		expect(limits).toMatchObject([
			{ label: "Weekly limit", window: { resetsAt: Date.parse(usageReset), id: "7d" }, scope: { windowId: "7d" } },
			{
				label: "5h limit",
				window: { durationMs: 5 * 60 * 60 * 1000, resetsAt: Date.parse(detailReset), id: "5h" },
				scope: { windowId: "5h" },
			},
		]);
	});

	it("keeps an explicit window resetTime authoritative over the detail one", async () => {
		const windowReset = "2026-07-18T06:00:00.000Z";
		const { limits } = await report({
			limits: [
				{
					window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE", resetTime: windowReset },
					detail: { limit: "100", remaining: "40", resetTime: "2026-07-18T05:43:35.355947Z" },
				},
			],
		});
		expect(limits.map(limit => limit.window?.resetsAt)).toEqual([Date.parse(windowReset)]);
	});

	it("canonicalizes whole-day and non-standard window durations", async () => {
		const detail = { limit: "100", remaining: "50" };
		const { limits } = await report({
			limits: [
				{ window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail },
				{ window: { duration: 90, timeUnit: "TIME_UNIT_MINUTE" }, detail },
			],
		});
		expect(limits.map(limit => limit.window?.id)).toEqual(["7d", "90m"]);
	});

	it("attaches the credential account id used by stable usage labels", async () => {
		const result = await report(USAGE, { type: "oauth", accessToken: "t", accountId: "kimi-user-42" });
		expect(result.metadata?.accountId).toBe("kimi-user-42");
	});

	it("parses totalQuota when extra purchased quota is present and ignores an empty one", async () => {
		const reset = "2026-08-20T00:00:00.000Z";
		const { limits } = await report({
			usage: { limit: "100", used: "28", remaining: "72" },
			totalQuota: {
				limit: "500",
				used: "100",
				remaining: "400",
				window: { duration: 30, timeUnit: "TIME_UNIT_DAY", resetTime: reset },
			},
		});
		expect(limits).toMatchObject([
			{ label: "Weekly limit" },
			{
				label: "Total quota",
				amount: { limit: 500, remaining: 400 },
				window: { id: "30d", resetsAt: Date.parse(reset) },
			},
		]);
		const empty = await report({ usage: { limit: "100", remaining: "100" }, totalQuota: {} });
		expect(empty.limits.map(limit => limit.label)).toEqual(["Weekly limit"]);
	});

	it("surfaces monthly aggregate usages without duplicating the 5h limit", async () => {
		const monthlyReset = "2026-10-22T00:00:00Z";
		const { limits } = await report({
			limits: [
				{
					window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
					detail: { limit: "100", used: "100", resetTime: "2026-09-22T12:22:15.593402Z" },
				},
			],
			usages: {
				limit_5h: { used_ratio: 0, reset_time: "2026-09-22T12:22:15Z" },
				limit_month_total: { used_ratio: 0.0795, reset_time: monthlyReset },
				limit_month_code: { used_ratio: 0, reset_time: monthlyReset },
			},
		});
		expect(limits.map(limit => limit.label)).toEqual(["5h limit", "Monthly total", "Monthly code"]);
		const [, total, code] = limits;
		expect(total).toMatchObject({
			amount: { unit: "percent", usedFraction: 0.0795 },
			window: { resetsAt: Date.parse(monthlyReset) },
		});
		expect(total!.amount.used).toBeCloseTo(7.95);
		expect(total!.amount.remaining).toBeCloseTo(92.05);
		expect(code?.amount).toMatchObject({ unit: "percent", usedFraction: 0 });
	});

	it("treats an account without a Kimi Code plan as nothing to meter, not an invalid response", async () => {
		const warnings: string[] = [];
		const logger = { debug() {}, warn: (message: string) => warnings.push(message) };
		const fetchUsage = (payload: unknown) =>
			kimiUsageProvider.fetchUsage(
				{ provider: "kimi-code", credential: { type: "oauth", accessToken: "t" } },
				{ ...makeCtx(payload), logger },
			);
		expect(await fetchUsage({})).toBeNull();
		expect(warnings).toEqual([]);
		expect(await fetchUsage({ usage: "garbled" })).toBeNull();
		expect(warnings).toEqual(["Kimi usage response invalid"]);
	});

	it("sends API-key and OAuth bearers to each regional endpoint", async () => {
		delete Bun.env.KIMI_CODE_BASE_URL;
		for (const { id, provider, url } of REGIONS) {
			for (const [credential, bearer] of [
				[{ type: "api_key", apiKey: "kimi-api-key" }, "kimi-api-key"],
				[{ type: "oauth", accessToken: "kimi-oauth-token" }, "kimi-oauth-token"],
			] as const) {
				const requests: Request[] = [];
				expect(provider.supports?.({ provider: id, credential })).toBe(true);
				const result = await provider.fetchUsage({ provider: id, credential }, makeCtx(USAGE, requests));
				expect(result?.provider).toBe(id);
				expect(requests).toEqual([{ url, authorization: `Bearer ${bearer}` }]);
			}
		}
	});

	it("honors the mainland base URL override without redirecting global usage", async () => {
		Bun.env.KIMI_CODE_BASE_URL = "https://override.example/coding/v1/";
		const requests: Request[] = [];
		for (const { id, provider } of REGIONS) {
			await provider.fetchUsage(
				{ provider: id, credential: { type: "api_key", apiKey: `${id}-key` } },
				makeCtx(USAGE, requests),
			);
		}
		expect(requests).toEqual([
			{ url: "https://override.example/coding/v1/usages", authorization: "Bearer kimi-code-key" },
			{ url: "https://api.kimi.ai/coding/v1/usages", authorization: "Bearer kimi-code-global-key" },
		]);
	});

	it("does not probe either region for a credential without a bearer token or with an expired OAuth token", async () => {
		const requests: Request[] = [];
		for (const { id, provider } of REGIONS) {
			for (const credential of [{ type: "api_key" }, { type: "oauth" }] as const) {
				expect(provider.supports?.({ provider: id, credential })).toBe(false);
				expect(await provider.fetchUsage({ provider: id, credential }, makeCtx({}, requests))).toBeNull();
			}
			const expired: Credential = { type: "oauth", accessToken: "expired-token", expiresAt: Date.now() - 1 };
			expect(await provider.fetchUsage({ provider: id, credential: expired }, makeCtx({}, requests))).toBeNull();
		}
		expect(requests).toHaveLength(0);
	});
});
