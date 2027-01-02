// Usage cache: keeps the last successful report per credential, serves it through failures, backs off cold failures.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { AuthStorageOptions } from "@oh-my-pi/pi-ai/auth/types";
import { usageCacheIdentity } from "@oh-my-pi/pi-ai/auth/usage-cache";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { alibabaTokenPlanUsageProvider } from "@oh-my-pi/pi-ai/usage/alibaba-token-plan";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";
import { googleAiUltraUsageProvider } from "@oh-my-pi/pi-ai/usage/google-ai-ultra";
import { stencilUsageProvider } from "@oh-my-pi/pi-ai/usage/stencil";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";

const claude = claudeUsage.claudeUsageProvider;

type CacheEntry = { value: string; expiresAtSec: number };
type ObservableStore = AuthCredentialStore & { cache: Map<string, CacheEntry> };

/** In-memory store exposing the cache so tests can assert what AuthStorage writes. */
function makeStore(rows: StoredAuthCredential[]): ObservableStore {
	const cache = new Map<string, CacheEntry>();
	return {
		cache,
		close() {},
		listAuthCredentials: () => rows.filter(row => !row.disabledCause),
		updateAuthCredential() {},
		deleteAuthCredential: async () => false,
		tryDisableAuthCredentialIfMatches(id, _expectedData, disabledCause) {
			const row = rows.find(candidate => candidate.id === id && !candidate.disabledCause);
			if (row) row.disabledCause = disabledCause;
			return row !== undefined;
		},
		replaceAuthCredentials: async () => rows,
		upsertAuthCredential: async () => rows,
		async deleteAuthCredentials() {},
		getCache(key, options) {
			const entry = cache.get(key);
			if (!entry) return null;
			if (!options?.includeExpired && entry.expiresAtSec * 1000 <= Date.now()) return null;
			return entry.value;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {},
	};
}

/** Make every payload stale (JSON `expiresAt`) while the store TTL keeps it reachable as last-good. */
function expireCachePayloads(store: ObservableStore): void {
	for (const [key, entry] of store.cache) {
		const parsed = JSON.parse(entry.value);
		parsed.expiresAt = 1;
		store.cache.set(key, { value: JSON.stringify(parsed), expiresAtSec: entry.expiresAtSec });
	}
}

function seedCache(store: ObservableStore, key: string, value: UsageReport, expiresAt: number): void {
	const expiresAtSec = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
	store.cache.set(`usage_cache:report:${key}`, { value: JSON.stringify({ value, expiresAt }), expiresAtSec });
}

type OpenOptions = AuthStorageOptions & { provider?: UsageProvider };
const live = new Set<AuthStorage>();

/** Opens storage whose usage resolver serves only `provider`, so env API keys never trigger real fetches. */
async function open(store: AuthCredentialStore, { provider = claude, ...options }: OpenOptions = {}) {
	const storage = new AuthStorage(store, {
		usageProviderResolver: candidate => (candidate === provider.id ? provider : undefined),
		...options,
	});
	live.add(storage);
	await storage.credentials.reload();
	return storage;
}

async function setup(options: OpenOptions = {}, rows = [oauthRow(1, "a@example.com")]) {
	const store = makeStore(rows);
	return { store, storage: await open(store, options) };
}

function close(storage: AuthStorage): void {
	live.delete(storage);
	storage.close();
}

afterEach(() => {
	for (const storage of live) storage.close();
	live.clear();
	vi.restoreAllMocks();
});

function fakeProvider(id: string, fetchUsage: UsageProvider["fetchUsage"]): UsageProvider {
	return { id, supports: params => params.provider === id, fetchUsage };
}

function oauthRow(id: number, email: string, expires = Date.now() + 3_600_000): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `oat-${id}`,
		refresh: `refresh-${id}`,
		expires,
		accountId: `account-${id}`,
		email,
	};
	return { id, provider: "anthropic", credential, disabledCause: null };
}

function apiKeyRow(id: number, provider: string, key: string): StoredAuthCredential {
	return { id, provider, credential: { type: "api_key", key }, disabledCause: null };
}

const TIER_LABELS = { opus: "Opus", fable: "Fable" };

function claudeLimit(windowId: "5h" | "7d", used: number, tier?: keyof typeof TIER_LABELS): UsageLimit {
	const windowLabel = windowId === "5h" ? "5 Hour" : "7 Day";
	return {
		id: tier ? `anthropic:${windowId}:${tier}` : `anthropic:${windowId}`,
		label: tier ? `Claude ${windowLabel} (${TIER_LABELS[tier]})` : `Claude ${windowLabel}`,
		scope: tier ? { provider: "anthropic", windowId, tier } : { provider: "anthropic", windowId, shared: true },
		window: { id: windowId, label: windowLabel },
		amount: { used, limit: 100, usedFraction: used / 100, unit: "percent" },
		status: "ok",
	};
}

function makeReport(account: string, metadata: Record<string, unknown> = {}): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [claudeLimit("5h", 42)],
		metadata: { email: account, accountId: `account-${account}`, ...metadata },
	};
}

/** Real-endpoint shaped report: umbrella windows, model tiers and extra-usage spend. */
function makeTieredReport(extraUsed = 12.34): UsageReport {
	const extra: UsageLimit = {
		id: "anthropic:extra",
		label: "Claude Extra Usage",
		scope: { provider: "anthropic", windowId: "extra" },
		amount: { used: extraUsed, limit: 100, usedFraction: extraUsed / 100, unit: "usd" },
		status: "ok",
	};
	return {
		...makeReport("a@example.com"),
		fetchedAt: Date.now() - 10_000,
		limits: [
			claudeLimit("5h", 42),
			claudeLimit("7d", 84),
			claudeLimit("7d", 11, "fable"),
			claudeLimit("7d", 12, "opus"),
			extra,
		],
		raw: { extra_usage: { used: extraUsed * 100, limit: 10_000 } },
	};
}

/** Expected shape of a stored-row report after collection: tagged with the probing row's id. */
function withCredentialId(report: UsageReport, credentialId = 1): UsageReport {
	return { ...report, metadata: { ...report.metadata, credentialId } };
}

async function firstReport(storage: AuthStorage): Promise<UsageReport> {
	const [report] = (await storage.usage.reports()) ?? [];
	if (!report) throw new Error("expected a usage report");
	return report;
}

function requireLimit(report: UsageReport, id: string): UsageLimit {
	const limit = report.limits.find(candidate => candidate.id === id);
	if (!limit) throw new Error(`expected ${id} limit`);
	return limit;
}

const used = (report: UsageReport, id: string) => requireLimit(report, id).amount.used;

/** Stub the built-in Claude provider with a sequence of results; the last one repeats. */
function stubClaude(...results: (UsageReport | null)[]) {
	let call = 0;
	return vi.spyOn(claude, "fetchUsage").mockImplementation(async () => results[Math.min(call++, results.length - 1)]);
}

const HEADER_RESETS: Record<string, string> = { "5h": "1780405800", "7d": "1780531200", "7d_oi": "1780617600" };

