import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchContext, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { mockFetch } from "./helpers/fetch-mock";
import { museCodeUsageProvider } from "@oh-my-pi/pi-ai/usage/muse-code";

const credential = {
	type: "oauth" as const,
	accessToken: JSON.stringify({ oauthAccessToken: "meta-account-access", apiKey: "LLM|subscription-key" }),
	expiresAt: Date.now() - 60_000,
	email: "stored@example.com",
};

const hour = 3_600_000;
const day = 24 * hour;
const week = 7 * day;
const startedAt = 1_800_000_000_000;
const active = { is_subs_active: true };
const rolling = (percent: number, reset?: number) => ({
	used_percent: percent,
	resets_at: reset,
	window_duration_mins: 300,
});

function fetchUsage(body: unknown, previousReport?: UsageReport) {
	return museCodeUsageProvider.fetchUsage(
		{ provider: "muse-code", credential },
		{
			fetch: mockFetch(() => Response.json(body)),
			previousReport,
		},
	);
}

function previousWeek(now: number, resetsAt?: number): UsageReport {
	return {
		provider: "muse-code",
		fetchedAt: now - hour,
		limits: [
			{
				id: "1w",
				label: "Weekly",
				scope: { provider: "muse-code" },
				window: { id: "1w", label: "Weekly", durationMs: week, resetsAt },
				amount: { usedFraction: 0.4, unit: "percent" },
			},
		],
	};
}

async function storageFor(respond: (request: number) => Response) {
	let requests = 0;
	let now = startedAt;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageFetch: Object.assign(
			mockFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				// Storage also fetches quota from providers configured in the environment.
				return url.includes("/muse-code/key") ? respond(++requests) : new Response(null, { status: 503 });
			}),
			{ preconnect: fetch.preconnect },
		),
	});
	await storage.credentials.reload();
	await storage.credentials.set("muse-code", {
		type: "oauth",
		access: credential.accessToken,
		refresh: "meta-refresh",
		expires: startedAt + day,
	});
	return {
		storage,
		advance(ms: number) {
			now += ms;
			return now;
		},
		requests: () => requests,
		[Symbol.dispose]: () => storage.close(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Muse Code subscription usage", () => {
	test.each(["Power Usage", null])("maps quota from durable credentials with tier=%s", async tier => {
		let headers: Headers | undefined;
		let body: RequestInit["body"];
		const fetch: UsageFetchContext["fetch"] = mockFetch((_input, init) => {
			headers = new Headers(init?.headers);
			body = init?.body;
			return Response.json({
				...active,
				api_key: "LLM|subscription-key",
				user_email: "Muse@Example.com",
				subs_tier_name: tier,
				subs_tier_id: null,
				subs_usage: {
					window: rolling(42, 1_800_000_000),
					...(tier ? { weekly: { used_percent: 75, resets_at: "2030-01-08T00:00:00.000Z" } } : {}),
				},
			});
		});
		const report = await museCodeUsageProvider.fetchUsage({ provider: "muse-code", credential }, { fetch });
		expect(headers?.get("Authorization")).toBe("Bearer meta-account-access");
		expect(body).toBe("{}");
		expect(report?.metadata?.email).toBe("muse@example.com");
		expect(report?.raw).not.toHaveProperty("api_key");
		expect(report?.limits).toHaveLength(tier ? 2 : 1);
		expect(report?.limits[0]).toMatchObject({
			id: "300m",
			label: "5 Hours",
			amount: { used: 42, usedFraction: 0.42 },
			window: { durationMs: 5 * hour, resetsAt: startedAt },
		});
		if (tier) {
			expect(report?.metadata?.tier).toBe(tier);
			expect(report?.limits[1]).toMatchObject({
				id: "1w",
				label: "Weekly",
				amount: { used: 75, usedFraction: 0.75 },
				window: { durationMs: week, resetsAt: Date.parse("2030-01-08T00:00:00.000Z") },
			});
		} else {
			expect(report?.metadata).not.toHaveProperty("tier");
			expect(report?.limits[0]?.scope.tier).toBeUndefined();
		}
	});

	test("does not report Meta PAYG credentials as Muse subscription quota", () => {
		expect(
			museCodeUsageProvider.supports?.({
				provider: "meta",
				credential: { type: "api_key", apiKey: "LLM|payg-key" },
			}),
		).toBe(false);
	});

	test("backs off after Meta rate-limits a quota refresh", async () => {
		using test = await storageFor(n =>
			n === 1
				? Response.json({ status: 429 }, { status: 429 })
				: Response.json({ ...active, subs_usage: { window: rolling(3) } }),
		);
		expect(await test.storage.usage.reports()).toEqual([]);
		test.advance(30_000);
		expect(await test.storage.usage.reports()).toEqual([]);
		expect(test.requests()).toBe(1);
		test.advance(5 * 60_000);
		expect(await test.storage.usage.reports()).toHaveLength(1);
		expect(test.requests()).toBe(2);
	});

	test("keeps quota current while Meta omits usage for an idle window", async () => {
		const weeklyResetsAt = startedAt + 2 * day;
		using test = await storageFor(n =>
			Response.json(
				n === 1
					? {
							...active,
							subs_usage: {
								window: rolling(7, startedAt + hour),
								weekly: { used_percent: 2, resets_at: weeklyResetsAt },
							},
						}
					: active,
			),
		);
		await test.storage.usage.reports();
		const now = test.advance(6 * hour);
		const report = (await test.storage.usage.reports())?.find(entry => entry.provider === "muse-code");
		expect(test.requests()).toBe(2);
		expect(report?.fetchedAt).toBe(now);
		expect(report?.limits).toMatchObject([
			{ id: "300m", amount: { usedFraction: 0 }, window: { durationMs: 5 * hour } },
			{ id: "1w", amount: { usedFraction: 0.02 }, window: { resetsAt: weeklyResetsAt } },
		]);
		expect(report?.limits[0]?.window?.resetsAt).toBeUndefined();
		// The carried weekly counter was measured with the first report, six hours earlier.
		expect(report?.limits[1]?.sampledAt).toBe(now - 6 * hour);
	});

	test("zeroes carried weekly usage after reset and does not invent an unbounded window", async () => {
		vi.spyOn(Date, "now").mockReturnValue(startedAt);
		const passedReset = startedAt - hour;
		const rolled = await fetchUsage(active, previousWeek(startedAt, passedReset));
		expect(rolled?.limits.find(limit => limit.id === "1w")).toMatchObject({
			amount: { usedFraction: 0 },
			window: { resetsAt: passedReset + week },
		});
		const rolledWeekly = rolled?.limits.find(limit => limit.id === "1w");
		expect(rolledWeekly?.sampledAt ?? rolled?.fetchedAt).toBe(rolled?.fetchedAt);
		for (const previous of [undefined, previousWeek(startedAt)]) {
			const report = await fetchUsage(active, previous);
			expect(report?.limits.map(limit => limit.id)).toEqual(["300m"]);
		}
	});

	test.each([
		{ require_payment: true, require_payment_action_url: "https://dev.meta.ai/subscribe" },
		{ ...active, require_payment: true },
		{ ...active, action_url: "https://dev.meta.ai/subscribe" },
	])("reports no idle quota for a non-paid subscription: %j", async body => {
		expect(await fetchUsage(body, previousWeek(Date.now(), Date.now() + day))).toBeNull();
	});

	test("reports inactive subscriptions through credential validation", async () => {
		using test = await storageFor(() => Response.json({ is_subs_active: false }));
		const [result] = await test.storage.health.check();
		expect(result.ok).toBe(false);
		expect(result.reason).toContain("inactive");
	});
});
