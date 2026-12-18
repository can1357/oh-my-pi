import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type ApiKeyCredential,
	type AuthCredentialStore,
	AuthStorage,
	type AuthStorageOptions,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { CredentialRankingStrategy, UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeRankingStrategy } from "@oh-my-pi/pi-ai/usage/claude";
import { logger } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oauthCredential, seededAuthStore } from "./helpers/uai1";

function makeStore(rows: StoredAuthCredential[], blocked?: Map<number, number>) {
	return seededAuthStore(rows, { getCredentialBlock: id => blocked?.get(id) });
}
function oauthRow(id: number, provider = "anthropic"): StoredAuthCredential {
	return { id, provider, credential: oauthCredential(id, { accountId: `account-${id}` }), disabledCause: null };
}

function apiKeyRow(id: number, source?: ApiKeyCredential["source"]): StoredAuthCredential {
	return {
		id,
		provider: "anthropic",
		credential: { type: "api_key", key: `key-${id}`, source },
		disabledCause: null,
	};
}

function limit(id: string, usedFraction: number, modelId?: string): UsageLimit {
	return {
		id,
		label: id,
		scope: { provider: "anthropic", modelId },
		window: { id, label: id, resetsAt: Date.now() + 60_000 },
		amount: { usedFraction, unit: "percent" },
		status: usedFraction >= 1 ? "exhausted" : "ok",
	};
}

function report(accountId: string, limits: UsageLimit[]): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits,
		metadata: { accountId },
	};
}

const model = { modelId: "claude", reserveFraction: 0.1 };

const strategy: CredentialRankingStrategy = {
	findWindowLimits: usage => ({ primary: usage.limits[0], secondary: usage.limits[1] }),
	scopeLimits: (usage, context) =>
		usage.limits.filter(entry => entry.scope.modelId === undefined || entry.scope.modelId === context?.modelId),
	blockScope: context => (context?.modelId ? `model:${context.modelId}` : undefined),
	blockScopes: context => [context?.modelId ? `model:${context.modelId}` : "model", "shared"],
	windowDefaults: { primaryMs: 60_000, secondaryMs: 60_000 },
};

function makeUsageProvider(reports: Record<string, UsageReport | null>): UsageProvider {
	return {
		id: "anthropic",
		fetchUsage: async params => {
			const account = params.credential.accountId ?? params.credential.apiKey;
			return account ? (reports[account] ?? null) : null;
		},
	};
}