function usageHeaders(fiveHour: string, sevenDay: string, sevenDayModelScoped?: string): Record<string, string> {
	const headers: Record<string, string> = {};
	const utilizations: Record<string, string | undefined> = {
		"5h": fiveHour,
		"7d": sevenDay,
		"7d_oi": sevenDayModelScoped,
	};
	for (const window in utilizations) {
		const utilization = utilizations[window];
		if (utilization === undefined) continue;
		headers[`anthropic-ratelimit-unified-${window}-utilization`] = utilization;
		headers[`anthropic-ratelimit-unified-${window}-reset`] = HEADER_RESETS[window];
		headers[`anthropic-ratelimit-unified-${window}-status`] = "allowed";
	}
	return headers;
}

/** `usageFetch` stub answering every request through `route`. */
function routedFetch(route: (url: URL) => Response): typeof fetch {
	const handler = async (input: string | URL | Request) =>
		route(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url));
	return handler as unknown as typeof fetch;
}

/** Claude-shaped provider with its own cache version; its reports carry `metadata.source`. */
function sourcedProvider(source: string, cacheVersion: number | undefined) {
	const state = { calls: 0 };
	const provider: UsageProvider = {
		...claude,
		cacheVersion,
		async fetchUsage() {
			state.calls += 1;
			return makeReport("a@example.com", { source });
		},
	};
	return { provider, state };
}

const claudeUsageBody = { five_hour: { utilization: 25, resets_at: "2099-09-23T00:00:00Z" } };

describe("AuthStorage usage cache: last-good failure fallback", () => {
	it("backs off after a cold failure, replays cached success, serves last-good through a failure, then retries", async () => {
		const { store, storage } = await setup();
		const fetchSpy = stubClaude(null, makeReport("a@example.com"), null, makeReport("a@example.com"));

		// Cold failure caches null for the backoff window.
		expect(await storage.usage.reports()).toEqual([]);
		expect(await storage.usage.reports()).toEqual([]);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		expireCachePayloads(store);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(42);
		expect(fetchSpy).toHaveBeenCalledTimes(3);

		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(4);
	});

	it.each([
		{ name: "the previous built-in", seededVersion: 2, cacheVersion: claude.cacheVersion },
		{ name: "the built-in when the configured provider declares its own", seededVersion: 3, cacheVersion: 4 },
	])("ignores reports cached under $name cache version", async ({ seededVersion, cacheVersion }) => {
		const { provider, state } = sourcedProvider("fresh", cacheVersion);
		const { store, storage } = await setup({ provider });
		const key = `${seededVersion}:anthropic:default:oauth|account:account-1|email:a@example.com`;
		seedCache(store, key, makeReport("a@example.com"), Date.now() + 60_000);

		expect((await firstReport(storage)).metadata?.source).toBe("fresh");
		expect(state.calls).toBe(1);
	});

	it("keys reports by a runtime usage provider's cache version, not the configured resolver's", async () => {
		const { store, storage } = await setup();
		stubClaude(makeReport("a@example.com", { source: "built-in" }));
		// A second process on the same agent.db, without the extension provider.
		const extensionless = await open(store);
		const override = sourcedProvider("override", 2564);
		storage.usage.setProvider("anthropic", override.provider);

		expect((await firstReport(extensionless)).metadata?.source).toBe("built-in");
		expect((await firstReport(storage)).metadata?.source).toBe("override");
		expect(override.state.calls).toBe(1);

		// Removing the override restores the configured provider's cached rows.
		storage.usage.removeProvider("anthropic");
		await extensionless.usage.reports();
		expect((await firstReport(storage)).metadata?.source).toBe("built-in");
	});

	it("drops cached API-key reports on invalidation and does not replay them as last-good", async () => {
		let calls = 0;
		const provider = fakeProvider("zai", async () =>
			++calls === 1 ? { provider: "zai", fetchedAt: Date.now(), limits: [] } : null,
		);
		const { storage } = await setup({ provider }, [apiKeyRow(1, "zai", "zai-key")]);

		expect(await storage.usage.reports()).toHaveLength(1);
		await storage.usage.invalidate();
		expect(await storage.usage.reports()).toEqual([]);
		expect(calls).toBe(2);
	});
});

describe("AuthStorage usage cache: Claude endpoint", () => {
	it("keeps the last known saved resets when a later reset probe fails", async () => {
		let probeStatus = 200;
		const grant = {
			id: "grant_1",
			label: "Anytime reset",
			resets_left: 1,
			usable_now: true,
			clears: ["five_hour"],
			blocking: [],
		};
		const usageFetch = routedFetch(url => {
			if (url.pathname.endsWith("/profile")) return Response.json({ organization: { uuid: "org_1" } });
			if (!url.searchParams.has("cedar_ember")) return Response.json(claudeUsageBody);
			if (probeStatus !== 200) return Response.json({ error: "rate_limited" }, { status: probeStatus });
			return Response.json({
				...claudeUsageBody,
				cedar_ember: { eligible: true, grants: [grant], next_grant_id: "grant_1" },
			});
		});
		const { store, storage } = await setup({ usageFetch });

		const first = await firstReport(storage);
		expect(first.resetCredits).toMatchObject({ availableCount: 1, nextCreditId: "grant_1" });

		// Anthropic rate-limits `/usage` per source IP; the plain read succeeds while the Cedar probe is refused.
		probeStatus = 429;
		expireCachePayloads(store);
		const second = await firstReport(storage);
		expect(second.fetchedAt).toBeGreaterThanOrEqual(first.fetchedAt);
		expect(second.resetCredits).toMatchObject({ availableCount: 1, nextCreditId: "grant_1" });
	});

	it("waits a minute before re-polling Claude usage after a 429", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		let usageRequests = 0;
		const usageFetch = routedFetch(url => {
			if (url.pathname.endsWith("/usage") && url.search === "") usageRequests += 1;
			if (usageRequests !== 1) return Response.json(claudeUsageBody);
			return Response.json(
				{ error: { type: "rate_limit_error", message: "Rate limited. Please try again later." } },
				{ status: 429, headers: { "retry-after": "0" } },
			);
		});
		const { storage } = await setup({ usageFetch });

		expect(await storage.usage.reports()).toEqual([]);
		now += 30_000;
		expect(await storage.usage.reports()).toEqual([]);
		expect(usageRequests).toBe(1);

		now += 31_000;
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(25);
		expect(usageRequests).toBe(2);
	});

	it("reuses an account's report whether callers pass the API root or its /v1 Messages URL", async () => {
		let usageRequests = 0;
		const usageFetch = routedFetch(() => {
			usageRequests++;
			return Response.json(claudeUsageBody);
		});
		const { store, storage } = await setup({ usageFetch });
		await firstReport(storage);
		const requestsAfterRoot = usageRequests;
		const v1 = await open(store, { usageFetch });
		await v1.usage.reports({ baseUrlResolver: () => "https://api.anthropic.com/v1" });
		expect(usageRequests).toBe(requestsAfterRoot);
	});

	it("holds every account on the endpoint after a 429 for at least its Retry-After", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let limited = true;
		let usageRequests = 0;
		const usageFetch = routedFetch(() => {
			usageRequests++;
			return limited
				? Response.json({ error: { type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "600" } })
				: Response.json(claudeUsageBody);
		});
		const { storage } = await setup({ usageFetch }, [oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]);
		await storage.usage.reports();
		const throttled = usageRequests;
		limited = false;

		// Past each account's own one-minute cooldown, still inside the endpoint's Retry-After.
		now += 120_000;
		await storage.usage.reports();
		expect(usageRequests).toBe(throttled);

		now += 600_000;
		await storage.usage.reports();
		expect(usageRequests).toBeGreaterThan(throttled);
	});
});

