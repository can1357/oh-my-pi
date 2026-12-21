import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthCredentialStore,
	AuthStorage,
	type CredentialDisabledEvent,
	type OAuthCredential,
	SqliteAuthCredentialStore,
	type StoredOAuthRefreshOptions,
} from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const SUPPRESS_ANTHROPIC_ENV = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined } as const;
const SOURCE_ID = "auth-storage-oauth-refresh-race-test";
/** Each test gets a fresh database and provider registry, so they all share one provider id. */
const PROVIDER = "unit-oauth-race";
const HOUR = 3_600_000;
const INVALID_GRANT = 'HTTP 400 invalid_grant {"error":"invalid_grant"}';
const UNAUTHORIZED = Object.assign(new Error("401 revoked"), { status: 401 });
const FIRST_TRY = { lastChance: false, error: undefined } as const;
const FORCED = { credentialFromRow: (row: OAuthCredential) => row, forceRefresh: true };
const DEFINITIVE = {
	isDefinitiveFailure: (error: unknown) => error instanceof Error && error.message.includes("invalid_grant"),
	disabledCause: () => "oauth refresh failed",
};

function oauth(access: string, refresh: string, expires: number): OAuthCredential {
	return { type: "oauth", access, refresh, expires };
}
const expired = (access: string, refresh: string) => oauth(access, refresh, Date.now() - 60_000);
const fresh = (access: string, refresh: string) => oauth(access, refresh, Date.now() + HOUR);
const retry401 = (previousKey: string) => ({ lastChance: false, error: UNAUTHORIZED, previousKey });
const rejectGrant = async (): Promise<never> => {
	throw new Error(INVALID_GRANT);
};
function rotate<T extends oauthUtils.OAuthCredentials>(current: T, access: string, refresh: string): T {
	return { ...current, access, refresh, expires: Date.now() + HOUR };
}
/** Settle to "resolved" or the error text, for refreshes expected to reject. */
const settle = (promise: Promise<unknown>) =>
	promise.then(
		() => "resolved",
		(error: unknown) => String(error),
	);

function registerProvider(
	refreshToken: NonNullable<oauthUtils.OAuthProviderInterface["refreshToken"]>,
	getApiKey = (credentials: oauthUtils.OAuthCredentials) => credentials.access,
): void {
	oauthUtils.registerOAuthProvider({
		id: PROVIDER,
		name: PROVIDER,
		sourceId: SOURCE_ID,
		async login() {
			return { access: "unused", refresh: "unused", expires: 0 };
		},
		refreshToken,
		getApiKey,
	});
}

/** Provider whose refresh tokens are single-use, like Anthropic's; counts exchanges. */
function registerSingleUseProvider(): { exchanges: () => number } {
	let generation = 0;
	let liveRefresh = "refresh-0";
	registerProvider(async current => {
		if (current.refresh !== liveRefresh) throw new Error(INVALID_GRANT);
		generation += 1;
		liveRefresh = `refresh-${generation}`;
		return rotate(current, `access-${generation}`, liveRefresh);
	});
	return { exchanges: () => generation };
}

/** Settle a refresh of the spent refresh-0 to its error text. */
const refreshSpent = (storage: AuthStorage, credentialId: number) =>
	settle(storage.oauth.refreshStored(PROVIDER, refreshSpentToken(credentialId)));

/** Refresh options for a 401 on access-0 whose refresh token the provider already rejects as spent. */
function refreshSpentToken(credentialId: number, onExchange = () => {}): StoredOAuthRefreshOptions {
	return {
		credentialId,
		...FORCED,
		rejectedAccess: "access-0",
		refresh: async () => {
			onExchange();
			throw new Error(INVALID_GRANT);
		},
		...DEFINITIVE,
	};
}