describe("AuthStorage model usage health", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	async function openStorage(
		store: AuthCredentialStore,
		usage?: UsageProvider,
		rankingStrategyResolver: AuthStorageOptions["rankingStrategyResolver"] = () => strategy,
	): Promise<AuthStorage> {
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? usage : undefined),
			rankingStrategyResolver,
			configValueResolver: async value => value,
		});
		storages.push(storage);
		await storage.credentials.reload();
		return storage;
	}

	function createStorage(
		rows: StoredAuthCredential[],
		reports: Record<string, UsageReport | null>,
		blocked?: Map<number, number>,
	): Promise<AuthStorage> {
		return openStorage(makeStore(rows, blocked), makeUsageProvider(reports));
	}

	it("prefetches selection usage without pinning, and an aborted warmup does not cancel foreground resolution", async () => {
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let calls = 0;
		const usageProvider: UsageProvider = {
			id: "anthropic",
			async fetchUsage(params) {
				calls += 1;
				if (calls === 2) started.resolve();
				await release.promise;
				return report(params.credential.accountId!, [limit("short", 0.2)]);
			},
		};
		const storage = await openStorage(makeStore([oauthRow(1), oauthRow(2)]), usageProvider);
		const controller = new AbortController();
		const warm = storage.keys.prefetchUsage("anthropic", "prefetch-session", { signal: controller.signal });
		await started.promise;
		expect(storage.oauth.accounts("anthropic", "prefetch-session").some(account => account.active)).toBe(false);
		const foreground = storage.keys.get("anthropic", "prefetch-session");
		controller.abort();
		await expect(warm).rejects.toThrow();
		release.resolve();
		expect(await foreground).toMatch(/^access-[12]$/);
		expect(calls).toBe(2);
		// Prefetching never advances the non-session round-robin cursor.
		expect(await storage.keys.get("anthropic")).toBe("access-1");
	});

	it.each(["runtime", "config", "pinned", "single", "restricted", "unranked"] as const)(
		"does not prefetch usage for a %s selection",
		async mode => {
			const fetchUsage = vi.fn(async () => null);
			const rows = mode === "single" ? [oauthRow(1)] : [oauthRow(1), oauthRow(2)];
			const storage = await openStorage(makeStore(rows), { id: "anthropic", fetchUsage }, () =>
				mode === "unranked" ? undefined : strategy,
			);
			if (mode === "runtime") storage.keys.setRuntime("anthropic", "override");
			if (mode === "config") storage.keys.setConfig("anthropic", "override");
			if (mode === "pinned") storage.sessions.pin("anthropic", "session", 1);
			if (mode === "restricted") storage.sessions.restrict("anthropic", "session", ["account:account-1"]);

			await storage.keys.prefetchUsage("anthropic", "session");
			expect(fetchUsage).not.toHaveBeenCalled();
		},
	);

	it("prefetches a model-gated single account when selection needs plan evidence", async () => {
		const fetchUsage = vi.fn(async () => report("account-1", [limit("short", 0.2)]));
		const gated = { ...strategy, planGate: () => () => true };
		const storage = await openStorage(makeStore([oauthRow(1)]), { id: "anthropic", fetchUsage }, () => gated);
		await storage.keys.prefetchUsage("anthropic", "session", { modelId: "plan-gated" });
		expect(fetchUsage).toHaveBeenCalledTimes(1);
		expect(storage.oauth.accounts("anthropic", "session").some(account => account.active)).toBe(false);
	});

	it.each([
		{ rejected: false, state: "healthy" },
		{ rejected: true, state: "depleted" },
	])("restores model health across processes after OAuth refresh ($state)", async ({ rejected, state }) => {
		await using dir = await TempDir.create();
		const dbPath = dir.join("agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		let offline = true;
		const reports = { "account-1": report("account-1", [limit("short", 0.2)]) };
		const options: AuthStorageOptions = {
			async refreshOAuthCredential() {
				if (offline) throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
				return { access: "fresh-access", refresh: "fresh-refresh", expires: Date.now() + 3_600_000 };
			},
			usageProviderResolver: () => makeUsageProvider(reports),
			rankingStrategyResolver: () => strategy,
		};
		const auth = new AuthStorage(store, options);
		const model = { modelId: "claude", reserveFraction: 0.1 };
		try {
			await auth.credentials.set(
				"anthropic",
				oauthCredential(1, { accountId: "account-1", expires: Date.now() - 60_000 }),
			);
			expect(await auth.keys.get("anthropic", "offline", model)).toBeUndefined();
			expect((await auth.health.model("anthropic", model)).state).toBe("depleted");

			if (rejected) {
				const [row] = store.listAuthCredentials("anthropic");
				if (!row) throw new Error("expected stored OAuth credential");
				auth.blocks.upsert({
					credentialId: row.id,
					providerKey: "anthropic:oauth",
					blockScope: "auth",
					blockedUntilMs: Date.now() + 60_000,
				});
			}
			offline = false;
			expect(await auth.keys.get("anthropic", "online", model)).toBe("fresh-access");

			const peer = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath), options);
			try {
				await peer.credentials.reload();
				expect((await peer.health.model("anthropic", model)).state).toBe(state);
				expect((await auth.health.model("anthropic", model)).state).toBe(state);
			} finally {
				peer.close();
			}
		} finally {
			auth.close();
		}
	});

	it("honours every request scope when checking persisted health blocks", async () => {
		const store = seededAuthStore([oauthRow(1)], {
			getCredentialBlock: (id, _key, scope) => (id === 1 && scope === "shared" ? Date.now() + 60_000 : undefined),
		});
		const storage = await openStorage(
			store,
			makeUsageProvider({ "account-1": report("account-1", [limit("short", 0.2)]) }),
		);

		const health = await storage.health.model("anthropic", model);
		expect(health.state).toBe("depleted");
		expect(health.accounts[0]?.state).toBe("depleted");
	});

	it.each([
		{ first: 1, second: 0.4, pool: "healthy", accounts: ["depleted", "healthy"] },
		{ first: 1, second: null, pool: "unknown", accounts: ["depleted", "unknown"] },
		{ first: 0.95, second: 1, pool: "reserve", accounts: ["reserve", "depleted"] },
	])("reports $pool for a pool whose account states are $accounts", async ({ first, second, pool, accounts }) => {
		const storage = await createStorage([oauthRow(1), oauthRow(2)], {
			"account-1": report("account-1", [limit("short", first)]),
			"account-2": second === null ? null : report("account-2", [limit("short", second)]),
		});
		const health = await storage.health.model("anthropic", { modelId: "claude", reserveFraction: 0.1 });
		expect(health.state).toBe(pool);
		expect(health.accounts.map(account => account.state)).toEqual([...accounts]);
	});

	it.each([
		["5-hour", 0.95, 0.2],
		["7-day", 0.2, 0.95],
	])("uses the most consumed active window when the %s limit reaches reserve", async (_window, short, long) => {
		const storage = await createStorage([oauthRow(1)], {
			"account-1": report("account-1", [limit("5-hour", short), limit("7-day", long)]),
		});

		const health = await storage.health.model("anthropic", model);

		expect(health.state).toBe("reserve");
		expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.05);
	});

	it.each([
		["daily", 0.7 - Number.EPSILON, "healthy"],
		["daily", 0.7, "depleted"],
		["daily", 0.7 + Number.EPSILON, "depleted"],
		["monthly", 0.7 - Number.EPSILON, "healthy"],
		["monthly", 0.7, "depleted"],
		["monthly", 0.7 + Number.EPSILON, "depleted"],
	] as const)("enforces the share against %s usage at %s", async (window, used, expected) => {
		const daily = limit("daily", window === "daily" ? used : 0.1);
		const monthly = limit("monthly", window === "monthly" ? used : 0.1);
		// A measured limit without a reset clock still enforces the share.
		if (window === "monthly") monthly.window = { id: "monthly", label: "monthly" };
		const storage = await createStorage([oauthRow(1)], {
			"account-1": report("account-1", [daily, monthly]),
		});

		const shared = await storage.health.model("anthropic", { ...model, usageSharePct: 70 });
		expect(shared.state).toBe(expected);
		expect(shared.accounts[0]?.state).toBe(expected);
		if (expected === "depleted") {
			expect(shared.accounts[0]).not.toHaveProperty("usageSurplus");
			expect(shared.accounts[0]).not.toHaveProperty("resetsAt");
		}
		const ordinary = await storage.health.model("anthropic", model);
		expect(ordinary.state).toBe("healthy");
	});

	it("ignores unknown, unmeasured, expired, and unrelated windows when enforcing a share", async () => {
		const unknown = limit("unknown", 1);
		unknown.status = "unknown";
		const unmeasured = limit("unmeasured", 0.8);
		unmeasured.amount = { unit: "percent" };
		const expired = limit("expired", 0.8);
		expired.window = { id: "expired", label: "expired", resetsAt: Date.now() - 60_000 };
		const usage = report("account-1", [
			limit("active", 0.1),
			unknown,
			unmeasured,
			expired,
			limit("other", 0.8, "other"),
		]);
		usage.fetchedAt = Date.now() - 120_000;
		const storage = await createStorage([oauthRow(1)], { "account-1": usage });

		const health = await storage.health.model("anthropic", { ...model, usageSharePct: 70 });
		expect(health.state).toBe("healthy");
		expect(health.accounts[0]?.state).toBe("healthy");
	});

	it("reports a capped selected account without hiding a healthy sibling or blocking the credential", async () => {
		const store = makeStore([apiKeyRow(1, "login"), apiKeyRow(2, "login")]);
		store.setCache(
			"session:sticky:anthropic:share-session",
			JSON.stringify({ type: "api_key", index: 0, credentialId: 1, lastUsedAtMs: Date.now() }),
			Math.floor(Date.now() / 1000) + 3600,
		);
		const storage = await openStorage(
			store,
			makeUsageProvider({
				"key-1": report("key-1", [limit("daily", 0.7)]),
				"key-2": report("key-2", [limit("daily", 0.2)]),
			}),
		);

		const health = await storage.health.model("anthropic", {
			...model,
			sessionId: "share-session",
			usageSharePct: 70,
		});
		expect(health.state).toBe("healthy");
		const selected = health.accounts.find(account => account.selected);
		expect(selected).toMatchObject({ credentialId: 1, state: "depleted" });
		expect(selected?.remainingFraction).toBeCloseTo(0.3);
		expect(health.accounts.find(account => account.credentialId === 2)?.state).toBe("healthy");
		expect((await storage.health.model("anthropic", model)).accounts.map(account => account.state)).toEqual([
			"healthy",
			"healthy",
		]);
		expect(await storage.keys.get("anthropic", "share-session", model)).toBe("key-1");
		expect(
			await storage.keys.get("anthropic", "share-session", {
				...model,
				excludedCredentialIds: [1],
			}),
		).toBe("key-2");
	});

	it("keeps a request-local cap stricter than OAuth affinity and inside the existing session scope", async () => {
		const storage = await createStorage([oauthRow(1), oauthRow(2)], {
			"account-1": report("account-1", [limit("daily", 0.7)]),
			"account-2": report("account-2", [limit("daily", 0.2)]),
		});
		const sessionId = "share-oauth";
		expect(storage.sessions.pin("anthropic", sessionId, 1)).toBe(true);
		const selected = await storage.keys.getWithCredential("anthropic", sessionId, {
			...model,
			excludedCredentialIds: [1],
		});
		expect(selected?.credentialId).toBe(2);
		storage.sessions.restrict("anthropic", sessionId, ["account:account-1"]);
		const health = await storage.health.model("anthropic", { ...model, sessionId, usageSharePct: 70 });
		expect(health.state).toBe("depleted");
		expect(health.accounts.map(account => account.credentialId)).toEqual([1]);
	});

	it("reports the tightest signed quota-share surplus across scoped fixed windows without changing legacy health", async () => {
		const now = Date.now();
		const short = limit("short", 0.1);
		short.window = { id: "short", label: "short", durationMs: 120_000, resetsAt: now + 60_000 };
		const long = limit("long", 0.2);
		long.window = { id: "long", label: "long", durationMs: 240_000, resetsAt: now + 180_000 };
		const otherModel = limit("other", 0.8, "other");
		otherModel.window = { id: "other", label: "other", durationMs: 120_000, resetsAt: now + 60_000 };
		const storage = await createStorage([oauthRow(1)], {
			"account-1": report("account-1", [short, long, otherModel]),
		});

		const legacy = await storage.health.model("anthropic", model);
		const shared = await storage.health.model("anthropic", { ...model, usageSharePct: 50 });

		expect(legacy.state).toBe("healthy");
		expect(legacy.accounts[0]).not.toHaveProperty("usageSurplus");
		expect(shared.state).toBe("healthy");
		expect(shared.accounts[0]?.remainingFraction).toBeCloseTo(0.8);
		expect(shared.accounts[0]?.usageSurplus).toBeCloseTo(-0.15, 2);
		expect(shared).not.toHaveProperty("usageSurplus");
	});

	it("uses an unambiguous provider duration default but skips unknown clocks and regeneration ticks", async () => {
		const now = Date.now();
		const short = limit("short", 0.2);
		short.window = { id: "short", label: "short", resetsAt: now + 30_000 };
		const noClock = limit("long", 0.3);
		noClock.window = { id: "long", label: "long", durationMs: 60_000 };
		const tick = limit("tick", 0.35);
		tick.window = { id: "tick", label: "tick", durationMs: 60_000, resetsAt: now + 10_000, resetLabel: "regen" };
		const noDuration = limit("extra", 0.4);
		noDuration.window = { id: "extra", label: "extra", resetsAt: now + 10_000 };
		const unknown = limit("unknown", 0.45);
		unknown.status = "unknown";
		unknown.window = { id: "unknown", label: "unknown", durationMs: 60_000, resetsAt: now + 10_000 };
		const unmeasured = limit("unmeasured", 0.2);
		unmeasured.amount = { unit: "percent" };
		unmeasured.window = { id: "unmeasured", label: "unmeasured", durationMs: 60_000, resetsAt: now + 10_000 };
		const storage = await createStorage([oauthRow(1)], {
			"account-1": report("account-1", [short, noClock, tick, noDuration, unknown, unmeasured]),
		});

		const health = await storage.health.model("anthropic", { ...model, usageSharePct: 50 });
		expect(health.accounts[0]?.usageSurplus).toBeCloseTo(0.1, 2);
	});

	it("omits quota-share surplus for unknown, reserve, depleted, and past-reset accounts", async () => {
		const now = Date.now();
		const healthy = limit("healthy", 0.2);
		healthy.window = { id: "healthy", label: "healthy", resetsAt: now - 60_000, durationMs: 120_000 };
		const noClock = limit("no-clock", 0.2);
		noClock.window = { id: "no-clock", label: "no-clock", durationMs: 120_000 };
		const old = report("account-1", [healthy, noClock]);
		old.fetchedAt = now - 120_000;
		const storage = await createStorage([oauthRow(1), oauthRow(2), oauthRow(3), oauthRow(4)], {
			"account-1": old,
			"account-2": report("account-2", [limit("reserve", 0.95)]),
			"account-3": report("account-3", [limit("depleted", 1)]),
			"account-4": null,
		});

		const health = await storage.health.model("anthropic", { ...model, usageSharePct: 98 });
		expect(health.state).toBe("healthy");
		expect(health.accounts.map(account => account.state)).toEqual(["healthy", "reserve", "depleted", "unknown"]);
		for (const account of health.accounts) expect(account).not.toHaveProperty("usageSurplus");
	});

	it("expires short and long usage windows independently", async () => {
		const now = Date.now();
		const usageReport = report("account-1", [limit("5-hour", 1), limit("7-day", 0.95)]);
		usageReport.fetchedAt = now - 120_000;
		usageReport.limits[0].window = {
			id: "5-hour",
			label: "5-hour",
			resetsAt: now - 60_000,
		};
		usageReport.limits[1].window = {
			id: "7-day",
			label: "7-day",
			resetsAt: now + 60_000,
		};
		const storage = await createStorage([oauthRow(1)], { "account-1": usageReport });

		const health = await storage.health.model("anthropic", model);

		expect(health.state).toBe("reserve");
		expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.05);
	});

	it("ignores reserve samples after their usage window has reset", async () => {
		const now = Date.now();
		const staleReport = report("account-1", [limit("short", 0.95)]);
		staleReport.fetchedAt = now - 120_000;
		staleReport.limits[0].window = { id: "short", label: "short", resetsAt: now - 60_000 };
		const storage = await createStorage([oauthRow(1)], { "account-1": staleReport });

		const health = await storage.health.model("anthropic", model);

		expect(health.state).toBe("unknown");
		expect(health.accounts[0]?.state).toBe("unknown");
	});

	it("uses provider model scoping before aggregating account health", async () => {
		const usageReport = report("account-1", [limit("claude", 1, "claude"), limit("haiku", 0.2, "haiku")]);
		const storage = await createStorage([oauthRow(1)], {
			"account-1": usageReport,
		});
		const health = await storage.health.model("anthropic", {
			modelId: "haiku",
			reserveFraction: 0.1,
		});
		expect(health.state).toBe("healthy");
		expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.8);
		expect(storage.usage.reportingModelIds("anthropic", ["claude", "haiku", "unmapped"], [usageReport])).toEqual([
			"claude",
			"haiku",
		]);
	});

	it("lists account-wide usage models even without a provider ranking strategy", async () => {
		const storage = new AuthStorage(makeStore([]), {
			rankingStrategyResolver: () => undefined,
		});
		storages.push(storage);
		const sharedReport: UsageReport = {
			provider: "cursor",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "monthly",
					label: "Monthly",
					scope: { provider: "cursor", shared: true },
					amount: { usedFraction: 0.4, unit: "percent" },
				},
			],
		};
		expect(storage.usage.reportingModelIds("cursor", ["composer-1", "composer-2"], [sharedReport])).toEqual([
			"composer-1",
			"composer-2",
		]);
	});

	it("honors persisted scoped blocks without probing blocked accounts", async () => {
		const resetAt = Date.now() + 60_000;
		const storage = await createStorage(
			[oauthRow(1), oauthRow(2)],
			{ "account-1": report("account-1", [limit("short", 0.1)]), "account-2": null },
			new Map([[1, resetAt]]),
		);
		const health = await storage.health.model("anthropic", model);
		expect(health.accounts[0]).toMatchObject({ state: "depleted", resetsAt: resetAt });
		expect(health.state).toBe("unknown");
	});

	it("inspects only login API keys when that higher-precedence pool exists", async () => {
		const storage = await createStorage([apiKeyRow(1, "login"), apiKeyRow(2)], {
			"key-1": report("key-1", [limit("short", 1)]),
			"key-2": report("key-2", [limit("short", 0.1)]),
		});
		const health = await storage.health.model("anthropic", model);
		expect(health.state).toBe("depleted");
		expect(health.accounts.map(account => account.credentialId)).toEqual([1]);
	});

	it("ignores ordinary configured API keys even when a usage endpoint exists", async () => {
		const storage = await createStorage([apiKeyRow(1)], {
			"key-1": report("key-1", [limit("short", 1)]),
		});
		const health = await storage.health.model("anthropic", model);
		expect(health).toEqual({ state: "unknown", accounts: [] });
	});

	it("releases a reserve account so native ranking selects a healthy sibling", async () => {
		const store = makeStore([apiKeyRow(1, "login"), apiKeyRow(2, "login")]);
		store.setCache(
			"session:sticky:anthropic:session-1",
			JSON.stringify({ type: "api_key", index: 0, credentialId: 1, lastUsedAtMs: Date.now() }),
			Math.floor(Date.now() / 1000) + 3600,
		);
		const storage = await openStorage(
			store,
			makeUsageProvider({
				"key-1": report("key-1", [limit("short", 0.95)]),
				"key-2": report("key-2", [limit("short", 0.2)]),
			}),
		);
		const health = await storage.health.model("anthropic", {
			modelId: "claude",
			sessionId: "session-1",
			reserveFraction: 0.1,
		});
		expect(health.state).toBe("healthy");
		expect(health.accounts.find(account => account.selected)).toMatchObject({
			credentialId: 1,
			state: "reserve",
		});
		expect(storage.sessions.release("anthropic", "session-1")).toBe(true);
		expect(await storage.keys.get("anthropic", "session-1", { modelId: "claude" })).toBe("key-2");
	});

	it("does not consume the native API-key round-robin cursor", async () => {
		const storage = await createStorage([apiKeyRow(1, "login"), apiKeyRow(2, "login")], {
			"key-1": report("key-1", [limit("short", 0.2)]),
			"key-2": report("key-2", [limit("short", 0.2)]),
		});
		await storage.health.model("anthropic", model);
		expect(await storage.keys.get("anthropic", undefined, { modelId: "claude" })).toBe("key-1");
	});

	it("returns unknown for static overrides that bypass the native pool", async () => {
		const storage = await createStorage([oauthRow(1)], {
			"account-1": report("account-1", [limit("short", 1)]),
		});
		storage.keys.setRuntime("anthropic", "override-key");
		const health = await storage.health.model("anthropic", model);
		expect(health).toEqual({ state: "unknown", accounts: [] });
	});

	it("cancels the caller without cancelling the shared local usage fetch", async () => {
		const pending = Promise.withResolvers<UsageReport | null>();
		const storage = await openStorage(makeStore([apiKeyRow(1, "login")]), {
			id: "anthropic",
			fetchUsage: () => pending.promise,
		});
		const controller = new AbortController();
		const health = storage.health.model("anthropic", {
			modelId: "claude",
			reserveFraction: 0.1,
			signal: controller.signal,
		});
		await Promise.resolve();
		controller.abort();
		await expect(health).rejects.toThrow("usage fetch aborted");
		pending.resolve(report("key-1", [limit("short", 0.2)]));
	});
});