/** Anthropic provider whose first `fetchUsage` blocks on `release`; later calls return `later`. */
function gatedProvider(later?: UsageReport) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<UsageReport | null>();
	const state = { calls: 0, active: 0, peak: 0 };
	const provider = fakeProvider("anthropic", async () => {
		state.calls += 1;
		state.active += 1;
		state.peak = Math.max(state.peak, state.active);
		try {
			if (state.calls !== 1 && later) return later;
			started.resolve();
			return await release.promise;
		} finally {
			state.active -= 1;
		}
	});
	return { provider, started, release, state };
}

describe("AuthStorage usage cache: on-demand allowance", () => {
	it("keeps Ultra out of idle polls and inference while reusing one report per account for two minutes", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const provider = googleAiUltraUsageProvider.id;
		const rows = [1, 2].map(id => ({ ...oauthRow(id, `${id}@example.com`), provider }));
		let calls = 0;
		const { storage } = await setup(
			{
				provider: googleAiUltraUsageProvider,
				usageFetch: routedFetch(() => {
					calls++;
					return Response.json({ remainingPercentage: 95 });
				}),
			},
			rows,
		);

		storage.usage.setRefreshInterval(30_000);
		expect(await storage.usage.reports({ background: true })).toEqual([]);
		expect(await storage.keys.get(provider, "session", { modelId: "gemini-4-neon" })).toMatch(/^oat-[12]$/);
		expect(calls).toBe(0);
		const reports = await storage.usage.reports({
			baseUrlResolver: () => "https://generativelanguage.googleapis.com/v1beta",
		});
		expect(reports).toHaveLength(2);
		expect(calls).toBe(2);

		now += 119_999;
		await storage.usage.invalidate();
		expect(await storage.usage.reports({ provider })).toEqual(reports);
		expect(await storage.usage.reports({ background: true })).toEqual(reports);
		expect(calls).toBe(2);

		now += 1;
		await storage.usage.reports({ background: true });
		expect(calls).toBe(2);
		await storage.usage.reports();
		expect(calls).toBe(4);
	});

	it("shares a manual refresh with an ongoing probe but discards a success superseded by a 429", async () => {
		const { provider, started, release, state } = gatedProvider();
		provider.minRefreshIntervalMs = 120_000;
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const { credential } = oauthRow(1, "a@example.com");
		if (credential.type !== "oauth") throw new Error("expected an OAuth login");
		await store.saveOAuth(provider.id, credential);
		const storage = await open(store, { provider });
		const credentialId = store.listAuthCredentials(provider.id)[0].id;

		const pending = storage.usage.reports();
		await started.promise;
		await storage.usage.invalidate(provider.id);
		const report = makeReport("a@example.com");
		release.resolve(report);
		expect(await pending).toEqual([withCredentialId(report, credentialId)]);
		expect(state.calls).toBe(1);

		storage.blocks.upsert({
			credentialId,
			providerKey: "anthropic:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + 60_000,
		});
		await storage.usage.invalidate();
		expect(await storage.usage.reports()).toEqual([]);
		expect(state.calls).toBe(1);
	});
});