describe("AuthStorage OAuth refresh race", () => {
	let tempDir = "";
	let dbPath = "";
	let store: SqliteAuthCredentialStore;
	let authStorage: AuthStorage;
	let events: CredentialDisabledEvent[] = [];
	let peers: AuthStorage[] = [];

	/** Opens the store the tests drive at `location`; the default is `:memory:`. */
	async function openMain(location: string): Promise<void> {
		dbPath = location;
		store = await SqliteAuthCredentialStore.open(location);
		authStorage = new AuthStorage(store, {
			onCredentialDisabled: event => {
				events.push(event);
			},
		});
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-oauth-race-"));
		events = [];
		peers = [];
		await openMain(":memory:");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setSystemTime();
		oauthUtils.unregisterOAuthProviders(SOURCE_ID);
		for (const peer of peers) peer.close();
		store.close();
		await removeWithRetries(tempDir);
	});

	/** Another process sharing the same database; closed after the test. */
	async function openPeer(): Promise<{ peer: AuthStorage; peerStore: SqliteAuthCredentialStore }> {
		const peerStore = await SqliteAuthCredentialStore.open(dbPath);
		const peer = new AuthStorage(peerStore);
		peers.push(peer);
		await peer.credentials.reload();
		return { peer, peerStore };
	}

	async function seedAs(provider: string, ...credentials: OAuthCredential[]): Promise<number[]> {
		await authStorage.credentials.set(provider, credentials);
		return store.listAuthCredentials(provider).map(row => row.id);
	}
	const seed = (...credentials: OAuthCredential[]) => seedAs(PROVIDER, ...credentials);

	/** Store a login with a fresh access token, and return its row id. */
	async function seedLogin(): Promise<number> {
		const [id] = await seed(fresh("access-0", "refresh-0"));
		return id!;
	}

	/** A single-use-token provider with one stored login on access-0 / refresh-0. */
	async function singleUseLogin(): Promise<{ exchanges: () => number; credentialId: number }> {
		const { exchanges } = registerSingleUseProvider();
		return { exchanges, credentialId: await seedLogin() };
	}

	const stored = (provider = PROVIDER, index = 0) => store.listAuthCredentials(provider)[index]?.credential;
	const leaseHolder = (credentialId: number) => store.getCredentialRefreshLeaseHolder(credentialId)?.owner;
	/** A peer took the lease, spent refresh-0 at the provider, and is still saving; its lease just lapsed. */
	const stallLease = (credentialId: number) =>
		expect(store.tryAcquireCredentialRefreshLease(credentialId, "stalled-peer", Date.now() - 1_000)).toBe(true);

	const peerRotated = () => fresh("fresh-access-from-peer", "fresh-refresh-from-peer");

	// invalid_grant disables the login only if no peer rotated the row, neither before our refresh nor
	// between the pre-check (which still sees the stale token) and the CAS disable, which must then miss.
	const PEER_ROTATIONS = ["none", "before-refresh", "at-cas-disable"] as const;
	test.each(PEER_ROTATIONS)("disables a rejected login only without a peer rotation: %s", async rotation => {
		const [credentialId] = await seedAs("anthropic", expired("stale-access", "stale-refresh"));
		// Like Anthropic, only the stale refresh token is rejected: rotation invalidates it on use.
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (id, creds) => {
			const credential = creds[id];
			if (credential?.refresh === "stale-refresh") throw new Error(INVALID_GRANT);
			return { newCredentials: credential!, apiKey: credential!.access };
		});
		const originalTryDisable = store.tryDisableAuthCredentialIfMatches.bind(store);
		const tryDisableSpy = vi
			.spyOn(store, "tryDisableAuthCredentialIfMatches")
			.mockImplementation((id, expectedData, disabledCause) => {
				if (rotation === "at-cas-disable") store.updateAuthCredential(id, peerRotated());
				return originalTryDisable(id, expectedData, disabledCause);
			});
		if (rotation === "before-refresh") store.updateAuthCredential(credentialId!, peerRotated());

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage.keys.get("anthropic", "session-race");
			if (rotation === "none") {
				expect(apiKey).toBeUndefined();
				expect(events).toHaveLength(1);
				expect(events[0]?.disabledCause).toContain("invalid_grant");
				return;
			}
			expect(apiKey).toBe("fresh-access-from-peer");
			expect(events).toHaveLength(0);
			if (rotation === "at-cas-disable") expect(tryDisableSpy).toHaveBeenCalled();
			const rows = store.listAuthCredentials("anthropic");
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				id: credentialId,
				credential: { type: "oauth", access: "fresh-access-from-peer", refresh: "fresh-refresh-from-peer" },
			});
		});
	});

	test("persists every credential refreshed during candidate preflight", async () => {
		registerProvider(async credentials =>
			rotate(credentials, `${credentials.access}-rotated`, `${credentials.refresh}-rotated`),
		);
		await seed(expired("access-a", "refresh-a"), expired("access-b", "refresh-b"));

		expect(await authStorage.keys.get(PROVIDER)).toBe("access-a-rotated");
		const rows = store.listAuthCredentials(PROVIDER).map(row => row.credential);
		expect(rows).toMatchObject([{ refresh: "refresh-a-rotated" }, { refresh: "refresh-b-rotated" }]);
	});

	test("serves the token in hand when a locked store stops the save", async () => {
		registerProvider(rejectGrant);
		const [id] = await seed(fresh("access-0", "refresh-0"));
		const save = vi.spyOn(store, "tryUpdateAuthCredentialIfMatches").mockImplementation(() => {
			throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
		});

		expect(await authStorage.keys.get(PROVIDER, "locked")).toBe("access-0");
		expect(save).toHaveBeenCalledTimes(1);
		expect(store.listCredentialBlocks([id!])).toEqual([]);
	});

	test("a provider failure during refresh still blocks the account", async () => {
		registerProvider(async () => {
			throw new Error("HTTP 503 service unavailable");
		});
		const [id] = await seed(expired("access-0", "refresh-0"));

		await settle(authStorage.keys.get(PROVIDER, "outage"));
		expect(store.listCredentialBlocks([id!]).map(block => block.blockScope)).toEqual(["oauth-refresh-failure"]);
	});

	test("preflight retries a peer-rotated credential instead of stranding it", async () => {
		// Without durable leases the definitive failure reaches the preflight catch itself
		// instead of being absorbed by the lease-wrapped refresh.
		const noLeaseStore: AuthCredentialStore = new Proxy(store, {
			get(target, property) {
				if (property === "tryAcquireCredentialRefreshLease") return undefined;
				const value: unknown = Reflect.get(target, property);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const [credentialId] = await seed(expired("stale-access", "stale-refresh"));
		let refreshCalls = 0;
		registerProvider(async credentials => {
			refreshCalls += 1;
			if (credentials.refresh === "stale-refresh") {
				// A peer rotated the shared row mid-flight; our stale refresh token is now dead.
				store.updateAuthCredential(credentialId!, peerRotated());
				throw new Error(INVALID_GRANT);
			}
			return credentials;
		});
		const storage = new AuthStorage(noLeaseStore, {
			onCredentialDisabled: event => {
				events.push(event);
			},
		});
		await storage.credentials.reload();

		expect(await storage.keys.get(PROVIDER, "session-preflight-rotate")).toBe("fresh-access-from-peer");
		expect(events).toHaveLength(0);
		// The final pass reuses the token synced from the reloaded row rather than refreshing again.
		expect(refreshCalls).toBe(1);
		expect(store.listAuthCredentials(PROVIDER)).toHaveLength(1);
		expect(stored()).toMatchObject({ type: "oauth", refresh: "fresh-refresh-from-peer" });
	});

	test("coalesces concurrent refreshes for the same credential", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const allowRefresh = Promise.withResolvers<void>();
		let refreshCalls = 0;
		registerProvider(async credentials => {
			refreshCalls += 1;
			refreshStarted.resolve();
			await allowRefresh.promise;
			return rotate(credentials, "access-rotated", "refresh-rotated");
		});
		await seed(expired("access-old", "refresh-old"));

		const first = authStorage.keys.get(PROVIDER, "same-session");
		const second = authStorage.keys.get(PROVIDER, "same-session");
		await refreshStarted.promise;
		allowRefresh.resolve();

		await expect(first).resolves.toBe("access-rotated");
		await expect(second).resolves.toBe("access-rotated");
		expect(refreshCalls).toBe(1);
	});

	test("does not overwrite a peer rotation after releasing the refresh lease", async () => {
		let credentialId = 0;
		registerProvider(
			async credentials => rotate(credentials, "access-from-this-process", "refresh-from-this-process"),
			credentials => {
				store.updateAuthCredential(credentialId, fresh("access-from-peer", "refresh-from-peer"));
				return credentials.access;
			},
		);
		credentialId = (await seed(expired("access-old", "refresh-old")))[0]!;

		expect(await authStorage.keys.get(PROVIDER, "session-post-lease")).toBe("access-from-this-process");
		expect(stored()).toMatchObject({ type: "oauth", access: "access-from-peer", refresh: "refresh-from-peer" });
	});

	test("returns the targeted OAuth row after a compare-and-set refresh loss", async () => {
		const [, credentialId] = await seed(
			expired("access-first", "refresh-first"),
			expired("access-target", "refresh-target"),
		);

		const result = await authStorage.oauth.refreshStored(PROVIDER, {
			credentialId,
			forceRefresh: true,
			credentialFromRow: credential => credential,
			async refresh(current) {
				store.updateAuthCredential(credentialId!, {
					...current,
					access: "access-from-peer",
					refresh: "refresh-from-peer",
				});
				return { ...current, access: "access-from-this-process", refresh: "refresh-from-this-process" };
			},
		});

		expect(result.refreshed).toBe(false);
		expect(result.credential).toMatchObject({ access: "access-from-peer", refresh: "refresh-from-peer" });
		expect(stored(PROVIDER, 0)).toMatchObject({ type: "oauth", access: "access-first" });
		expect(stored(PROVIDER, 1)).toMatchObject({ type: "oauth", access: "access-from-peer" });
	});

	test("syncs peer-updated SQLite OAuth rows before returning access tokens", async () => {
		const expires = Date.now() + HOUR;
		let refreshCalls = 0;
		registerProvider(async credentials => {
			refreshCalls += 1;
			return { ...credentials, access: `${credentials.access}-rotated`, expires };
		});
		const [credentialId] = await seed(oauth("access-old", "refresh-old", expires));

		store.updateAuthCredential(credentialId!, oauth("access-peer", "refresh-peer", expires));
		expect(await authStorage.keys.get(PROVIDER, "session-peer-sync")).toBe("access-peer");

		store.updateAuthCredential(credentialId!, oauth("access-peer-force", "refresh-peer-force", expires));
		expect(await authStorage.keys.get(PROVIDER, "session-peer-sync", { forceRefresh: true })).toBe(
			"access-peer-force",
		);
		expect(refreshCalls).toBe(0);
	});

	test("invalidating a session-sticky OAuth credential rotates the retry to another active credential", async () => {
		const sessionId = Array.from({ length: 32 }, (_, index) => `session-auth-retry-${index}`).find(
			candidate => Bun.hash.xxHash32(candidate) % 2 === 0,
		);
		if (!sessionId) throw new Error("could not find test session id");
		await seed(fresh("access-a", "refresh-a"), fresh("access-b", "refresh-b"));
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (id, credentials) => {
			const credential = credentials[id];
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});

		expect(await authStorage.keys.get(PROVIDER, sessionId)).toBe("access-a");
		expect(await authStorage.limits.invalidateMatching(PROVIDER, "access-a", { sessionId })).toBe(true);
		expect(await authStorage.keys.get(PROVIDER, sessionId)).toBe("access-b");
	});

	test("keeps the request on its account when an earlier login turns out to be revoked", async () => {
		registerProvider(rejectGrant);
		const [, pinned] = await seed(
			expired("access-revoked", "refresh-revoked"),
			fresh("access-pinned", "refresh-pinned"),
			fresh("access-other", "refresh-other"),
		);
		authStorage.sessions.pin(PROVIDER, "session-revoked-sibling", pinned!);

		expect(await authStorage.keys.get(PROVIDER, "session-revoked-sibling")).toBe("access-pinned");
		expect(events).toHaveLength(1);
	});

	test("persists a refreshed token by id when a concurrent disable shifts indices", async () => {
		const account = (id: string) => ({
			...expired(`${id}-acc`, `${id}-ref`),
			accountId: `acc-${id}`,
			email: `${id}@x`,
		});
		const [idA, idB, idC] = await seedAs("anthropic", account("a"), account("b"), account("c"));

		// Disabling A while B refreshes shifts B to index 0: a positional write would land on C.
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			if (credential.refresh !== "b-ref") return { ...credential, expires: Date.now() + HOUR };
			await authStorage.credentials.disable(idA!, "test: concurrent disable");
			return rotate(credential, "b-fresh", "b-fresh-ref");
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			expect((await authStorage.oauth.refresh(idB!)).id).toBe(idB);
		});
		const after = store.listAuthCredentials("anthropic");
		expect(after.find(row => row.id === idB)?.credential).toMatchObject({ type: "oauth", refresh: "b-fresh-ref" });
		expect(after.find(row => row.id === idC)?.credential).toMatchObject({ type: "oauth", refresh: "c-ref" });
	});

	test.each([
		["update", "tryUpdateAuthCredentialIfMatches", false],
		["disable", "tryDisableAuthCredentialIfMatches", true],
	] as const)("propagates CAS %s storage errors instead of reading them as peer wins", async (kind, method, fails) => {
		await seed(expired("access-old", "refresh-old"));
		vi.spyOn(store, method).mockImplementation(() => {
			throw new Error(`sqlite ${kind} failed`);
		});

		await expect(
			authStorage.oauth.refreshStored(PROVIDER, {
				...FORCED,
				refresh: fails ? rejectGrant : async credential => rotate(credential, "access-fresh", "refresh-fresh"),
				...DEFINITIVE,
			}),
		).rejects.toThrow(`sqlite ${kind} failed`);

		expect(events).toHaveLength(0);
		expect(store.listAuthCredentials(PROVIDER)).toHaveLength(1);
		expect(stored()).toMatchObject({ type: "oauth", access: "access-old", refresh: "refresh-old" });
	});

	test("does not terminal-disable a credential when durable lease ownership is lost before CAS disable", async () => {
		const now = Date.parse("2026-07-10T12:30:00.000Z");
		setSystemTime(new Date(now));
		const [credentialId] = await seed(oauth("access-old", "refresh-old", now - 60_000));
		const disableSpy = vi.spyOn(store, "tryDisableAuthCredentialIfMatches");

		const result = await authStorage.oauth.refreshStored(PROVIDER, {
			...FORCED,
			refresh: async () => {
				// The row keeps the same stale refresh token; only the lease fence tells the owners apart.
				setSystemTime(new Date(now + 16_000));
				expect(store.tryAcquireCredentialRefreshLease(credentialId!, "peer-owner", now + 31_000)).toBe(true);
				throw new Error(INVALID_GRANT);
			},
			...DEFINITIVE,
		});

		expect(disableSpy).toHaveBeenCalled();
		const old = { type: "oauth", access: "access-old", refresh: "refresh-old" };
		expect(result).toMatchObject({ refreshed: false, removed: false, credential: old });
		expect(events).toHaveLength(0);
		const rows = store.listAuthCredentials(PROVIDER);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id: credentialId, credential: old });
	});

	// The caller observed a different copy than the stored row: an expired stored row must be
	// refreshed, while a fresh one (a peer already rotated it) is adopted without a wasted rotation.
	test.each([
		["refreshes an expired", expired("stored-access", "stored-refresh"), true, "refreshed-access"],
		["adopts a fresh", fresh("peer-rotated-access", "peer-rotated-refresh"), false, "peer-rotated-access"],
	] as const)("%s stored credential that mismatches the observed copy", async (_case, row, refreshed, access) => {
		await seed(row);
		let refreshCalled = false;
		const result = await authStorage.oauth.refreshStored(PROVIDER, {
			observedCredential: oauth("observed-access-different", "stored-refresh", Date.now() - 120_000),
			credentialFromRow: row => row,
			forceRefresh: false,
			refresh: async credential => {
				refreshCalled = true;
				return { ...credential, access: "refreshed-access", expires: Date.now() + HOUR };
			},
		});

		expect(refreshCalled).toBe(refreshed);
		expect(result).toMatchObject({ refreshed, removed: false, credential: { type: "oauth", access } });
		expect(stored()).toMatchObject({ type: "oauth", access });
	});

	test("stops after a definitive refresh failure loses its disable CAS", async () => {
		await seed(expired("access-old", "refresh-old"));
		const controller = new AbortController();
		let refreshCalls = 0;
		registerProvider(async () => {
			refreshCalls += 1;
			if (refreshCalls > 1) controller.abort(new Error("unexpected retry"));
			throw new Error(INVALID_GRANT);
		});
		vi.spyOn(store, "tryDisableAuthCredentialIfMatches").mockReturnValue(false);

		await expect(
			authStorage.keys.get(PROVIDER, "session-cas-loss", { signal: controller.signal }),
		).resolves.toBeUndefined();
		expect(refreshCalls).toBe(1);
	});

	test("persists a rotated token when the requesting usage call is canceled", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registerProvider(async current => {
			started.resolve();
			await release.promise;
			return rotate(current, "new-access", "new-refresh");
		});
		const [credentialId] = await seed(oauth("old-access", "old-refresh", 0));
		const controller = new AbortController();
		const request = authStorage.oauth.refresh(credentialId!, controller.signal);
		await started.promise;
		controller.abort();
		await expect(request).rejects.toThrow();
		release.resolve();
		// A second consumer must see the rotated token rather than replaying the consumed grant.
		expect(await authStorage.keys.get(PROVIDER, "next-session")).toBe("new-access");
		expect(stored()).toMatchObject({ type: "oauth", refresh: "new-refresh" });
	});

	test("a key request cancelled while taking the refresh lease settles without an unhandled rejection", async () => {
		const singleUse = registerSingleUseProvider();
		await seed(oauth("access-0", "refresh-0", 0));
		const controller = new AbortController();
		const acquire = store.tryAcquireCredentialRefreshLease.bind(store);
		// The caller cancels while its refresh is still inside the synchronous lease acquisition.
		vi.spyOn(store, "tryAcquireCredentialRefreshLease").mockImplementation((id, owner, expiresAt) => {
			controller.abort();
			return acquire(id, owner, expiresAt);
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			await expect(
				authStorage.keys.get(PROVIDER, "cancelled-session", { signal: controller.signal }),
			).resolves.toBeUndefined();
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(unhandled).toEqual([]);
			expect(singleUse.exchanges()).toBe(0);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("a caller cancelled before refreshing does not hand its cancellation to a joining caller", async () => {
		const singleUse = registerSingleUseProvider();
		const [credentialId] = await seed(oauth("access-0", "refresh-0", 0));
		const cancelled = authStorage.oauth.refresh(credentialId!, AbortSignal.abort());
		const live = authStorage.oauth.refresh(credentialId!);
		await expect(cancelled).rejects.toThrow("credential refresh aborted");
		expect((await live).credential).toMatchObject({ type: "oauth", access: "access-1" });
		expect(singleUse.exchanges()).toBe(1);
	});

	/** A forced auth-recovery refresh after a provider 401 on access-0. */
	const recover401 = (storage: AuthStorage, sessionId: string) =>
		storage.oauth.access(PROVIDER, sessionId, {
			forceRefresh: true,
			refreshReason: "auth-recovery",
			rejectedAccessToken: "access-0",
		});

	test("keeps an exchanged token when the store is busy at save time", async () => {
		const singleUse = registerSingleUseProvider();
		await seed(expired("access-0", "refresh-0"));
		const original = store.tryUpdateAuthCredentialIfMatches.bind(store);
		let busyWrites = 0;
		vi.spyOn(store, "tryUpdateAuthCredentialIfMatches").mockImplementation((...args) => {
			if (busyWrites >= 2) return original(...args);
			busyWrites += 1;
			throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
		});

		expect(await authStorage.keys.get(PROVIDER, "session")).toBe("access-1");
		expect(busyWrites).toBe(2);
		expect(singleUse.exchanges()).toBe(1);
		expect(stored()).toMatchObject({ type: "oauth", access: "access-1", refresh: "refresh-1" });
	});

	const spawnFixture = (fixture: string, ...args: string[]) =>
		Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", fixture), dbPath, ...args], {
			stdout: "pipe",
			stderr: "pipe",
		});

	test("a 401 names the token of the request that failed, not of the last request started", async () => {
		const { exchanges } = await singleUseLogin();
		const resolver = authStorage.keys.resolver(PROVIDER, { sessionId: "shared" });

		// Two requests share the resolver and both send access-0.
		expect(await resolver(FIRST_TRY)).toMatchObject({ apiKey: "access-0" });
		expect(await resolver(FIRST_TRY)).toMatchObject({ apiKey: "access-0" });
		// The first 401 exchanges once; the resolver has now served access-1.
		expect(await resolver(retry401("access-0"))).toMatchObject({ apiKey: "access-1" });
		expect(exchanges()).toBe(1);
		// The second request's late 401 still names access-0: it adopts access-1 without exchanging.
		expect(await resolver(retry401("access-0"))).toMatchObject({ apiKey: "access-1" });
		expect(exchanges()).toBe(1);
		// A 401 on the token the resolver now serves does exchange again.
		expect(await resolver(retry401("access-1"))).toMatchObject({ apiKey: "access-2" });
		expect(exchanges()).toBe(2);
	});

	test("a 401 recovery that joins a row refresh landing on the rejected token refreshes again", async () => {
		const firstAnswer = Promise.withResolvers<void>();
		let exchanges = 0;
		registerProvider(async current => {
			exchanges += 1;
			const generation = exchanges;
			if (generation === 1) await firstAnswer.promise;
			return rotate(current, `access-${generation}`, `refresh-${generation}`);
		});
		const credentialId = await seedLogin();

		// An older request starts a row refresh that will land on access-1, while a second
		// request already got a 401 for access-1 and recovers during that refresh.
		const first = authStorage.oauth.refresh(credentialId);
		const recovery = authStorage.oauth.refresh(credentialId, undefined, {
			reason: "auth-recovery",
			rejectedAccess: "access-1",
		});
		firstAnswer.resolve();
		expect((await first).credential).toMatchObject({ access: "access-1" });
		expect((await recovery).credential).toMatchObject({ access: "access-2" });
		expect(exchanges).toBe(2);
	});

	test("a 401 recovery does not adopt a peer row that still carries the rejected access token", async () => {
		const { exchanges, credentialId } = await singleUseLogin();
		const resolver = authStorage.keys.resolver(PROVIDER, { sessionId: "peer-same-access" });
		expect(await resolver(FIRST_TRY)).toMatchObject({ apiKey: "access-0" });

		// A peer rewrote the row without replacing its access token: only the expiry moved.
		store.updateAuthCredential(credentialId, oauth("access-0", "refresh-0", Date.now() + 2 * HOUR));
		expect(await resolver(retry401("access-0"))).toMatchObject({ apiKey: "access-1" });
		expect(exchanges()).toBe(1);
	});

	// Keeping the current token on refresh failure is what an MCP server refresh passes; a store
	// error while handing the lease back must still go through that failure policy.
	test.each([false, true])("takeover rejection keeps the credential (hand-back error: %p)", async handBackFails => {
		const credentialId = await seedLogin();
		stallLease(credentialId);
		if (handBackFails) {
			vi.spyOn(store, "handBackCredentialRefreshLease").mockImplementation(() => {
				throw new Error("disk I/O error");
			});
		}
		const failures: unknown[] = [];

		const result = await authStorage.oauth.refreshStored(PROVIDER, {
			credentialId,
			...FORCED,
			refresh: rejectGrant,
			...DEFINITIVE,
			keepCredentialOnRefreshFailure: true,
			onRefreshFailure: error => {
				failures.push(error);
			},
		});

		expect(result).toMatchObject({
			refreshed: false,
			removed: false,
			credential: { type: "oauth", refresh: "refresh-0" },
		});
		expect(failures).toHaveLength(1);
		expect(String(failures[0])).toContain("stalled refresher");
		expect(events).toHaveLength(0);
		if (!handBackFails) expect(leaseHolder(credentialId)).toBe("stalled-peer");
	});

	// A takeover of a lapsed lease whose owner spent refresh-0 and is still saving leaves without saving: the
	// lease must go back to that owner, so a later refresh-0 rejection does not prove the login dead.
	type Takeover = (peer: AuthStorage, peerStore: SqliteAuthCredentialStore, id: number) => Promise<void>;
	const takeovers: Record<string, Takeover> = {
		"keeps a stalled refresher's lease when the store is busy at hand-back": async (peer, peerStore, id) => {
			const handBack = peerStore.handBackCredentialRefreshLease.bind(peerStore);
			let busyHandBacks = 0;
			vi.spyOn(peerStore, "handBackCredentialRefreshLease").mockImplementation((...args) => {
				if (busyHandBacks > 0) return handBack(...args);
				busyHandBacks += 1;
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			});
			expect(await refreshSpent(peer, id)).toContain("stalled refresher");
			expect(busyHandBacks).toBe(1);
		},
		"hands a taken-over lease back when it leaves before the exchange": async (peer, _peerStore, id) => {
			let checks = 0;
			const result = await peer.oauth.refreshStored(PROVIDER, {
				...refreshSpentToken(id),
				// Refreshable when the lease is taken, no longer once the row is re-read under it.
				canRefresh: () => {
					checks += 1;
					return checks === 1;
				},
			});
			expect(result).toMatchObject({ refreshed: false });
			expect(checks).toBe(2);
		},
		"hands a taken-over lease back when the exchange fails transiently": async (peer, _peerStore, id) => {
			const transient = peer.oauth.refreshStored(PROVIDER, {
				...refreshSpentToken(id),
				refresh: async () => {
					throw new Error("HTTP 503 overloaded");
				},
			});
			await expect(transient).rejects.toThrow("503");
		},
	};
	test("persists refreshed token when credentialFromRow returns a transformed credential", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-transformed-row";
		await authStorage.credentials.set(provider, [
			{
				type: "oauth",
				access: "access-0",
				refresh: "refresh-0",
				expires: Date.now() - 60_000,
				accountId: "acct-1",
			},
		]);
		const credentialId = store.listAuthCredentials(provider)[0]!.id;

		const result = await authStorage.oauth.refreshStored(provider, {
			credentialId,
			// Return a normalized/reordered view omitting optional metadata.
			credentialFromRow: row => ({
				type: "oauth",
				expires: row.expires,
				refresh: row.refresh,
				access: row.access,
			}),
			forceRefresh: true,
			refreshTimeoutMs: 2_000,
			refresh: async current => ({
				...current,
				access: "access-1",
				refresh: "refresh-1",
				expires: Date.now() + 3_600_000,
			}),
		});

		expect(result).toMatchObject({
			refreshed: true,
			credential: { access: "access-1", refresh: "refresh-1" },
		});
		expect(store.listAuthCredentials(provider)[0]?.credential).toMatchObject({
			access: "access-1",
			refresh: "refresh-1",
		});
	});

	test("does not retry for the save deadline when CAS fails while the caller still holds a valid lease", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-cas-refused-with-own-lease";
		await authStorage.credentials.set(provider, [
			{ type: "oauth", access: "access-0", refresh: "refresh-0", expires: Date.now() - 60_000 },
		]);
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		const casSpy = vi.spyOn(store, "tryUpdateAuthCredentialIfMatches").mockReturnValue(false);

		const result = await authStorage.oauth.refreshStored(provider, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs: 2_000,
			refresh: async current => ({
				...current,
				access: "access-1",
				refresh: "refresh-1",
				expires: Date.now() + 3_600_000,
			}),
		});

		expect(result).toMatchObject({ refreshed: false, removed: false });
		expect(casSpy).toHaveBeenCalledTimes(1);
		// Lease must be released immediately after giving up rather than held for 60s.
		expect(store.getCredentialRefreshLeaseExpiresAt?.(credentialId)).toBeUndefined();
	});

	test("retries and saves when a pause expires the lease and a peer hands it back before re-checking", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-pause-handback-retry";
		const now = Date.parse("2026-07-10T12:30:00.000Z");
		setSystemTime(new Date(now));
		await authStorage.credentials.set(provider, [
			{ type: "oauth", access: "access-0", refresh: "refresh-0", expires: now - 60_000 },
		]);
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		const originalSave = store.tryUpdateAuthCredentialIfMatches?.bind(store);
		if (!originalSave) throw new Error("test store does not support compare-and-set updates");
		let attempts = 0;
		vi.spyOn(store, "tryUpdateAuthCredentialIfMatches").mockImplementation((id, expected, cred, lease) => {
			attempts += 1;
			if (attempts === 1) {
				// Simulate a pause past the 15s lease TTL after `nowMs` was captured:
				// a peer steals the lease (causing this write to fail) and hands back
				// our original, now-expired lease before the post-miss check runs.
				const originalHolder = store?.getCredentialRefreshLeaseHolder?.(credentialId);
				if (!originalHolder) throw new Error("expected active lease");
				setSystemTime(new Date(now + 16_000));
				expect(store?.tryAcquireCredentialRefreshLease?.(credentialId, "peer", now + 31_000)).toBe(true);
				const saved = originalSave(id, expected, cred, lease);
				expect(saved).toBe(false);
				expect(store?.handBackCredentialRefreshLease?.(credentialId, "peer", originalHolder)).toBe(true);
				return false;
			}
			return originalSave(id, expected, cred, lease);
		});

		const result = await authStorage.oauth.refreshStored(provider, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs: 2_000,
			refresh: async current => ({
				...current,
				access: "access-1",
				refresh: "refresh-1",
				expires: now + 3_600_000,
			}),
		});

		expect(attempts).toBe(2);
		expect(result).toMatchObject({
			refreshed: true,
			credential: { access: "access-1", refresh: "refresh-1" },
		});
		expect(store.listAuthCredentials(provider)[0]?.credential).toMatchObject({
			access: "access-1",
			refresh: "refresh-1",
		});
	});

	describe("sharing the database file with peers and child processes", () => {
		// Peer stores, child processes and raw connections open the same file, so these tests keep the store there.
		beforeEach(async () => {
			store.close();
			await openMain(path.join(tempDir, "agent.db"));
		});

		/** Run `request` while another process holds the database's write lock. */
		async function whileLocked<T>(request: () => Promise<T>): Promise<T> {
			const writer = new Database(dbPath);
			writer.run("BEGIN IMMEDIATE");
			try {
				return await request();
			} finally {
				writer.run("ROLLBACK");
				writer.close();
			}
		}

		test("serves a stored fresh token while another process holds the write lock", async () => {
			registerProvider(rejectGrant);
			const [id] = await seed(fresh("access-0", "refresh-0"));

			expect(await whileLocked(() => authStorage.keys.get(PROVIDER, "locked"))).toBe("access-0");
			expect(await authStorage.keys.get(PROVIDER, "unlocked")).toBe("access-0");
			expect(store.listCredentialBlocks([id!])).toEqual([]);
		});

		test("a refresh stopped by a locked store is retryable and does not block the account", async () => {
			const provider = registerSingleUseProvider();
			await seed(expired("access-0", "refresh-0"));
			const blocked = vi.spyOn(store, "upsertCredentialBlock");

			const error = await whileLocked(() =>
				authStorage.keys.getWithCredential(PROVIDER, "locked").catch((caught: unknown) => caught),
			);
			expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
			expect(provider.exchanges()).toBe(0);
			expect(blocked).not.toHaveBeenCalled();
			expect(await authStorage.keys.get(PROVIDER, "unlocked")).toBe("access-1");
		});

		// These providers take the expiry from the token itself, so a stale stored one is corrected without an exchange.
		test.each(["perplexity", "muse-code"])(
			"serves a valid %s token whose expiry fix a locked store stops",
			async provider => {
				const claims = Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + 2 * HOUR) / 1000) }));
				const access = `header.${claims.toString("base64url")}.signature`;
				const [id] = await seedAs(provider, expired(access, "refresh-0"));

				const served = await whileLocked(() => authStorage.keys.getWithCredential(provider, "locked"));
				expect(served).toMatchObject({ apiKey: access, credentialId: id });
				expect(store.listCredentialBlocks([id!])).toEqual([]);
			},
		);

		test("a forced or provider-401 refresh adopts a row another process rotated instead of exchanging", async () => {
			const { exchanges, credentialId } = await singleUseLogin();
			const { peer } = await openPeer();
			// The peer's own 401 rotates the row, which revokes access-0 everywhere.
			expect(await recover401(peer, "peer-session")).toMatchObject({ accessToken: "access-1" });
			// This process still holds access-0 / refresh-0 in memory: a forced refresh adopts the rotated row.
			const forced = await authStorage.oauth.refresh(credentialId);
			expect(forced.credential).toMatchObject({ type: "oauth", access: "access-1" });
			// Its own in-flight request then fails with a 401 on access-0: adopt access-1 rather than exchange.
			expect(await recover401(authStorage, "own-session")).toMatchObject({ accessToken: "access-1" });
			expect(exchanges()).toBe(1);
			expect(events).toHaveLength(0);
		});

		test.skipIf(process.platform === "win32")("SIGTERM waits for a rotated token to reach SQLite", async () => {
			const release = path.join(tempDir, "release-response");
			const child = spawnFixture("oauth-sigterm-child.ts", release);
			try {
				const first = await Promise.race([
					child.stdout.getReader().read(),
					child.exited.then(() => {
						throw new Error("OAuth child exited before the provider rotated its token");
					}),
				]);
				expect(new TextDecoder().decode(first.value)).toContain("rotated");
				child.kill("SIGTERM");
				await Bun.write(release, "complete");
				expect(await child.exited).toBe(143);
				expect(stored("anthropic")).toMatchObject({ type: "oauth", access: "new", refresh: "new-refresh" });
			} finally {
				if (child.exitCode === null) child.kill();
				await child.exited;
			}
		});

		for (const stage of ["during-pass", "after-pass"] as const) {
			test.skipIf(process.platform === "win32")(
				`a refresh that starts once exit has begun never leaves a spent token (${stage})`,
				async () => {
					const marker = path.join(tempDir, "exchanged");
					await seedAs("anthropic", oauth("old", "old-refresh", 0));
					// `during-pass`: the refresh starts in another owner's cleanup; `after-pass`: just before the real exit.
					const child = spawnFixture("oauth-refresh-during-exit-child.ts", marker, stage);
					try {
						expect(await child.exited).toBe(0);
						// Nothing was left to save, so the quit printed no wait line.
						expect(await new Response(child.stderr).text()).not.toContain("Waiting for the login refresh");
						expect(await Bun.file(`${marker}.started`).exists()).toBe(true);
						// Either no exchange started, or the token it got was saved before exit.
						const exchanged = await Bun.file(marker).exists();
						expect(stored("anthropic")).toMatchObject(
							exchanged ? { access: "new", refresh: "new-refresh" } : { access: "old", refresh: "old-refresh" },
						);
					} finally {
						if (child.exitCode === null) child.kill();
						await child.exited;
					}
				},
				30_000,
			);
		}

		test.each(Object.entries(takeovers))("%s", async (_name, takeover) => {
			const credentialId = await seedLogin();
			const { peer, peerStore } = await openPeer();
			const { peer: later } = await openPeer();
			stallLease(credentialId);
			await takeover(peer, peerStore, credentialId);
			expect(leaseHolder(credentialId)).toBe("stalled-peer");
			expect(await refreshSpent(later, credentialId)).toContain("stalled refresher");
			expect(stored()).toMatchObject({ refresh: "refresh-0" });
		});

		test("saves an exchanged token when a peer holds the lease handed back to the stalled refresher", async () => {
			const credentialId = await seedLogin();
			const { peer, peerStore } = await openPeer();
			const save = store.tryUpdateAuthCredentialIfMatches.bind(store);
			// The lease the third refresher gives back once its own exchange is rejected.
			let thirdHandsBackTo: { owner: string; expiresAtMs: number } | undefined;
			vi.spyOn(store, "tryUpdateAuthCredentialIfMatches").mockImplementation((...args) => {
				const saved = save(...args);
				if (!saved && thirdHandsBackTo) {
					peerStore.handBackCredentialRefreshLease(credentialId, "third", thirdHandsBackTo);
					thirdHandsBackTo = undefined;
				}
				return saved;
			});

			const result = await authStorage.oauth.refreshStored(PROVIDER, {
				credentialId,
				...FORCED,
				refresh: async current => {
					// This exchange stalls past its lease. A peer takes it over, has the spent refresh-0 rejected
					// and hands the lease back; a third refresher holds it when this exchange's save lands.
					const holder = peerStore.getCredentialRefreshLeaseHolder(credentialId);
					if (!holder) throw new Error("the refreshing process holds no lease");
					expect(peerStore.renewCredentialRefreshLease(credentialId, holder.owner, Date.now() - 1_000)).toBe(true);
					expect(await refreshSpent(peer, credentialId)).toContain("stalled refresher");
					thirdHandsBackTo = peerStore.getCredentialRefreshLeaseHolder(credentialId);
					expect(thirdHandsBackTo?.owner).toBe(holder.owner);
					expect(peerStore.tryAcquireCredentialRefreshLease(credentialId, "third", Date.now() + 15_000)).toBe(
						true,
					);
					return rotate(current, "access-1", "refresh-1");
				},
				isDefinitiveFailure: () => false,
			});

			expect(result).toMatchObject({ refreshed: true, credential: { access: "access-1" } });
			expect(stored()).toMatchObject({ type: "oauth", access: "access-1", refresh: "refresh-1" });
			expect(events).toHaveLength(0);
		});

		test("waits for a stalled refresher's save instead of replaying the refresh token it spent", async () => {
			const credentialId = await seedLogin();
			const opened = await Promise.all([openPeer(), openPeer()]);
			let invalidGrants = 0;
			const options = refreshSpentToken(credentialId, () => {
				invalidGrants += 1;
			});
			stallLease(credentialId);
			for (const { peer } of opened) {
				expect(await settle(peer.oauth.refreshStored(PROVIDER, options))).toContain("stalled refresher");
			}
			expect(invalidGrants).toBe(2);

			// Every process retries while that refresher still saves; let each retry re-read the row twice first.
			const rereads = Promise.withResolvers<void>();
			let reads = 0;
			for (const { peerStore } of opened) {
				const list = peerStore.listAuthCredentials.bind(peerStore);
				vi.spyOn(peerStore, "listAuthCredentials").mockImplementation(listed => {
					reads += 1;
					if (reads >= 8) rereads.resolve();
					return list(listed);
				});
			}
			const retries = opened.flatMap(({ peer }) => [0, 1].map(() => peer.oauth.refreshStored(PROVIDER, options)));
			await rereads.promise;
			expect(invalidGrants).toBe(2);
			store.updateAuthCredential(credentialId, fresh("access-1", "refresh-1"));
			for (const retry of await Promise.all(retries)) {
				expect(retry).toMatchObject({ credential: { access: "access-1" }, refreshed: false });
			}
			expect(invalidGrants).toBe(2);
			expect(events).toHaveLength(0);
		});

		test("a 401 recovery that joins another request's refresh does not get back the token it was refused", async () => {
			const { exchanges } = await singleUseLogin();
			const resolver = authStorage.keys.resolver(PROVIDER, { sessionId: "shared" });
			expect(await resolver(FIRST_TRY)).toMatchObject({ apiKey: "access-0" });
			const { peer } = await openPeer();
			// Another process's 401 rotates access-0 to access-1, and a later request here sends access-1.
			await recover401(peer, "peer-session");
			await authStorage.credentials.reload();
			expect(await resolver(FIRST_TRY)).toMatchObject({ apiKey: "access-1" });

			// Both fail at once: the one that sent access-0 adopts access-1; the one that sent
			// access-1 must not get access-1 back from that refresh.
			const [, current] = await Promise.all([resolver(retry401("access-0")), resolver(retry401("access-1"))]);
			expect(current).toMatchObject({ apiKey: "access-2" });
			expect(exchanges()).toBe(2);
		});

		test("persists refreshed token and compacts row when auth_credentials.data has non-compact JSON", async () => {
			if (!authStorage || !store || !tempDir) throw new Error("test setup failed");
			const provider = "unit-oauth-noncompact-json";
			const dbPath = path.join(tempDir, "agent.db");
			const expiredAt = Date.now() - 60_000;
			const spacedJson = `{"expires": ${expiredAt}, "access": "access-0", "refresh": "refresh-0", "type": "oauth"}`;

			const rawDb = new Database(dbPath);
			let credentialId: number;
			try {
				const inserted = rawDb
					.prepare(
						"INSERT INTO auth_credentials (provider, credential_type, data) VALUES (?, 'oauth', ?) RETURNING id",
					)
					.get(provider, spacedJson) as { id: number };
				credentialId = inserted.id;
			} finally {
				rawDb.close();
			}

			const result = await authStorage.oauth.refreshStored(provider, {
				credentialId,
				credentialFromRow: row => row,
				forceRefresh: true,
				refreshTimeoutMs: 2_000,
				refresh: async current => ({
					...current,
					access: "access-1",
					refresh: "refresh-1",
					expires: Date.now() + 3_600_000,
				}),
			});

			expect(result).toMatchObject({
				refreshed: true,
				removed: false,
				credential: { access: "access-1", refresh: "refresh-1" },
			});

			// Stored JSON should now be canonical compact JSON.
			const verifyDb = new Database(dbPath, { readonly: true });
			try {
				const row = verifyDb.prepare("SELECT data FROM auth_credentials WHERE id = ?").get(credentialId) as {
					data: string;
				};
				expect(row.data).toBe(JSON.stringify(JSON.parse(row.data)));
				expect(JSON.parse(row.data)).toMatchObject({ access: "access-1", refresh: "refresh-1" });
			} finally {
				verifyDb.close();
			}
		});

		test("matches non-compact row with different key order and rejects when peer rewrites it", () => {
			if (!store || !tempDir) throw new Error("test setup failed");
			const provider = "unit-oauth-noncompact-key-order";
			const dbPath = path.join(tempDir, "agent.db");
			const expiredAt = Date.now() - 60_000;
			const spacedReorderedJson = `{"expires": ${expiredAt}, "refresh": "refresh-0", "access": "access-0"}`;
			const canonicalExpected = JSON.stringify({ access: "access-0", refresh: "refresh-0", expires: expiredAt });

			const rawDb = new Database(dbPath);
			let idMatch: number;
			let idRewritten: number;
			try {
				idMatch = (
					rawDb
						.prepare(
							"INSERT INTO auth_credentials (provider, credential_type, data) VALUES (?, 'oauth', ?) RETURNING id",
						)
						.get(provider, spacedReorderedJson) as { id: number }
				).id;
				idRewritten = (
					rawDb
						.prepare(
							"INSERT INTO auth_credentials (provider, credential_type, data) VALUES (?, 'oauth', ?) RETURNING id",
						)
						.get(provider, spacedReorderedJson) as { id: number }
				).id;
				// Simulate a peer rewriting the non-compact row with a newer token before CAS runs.
				rawDb
					.prepare("UPDATE auth_credentials SET data = ? WHERE id = ?")
					.run(
						`{"expires": ${expiredAt + 600_000}, "refresh": "refresh-peer", "access": "access-peer"}`,
						idRewritten,
					);
			} finally {
				rawDb.close();
			}

			// Different key order + spacing still matches semantically via Bun.deepEquals.
			expect(
				store.tryUpdateAuthCredentialIfMatches?.(idMatch, canonicalExpected, {
					type: "oauth",
					access: "access-1",
					refresh: "refresh-1",
					expires: expiredAt + 3_600_000,
				}),
			).toBe(true);
			// A peer rewrite with different content must still fail CAS and keep the peer's token.
			expect(
				store.tryUpdateAuthCredentialIfMatches?.(idRewritten, canonicalExpected, {
					type: "oauth",
					access: "stale-overwrite",
					refresh: "stale-refresh",
					expires: expiredAt + 1_000,
				}),
			).toBe(false);

			const rows = store.listAuthCredentials(provider);
			expect(rows.find(row => row.id === idMatch)?.credential).toMatchObject({ access: "access-1" });
			expect(rows.find(row => row.id === idRewritten)?.credential).toMatchObject({ access: "access-peer" });
		});

		test("disables a definitively dead credential when auth_credentials.data has non-compact JSON", async () => {
			if (!authStorage || !store || !tempDir) throw new Error("test setup failed");
			const provider = "unit-oauth-noncompact-disable";
			const dbPath = path.join(tempDir, "agent.db");
			const spacedJson = `{"access": "access-dead", "refresh": "refresh-dead", "expires": ${Date.now() - 60_000}}`;

			const rawDb = new Database(dbPath);
			let credentialId: number;
			try {
				const inserted = rawDb
					.prepare(
						"INSERT INTO auth_credentials (provider, credential_type, data) VALUES (?, 'oauth', ?) RETURNING id",
					)
					.get(provider, spacedJson) as { id: number };
				credentialId = inserted.id;
			} finally {
				rawDb.close();
			}

			const result = await authStorage.oauth.refreshStored(provider, {
				credentialId,
				credentialFromRow: row => row,
				forceRefresh: true,
				refresh: async () => {
					throw new Error('HTTP 400 {"error":"invalid_grant"}');
				},
				isDefinitiveFailure: error => error instanceof Error && error.message.includes("invalid_grant"),
				disabledCause: () => "oauth refresh failed: invalid_grant",
			});

			expect(result).toEqual({ credential: undefined, refreshed: false, removed: true });
			expect(store.listAuthCredentials(provider)).toEqual([]);
			expect(events).toHaveLength(1);
		});
	});
});