function sqliteCorruptError(): Error & { code: string } {
	const err = new Error("database disk image is malformed (11) (Rowid 77291 out of order)") as Error & {
		code: string;
	};
	err.code = "SQLITE_CORRUPT";
	return err;
}

describe("AuthStorage corrupt persisted block store", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
		vi.restoreAllMocks();
	});

	it("latches a corrupt block read, reports once, and stops re-querying the store", async () => {
		const rows = [oauthRow(1)];
		const store = makeStore(rows);
		let getBlockCalls = 0;
		store.getCredentialBlock = () => {
			getBlockCalls += 1;
			throw sqliteCorruptError();
		};
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider =>
				provider === "anthropic"
					? makeUsageProvider({ "account-1": report("account-1", [limit("short", 0.2)]) })
					: undefined,
			rankingStrategyResolver: provider => (provider === "anthropic" ? strategy : undefined),
			configValueResolver: async value => value,
		});
		await storage.credentials.reload();
		storages.push(storage);

		const first = await storage.health.model("anthropic", { modelId: "claude", reserveFraction: 0.1 });
		const second = await storage.health.model("anthropic", { modelId: "claude", reserveFraction: 0.1 });

		// Availability is preserved: a corrupt persisted read fails open to the
		// in-memory backoff (no block) instead of spuriously forcing depletion.
		expect(first.state).toBe("healthy");
		expect(second.state).toBe("healthy");
		// Latched on the first unrecoverable error: the broken store is queried
		// exactly once despite three block-scope reads per health check across two calls.
		expect(getBlockCalls).toBe(1);
		expect(errorSpy).toHaveBeenCalledTimes(1);
	});

	it("latches a corrupt block write and stops attempting persistence", async () => {
		const rows = [apiKeyRow(1)];
		const store = makeStore(rows);
		let upsertCalls = 0;
		store.upsertCredentialBlock = () => {
			upsertCalls += 1;
			throw sqliteCorruptError();
		};
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const storage = new AuthStorage(store);
		await storage.credentials.reload();
		storages.push(storage);

		await storage.limits.markReached("anthropic", undefined, { apiKey: "key-1" });
		await storage.limits.markReached("anthropic", undefined, { apiKey: "key-1" });

		// First upsert throws SQLITE_CORRUPT and latches; the second mark skips
		// the store entirely rather than retrying a broken write on every 429.
		expect(upsertCalls).toBe(1);
		expect(errorSpy).toHaveBeenCalledTimes(1);
	});

	it("skips reconcile-after reads after a corrupt Codex block write latches the store", async () => {
		const rows = [oauthRow(1, "openai-codex")];
		const healthyReport: UsageReport = {
			provider: "openai-codex",
			fetchedAt: Date.now(),
			limits: [limit("short", 0.2)],
			metadata: { accountId: "account-1", allowed: true, limitReached: false },
		};
		const usageProvider: UsageProvider = {
			id: "openai-codex",
			fetchUsage: async () => healthyReport,
		};
		const store = makeStore(rows);
		let upsertCalls = 0;
		let reconcileAfterCalls = 0;
		store.upsertCredentialBlock = () => {
			upsertCalls += 1;
			throw sqliteCorruptError();
		};
		store.getCredentialBlockReconcileAfter = () => {
			reconcileAfterCalls += 1;
			throw sqliteCorruptError();
		};
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "openai-codex" ? usageProvider : undefined),
			rankingStrategyResolver: provider => (provider === "openai-codex" ? strategy : undefined),
			configValueResolver: async value => value,
		});
		await storage.credentials.reload();
		storages.push(storage);

		await storage.limits.markReached("openai-codex", undefined, {
			credentialId: 1,
			modelId: "claude",
		});
		const health = await storage.health.model("openai-codex", model);

		expect(upsertCalls).toBe(1);
		expect(reconcileAfterCalls).toBe(0);
		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(health.state).toBe("depleted");
	});
	const block = {
		credentialId: 1,
		providerKey: "anthropic:api_key",
		blockScope: "",
		blockedUntilMs: Date.now() + 60_000,
	};
	const brokerOps = [
		{ method: "listCredentialBlocks", run: (auth: AuthStorage) => auth.blocks.list([1]), throws: false },
		{ method: "upsertCredentialBlock", run: (auth: AuthStorage) => auth.blocks.upsert(block), throws: true },
		{
			method: "deleteCredentialBlock",
			run: (auth: AuthStorage) => auth.blocks.delete(1, block.providerKey, block.blockScope),
			throws: true,
		},
		{ method: "deleteCredentialBlocks", run: (auth: AuthStorage) => auth.blocks.deleteAll(1), throws: true },
	] as const;

	it.each(brokerOps)("latches a corrupt $method independently", async ({ method, run, throws }) => {
		const broken = vi.fn(() => {
			throw sqliteCorruptError();
		});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const storage = new AuthStorage(seededAuthStore([], { [method]: broken }));
		storages.push(storage);
		await storage.credentials.reload();
		for (let i = 0; i < 2; i++) {
			if (throws) expect(() => run(storage)).toThrow("unavailable after SQLite corruption");
			else expect(run(storage)).toEqual([]);
		}
		expect(broken).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledTimes(1);
	});
});

