import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AuthCredentialStore, AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { bifrostUsageProvider } from "@oh-my-pi/pi-ai/usage/bifrost";
import { seededAuthStore } from "./helpers/uai1";

type Routes = Record<string, Response | Promise<Response> | undefined>;

function routedFetch(routes: Routes, requests: { url: string; init?: RequestInit }[] = []) {
	return Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			requests.push({ url, init });
			return routes[url] ?? new Response(null, { status: 404 });
		},
		{ preconnect: fetch.preconnect },
	);
}

async function probe(routes: Routes, params: Partial<UsageFetchParams> = {}) {
	const requests: { url: string; init?: RequestInit }[] = [];
	const report = await bifrostUsageProvider.fetchUsage(
		{
			provider: "bifrost",
			baseUrl: "https://gw.example/v1",
			credential: { type: "api_key", apiKey: "sk-bf-test" },
			...params,
		},
		{ fetch: routedFetch(routes, requests) },
	);
	return { report, requests };
}

const QUOTA = "https://gw.example/api/governance/virtual-keys/quota";
const LAST_RESET = "2030-01-01T00:00:00Z";

function budget(id: string, current: number, max: number, extra: Record<string, unknown> = {}) {
	return { id, current_usage: current, max_limit: max, reset_duration: "1M", last_reset: LAST_RESET, ...extra };
}

function quota(body: Record<string, unknown>) {
	return Response.json({
		virtual_key_name: "OMP",
		is_active: true,
		budgets: [],
		rate_limit: null,
		rate_limits: [],
		provider_configs: [],
		model_configs: [],
		...body,
	});
}

function scopedIds(report: UsageReport | null, modelId?: string) {
	return report ? bifrostUsageProvider.requestLimits!(report, modelId).map(limit => limit.id) : [];
}

