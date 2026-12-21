import { describe, expect, it } from "bun:test";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { mockFetch } from "./helpers/fetch-mock";
import { clinePassUsageProvider } from "@oh-my-pi/pi-ai/usage/cline-pass";

const CREDENTIAL: UsageFetchParams["credential"] = {
	type: "api_key",
	apiKey: "cline-test-key",
};

const USAGE_PAYLOAD = {
	success: true,
	data: {
		limits: [
			{ type: "five_hour", percentUsed: 1, resetsAt: "2026-08-07T02:50:50.492Z" },
			{ type: "weekly", percentUsed: 92, resetsAt: "2026-08-13T21:50:50.494Z" },
			{ type: "monthly", percentUsed: 100, resetsAt: "2026-09-05T21:50:50.497Z" },
		],
	},
};

function fetchUsage({
	payload = USAGE_PAYLOAD,
	status = 200,
	identityStatus = 200,
	requests = [],
	baseUrl,
	logger,
}: {
	payload?: unknown;
	status?: number;
	identityStatus?: number;
	requests?: Request[];
	baseUrl?: string;
	logger?: UsageFetchContext["logger"];
} = {}) {
	return clinePassUsageProvider.fetchUsage(makeParams({ baseUrl }), {
		logger,
		fetch: mockFetch((input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			requests.push(request);
			return request.url.endsWith("/users/me")
				? Response.json(
						{ success: true, data: { id: "usr-test", email: "user@example.com" } },
						{ status: identityStatus },
					)
				: Response.json(payload, { status });
		}),
	});
}

function makeParams(overrides: Partial<UsageFetchParams> = {}): UsageFetchParams {
	return { provider: "cline-pass", credential: CREDENTIAL, ...overrides };
}

describe("ClinePass usage provider", () => {
	it.each([undefined, "https://cline.example/api/v1/"])("loads normalized quota from base URL %s", async baseUrl => {
		const requests: Request[] = [];
		const report = await fetchUsage({ baseUrl, requests });
		const root = baseUrl?.slice(0, -1) ?? "https://api.cline.bot/api/v1";
		expect(requests.map(request => request.url)).toEqual([`${root}/users/me/plan/usage-limits`, `${root}/users/me`]);
		expect(requests[0]?.headers.get("Authorization")).toBe("Bearer cline-test-key");
		expect(report?.metadata).toMatchObject({ email: "user@example.com", accountId: "usr-test" });
		expect(report?.limits.map(limit => limit.scope.windowId)).toEqual(["5h", "7d", "30d"]);
		expect(report?.limits.map(limit => limit.window?.label)).toEqual(["5 Hour", "Weekly", "Monthly"]);
		expect(report?.limits.map(limit => limit.amount.usedFraction)).toEqual([0.01, 0.92, 1]);
		expect(report?.limits.map(limit => limit.status)).toEqual(["ok", "warning", "exhausted"]);
		expect(report?.limits[0]?.amount).toMatchObject({
			used: 1,
			limit: 100,
			remaining: 99,
			remainingFraction: 0.99,
			unit: "percent",
		});
		expect(report?.limits[0]?.window?.resetsAt).toBe(Date.parse("2026-08-07T02:50:50.492Z"));
	});

	it("ignores malformed and unknown quota windows", async () => {
		const report = await fetchUsage({
			payload: {
				data: {
					limits: [
						{ type: "daily", percentUsed: 25 },
						{ type: "weekly", percentUsed: "25" },
						{ type: "monthly", percentUsed: 7 },
					],
				},
			},
		});

		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]?.scope.windowId).toBe("30d");
	});

	it("keeps quota reporting available when optional account identity lookup fails", async () => {
		const report = await fetchUsage({ identityStatus: 500 });

		expect(report?.limits).toHaveLength(3);
		expect(report?.metadata?.email).toBeUndefined();
		expect(report?.metadata?.accountId).toBeUndefined();
	});

	it("returns no report when the response contains no usable limits", async () => {
		const report = await fetchUsage({ payload: { data: { limits: [] } } });
		expect(report).toBeNull();
	});

	it("surfaces authentication failures for credential health checks", async () => {
		await expect(fetchUsage({ payload: { error: "unauthorized" }, status: 401 })).rejects.toThrow(
			"ClinePass usage endpoint returned 401",
		);
	});

	it("supports only ClinePass API-key credentials", () => {
		expect(clinePassUsageProvider.supports?.(makeParams())).toBe(true);
		expect(clinePassUsageProvider.supports?.(makeParams({ provider: "openai" }))).toBe(false);
		expect(
			clinePassUsageProvider.supports?.(makeParams({ credential: { type: "oauth", accessToken: "token" } })),
		).toBe(false);
	});

	it("treats an account without a ClinePass plan as nothing to meter, not a failed fetch", async () => {
		const warnings: string[] = [];
		const logger = { debug() {}, warn: (message: string) => warnings.push(message) };
		const noPlan = { data: null, error: "no plan history found for user", success: false };
		const missing = { error: "Not Found", success: false };

		expect(await fetchUsage({ payload: noPlan, status: 404, logger })).toBeNull();
		expect(warnings).toEqual([]);

		expect(await fetchUsage({ payload: missing, status: 404, logger })).toBeNull();
		expect(warnings).toEqual(["ClinePass usage fetch failed"]);
	});
});