describe("AuthStorage Claude tier reserve health", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
	const HOUR_MS = 60 * 60 * 1000;

	function claudeLimit(opts: {
		id: string;
		windowId: "5h" | "7d";
		usedFraction: number;
		shared?: boolean;
		tier?: string;
		exhausted?: boolean;
	}): UsageLimit {
		const resetsAt = Date.now() + 3 * 24 * 60 * 60 * 1000;
		return {
			id: opts.id,
			label: opts.id,
			scope: {
				provider: "anthropic",
				windowId: opts.windowId,
				...(opts.tier !== undefined ? { tier: opts.tier } : {}),
				...(opts.shared !== undefined ? { shared: opts.shared } : {}),
			},
			window: {
				id: opts.windowId,
				label: opts.windowId,
				durationMs: opts.windowId === "5h" ? 5 * HOUR_MS : WEEK_MS,
				resetsAt,
			},
			amount: { usedFraction: opts.usedFraction, unit: "percent" },
			status: opts.exhausted ? "exhausted" : "ok",
		};
	}

	async function createClaudeStorage(reports: Record<string, UsageReport | null>): Promise<AuthStorage> {
		const storage = new AuthStorage(makeStore([oauthRow(1)]), {
			usageProviderResolver: provider => (provider === "anthropic" ? makeUsageProvider(reports) : undefined),
			rankingStrategyResolver: provider => (provider === "anthropic" ? claudeRankingStrategy : undefined),
			configValueResolver: async value => value,
		});
		await storage.credentials.reload();
		storages.push(storage);
		return storage;
	}

	function tieredReport(fableUsedFraction: number, exhausted = false): UsageReport {
		return report("account-1", [
			claudeLimit({ id: "anthropic:5h", windowId: "5h", usedFraction: 0.1, shared: true }),
			claudeLimit({ id: "anthropic:7d", windowId: "7d", usedFraction: 0.72, shared: true }),
			claudeLimit({
				id: "anthropic:7d:fable",
				windowId: "7d",
				usedFraction: fableUsedFraction,
				tier: "fable",
				exhausted,
			}),
		]);
	}

	it.each([
		{ modelId: "claude-fable-5", used: 0.96, state: "reserve", remaining: 0.04 },
		{ modelId: "claude-fable-5", used: 0.85, state: "healthy", remaining: 0.15 },
		{ modelId: "claude-opus-4-8", used: 0.96, state: "healthy", remaining: 0.28 },
		{ modelId: "claude-fable-5", used: 1, state: "depleted", remaining: 0 },
	])("reports $state for $modelId with Fable headroom used at $used", async ({ modelId, used, state, remaining }) => {
		const storage = await createClaudeStorage({ "account-1": tieredReport(used, used === 1) });
		const health = await storage.health.model("anthropic", { modelId, reserveFraction: 0.1 });
		expect(health.state).toBe(state);
		if (state === "depleted") expect(health.accounts[0]?.resetsAt).toBeGreaterThan(Date.now());
		else expect(health.accounts[0]?.remainingFraction).toBeCloseTo(remaining);
	});
});