describe("bifrostUsageProvider", () => {
	it("reports key, route, and model limits from the gateway root", async () => {
		const { report, requests } = await probe({
			[QUOTA]: quota({
				budgets: [budget("key-monthly", 25, 20, { override_amount: 10 })],
				rate_limit: {
					token_max_limit: 1000,
					token_current_usage: 1000,
					token_reset_duration: "1h",
					token_last_reset: LAST_RESET,
					request_max_limit: null,
					request_current_usage: 4,
				},
				provider_configs: [
					{
						provider: "openrouter",
						virtual_key_id: "vk-1",
						budgets: [budget("route", 5, 5)],
						model_budgets: [{ model_name: "glm-5", budgets: [budget("route-model", 1, 10)] }],
					},
				],
				// Bifrost repeats a provider's model configs from `model_budgets` here.
				model_configs: [
					{ model_name: "gpt-5", budgets: [budget("model", 2, 4)] },
					{ provider: "openrouter", model_name: "glm-5", budgets: [budget("route-model", 1, 10)] },
				],
			}),
		});

		expect(requests.map(request => request.url)).toEqual([QUOTA]);
		expect(new Headers(requests[0]?.init?.headers).get("authorization")).toBe("Bearer sk-bf-test");
		expect(requests[0]?.init?.redirect).toBe("error");
		const byId = new Map(report?.limits.map(limit => [limit.id, limit]));
		// An override adds to max_limit; the window resets one calendar month after last_reset.
		expect(byId.get("bifrost:key:budget:key-monthly")).toMatchObject({
			amount: { used: 25, limit: 30, unit: "usd" },
			status: "ok",
			window: { id: "1M", resetsAt: Date.UTC(2030, 1, 1) },
		});
		expect(byId.get("bifrost:key:rate:tokens")).toMatchObject({
			status: "exhausted",
			window: { id: "1h", durationMs: 3_600_000, resetsAt: Date.UTC(2030, 0, 1, 1) },
		});
		// A null maximum is unlimited.
		expect(byId.has("bifrost:key:rate:requests")).toBe(false);
		expect(byId.get("bifrost:provider:openrouter:budget:route")?.status).toBe("exhausted");
		expect(report?.metadata).toEqual({ endpoint: "https://gw.example", accountId: "vk-1", keyName: "OMP" });

		expect(scopedIds(report, "openrouter/glm-5").sort()).toEqual([
			"bifrost:key:budget:key-monthly",
			"bifrost:key:rate:tokens",
			"bifrost:model:openrouter/glm-5:budget:route-model",
			"bifrost:provider:openrouter:budget:route",
		]);
		expect(scopedIds(report, "openai/gpt-5").sort()).toEqual([
			"bifrost:key:budget:key-monthly",
			"bifrost:key:rate:tokens",
			"bifrost:model:gpt-5:budget:model",
		]);
		// Without a model only key-wide limits apply.
		expect(scopedIds(report).sort()).toEqual(["bifrost:key:budget:key-monthly", "bifrost:key:rate:tokens"]);
	});

	it("prefixes a model config's provider once, keeping a nested model slug", async () => {
		const { report } = await probe({
			[QUOTA]: quota({
				model_configs: [
					{ provider: "openrouter", model_name: "google/gemini-x", budgets: [budget("nested", 1, 2)] },
					{ provider: "openai", model_name: "openai/gpt-4o", budgets: [budget("qualified", 3, 3)] },
				],
			}),
		});
		expect(scopedIds(report, "openai/gpt-4o")).toEqual(["bifrost:model:openai/gpt-4o:budget:qualified"]);
		expect(scopedIds(report, "openrouter/google/gemini-x")).toEqual([
			"bifrost:model:openrouter/google/gemini-x:budget:nested",
		]);
	});

	it.each([
		{ config: { provider: "openai", model_name: "GPT-4o" }, model: "openai/gpt-4o", applies: true },
		{ config: { provider: "openai", model_name: "OpenAI/gpt-4o" }, model: "openai/gpt-4o", applies: true },
		{ config: { provider: "openai", model_name: "gpt-4o" }, model: "openai/gpt-4o-2024-08-06", applies: true },
		{ config: { provider: "openrouter", model_name: "gpt-4o" }, model: "openrouter/openai/gpt-4o", applies: true },
		{ config: { model_name: "openai/gpt-4o" }, model: "azure/gpt-4o", applies: true },
		{ config: { model_name: "gpt-4o-2024-08-06" }, model: "azure/gpt-4o", applies: true },
		{ config: { provider: "openai", model_name: "gpt-4o-2024-08-06" }, model: "openai/gpt-4o", applies: false },
		{ config: { provider: "openai", model_name: "gpt-4o" }, model: "openai/gpt-4o-mini", applies: false },
		{ config: { provider: "openai", model_name: "gpt-4o" }, model: "azure/gpt-4o", applies: false },
	])("model config $config applies to $model: $applies", async ({ config, model, applies }) => {
		const { report } = await probe({
			[QUOTA]: quota({ model_configs: [{ ...config, budgets: [budget("spent", 5, 5)] }] }),
		});
		expect(report?.limits).toHaveLength(1);
		expect(scopedIds(report, model)).toHaveLength(applies ? 1 : 0);
	});

	it("retries the origin when an integration route has no quota endpoint", async () => {
		const { report, requests } = await probe(
			{ [QUOTA]: quota({ is_active: false }) },
			{ baseUrl: "https://gw.example/openai" },
		);
		expect(requests.map(request => request.url)).toEqual([
			"https://gw.example/openai/api/governance/virtual-keys/quota",
			QUOTA,
		]);
		expect(report?.limits.map(limit => [limit.id, limit.status])).toEqual([["bifrost:key:active", "exhausted"]]);
	});

	it("reports an empty report for a key without limits and rejects a refused key", async () => {
		expect((await probe({ [QUOTA]: quota({}) })).report?.limits).toEqual([]);
		await expect(probe({ [QUOTA]: new Response(null, { status: 401 }) })).rejects.toBeInstanceOf(ProviderHttpError);
	});

	it("resets a monthly budget opened mid-month after 30 days, not a calendar month", async () => {
		const budgets = [budget("monthly", 5, 5, { last_reset: "2030-01-15T10:00:00Z" })];
		const { report } = await probe({ [QUOTA]: quota({ budgets }) });
		expect(report?.limits[0]?.window?.resetsAt).toBe(Date.UTC(2030, 1, 14, 10));
	});

	it("keeps a spent monthly budget until its rolling 30-day window ends, and no longer", async () => {
		const now = vi.spyOn(Date, "now");
		const spentAt = async (nowMs: number) => {
			now.mockReturnValue(nowMs);
			const budgets = [budget("monthly", 5, 5, { last_reset: "2027-02-01T00:00:00Z" })];
			const { report } = await probe({ [QUOTA]: quota({ budgets }) });
			return report?.limits.map(limit => [limit.status, limit.window?.resetsAt]);
		};
		try {
			// The calendar month is over; a key that is not calendar-aligned still enforces the budget.
			expect(await spentAt(Date.UTC(2027, 2, 1, 12))).toEqual([["exhausted", Date.UTC(2027, 2, 3)]]);
			expect(await spentAt(Date.UTC(2027, 2, 3, 1))).toEqual([]);
		} finally {
			now.mockRestore();
		}
	});
});

