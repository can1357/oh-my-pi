import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { usageCacheIdentity } from "@oh-my-pi/pi-ai/auth/usage-cache";
import { neuralwattUsageProvider } from "@oh-my-pi/pi-ai/usage/neuralwatt";
import { captureFetch, expectBearerProbe, loginWith } from "./helpers/uai9";

const QUOTA_URL = "https://api.neuralwatt.com/v1/quota";
const params = { provider: "neuralwatt", credential: { type: "api_key", apiKey: "nw-key" } } as const;

function usage(respond: () => Response) {
	const { fetch, requests } = captureFetch(respond);
	return { requests, report: neuralwattUsageProvider.fetchUsage(params, { fetch }) };
}

describe("neuralwatt", () => {
	it.each(["browser callback", "pasted address", "pasted code"])(
		"swaps an approval for an API key: %s",
		async route => {
			let authUrl = new URL("https://unset.invalid");
			let page: Promise<Response> | undefined;
			const { fetch, requests } = captureFetch(() =>
				Response.json({ access_token: "sk-minted", token_type: "Bearer" }),
			);
			const approved = () => {
				const { redirect_uri, state } = Object.fromEntries(authUrl.searchParams);
				return `${redirect_uri}?code=one-time&state=${state}`;
			};
			const key = await loginWith("neuralwatt", {
				onAuth: info => {
					authUrl = new URL(info.url);
					if (route === "browser callback") page = globalThis.fetch(approved());
				},
				onManualCodeInput: () => {
					if (route === "browser callback") return Promise.withResolvers<string>().promise;
					return Promise.resolve(route === "pasted code" ? "one-time" : approved());
				},
				fetch,
			});
			if (page) expect((await page).status).toBe(200);
			expect(key).toBe("sk-minted");

			const asked = Object.fromEntries(authUrl.searchParams);
			expect(authUrl.origin + authUrl.pathname).toBe("https://portal.neuralwatt.com/oauth/authorize");
			// The portal accepts only this address, on any port, and only S256.
			expect(asked.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/neuralwatt\/callback$/);
			expect(asked).toMatchObject({
				response_type: "code",
				client_id: "omp",
				scope: "apikey:create",
				code_challenge_method: "S256",
			});

			expect(requests.map(request => request.url)).toEqual(["https://portal.neuralwatt.com/oauth/token"]);
			const sent = Object.fromEntries(new URLSearchParams(String(requests[0]?.body)));
			expect(sent).toMatchObject({
				grant_type: "authorization_code",
				client_id: "omp",
				code: "one-time",
				redirect_uri: asked.redirect_uri,
			});
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sent.code_verifier));
			expect(asked.code_challenge).toBe(Buffer.from(digest).toString("base64url"));
		},
	);

	it("still accepts a pasted API key, checked against the authenticated quota endpoint", async () => {
		const paste = (key: string, status: number) => {
			const { fetch, requests } = captureFetch(() => Response.json({}, { status }));
			return { requests, key: loginWith("neuralwatt", { onAuth() {}, onManualCodeInput: async () => key, fetch }) };
		};
		const accepted = paste("sk-pasted", 200);
		expect(await accepted.key).toBe("sk-pasted");
		expectBearerProbe(accepted.requests, QUOTA_URL, "sk-pasted");
		await expect(paste("sk-revoked", 401).key).rejects.toThrow("401");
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
