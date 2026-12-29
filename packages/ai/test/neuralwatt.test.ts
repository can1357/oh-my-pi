import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { usageCacheIdentity } from "@oh-my-pi/pi-ai/auth/usage-cache";
import { neuralwattUsageProvider } from "@oh-my-pi/pi-ai/usage/neuralwatt";
import { captureFetch, expectBearerProbe, loginAttempt } from "./helpers/uai9";

const QUOTA_URL = "https://api.neuralwatt.com/v1/quota";
const params = { provider: "neuralwatt", credential: { type: "api_key", apiKey: "nw-key" } } as const;

function usage(respond: () => Response) {
	const { fetch, requests } = captureFetch(respond);
	return { requests, report: neuralwattUsageProvider.fetchUsage(params, { fetch }) };
}

describe("neuralwatt", () => {
	it("opens the key page and validates a login key against the authenticated quota endpoint", async () => {
		const { login, requests, auth } = loginAttempt("neuralwatt", " nw-key ", () => Response.json({}));
		expect(await login()).toBe("nw-key");
		expect(auth.map(info => info.url)).toEqual(["https://portal.neuralwatt.com/dashboard/keys"]);
		expectBearerProbe(requests, QUOTA_URL, "nw-key");

		const rejected = loginAttempt("neuralwatt", "bad", () => new Response("no", { status: 401 }));
		await expect(rejected.login()).rejects.toThrow("401");
	});

	it("reports energy and credits separately, deriving daily use from the remainder", async () => {
		const { report, requests } = usage(() =>
			Response.json({
				daily_free_energy: { kwh_included: "0.2", kwh_remaining: 0.15, reset_at: "2100-01-01T00:00:00Z" },
				subscription: { kwh_used: 1, kwh_included: 4, kwh_reset_date: "2100-01-15T02:30:00Z" },
				balance: { credits_used_usd: 3, total_credits_usd: 12, credits_remaining_usd: 9 },
			}),
		);
		const limits = (await report)?.limits ?? [];
		expectBearerProbe(requests, QUOTA_URL, "nw-key");
		expect(limits).toMatchObject([
			{ label: "Daily free", amount: { unit: "kwh" }, window: { resetsAt: Date.UTC(2100, 0, 1) } },
			{ label: "Subscription", amount: { used: 1, limit: 4, remaining: 3, usedFraction: 0.25, unit: "kwh" } },
			{ label: "API credits", amount: { used: 3, limit: 12, remaining: 9, unit: "usd" }, status: "ok" },
		]);
		expect(limits[0]?.amount.used).toBeCloseTo(0.05);
		expect(limits[0]?.amount.usedFraction).toBeCloseTo(0.25);
	});

	it("marks credit debt exhausted but a subscription in overage still usable", async () => {
		const { report } = usage(() =>
			Response.json({
				daily_free_energy: null,
				subscription: { kwh_used: 5, kwh_included: 4, kwh_remaining: 0, in_overage: true },
				balance: { credits_remaining_usd: -1.5 },
			}),
		);
		expect((await report)?.limits.map(limit => [limit.label, limit.status])).toEqual([
			["Subscription", "warning"],
			["API credits", "exhausted"],
		]);
	});

	it("shows a key's spending cap apart from the daily free window, and nothing for an uncapped key", async () => {
		const quota = (allowance: unknown) => usage(() => Response.json({ key: { allowance } })).report;
		const capped = await quota({
			limit_usd: 20,
			period: "daily",
			spent_usd: 5,
			remaining_usd: 15,
			blocked: false,
			reset_at: "2100-01-01T00:00:00Z",
		});
		expect(capped?.limits).toMatchObject([
			{
				label: "Key allowance (daily)",
				amount: { used: 5, limit: 20, remaining: 15, usedFraction: 0.25, unit: "usd" },
				window: { resetsAt: Date.UTC(2100, 0, 1) },
				status: "ok",
			},
		]);
		// A duration would pool the cap with the daily free energy in `omp usage` totals.
		expect(capped?.limits[0]?.window?.durationMs).toBeUndefined();
		expect(await quota(null)).toBeNull();
	});

	it("marks a blocked key exhausted even when its counters show money left", async () => {
		const { report } = usage(() =>
			Response.json({
				key: { allowance: { limit_usd: 20, period: "weekly", spent_usd: 19, remaining_usd: 1, blocked: true } },
			}),
		);
		expect((await report)?.limits.map(limit => [limit.label, limit.status])).toEqual([
			["Key allowance (weekly)", "exhausted"],
		]);
	});

	it("keeps unknown period text out of the usage heading", async () => {
		const { report } = usage(() =>
			Response.json({ key: { allowance: { limit_usd: 20, period: "x\n\u001b[31mfake", spent_usd: 1 } } }),
		);
		expect((await report)?.limits.map(limit => limit.label)).toEqual(["Key allowance"]);
	});

	it("shows the last recorded use of each day for this key only, and the monthly meter", async () => {
		const day = 86_400_000;
		const reset = (Math.floor(Date.now() / day) + 1) * day;
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const observed = (daysAgo: number, hour: number, usedFraction: number) => ({
			recordedAt: reset - (daysAgo + 1) * day + hour * 3_600_000,
			provider: "neuralwatt",
			accountKey: usageCacheIdentity({ type: "api_key", apiKey: "key-a" }),
			limitId: "neuralwatt:daily-free",
			label: "Daily free",
			usedFraction,
			resetsAt: reset - daysAgo * day,
		});
		store.recordUsageSnapshots([observed(14, 5, 1), observed(3, 5, 0), observed(1, 1, 0.2), observed(1, 20, 0.5)]);
		const quota = {
			daily_free_energy: { kwh_included: 1, kwh_used: 1, reset_at: new Date(reset).toISOString() },
			usage: { current_month: { cost_usd: "10.10", energy_kwh: 1.6 } },
		};
		const auth = new AuthStorage(store, {
			usageFetch: Object.assign(async () => Response.json(quota), { preconnect: fetch.preconnect }),
		});
		const report = async (key: string) => {
			auth.keys.setRuntime("neuralwatt", key);
			return (await auth.usage.reports({ provider: "neuralwatt" }))?.[0];
		};
		try {
			const mine = await report("key-a");
			expect(mine?.limits[0]?.notes).toEqual(["Last 14 days (last seen): ··········○·▅█ (○ zero, · no data)"]);
			expect(mine?.notes).toEqual(["Metered this month: $10.10 · 1.6 kWh"]);
			expect((await report("key-b"))?.limits[0]?.notes).toBeUndefined();
		} finally {
			auth.close();
		}
	});

	it("rejects a bad key but treats an outage or empty quota as no data", async () => {
		await expect(usage(() => new Response("", { status: 401 })).report).rejects.toThrow("401");
		expect(await usage(() => new Response("", { status: 503 })).report).toBeNull();
		expect(await usage(() => Response.json({})).report).toBeNull();
	});
});