function memoryStore(): AuthCredentialStore {
	const cache = new Map<string, { value: string; expiresAtSec: number }>();
	return {
		close() {},
		listAuthCredentials: () => [],
		updateAuthCredential() {},
		async deleteAuthCredential() {
			return false;
		},
		tryDisableAuthCredentialIfMatches: () => false,
		replaceAuthCredentials: async () => [],
		upsertAuthCredential: async () => [],
		async deleteAuthCredentials() {},
		getCache(key, options) {
			const entry = cache.get(key);
			return entry && (options?.includeExpired || entry.expiresAtSec * 1000 > Date.now()) ? entry.value : null;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {
			for (const [key, entry] of cache) if (entry.expiresAtSec * 1000 <= Date.now()) cache.delete(key);
		},
	};
}

describe("Bifrost model usage health for a config key", () => {
	const storages: AuthStorage[] = [];
	const options = { baseUrl: "https://gw.example/v1", reserveFraction: 0.05, requestKeyOnly: true };
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
		vi.restoreAllMocks();
	});

	function configKeyStorage(routes: Routes, store = memoryStore()): AuthStorage {
		const storage = new AuthStorage(store, {
			configValueResolver: async value => value,
			usageFetch: routedFetch(routes),
		});
		storages.push(storage);
		storage.keys.setConfig("bifrost", "sk-bf-test");
		return storage;
	}

	/** Loads the key's report, as the background refresh of an earlier read does. */
	const refresh = (storage: AuthStorage) =>
		storage.usage.reports({ provider: "bifrost", baseUrlResolver: () => options.baseUrl });

	it("evaluates the configured key as one account, scoped to the model's route", async () => {
		const storage = configKeyStorage({
			[QUOTA]: quota({
				provider_configs: [{ provider: "openrouter", budgets: [budget("route", 5, 5)] }],
				budgets: [budget("key", 1, 10)],
			}),
		});

		await refresh(storage);
		const depleted = await storage.health.model("bifrost", { ...options, modelId: "openrouter/glm-5" });
		expect(depleted.state).toBe("depleted");
		expect(depleted.accounts).toEqual([
			{
				credentialId: -1,
				credentialType: "api_key",
				selected: true,
				state: "depleted",
				resetsAt: Date.UTC(2030, 1, 1),
			},
		]);
		const healthy = await storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" });
		expect(healthy.state).toBe("healthy");
	});

	it("answers without waiting on a slow quota endpoint and serves its report to later reads", async () => {
		const response = Promise.withResolvers<Response>();
		const storage = configKeyStorage({ [QUOTA]: response.promise });
		const health = () => storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" });
		try {
			// The endpoint has not answered yet, so a read that waited on it would never settle.
			expect((await health()).state).toBe("unknown");
		} finally {
			response.resolve(quota({ is_active: false }));
		}
		// Joins the background refresh the first read started.
		await refresh(storage);
		expect((await health()).state).toBe("depleted");
	});

	it("replaces an inactive report once the reactivated key reports no limits", async () => {
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		const routes: Routes = { [QUOTA]: quota({ is_active: false }) };
		const storage = configKeyStorage(routes);
		await refresh(storage);
		expect((await storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" })).state).toBe("depleted");

		routes[QUOTA] = quota({});
		now.mockReturnValue(start + 10 * 60_000);
		expect((await refresh(storage))?.map(report => report.limits)).toEqual([[]]);
		expect((await storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" })).state).toBe("unknown");
	});

	it("reads a failed refresh after an inactive report as unknown", async () => {
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		const routes: Routes = { [QUOTA]: quota({ is_active: false }) };
		const store = memoryStore();
		const storage = configKeyStorage(routes, store);
		await refresh(storage);
		expect((await storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" })).state).toBe("depleted");

		routes[QUOTA] = new Response(null, { status: 503 });
		now.mockReturnValue(start + 10 * 60_000);
		await refresh(storage);
		expect((await storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" })).state).toBe("unknown");

		// The next refresh, still loading after the failure's cooldown, does not bring the old report back,
		// neither in this process nor after a restart, which sweeps expired cache rows.
		const retry = Promise.withResolvers<Response>();
		routes[QUOTA] = retry.promise;
		now.mockReturnValue(start + 11 * 60_000);
		try {
			for (const reader of [storage, configKeyStorage(routes, store)]) {
				expect((await reader.health.model("bifrost", { ...options, modelId: "openai/gpt-5" })).state).toBe(
					"unknown",
				);
			}
		} finally {
			retry.resolve(quota({}));
		}
	});

	it("ignores a full counter whose window has elapsed", async () => {
		const storage = configKeyStorage({
			[QUOTA]: quota({
				rate_limit: {
					token_max_limit: 1000,
					token_current_usage: 100,
					token_reset_duration: "1h",
					token_last_reset: new Date(Date.now() - 60_000).toISOString(),
					request_max_limit: 10,
					request_current_usage: 10,
					request_reset_duration: "1h",
					request_last_reset: new Date(Date.now() - 3_601_000).toISOString(),
				},
			}),
		});
		await refresh(storage);
		const health = await storage.health.model("bifrost", { ...options, modelId: "openai/gpt-5" });
		expect(health.state).toBe("healthy");
		expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.9);
	});
});

describe("Bifrost keys stored through login", () => {
	it("gives no auth verdict on a stored key that is not a virtual key", async () => {
		const row = (id: number, key: string) => ({
			id,
			provider: "bifrost",
			credential: { type: "api_key" as const, key, source: "login" as const },
			disabledCause: null,
		});
		// The quota route answers 401 to every key it does not know as a virtual key.
		const storage = new AuthStorage(seededAuthStore([row(1, "dummy"), row(2, "SK-BF-revoked")]), {
			configValueResolver: async value => value,
			usageFetch: routedFetch({ [QUOTA]: new Response(null, { status: 401 }) }),
		});
		try {
			await storage.credentials.reload();
			const results = await storage.health.check({ baseUrlResolver: () => "https://gw.example/v1" });
			expect(results.map(result => [result.id, result.ok])).toEqual([
				[1, null],
				[2, false],
			]);
		} finally {
			storage.close();
		}
	});

	it("keeps a refused key's block to the retry hint instead of a spent route's budget reset", async () => {
		const store = seededAuthStore([
			{
				id: 1,
				provider: "bifrost",
				credential: { type: "api_key", key: "sk-bf-login", source: "login" },
				disabledCause: null,
			},
		]);
		const storage = new AuthStorage(store, {
			configValueResolver: async value => value,
			usageFetch: routedFetch({
				[QUOTA]: quota({
					provider_configs: [
						{ provider: "openai", budgets: [budget("openai", 10, 10)] },
						{ provider: "anthropic", budgets: [budget("anthropic", 0, 10)] },
					],
				}),
			}),
		});
		try {
			await storage.credentials.reload();
			const baseUrl = "https://gw.example/v1";
			const anthropic = { modelId: "anthropic/y", baseUrl, reserveFraction: 0.05 };
			expect((await storage.health.model("bifrost", anthropic)).state).toBe("unknown");

			const result = await storage.limits.markReached("bifrost", undefined, {
				apiKey: "sk-bf-login",
				modelId: "openai/x",
				retryAfterMs: 60_000,
				baseUrl,
			});

			expect(result.blockedUntilMs).toBeLessThanOrEqual(Date.now() + 60_000);
			expect((await storage.health.model("bifrost", anthropic)).state).toBe("unknown");
		} finally {
			storage.close();
		}
	});
});