describe("AuthStorage usage cache: explicit invalidation", () => {
	it("preserves failed-probe cooldown across repeated invalidation and storage recreation", async () => {
		let calls = 0;
		const recovered = makeReport("a@example.com");
		const provider = fakeProvider("anthropic", async () => (++calls === 1 ? null : recovered));
		const { store, storage: first } = await setup({ provider });

		expect(await first.usage.reports()).toEqual([]);
		await first.usage.invalidate("anthropic");
		expect(await first.usage.reports()).toEqual([]);
		close(first);
		const storage = await open(store, { provider });
		await storage.usage.invalidate("anthropic");
		expect(await storage.usage.reports()).toEqual([]);
		expect(calls).toBe(1);

		expireCachePayloads(store);
		expect(await storage.usage.reports()).toEqual([withCredentialId(recovered)]);
		expect(calls).toBe(2);
	});

	/** A provider that refuses every token but `token`, and counts the probes each token got. */
	function refusingAllBut(token: string) {
		const probes: string[] = [];
		const provider = fakeProvider("anthropic", async params => {
			const sent = params.credential.accessToken ?? "";
			probes.push(sent);
			if (sent !== token) throw new ProviderHttpError("forbidden", 403);
			return makeReport(params.credential.email ?? "");
		});
		return { provider, probesOf: (sent: string) => probes.filter(probe => probe === sent).length };
	}

	it.each([
		[0, 60],
		[0.5, 67.5],
	])("asks a rejected login again after an hour, never sooner (jitter %d: %d minutes)", async (jitter, minutes) => {
		const start = 1_800_000_000_000;
		let now = start;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		vi.spyOn(Math, "random").mockReturnValue(jitter);
		const { provider, probesOf } = refusingAllBut("oat-1");
		const rows = [1, 2].map(id => oauthRow(id, `${id}@example.com`, now + 7 * 86_400_000));
		const { storage } = await setup({ provider }, rows);

		// Five-minute polls: the working login refreshes, the refused one is asked once.
		for (let poll = 0; poll < 7; poll++) {
			expect(await storage.usage.reports()).toHaveLength(1);
			now += 5 * 60_000;
		}
		expect(probesOf("oat-1")).toBeGreaterThan(3);
		expect(probesOf("oat-2")).toBe(1);
		expect(storage.usage.authRejection("anthropic", 2)).toBe(403);

		now = start + minutes * 60_000 - 1;
		await storage.usage.reports();
		expect(probesOf("oat-2")).toBe(1);
		now += 1;
		await storage.usage.reports();
		expect(probesOf("oat-2")).toBe(2);
	});

	it("asks a re-login at once, however late in the old token's cooldown", async () => {
		const start = 1_800_000_000_000;
		let now = start;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		// The old token is held for 67.5 minutes.
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const { provider, probesOf } = refusingAllBut("oat-1");
		const rows = [1, 2].map(id => oauthRow(id, `${id}@example.com`, now + 7 * 86_400_000));
		const { storage } = await setup({ provider }, rows);
		expect(await storage.usage.reports()).toHaveLength(1);

		// Minute 65 (final five minutes of the 67.5-minute hold): a new token for the same account, which is refused too.
		now = start + 65 * 60_000;
		const relogin = rows[1].credential;
		if (relogin.type !== "oauth") throw new Error("expected an OAuth login");
		relogin.access = "oat-2b";
		await storage.credentials.reload();
		await storage.usage.reports();
		expect(probesOf("oat-2b")).toBe(1);
		// Its own cooldown starts now, so the old token's expiry does not release it.
		now = start + 70 * 60_000;
		await storage.usage.reports();
		expect(probesOf("oat-2b")).toBe(1);
	});

	it("stops reporting a rejection once a re-login is accepted", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const probes: string[] = [];
		const provider = fakeProvider("anthropic", async params => {
			const token = params.credential.accessToken ?? "";
			probes.push(token);
			if (token === "oat-2") throw new ProviderHttpError("forbidden", 403);
			return makeReport(params.credential.email ?? "");
		});
		const rows = [1, 2].map(id => oauthRow(id, `${id}@example.com`, now + 7 * 86_400_000));
		const { storage } = await setup({ provider }, rows);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(storage.usage.authRejection("anthropic", 2)).toBe(403);

		now += 35 * 60_000;
		const relogin = rows[1].credential;
		if (relogin.type !== "oauth") throw new Error("expected an OAuth login");
		relogin.access = "oat-2b";
		await storage.credentials.reload();
		expect(await storage.usage.reports()).toHaveLength(2);
		expect(probes.filter(probe => probe === "oat-2b")).toHaveLength(1);
		expect(storage.usage.authRejection("anthropic", 2)).toBeUndefined();
	});

	it("holds the token a probe refreshed to when that token is the one refused", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const { provider, probesOf } = refusingAllBut("none");
		// The login expires within the refresh skew, so the probe refreshes it first.
		const { storage } = await setup(
			{
				provider,
				refreshOAuthCredential: async () => ({
					access: "oat-1b",
					refresh: "refresh-1b",
					expires: now + 7 * 86_400_000,
				}),
			},
			[oauthRow(1, "a@example.com", now + 1_000)],
		);
		await storage.usage.reports();
		expect(probesOf("oat-1b")).toBe(1);

		// The stored login now carries the refused token: it is not a replacement.
		now += 5 * 60_000;
		await storage.usage.reports();
		expect(probesOf("oat-1b")).toBe(1);
		expect(probesOf("oat-1")).toBe(0);
	});

	/** Storage over `rows` whose store deletes by prefix (SQLite) or clears key by key. */
	async function openOver(sqlite: boolean, provider: UsageProvider, rows: StoredAuthCredential[]) {
		if (!sqlite) return (await setup({ provider }, rows)).storage;
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		for (const { credential } of rows) {
			if (credential.type !== "oauth") throw new Error("expected an OAuth login");
			await store.saveOAuth(provider.id, credential);
		}
		return open(store, { provider });
	}

	describe.each([
		["a store that deletes by prefix", true],
		["a store that clears key by key", false],
	])("while a 429 holds the endpoint (%s)", (_name, sqlite) => {
		it("keeps a report through invalidation, then probes once the hold ends", async () => {
			let now = 1_800_000_000_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			let calls = 0;
			const provider = fakeProvider("anthropic", async (_params, ctx) => {
				if (++calls !== 2) return makeReport("a@example.com");
				ctx.onRateLimit?.("3600");
				return null;
			});
			const storage = await openOver(sqlite, provider, [oauthRow(1, "a@example.com", now + 86_400_000)]);

			const first = await storage.usage.reports();
			expect(first).toHaveLength(1);
			// The report goes stale and its refresh is rate limited for an hour.
			now += 10 * 60_000;
			expect(await storage.usage.reports()).toEqual(first);
			expect(calls).toBe(2);

			// A refresh inside the hold cannot probe, so it leaves the report alone.
			await storage.usage.invalidate();
			expect(await storage.usage.reports()).toEqual(first);
			await storage.usage.invalidate(provider.id);
			expect(await storage.usage.reports()).toEqual(first);
			expect(calls).toBe(2);

			// Once the hold ends the next read probes again.
			now += 3_600_000;
			const fresh = await storage.usage.reports();
			expect(calls).toBe(3);
			expect(fresh?.[0]?.fetchedAt).toBe(now);
		});

		it("does not replay the kept report when the probe after the hold fails", async () => {
			let now = 1_800_000_000_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			let calls = 0;
			const provider = fakeProvider("anthropic", async (_params, ctx) => {
				if (++calls === 1) return makeReport("a@example.com");
				if (calls === 2) ctx.onRateLimit?.("3600");
				return null;
			});
			const storage = await openOver(sqlite, provider, [oauthRow(1, "a@example.com", now + 86_400_000)]);
			const first = await storage.usage.reports();
			now += 10 * 60_000;
			await storage.usage.reports();
			await storage.usage.invalidate();
			expect(await storage.usage.reports()).toEqual(first);

			now += 3_600_000;
			expect(await storage.usage.reports()).toEqual([]);
			expect(calls).toBe(3);
			// The failure cooldown that follows has nothing to fall back on either.
			expect(await storage.usage.reports()).toEqual([]);
			expect(calls).toBe(3);
		});

		it("with polling off, keeps the refresh owed until the hold ends", async () => {
			let now = 1_800_000_000_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			let calls = 0;
			const provider = fakeProvider("anthropic", async (_params, ctx) => {
				if (++calls !== 2) return makeReport("a@example.com");
				ctx.onRateLimit?.("3600");
				return null;
			});
			const storage = await openOver(sqlite, provider, [oauthRow(1, "a@example.com", now + 86_400_000)]);
			const first = await storage.usage.reports();
			now += 10 * 60_000;
			await storage.usage.reports();
			expect(calls).toBe(2);

			storage.usage.setRefreshInterval(null);
			// Past the failed probe's own cooldown, so the kept report reads as stale.
			now += 60_000;
			await storage.usage.invalidate();
			// Reads inside the hold cannot probe and must not use up the refresh.
			expect(await storage.usage.reports()).toEqual(first);
			expect(await storage.usage.reports()).toEqual(first);
			expect(calls).toBe(2);

			now += 3_600_000;
			const fresh = await storage.usage.reports();
			expect(calls).toBe(3);
			expect(fresh?.[0]?.fetchedAt).toBe(now);
		});

		it("refreshes an account whose report was still fresh when the hold began", async () => {
			let now = 1_800_000_000_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			const calls: Record<string, number> = { "a@example.com": 0, "b@example.com": 0 };
			let limited = false;
			const provider = fakeProvider("anthropic", async (params, ctx) => {
				const email = params.credential.email ?? "";
				calls[email] += 1;
				if (limited) {
					ctx.onRateLimit?.("60");
					return null;
				}
				// B asks to be polled less often, so its report outlives A's.
				return makeReport(email, email === "b@example.com" ? { pollAfterMs: 8 * 60_000 } : {});
			});
			const storage = await openOver(sqlite, provider, [
				oauthRow(1, "a@example.com", now + 86_400_000),
				oauthRow(2, "b@example.com", now + 86_400_000),
			]);
			const first = await storage.usage.reports();
			expect(first).toHaveLength(2);

			// A is stale and gets a one-minute hold; B is fresh for two more minutes.
			now += 6 * 60_000;
			limited = true;
			expect(await storage.usage.reports()).toEqual(first);
			expect(calls).toEqual({ "a@example.com": 2, "b@example.com": 1 });
			limited = false;

			await storage.usage.invalidate();
			expect(await storage.usage.reports()).toEqual(first);
			expect(calls).toEqual({ "a@example.com": 2, "b@example.com": 1 });

			// The hold is over while B's report has not expired: both are refreshed.
			now += 61_000;
			const fresh = await storage.usage.reports();
			expect(calls).toEqual({ "a@example.com": 3, "b@example.com": 2 });
			expect(fresh?.map(report => report.fetchedAt)).toEqual([now, now]);
		});

		it("keeps a report cached under a configured base URL", async () => {
			let now = 1_800_000_000_000;
			vi.spyOn(Date, "now").mockImplementation(() => now);
			let calls = 0;
			const provider = fakeProvider("anthropic", async (_params, ctx) => {
				if (++calls !== 2) return makeReport("a@example.com");
				ctx.onRateLimit?.("3600");
				return null;
			});
			const storage = await openOver(sqlite, provider, [oauthRow(1, "a@example.com", now + 86_400_000)]);
			const options = { baseUrlResolver: () => "https://gateway.example:8443" };
			const first = await storage.usage.reports(options);
			expect(first).toHaveLength(1);
			now += 10 * 60_000;
			await storage.usage.reports(options);
			expect(calls).toBe(2);

			await storage.usage.invalidate();
			expect(await storage.usage.reports(options)).toEqual(first);
			expect(calls).toBe(2);
		});
	});

	it("drops the reports of an endpoint that shares a held endpoint's host", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let limited = false;
		let calls = 0;
		const provider = fakeProvider("anthropic", async (_params, ctx) => {
			calls += 1;
			if (!limited) return makeReport("a@example.com");
			ctx.onRateLimit?.("3600");
			return null;
		});
		const storage = await openOver(true, provider, [oauthRow(1, "a@example.com", now + 86_400_000)]);
		const host = { baseUrlResolver: () => "https://gateway.example" };
		const port = { baseUrlResolver: () => "https://gateway.example:8443" };
		await storage.usage.reports(host);
		await storage.usage.reports(port);
		now += 10 * 60_000;
		limited = true;
		await storage.usage.reports(host);
		limited = false;
		expect(calls).toBe(3);

		// Only the bare host is held; the other endpoint is refreshed as asked.
		await storage.usage.invalidate();
		const fresh = await storage.usage.reports(port);
		expect(calls).toBe(4);
		expect(fresh?.[0]?.fetchedAt).toBe(now);
	});

	it("leaves a held endpoint's report rows unwritten, so a concurrent reset is not undone", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let calls = 0;
		const provider = fakeProvider("anthropic", async (_params, ctx) => {
			if (++calls !== 2) return makeReport("a@example.com");
			ctx.onRateLimit?.("3600");
			return null;
		});
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const { credential } = oauthRow(1, "a@example.com", now + 86_400_000);
		if (credential.type !== "oauth") throw new Error("expected an OAuth login");
		await store.saveOAuth(provider.id, credential);
		const storage = await open(store, { provider });
		await storage.usage.reports();
		now += 10 * 60_000;
		await storage.usage.reports();

		const written = vi.spyOn(store, "setCache");
		await storage.usage.invalidate();
		expect(written.mock.calls.map(([key]) => key).filter(key => key.startsWith("usage_cache:report:"))).toEqual([]);
	});

	it("retains a referenced row's auth rejection across storage recreation until the failed probe recovers", async () => {
		let rejecting = true;
		let calls = 0;
		const provider = fakeProvider("opencode-go", async params => {
			calls++;
			if (rejecting && params.credential.apiKey === "resolved-4") throw new ProviderHttpError("revoked", 403);
			return { provider: params.provider, fetchedAt: Date.now(), limits: [] };
		});
		const options = {
			provider,
			configValueResolver: async (ref: string) => (ref === "!read-key" ? "resolved-4" : "resolved-5"),
		};
		const rows = [apiKeyRow(4, "opencode-go", "!read-key"), apiKeyRow(5, "opencode-go", "OTHER_KEY")];
		const { store, storage: first } = await setup(options, rows);
		let storage = first;
		const poll = () => storage.usage.reports({ provider: "opencode-go" });

		expect(await poll()).toHaveLength(1);
		expect(storage.usage.authRejection("opencode-go", 4)).toBe(403);
		expect(storage.usage.authRejection("opencode-go", 5)).toBeUndefined();
		close(storage);

		storage = await open(store, options);
		rejecting = false;
		expect(await poll()).toHaveLength(1);
		expect(calls).toBe(2);
		expect(storage.usage.authRejection("opencode-go", 4)).toBe(403);
		expireCachePayloads(store);
		await poll();
		expect(calls).toBe(4);
		expect(storage.usage.authRejection("opencode-go", 4)).toBeUndefined();
	});

	it("shares an in-flight failure across invalidation and concurrent usage consumers", async () => {
		const { provider, started, release, state } = gatedProvider();
		const { storage } = await setup({ provider });

		const initial = storage.usage.reports();
		await started.promise;
		await storage.usage.invalidate("anthropic");
		const refreshed = storage.usage.reports();
		await storage.usage.invalidate("anthropic");
		const peer = storage.usage.reports();
		release.resolve(null);

		expect(await Promise.all([initial, refreshed, peer])).toEqual([[], [], []]);
		await storage.usage.invalidate("anthropic");
		expect(await storage.usage.reports()).toEqual([]);
		expect(state.calls).toBe(1);
	});

	it("replaces an invalidated in-flight success with one shared fresh probe", async () => {
		const stale = makeReport("a@example.com");
		const fresh: UsageReport = { ...stale, fetchedAt: stale.fetchedAt + 1, limits: [claudeLimit("5h", 0)] };
		const { provider, started, release, state } = gatedProvider(fresh);
		const { storage } = await setup({ provider });

		const initial = storage.usage.reports();
		await started.promise;
		await storage.usage.invalidate("anthropic");
		const refreshed = storage.usage.reports();
		const peer = storage.usage.reports();
		release.resolve(stale);

		const tagged = withCredentialId(fresh);
		expect(await Promise.all([initial, refreshed, peer])).toEqual([[tagged], [tagged], [tagged]]);
		expect(await storage.usage.reports()).toEqual([tagged]);
		expect(state.calls).toBe(2);
		expect(state.peak).toBe(1);
	});

	it("answers an in-flight probe that races a block write without probing again", async () => {
		const { provider, started, release, state } = gatedProvider();
		const { store, storage } = await setup({ provider });
		store.upsertCredentialBlock = () => {};
		const report = makeReport("a@example.com");

		const pending = storage.usage.reports();
		await started.promise;
		// 429s write blocks while sessions poll; that must not multiply requests to a per-IP rate-limited endpoint.
		storage.blocks.upsert({
			credentialId: 1,
			providerKey: "anthropic:oauth",
			blockScope: "tier:fable",
			blockedUntilMs: Date.now() + 60_000,
		});
		await storage.usage.invalidate("openai-codex");
		release.resolve(report);

		expect(await pending).toEqual([withCredentialId(report)]);
		expect(state.calls).toBe(1);
	});

	it("serializes a persisted Codex refresh and returns an upgraded plan", async () => {
		const accounts = ["account-1", "account-2"];
		const rows = [1, 2].map(id => ({ ...oauthRow(id, `${id}@example.com`), provider: "openai-codex" }));
		let upgraded = false;
		const gates = accounts.map(() => ({ started: Promise.withResolvers(), release: Promise.withResolvers() }));
		const startedAccounts: string[] = [];
		const provider = fakeProvider("openai-codex", async params => {
			const accountId = params.credential.accountId ?? "";
			if (upgraded) {
				startedAccounts.push(accountId);
				const gate = gates[accounts.indexOf(accountId)];
				gate.started.resolve();
				await gate.release.promise;
			}
			const planType = upgraded && accountId === "account-2" ? "pro" : "free";
			return { provider: "openai-codex", fetchedAt: Date.now(), limits: [], metadata: { accountId, planType } };
		});
		const { store, storage: initial } = await setup({ provider }, rows);
		expect(await initial.usage.reports()).toHaveLength(2);
		await initial.usage.invalidate();
		close(initial);

		upgraded = true;
		const storage = await open(store, { provider });
		const refresh = storage.usage.reports();
		for (const [index, gate] of gates.entries()) {
			await gate.started.promise;
			expect(startedAccounts).toEqual(accounts.slice(0, index + 1));
			gate.release.resolve();
		}

		const reports = (await refresh) ?? [];
		expect(reports.find(report => report.metadata?.accountId === "account-2")?.metadata?.planType).toBe("pro");
	});
});

