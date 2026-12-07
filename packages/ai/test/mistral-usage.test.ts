import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { mockFetch } from "./helpers/fetch-mock";
const DAY_MS = 24 * 60 * 60 * 1000;

describe("mistral billing budget usage provider", () => {
	let prevMistralApiBilling: string | undefined;
	beforeEach(() => {
		prevMistralApiBilling = process.env.PI_MISTRAL_API_BILLING;
		delete process.env.PI_MISTRAL_API_BILLING;
	});
	afterEach(() => {
		if (prevMistralApiBilling === undefined) delete process.env.PI_MISTRAL_API_BILLING;
		else process.env.PI_MISTRAL_API_BILLING = prevMistralApiBilling;
	});

	it("parses vibe_budget and api_budget from /v1/billing/budget into monthly USD limits", async () => {
		const provider = defaultUsageProvider("mistral");
		expect(provider).toBeDefined();
		let seenUrl = "";
		let seenAuth = "";
		let seenUserAgent = "";
		const fetchImpl: FetchImpl = async (input, init) => {
			seenUrl = String(input);
			const hdrs = new Headers(init?.headers);
			seenAuth = hdrs.get("authorization") ?? "";
			seenUserAgent = hdrs.get("user-agent") ?? "";
			return Response.json({
				vibe_budget: {
					usage_percentage: 12.5,
					initial_budget: 300.0,
					currency: "USD",
					reset_at: "2027-01-01T00:00:00Z",
					payg_enabled: false,
				},
				api_budget: {
					usage_percentage: 2.5,
					initial_budget: 30.0,
					currency: "USD",
					reset_at: "2027-01-01T00:00:00Z",
					payg_enabled: false,
				},
			});
		};

		const report = await provider!.fetchUsage(
			{
				provider: "mistral",
				credential: { type: "api_key", apiKey: "vibe-test-key", email: "user@example.com" },
			},
			{ fetch: fetchImpl },
		);

		expect(seenUrl).toBe("https://api.mistral.ai/v1/billing/budget");
		expect(seenAuth).toBe("Bearer vibe-test-key");
		expect(seenUserAgent).toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(report?.metadata).toMatchObject({
			endpoint: "https://api.mistral.ai/v1/billing/budget",
			email: "user@example.com",
		});
		expect(report?.limits.map(l => l.id)).toEqual(["mistral:vibe:monthly", "mistral:api:monthly"]);
		expect(report?.limits[0]).toMatchObject({
			id: "mistral:vibe:monthly",
			label: "Vibe & Studio",
			status: "ok",
			scope: {
				provider: "mistral",
				tier: "vibe",
				windowId: "monthly",
				accountId: "user@example.com",
			},
			amount: {
				used: 37.5,
				limit: 300,
				remaining: 262.5,
				usedFraction: 0.125,
				remainingFraction: 0.875,
				unit: "usd",
			},
			window: {
				id: "monthly",
				label: "Monthly",
				resetsAt: Date.parse("2027-01-01T00:00:00Z"),
				durationMs: 31 * DAY_MS,
			},
		});
		expect(report?.limits[1]?.amount).toMatchObject({
			used: 0.75,
			limit: 30,
			remaining: 29.25,
			usedFraction: 0.025,
			remainingFraction: 0.975,
			unit: "usd",
		});
	});

	it("reports non-USD currencies as percent with currency details instead of usd", async () => {
		const provider = defaultUsageProvider("mistral")!;
		const report = await provider.fetchUsage(
			{
				provider: "mistral",
				credential: { type: "api_key", apiKey: "eu-key" },
			},
			{
				fetch: async () =>
					Response.json({
						vibe_budget: {
							usage_percentage: 25,
							initial_budget: 250,
							currency: "EUR",
							reset_at: "2027-03-01T00:00:00Z",
							payg_enabled: false,
						},
					}),
			},
		);

		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "mistral:vibe:monthly",
			status: "ok",
			amount: {
				used: 25,
				limit: 100,
				remaining: 75,
				usedFraction: 0.25,
				remainingFraction: 0.75,
				unit: "percent",
			},
			window: {
				durationMs: 28 * DAY_MS,
			},
			notes: ["62.50 / 250.00 EUR"],
		});
	});

	it("preserves non-USD overage fraction and omits untrusted invalid currency text from notes", async () => {
		const provider = defaultUsageProvider("mistral")!;
		const report = await provider.fetchUsage(
			{
				provider: "mistral",
				credential: { type: "api_key", apiKey: "eu-overage-key" },
			},
			{
				fetch: async () =>
					Response.json({
						vibe_budget: {
							usage_percentage: 125,
							initial_budget: 250,
							currency: "EUR",
							reset_at: "2027-03-01T00:00:00Z",
							payg_enabled: true,
						},
						api_budget: {
							usage_percentage: 40,
							initial_budget: 30,
							currency: "EUR\n\x1b[31mINJECTED",
							reset_at: "2027-03-01T00:00:00Z",
							payg_enabled: false,
						},
					}),
			},
		);

		expect(report?.limits[0]).toMatchObject({
			id: "mistral:vibe:monthly",
			status: "warning",
			amount: {
				used: 125,
				limit: 100,
				remaining: 0,
				usedFraction: 1.25,
				remainingFraction: 0,
				unit: "percent",
			},
			notes: ["312.50 / 250.00 EUR", "Pay-as-you-go overage enabled"],
		});
		expect(report?.limits[1]).toMatchObject({
			id: "mistral:api:monthly",
			status: "ok",
			amount: {
				used: 40,
				limit: 100,
				remaining: 60,
				usedFraction: 0.4,
				remainingFraction: 0.6,
				unit: "percent",
			},
		});
		expect(report?.limits[1]?.notes).toBeUndefined();
	});
	it("marks exhausted allowances as warning when payg_enabled is true and exhausted otherwise", async () => {
		const provider = defaultUsageProvider("mistral")!;
		const report = await provider.fetchUsage(
			{
				provider: "mistral",
				credential: { type: "api_key", apiKey: "payg-key" },
			},
			{
				fetch: async () =>
					Response.json({
						vibe_budget: {
							usage_percentage: 112.5,
							initial_budget: 300,
							currency: "USD",
							reset_at: "2027-03-31T00:00:00Z",
							payg_enabled: true,
						},
						api_budget: {
							usage_percentage: 100,
							initial_budget: 30,
							currency: "USD",
							reset_at: "2027-03-31T00:00:00Z",
							payg_enabled: false,
						},
					}),
			},
		);

		expect(report?.limits[0]).toMatchObject({
			id: "mistral:vibe:monthly",
			status: "warning",
			amount: {
				used: 337.5,
				limit: 300,
				remaining: 0,
				usedFraction: 1.125,
				remainingFraction: 0,
				unit: "usd",
			},
			window: {
				// Mar 31 minus clamped Feb 28 (non-leap 2027) = 31 days.
				durationMs: 31 * DAY_MS,
			},
			notes: ["Pay-as-you-go overage enabled"],
		});
		expect(report?.limits[1]).toMatchObject({
			id: "mistral:api:monthly",
			status: "exhausted",
			amount: {
				used: 30,
				limit: 30,
				remaining: 0,
				usedFraction: 1,
				remainingFraction: 0,
				unit: "usd",
			},
		});
	});

	it("handles legacy top-level budget payloads and missing initial_budget", async () => {
		const provider = defaultUsageProvider("mistral")!;
		const report = await provider.fetchUsage(
			{
				provider: "mistral",
				credential: { type: "api_key", apiKey: "legacy-key" },
			},
			{
				fetch: async () =>
					Response.json({
						usage_percentage: 91,
						reset_at: "2027-05-15T12:00:00Z",
					}),
			},
		);

		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "mistral:api:monthly",
			status: "warning",
			amount: {
				used: 91,
				limit: 100,
				remaining: 9,
				usedFraction: 0.91,
				remainingFraction: expect.closeTo(0.09, 10),
				unit: "percent",
			},
			window: {
				// Apr 15 -> May 15 = 30 days.
				durationMs: 30 * DAY_MS,
			},
		});
	});

	it("throws ProviderHttpError on HTTP 401 and returns null on 403, 404, 500, and network errors", async () => {
		const provider = defaultUsageProvider("mistral")!;
		await expect(
			provider.fetchUsage(
				{ provider: "mistral", credential: { type: "api_key", apiKey: "revoked-key" } },
				{ fetch: async () => new Response("unauthorized", { status: 401, statusText: "Unauthorized" }) },
			),
		).rejects.toBeInstanceOf(ProviderHttpError);

		for (const status of [403, 404, 500]) {
			const report = await provider.fetchUsage(
				{ provider: "mistral", credential: { type: "api_key", apiKey: "org-key" } },
				{ fetch: async () => new Response("error", { status }) },
			);
			expect(report).toBeNull();
		}

		const networkReport = await provider.fetchUsage(
			{ provider: "mistral", credential: { type: "api_key", apiKey: "net-key" } },
			{
				fetch: async () => {
					throw new Error("ECONNRESET");
				},
			},
		);
		expect(networkReport).toBeNull();
	});

	it("normalizes bare official Mistral origins to /v1 and gates Vibe User-Agent on official URLs and opt-out", async () => {
		const provider = defaultUsageProvider("mistral")!;
		const seen: Array<{ url: string; ua: string | null }> = [];
		const mockFetch: FetchImpl = async (input, init) => {
			seen.push({ url: String(input), ua: new Headers(init?.headers).get("user-agent") });
			return Response.json({
				vibe_budget: {
					usage_percentage: 1,
					initial_budget: 300,
					currency: "USD",
					reset_at: "2027-01-01T00:00:00Z",
				},
			});
		};

		await provider.fetchUsage(
			{ provider: "mistral", baseUrl: "https://api.mistral.ai/", credential: { type: "api_key", apiKey: "k" } },
			{ fetch: mockFetch },
		);
		await provider.fetchUsage(
			{ provider: "mistral", baseUrl: "https://api.mistral.ai", credential: { type: "api_key", apiKey: "k" } },
			{ fetch: mockFetch },
		);
		await provider.fetchUsage(
			{
				provider: "mistral",
				baseUrl: "http://127.0.0.1:4000/custom/",
				credential: { type: "api_key", apiKey: "k" },
			},
			{ fetch: mockFetch },
		);
		const prev = process.env.PI_MISTRAL_API_BILLING;
		try {
			process.env.PI_MISTRAL_API_BILLING = "1";
			await provider.fetchUsage(
				{ provider: "mistral", credential: { type: "api_key", apiKey: "k" } },
				{ fetch: mockFetch },
			);
		} finally {
			if (prev === undefined) delete process.env.PI_MISTRAL_API_BILLING;
			else process.env.PI_MISTRAL_API_BILLING = prev;
		}

		expect(seen).toEqual([
			{ url: "https://api.mistral.ai/v1/billing/budget", ua: "mistral-client-python/Mistral-Vibe/3.2.1" },
			{ url: "https://api.mistral.ai/v1/billing/budget", ua: "mistral-client-python/Mistral-Vibe/3.2.1" },
			{ url: "http://127.0.0.1:4000/custom/billing/budget", ua: null },
			{ url: "https://api.mistral.ai/v1/billing/budget", ua: null },
		]);
	});

	it("distinguishes valid, revoked (401), and unmeterable (403) keys through credential health checks", async () => {
		const checkWithStatus = async (status: number, body?: unknown) => {
			const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
				usageFetch: Object.assign(
					mockFetch(input => {
						const url = input instanceof Request ? input.url : String(input);
						if (!url.includes("/billing/budget")) return new Response(null, { status: 503 });
						return body !== undefined ? Response.json(body, { status }) : new Response("err", { status });
					}),
					{ preconnect: fetch.preconnect },
				),
			});
			try {
				await storage.credentials.reload();
				await storage.credentials.set("mistral", { type: "api_key", key: "mistral-health-key" });
				const [result] = await storage.health.check();
				return result;
			} finally {
				storage.close();
			}
		};

		const healthy = await checkWithStatus(200, {
			vibe_budget: { usage_percentage: 5, initial_budget: 300, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
		});
		expect(healthy?.ok).toBe(true);

		const revoked = await checkWithStatus(401);
		expect(revoked?.ok).toBe(false);
		expect(revoked?.reason).toContain("401");

		const forbidden = await checkWithStatus(403);
		expect(forbidden?.ok).toBeNull();
	});

	it("validates supported credentials cleanly", () => {
		const provider = defaultUsageProvider("mistral")!;
		expect(
			provider.supports?.({
				provider: "mistral",
				credential: { type: "api_key", apiKey: "valid-key" },
			}),
		).toBe(true);
		expect(
			provider.supports?.({
				provider: "mistral",
				credential: { type: "api_key", apiKey: "   " },
			}),
		).toBe(false);
		expect(
			provider.supports?.({
				provider: "mistral",
				credential: { type: "oauth", accessToken: "tok" },
			}),
		).toBe(false);
		expect(
			provider.supports?.({
				provider: "openai",
				credential: { type: "api_key", apiKey: "valid-key" },
			}),
		).toBe(false);
	});
});
