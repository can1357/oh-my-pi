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
		// [remaining 5-hour, remaining 7-day, state, the window whose reset frees the account]
		{ short: 0.05, long: 0.5, state: "reserve", until: "short" },
		{ short: 0.05, long: 0.08, state: "reserve", until: "long" },
		{ short: 0, long: 0.5, state: "depleted", until: "short" },
		{ short: 0, long: 0.08, state: "depleted", until: "long" },
	] satisfies { short: number; long: number; state: string; until: "short" | "long" }[])(
		"recovers when the last window holding it resets: $short / $long left",
		async ({ short, long, state, until }) => {
			const resets = { short: Date.now() + 60_000, long: Date.now() + 600_000 };
			const held = (id: "short" | "long", remaining: number): UsageLimit => ({
				...limit(id, 1 - remaining),
				window: { id, label: id, resetsAt: resets[id] },
			});
			const storage = await createStorage([oauthRow(1)], {
				"account-1": report("account-1", [held("short", short), held("long", long)]),
			});

			const health = await storage.health.model("anthropic", model);

			expect(health.accounts[0]).toMatchObject({ state, recoversAt: resets[until] });
		},
	);

	describe("releases", () => {
		const SOON = 60 * 60_000;
		const LATE = 72 * 60 * 60_000;
		/** One account with the given quota left per window; `shift` moves the short window's reset. */
		async function health(left: { short: number; long: number }, released: string[], shift = 0) {
			const now = Date.now();
			const resets = { short: now + SOON, long: now + LATE };
			const window = (id: "short" | "long", resetsAt: number): UsageLimit => ({
				...limit(id, 1 - left[id]),
				window: { id, label: id, resetsAt },
			});
			const storage = await createStorage([oauthRow(1)], {
				"account-1": report("account-1", [window("short", resets.short + shift), window("long", resets.long)]),
			});
			const releases = Object.fromEntries(
				Object.entries(resets)
					.filter(([id]) => released.includes(id))
					.map(([id, resetsAt]) => [`anthropic/1/${id}`, resetsAt]),
			);
			const { state, accounts } = await storage.health.model("anthropic", { ...model, releases });
			const { heldBy = [], recoversAt } = accounts[0]!;
			return { state, by: heldBy.map(({ id }) => id), recoversIn: recoversAt && recoversAt - now };
		}

		it("lets a released window hold the account only once it is used up", async () => {
			const low = { short: 0.05, long: 0.05 };
			expect(await health(low, ["long"])).toEqual({ state: "reserve", by: ["short"], recoversIn: SOON });
			expect(await health({ short: 0, long: 0.05 }, ["long"])).toEqual({
				state: "depleted",
				by: ["short"],
				recoversIn: SOON,
			});
			expect(await health({ short: 0.5, long: 0 }, ["long"])).toMatchObject({ state: "depleted", by: ["long"] });
			expect(await health(low, ["short", "long"])).toEqual({ state: "reserve", by: [], recoversIn: undefined });
		});

		it("names a window of one model differently from the account's own", async () => {
			const window = { id: "7d", label: "7 Day", resetsAt: Date.now() + LATE };
			const own = { ...limit("7d", 0.95), label: "Claude 7 Day", window };
			const opus = { ...limit("7d-opus", 0.95, model.modelId), label: "Claude 7 Day (Opus)", window };
			const storage = await createStorage([oauthRow(1)], { "account-1": report("account-1", [own, opus]) });

			const { accounts } = await storage.health.model("anthropic", model);

			expect(accounts[0]?.heldBy?.map(({ label }) => label)).toEqual(["7 Day", "Claude 7 Day (Opus)"]);
		});

		it("does not take a window at 0% for used up while credits still serve it", async () => {
			const left = (status: UsageLimit["status"]) => ({ ...limit("7d", 1), status });
			const storage = await createStorage([oauthRow(1), oauthRow(2)], {
				"account-1": report("account-1", [left("warning")]),
				"account-2": report("account-2", [left("exhausted")]),
			});

			const { accounts } = await storage.health.model("anthropic", model);

			expect(accounts).toMatchObject([
				{ state: "reserve", heldBy: [{ remainingFraction: 0, exhausted: false }] },
				{ state: "depleted", heldBy: [{ remainingFraction: 0, exhausted: true }] },
			]);
		});

		it("does not take an expired release for the period that follows", async () => {
			const soon = { ...limit("5h", 0.95), window: { id: "5h", label: "5h", resetsAt: Date.now() + 60_000 } };
			const storage = await createStorage([oauthRow(1)], { "account-1": report("account-1", [soon]) });
			const releases = { "anthropic/1/5h": Date.now() - 1 };

			const { accounts } = await storage.health.model("anthropic", { ...model, releases });

			expect(accounts[0]?.heldBy).toHaveLength(1);
		});

		it("ends a release with the period it was for, also when that ended early", async () => {
			const low = { short: 0.05, long: 0.5 };
			// The same reset, stated a little differently.
			expect(await health(low, ["short"], 2_000)).toMatchObject({ by: [] });
			expect(await health(low, ["short"], 5 * SOON)).toMatchObject({ state: "reserve", by: ["short"] });
		});
	});

	it("judges a session restricted to an account by that account alone", async () => {
		const storage = await createStorage([oauthRow(1), oauthRow(2)], {
			"account-1": report("account-1", [limit("5-hour", 0.95)]),
			"account-2": report("account-2", [limit("5-hour", 0.2)]),
		});
		storage.sessions.restrict("anthropic", "pooled", ["account:account-1"]);

		const pooled = await storage.health.model("anthropic", { ...model, sessionId: "pooled" });
		const open = await storage.health.model("anthropic", { ...model, sessionId: "open" });

		expect(pooled.state).toBe("reserve");
		expect(pooled.accounts.map(({ credentialId }) => credentialId)).toEqual([1]);
		expect(open.state).toBe("healthy");
	});

	it("reports no recovery while a window without a reset holds the account", async () => {
		const open = limit("7-day", 0.95);
		open.window = { id: "7-day", label: "7-day" };
		const storage = await createStorage([oauthRow(1)], {
			"account-1": report("account-1", [limit("5-hour", 0.95), open]),
		});

		const health = await storage.health.model("anthropic", model);

		expect(health.state).toBe("reserve");
		expect(health.accounts[0]?.recoversAt).toBeUndefined();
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