describe("AuthStorage usage cache: provider failure policy", () => {
	it("drops stale QwenCloud quota after the optional console session expires", async () => {
		const key = serializeAlibabaTokenPlanCredential("sk-sp-test", "session_id=test");
		let usageCalls = 0;
		const quota = {
			per5HourPercentage: 0.25,
			per5HourResetTime: 1_800_000_000_000,
			per1WeekPercentage: 0.5,
			per1WeekResetTime: 1_800_100_000_000,
		};
		const usageFetch = routedFetch(url => {
			if (url.pathname.endsWith("/tool/user/info.json"))
				return Response.json({ code: "200", data: { secToken: "sec-token" } });
			usageCalls++;
			return usageCalls === 1
				? Response.json({ data: { DataV2: { data: { data: quota } } } })
				: Response.json({ code: "ConsoleNeedLogin", message: "You need to log in.", successResponse: false });
		});
		const rows = [apiKeyRow(1, "alibaba-token-plan", key)];
		const { store, storage } = await setup({ usageFetch, provider: alibabaTokenPlanUsageProvider }, rows);

		expect(await storage.usage.reports()).toHaveLength(1);
		expireCachePayloads(store);
		expect(await storage.usage.reports()).toEqual([]);
		expect(usageCalls).toBe(2);
	});

	it("expires per-credential reports in the last quarter of the refresh interval so refreshes decorrelate", async () => {
		const { store, storage } = await setup({}, [oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]);
		vi.spyOn(claude, "fetchUsage").mockImplementation(async params => makeReport(params.credential.email ?? ""));
		storage.usage.setRefreshInterval(60_000);

		const before = Date.now();
		await storage.usage.reports();

		// The store TTL is the 24h durable-retention floor; the jittered freshness TTL lives in the payload.
		const freshExpiries = [...store.cache.values()].map(entry => JSON.parse(entry.value).expiresAt);
		expect(freshExpiries.length).toBeGreaterThanOrEqual(2);
		const after = Date.now();
		for (const expiry of freshExpiries) {
			expect(expiry - before).toBeGreaterThanOrEqual(45_000);
			expect(expiry - after).toBeLessThanOrEqual(60_000);
		}
	});

	it("with polling off, serves the last known report and fetches only on an explicit invalidation", async () => {
		const { store, storage } = await setup();
		const fetchSpy = stubClaude(makeReport("a@example.com"), makeReport("a@example.com"));

		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		storage.usage.setRefreshInterval(null);
		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		await storage.usage.invalidate("anthropic");
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		// One probe per refresh: the next stale read stays on the cache.
		expireCachePayloads(store);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("with polling off, re-probes a report whose exhausted window has reset", async () => {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const exhausted: UsageReport = {
			...makeReport("a@example.com"),
			limits: [
				{
					...claudeLimit("5h", 100),
					status: "exhausted",
					window: { id: "5h", label: "5 Hour", resetsAt: now + 60_000 },
				},
			],
		};
		const { store, storage } = await setup();
		const fetchSpy = stubClaude(exhausted, makeReport("a@example.com"));
		storage.usage.setRefreshInterval(null);

		await storage.usage.invalidate("anthropic");
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(100);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		expireCachePayloads(store);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(100);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		now += 120_000;
		expireCachePayloads(store);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(42);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("refetches a report cached under a longer interval once the interval shrinks", async () => {
		const { storage } = await setup();
		const fetchSpy = stubClaude(makeReport("a@example.com"));

		await storage.usage.reports();
		await storage.usage.reports();
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		storage.usage.setRefreshInterval(30_000);
		await storage.usage.reports();
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});
});

describe("AuthStorage usage cache: header ingestion", () => {
	it("shows Stencil response gauges without delaying revalidation or polling before Cloud's hint", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const provider = stencilUsageProvider.id;
		const origin = "https://cloud.example.test";
		let calls = 0;
		const { storage } = await setup(
			{
				provider: stencilUsageProvider,
				usageFetch: routedFetch(() => {
					if (++calls > 1) return new Response(null, { status: 304, headers: { etag: '"usage"' } });
					return Response.json(
						{
							plan: { status: "active", name: "omp pass Pro" },
							windows: {
								rolling5h: { usedFraction: 0.25 },
								weekly7d: { usedFraction: 0.1 },
							},
							pollAfter: 90,
						},
						{ headers: { etag: '"usage"' } },
					);
				}),
			},
			[{ ...oauthRow(1, "stencil@example.com"), provider }],
		);

		const poll = () => storage.usage.reports({ provider, baseUrlResolver: () => `${origin}/v1` });
		storage.usage.setRefreshInterval(30_000);
		expect((await poll())?.[0].limits.map(limit => limit.amount.used)).toEqual([25, 10]);

		clock.mockReturnValue(start + 20_000);
		await storage.usage.invalidate(provider);
		await poll();
		expect(calls).toBe(1);

		clock.mockReturnValue(start + 89_999);
		expect(
			storage.usage.ingestHeaders(
				provider,
				{ "stencil-limit-5h-used": "0.5", "stencil-limit-5h-reset": "1900000000" },
				{ baseUrl: origin, responseStatus: 200 },
			),
		).toBe(true);
		const [passive] = (await poll()) ?? [];
		expect(passive?.limits.map(limit => limit.amount.used)).toEqual([50, 10]);
		expect(passive?.metadata?.subscriptionPlan).toBe("omp pass Pro");
		expect(calls).toBe(1);

		clock.mockReturnValue(start + 90_000);
		const [revalidated] = (await poll()) ?? [];
		expect(calls).toBe(2);
		expect(revalidated?.limits.map(limit => limit.amount.used)).toEqual([50, 10]);
		clock.mockReturnValue(start + 120_000);
		await poll();
		expect(calls).toBe(2);
	});

	/** Storage bound to session "s" with a controllable clock (`at(offsetMs)`). */
	async function setupHeaders() {
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		const { store, storage } = await setup();
		const ingest = (fiveHour: string, sevenDay: string, sevenDayModelScoped?: string) =>
			storage.usage.ingestHeaders("anthropic", usageHeaders(fiveHour, sevenDay, sevenDayModelScoped), {
				sessionId: "s",
			});
		const at = (offsetMs: number) => now.mockReturnValue(start + offsetMs);
		await storage.keys.get("anthropic", "s");
		return { store, storage, ingest, at };
	}

	it("throttles repeated cold header ingestion without suppressing the first full fetch", async () => {
		const { storage, ingest, at } = await setupHeaders();
		const fetchSpy = stubClaude(makeTieredReport());

		expect(ingest("0.02", "0.3")).toBe(true);
		expect(ingest("0.05", "0.6")).toBe(false);
		at(60_001);
		expect(ingest("0.05", "0.6")).toBe(true);

		const report = await firstReport(storage);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(report.metadata).toMatchObject({ email: "a@example.com", accountId: "account-a@example.com" });
		expect(report.metadata?.source).toBeUndefined();
		expect(used(report, "anthropic:7d:opus")).toBe(12);
		expect(used(report, "anthropic:extra")).toBe(12.34);
	});

	it("merges credential metadata into legacy header entries and keeps a failed-fetch cooldown across exhausted headers", async () => {
		const { store, storage, ingest, at } = await setupHeaders();
		const fetchSpy = stubClaude(null);
		expect(ingest("0.02", "0.3")).toBe(true);

		// Simulate a legacy header entry written without credential metadata.
		for (const [key, entry] of store.cache) {
			const payload = JSON.parse(entry.value) as { value?: UsageReport | null };
			if (payload.value?.metadata?.source !== "ratelimit-headers") continue;
			payload.value.metadata = { source: "ratelimit-headers" };
			store.cache.set(key, { value: JSON.stringify(payload), expiresAtSec: entry.expiresAtSec });
		}

		at(60_001);
		expect(ingest("0.05", "0.6")).toBe(true);
		const report = await firstReport(storage);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(report.metadata).toMatchObject({
			source: "ratelimit-headers",
			email: "a@example.com",
			accountId: "account-1",
		});
		expect(used(report, "anthropic:5h")).toBe(5);

		// Exhausted headers bypass the ingestion throttle but must not clear the failed-fetch cooldown.
		at(61_001);
		expect(ingest("1", "0.3")).toBe(true);
		expect(used(await firstReport(storage), "anthropic:5h")).toBe(100);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		at(135_002);
		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("merges header windows onto the last real report without sliding its refresh deadline", async () => {
		const { storage, ingest, at } = await setupHeaders();
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const realReport = makeTieredReport(12.34);
		const fetchSpy = stubClaude(realReport, makeTieredReport(56.78));

		expect(used(await firstReport(storage), "anthropic:7d:fable")).toBe(11);
		at(60_000);
		const ingestedAt = Date.now();
		expect(ingest("0.05", "0.9", "0.61")).toBe(true);

		const merged = await firstReport(storage);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(merged.fetchedAt).toBeGreaterThan(realReport.fetchedAt);
		expect(merged.metadata).toMatchObject({ email: "a@example.com", accountId: "account-a@example.com" });
		expect(merged.metadata?.headersUpdatedAt).toBeGreaterThanOrEqual(ingestedAt);
		expect(merged.metadata?.source).toBeUndefined();
		expect(used(merged, "anthropic:5h")).toBe(5);
		expect(used(merged, "anthropic:7d")).toBe(90);
		expect(used(merged, "anthropic:7d:opus")).toBe(12);

		expect(merged.limits.filter(limit => limit.id === "anthropic:7d:fable")).toHaveLength(1);
		const fable = requireLimit(merged, "anthropic:7d:fable");
		expect(fable).toMatchObject({
			label: "Claude 7 Day (Fable)",
			scope: { provider: "anthropic", windowId: "7d", tier: "fable" },
			window: { resetsAt: 1780617600 * 1000 },
			amount: {
				used: expect.closeTo(61),
				usedFraction: expect.closeTo(0.61),
				remainingFraction: expect.closeTo(0.39),
			},
		});
		expect(fable.scope.shared).toBeUndefined();

		for (const [offset, fiveHour, sevenDay] of [
			[120_000, "0.06", "0.61"],
			[240_000, "0.07", "0.62"],
		] as const) {
			at(offset);
			expect(ingest(fiveHour, sevenDay)).toBe(true);
		}

		// Math.random 0.5: the report expires at 87.5% of the 5 minute interval.
		at(262_499);
		expect(used(await firstReport(storage), "anthropic:extra")).toBe(12.34);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		at(376_000);
		expect(used(await firstReport(storage), "anthropic:extra")).toBe(56.78);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("credits headers to the credential that signed the request, not the session's current pin", async () => {
		const orgRow = (id: number, org: string): StoredAuthCredential => ({
			id,
			provider: "anthropic",
			credential: {
				type: "oauth",
				access: `oat-${id}`,
				refresh: `refresh-${id}`,
				expires: Date.now() + 3_600_000,
				email: "same@example.com",
				orgId: org,
				orgName: `Org ${org}`,
			},
			disabledCause: null,
		});
		const { storage } = await setup({}, [orgRow(1, "a"), orgRow(2, "b")]);
		stubClaude(null);
		await storage.keys.get("anthropic", "s");

		// Both responses land while the session is pinned to one credential.
		const ingest = (credentialId: number, fiveHour: string) =>
			storage.usage.ingestHeaders("anthropic", usageHeaders(fiveHour, "0.3"), { sessionId: "s", credentialId });
		expect(ingest(1, "0.81")).toBe(true);
		expect(ingest(2, "0.08")).toBe(true);

		const reports = (await storage.usage.reports()) ?? [];
		const byOrg = new Map(reports.map(report => [report.metadata?.orgId, used(report, "anthropic:5h")]));
		expect(byOrg).toEqual(
			new Map([
				["a", 81],
				["b", 8],
			]),
		);
	});
});

describe("AuthStorage usage cache: terminal refresh failure", () => {
	const definitive = "OAuth refresh failed: 400 invalid_grant: refresh token revoked";
	const failRefresh = (message: string) => async () => {
		throw new Error(message);
	};

	// Usage polling is advisory: refresh failure must not disable a credential whose access token still works,
	// including on SQLite, which serializes refreshes through durable leases.
	const freshRow = () => oauthRow(1, "a@example.com", Date.now() + 30_000);
	it.each([
		{ kind: "in-memory", createStore: async () => makeStore([freshRow()]) },
		{
			kind: "leased SQLite",
			createStore: async () => {
				const store = new SqliteAuthCredentialStore(new Database(":memory:"));
				const { credential } = freshRow();
				if (credential.type === "oauth") await store.saveOAuth("anthropic", credential);
				return store;
			},
		},
	])("keeps a $kind credential and probes with its current access on invalid_grant", async ({ createStore }) => {
		const store = await createStore();
		let refreshCalls = 0;
		const storage = await open(store, {
			refreshOAuthCredential: async () => {
				refreshCalls += 1;
				throw new Error(definitive);
			},
		});
		const onDisabled = vi.fn();
		storage.credentials.onDisabled(onDisabled);
		const fetchSpy = stubClaude(makeReport("a@example.com"));

		expect(await storage.usage.reports()).toHaveLength(1);
		expect(refreshCalls).toBe(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy.mock.calls[0]?.[0].credential.accessToken).toBe("oat-1");
		expect(onDisabled).not.toHaveBeenCalled();
		const rows = store.listAuthCredentials("anthropic");
		expect(rows.map(row => row.credential)).toMatchObject([{ type: "oauth", refresh: "refresh-1" }]);
	});

	it.each([
		{ kind: "a definitive", error: definitive, keepsLastGood: false },
		{ kind: "a transient", error: "fetch failed: connect ECONNREFUSED 1.2.3.4:443", keepsLastGood: true },
	])("expired token + $kind refresh failure: keepsLastGood=$keepsLastGood", async ({ error, keepsLastGood }) => {
		const row = oauthRow(3, "expired@example.com", Date.now() - 1000);
		const { store, storage } = await setup({ refreshOAuthCredential: failRefresh(error) }, [row]);
		const key = "3:anthropic:default:oauth|account:account-3|email:expired@example.com";
		seedCache(store, key, makeReport("expired@example.com"), 1);
		const fetchSpy = stubClaude(null);

		const reports = (await storage.usage.reports()) ?? [];
		expect(reports.map(report => report.metadata?.email)).toEqual(keepsLastGood ? ["expired@example.com"] : []);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(row.disabledCause).toBeNull();
		if (!keepsLastGood)
			expect(JSON.parse(store.cache.get(`usage_cache:report:${key}`)?.value ?? "{}").value).toBeNull();
	});
});

describe("AuthStorage usage cache: cache identity", () => {
	it("keeps the cache entry across a token rotation for an org-only credential", async () => {
		// Without accountId/email the identity must key off the org, not a token
		// hash, or every OAuth refresh would churn the cache key.
		const credential: AuthCredential = {
			type: "oauth",
			access: "oat-initial",
			refresh: "refresh-initial",
			expires: Date.now() + 3_600_000,
			orgId: "org-team-1111",
		};
		const row: StoredAuthCredential = { id: 1, provider: "anthropic", credential, disabledCause: null };
		const { store, storage } = await setup({}, [row]);
		const fetchSpy = stubClaude(makeReport("org-only"));
		const reportKeys = () => [...store.cache.keys()].filter(key => key.startsWith("usage_cache:report:"));

		expect(await storage.usage.reports()).toHaveLength(1);
		const keysBefore = reportKeys();
		expect(keysBefore).toHaveLength(1);
		expect(keysBefore[0]).toContain("org:org-team-1111");
		expect(keysBefore[0]).not.toContain("secret:");

		row.credential = { ...credential, access: "oat-rotated", refresh: "refresh-rotated" };
		await storage.credentials.reload();

		expect(await storage.usage.reports()).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(reportKeys()).toEqual(keysBefore);
	});

	it("isolates usage caches across organizations and residency", () => {
		const credential = {
			type: "oauth" as const,
			accessToken: "token",
			accountId: "user",
			orgId: "org-a",
			region: "global",
		};
		const key = usageCacheIdentity(credential);
		expect(key).toBe(usageCacheIdentity({ ...credential, accessToken: "refreshed" }));
		expect(key).not.toBe(usageCacheIdentity({ ...credential, orgId: "org-b" }));
		expect(key).not.toBe(usageCacheIdentity({ ...credential, region: "eu" }));
	});
});

describe("AuthStorage usage cache: runtime usage provider registration", () => {
	const noResolver = { usageProviderResolver: () => undefined };
	const extensionRows = () => [{ ...oauthRow(1, "a@example.com"), provider: "anthropic-2" }];

	function extensionProvider(counter: { calls: number }): UsageProvider {
		return fakeProvider("anthropic-2", async () => {
			counter.calls += 1;
			return { ...makeReport("a@example.com"), provider: "anthropic-2" };
		});
	}

	it("keeps a gateway config key out of a fixed public adapter but supplies the registered gateway adapter", async () => {
		const route = vi.fn(() => new Response("{}"));
		const { storage } = await setup({ usageFetch: routedFetch(route), usageProviderResolver: undefined }, []);
		const options = { provider: "synthetic", baseUrlResolver: () => "https://gateway.example/v1" };
		storage.keys.setConfig("synthetic", "private-gateway-key");
		expect(await storage.usage.reports(options)).toEqual([]);
		expect(route).not.toHaveBeenCalled();

		const adapter = fakeProvider("synthetic", async params => {
			expect(params.baseUrl).toBe(options.baseUrlResolver());
			expect(params.credential.apiKey).toBe("private-gateway-key");
			return { provider: params.provider, fetchedAt: Date.now(), limits: [] };
		});
		storage.usage.replaceConfiguredProviders(new Map([["synthetic", adapter]]));
		expect(await storage.usage.reports(options)).toHaveLength(1);
	});

	it("refetches when an extension replaces its adapter but shares cached reports with another process", async () => {
		const counters = [{ calls: 0 }, { calls: 0 }, { calls: 0 }];
		const { store, storage: first } = await setup(noResolver, extensionRows());
		first.usage.setProvider("anthropic-2", extensionProvider(counters[0]));
		expect(await first.usage.reports()).toHaveLength(1);
		first.usage.setProvider("anthropic-2", extensionProvider(counters[1]));
		expect(await first.usage.reports()).toHaveLength(1);
		close(first);

		// Another process registering the provider (with no other adapter) reuses the cached report.
		const second = await open(store, noResolver);
		second.usage.setProvider("anthropic-2", extensionProvider(counters[2]));
		expect(await second.usage.reports()).toHaveLength(1);
		expect(counters.map(counter => counter.calls)).toEqual([1, 1, 0]);

		await second.usage.invalidate("anthropic-2");
		expect(await second.usage.reports()).toHaveLength(1);
		expect(counters[2].calls).toBe(1);
	});
});
